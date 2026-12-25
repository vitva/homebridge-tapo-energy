'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readHistory } = require('../lib/history');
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
      this.ready();
    }

    get directory() {
      return path.join(this.homebridgeStoragePath, 'tapo-energy');
    }

    readJson(file) {
      try { return JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')); }
      catch { return null; }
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
      return readHistory(this.directory, {
        range: payload.range,
        deviceId: typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null,
      });
    }

    async exportHistory(payload = {}) {
      const selected = rangeConfig(payload.range);
      const start = Date.now() - selected.ms;
      const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
      const file = path.join(this.directory, 'energy-history.csv');
      const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
      if (!fs.existsSync(file)) return { filename: 'tapo-energy-history.csv', csv: header + '\n' };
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
        csv: output.join('\n') + '\n',
      };
    }
  }

  new TapoEnergyUiServer();
})().catch(error => {
  process.stderr.write('Tapo Energy UI server failed: ' + error.message + '\n');
  process.exitCode = 1;
});
