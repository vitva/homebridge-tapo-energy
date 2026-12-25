'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

function parseCsvLine(line) {
  const values = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) {
      values.push(value);
      value = '';
    } else value += char;
  }
  values.push(value);
  return values;
}

function rangeConfig(value) {
  if (value === 'week') return { ms: 7 * 86400000, bucketMs: 30 * 60000 };
  if (value === 'month') return { ms: 30 * 86400000, bucketMs: 2 * 3600000 };
  return { ms: 86400000, bucketMs: 5 * 60000 };
}

(async () => {
  const { HomebridgePluginUiServer } = await import('@homebridge/plugin-ui-utils');

  class TapoEnergyUiServer extends HomebridgePluginUiServer {
    constructor() {
      super();
      this.onRequest('/dashboard', this.getDashboard.bind(this));
      this.onRequest('/history', this.getHistory.bind(this));
      this.onRequest('/export', this.exportHistory.bind(this));
      this.onRequest('/reset-accumulation', this.requestAccumulationReset.bind(this));
      this.onRequest('/clear-history', this.requestHistoryClear.bind(this));
      this.onRequest('/delete-all-data', this.requestDeleteAllData.bind(this));
      this.ready();
    }

    get directory() {
      return path.join(this.homebridgeStoragePath, 'tapo-energy');
    }

    readJson(file) {
      try { return JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')); }
      catch { return null; }
    }

    enqueueMaintenanceRequest(name) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const target = path.join(this.directory, name);
      const temporary = target + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({ requestedAt: new Date().toISOString() }), { mode: 0o600 });
      fs.renameSync(temporary, target);
    }

    requestAccumulationReset() {
      this.enqueueMaintenanceRequest('reset-accumulation.request');
      return { success: true, message: 'Сброс накоплений будет применён при следующем успешном опросе устройства.' };
    }

    requestHistoryClear() {
      this.enqueueMaintenanceRequest('clear-history.request');
      return { success: true, message: 'Очистка истории будет применена при следующем успешном опросе устройства.' };
    }

    requestDeleteAllData() {
      this.enqueueMaintenanceRequest('delete-all-data.request');
      return { success: true, message: 'Удаление сохранённых данных будет применено при следующем успешном опросе устройства.' };
    }

    getDashboard() {
      const snapshot = this.readJson('dashboard.json');
      if (snapshot) return snapshot;
      const saved = this.readJson('energy.json');
      const counters = Object.values(saved?.devices || {});
      return {
        updatedAt: saved?.savedAt || null,
        devices: [],
        totals: {
          deviceCount: 0,
          onlineCount: 0,
          totalWh: counters.reduce((sum, item) => sum + (Number.isFinite(item.totalWh) ? item.totalWh : 0), 0),
          todayWh: null,
          monthWh: null,
          activePowerW: null,
          powerComplete: false,
        },
        waitingForFirstPoll: true,
      };
    }

    async getHistory(payload = {}) {
      const selected = rangeConfig(payload.range);
      const start = Date.now() - selected.ms;
      const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
      const file = path.join(this.directory, 'energy-history.csv');
      const previousTotals = new Map();
      const baselines = new Map();
      const endTotals = new Map();
      const latestPower = new Map();
      const points = [];
      let currentBucket = null;
      let samples = 0;

      if (fs.existsSync(file)) {
        const stream = fs.createReadStream(file, { encoding: 'utf8' });
        const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let header = null;
        for await (const line of lines) {
          if (!line) continue;
          if (!header) { header = line.split(','); continue; }
          const fields = parseCsvLine(line);
          const row = Object.fromEntries(header.map((key, index) => [key, fields[index] ?? '']));
          const timestamp = Date.parse(row.timestamp);
          if (!Number.isFinite(timestamp)) continue;
          const id = row.device_id;
          if (deviceId && id !== deviceId) continue;
          const total = row.lifetime_wh === '' ? null : Number(row.lifetime_wh);
          const watts = row.power_w === '' ? null : Number(row.power_w);
          if (timestamp < start) {
            if (Number.isFinite(total)) previousTotals.set(id, total);
            if (Number.isFinite(watts)) latestPower.set(id, watts);
            continue;
          }
          const bucket = Math.floor(timestamp / selected.bucketMs) * selected.bucketMs;
          if (currentBucket !== null && bucket !== currentBucket) {
            const values = [...latestPower.values()];
            points.push({ at: currentBucket, watts: values.length ? values.reduce((a, b) => a + b, 0) : null });
          }
          currentBucket = bucket;
          if (Number.isFinite(watts)) latestPower.set(id, watts);
          if (Number.isFinite(total)) {
            if (!baselines.has(id)) baselines.set(id, previousTotals.has(id) ? previousTotals.get(id) : total);
            endTotals.set(id, total);
          }
          samples++;
        }
        if (currentBucket !== null) {
          const values = [...latestPower.values()];
          points.push({ at: currentBucket, watts: values.length ? values.reduce((a, b) => a + b, 0) : null });
        }
      }

      const deviceEnergyWh = {};
      for (const [id, end] of endTotals) {
        const base = baselines.get(id);
        deviceEnergyWh[id] = Math.max(0, end - (Number.isFinite(base) ? base : end));
      }
      return {
        range: payload.range === 'week' || payload.range === 'month' ? payload.range : 'day',
        deviceId,
        points: points.slice(-600),
        energyWh: Object.values(deviceEnergyWh).reduce((sum, value) => sum + value, 0),
        deviceEnergyWh,
        sampleCount: samples,
        bucketMs: selected.bucketMs,
      };
    }

    async exportHistory(payload = {}) {
      const selected = rangeConfig(payload.range);
      const start = Date.now() - selected.ms;
      const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
      const file = path.join(this.directory, 'energy-history.csv');
      const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
      if (!fs.existsSync(file)) return { filename: 'tapo-energy-history.csv', csv: header + '\\n' };
      const output = [header];
      const stream = fs.createReadStream(file, { encoding: 'utf8' });
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let first = true;
      for await (const line of lines) {
        if (first) { first = false; continue; }
        if (!line) continue;
        const fields = parseCsvLine(line);
        const timestamp = Date.parse(fields[0]);
        if (!Number.isFinite(timestamp) || timestamp < start) continue;
        if (deviceId && fields[1] !== deviceId) continue;
        output.push(line);
      }
      return {
        filename: 'tapo-energy-' + (payload.range || 'day') + '.csv',
        csv: output.join('\\n') + '\\n',
      };
    }
  }

  new TapoEnergyUiServer();
})().catch(error => {
  process.stderr.write('Tapo Energy UI server failed: ' + error.message + '\\n');
  process.exitCode = 1;
});
