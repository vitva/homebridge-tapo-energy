'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { exportHistory: buildCsvExport } = require('../lib/csv-export');
const { mergeHistorySources, getRangeStartAt } = require('../lib/history-chart');
const { enqueueMaintenanceRequest: queueMaintenanceRequest, cancelMaintenanceRequest: cancelQueuedMaintenanceRequest, getMaintenanceStatus: readMaintenanceStatus } = require('../lib/maintenance');
const { resolveTimeZone } = require('../lib/time-zone');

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
      this.onRequest('/maintenance-status', this.getMaintenanceStatus.bind(this));
      this.onRequest('/cancel-maintenance', this.cancelMaintenanceRequest.bind(this));
      this.ready();
    }
    get directory() { return path.join(this.homebridgeStoragePath, 'tapo-energy'); }
    readJson(file) {
      try { return JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')); }
      catch { return null; }
    }
    requestAccumulationReset() {
      queueMaintenanceRequest(this.directory, 'resetAccumulation');
      return { success: true, message: 'Локальный журнал интервалов будет очищен при следующем успешном опросе; накопленный Matter-счётчик сохранится.' };
    }
    requestHistoryClear() {
      queueMaintenanceRequest(this.directory, 'clearHistory');
      return { success: true, message: 'Очистка истории будет применена при следующем успешном опросе устройства.' };
    }
    requestDeleteAllData() {
      queueMaintenanceRequest(this.directory, 'deleteAllData');
      return { success: true, message: 'История и кэш будут удалены при следующем успешном опросе; накопленный Matter-счётчик сохранится.' };
    }
    getMaintenanceStatus() { return readMaintenanceStatus(this.directory); }
    cancelMaintenanceRequest(payload = {}) { return cancelQueuedMaintenanceRequest(this.directory, payload.action); }
    getDashboard() {
      const snapshot = this.readJson('dashboard.json');
      if (snapshot) return { ...snapshot, timeZone: resolveTimeZone(snapshot.timeZone) };
      const saved = this.readJson('energy.json');
      const counters = Object.values(saved?.devices || {});
      return {
        updatedAt: saved?.savedAt || null, timeZone: resolveTimeZone(), devices: [],
        totals: {
          deviceCount: 0, onlineCount: 0,
          totalWh: counters.reduce((sum, item) => sum + (Number.isFinite(item.totalWh)
            ? Math.max(0, item.totalWh - (Number.isFinite(item.accountOffsetWh) ? item.accountOffsetWh : 0)) : 0), 0),
          todayWh: null, monthWh: null, activePowerW: null, powerComplete: false,
        },
        waitingForFirstPoll: true,
      };
    }
    async getHistory(payload = {}) {
      const range = ['day', 'week', 'month', 'sixty', 'quarter', 'halfyear', 'year'].includes(payload.range) ? payload.range : 'day';
      const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
      const now = Date.now();
      const timeZone = resolveTimeZone(this.readJson('dashboard.json')?.timeZone);
      const saved = this.readJson('energy.json');
      const startAt = getRangeStartAt(now, range, timeZone);
      const file = path.join(this.directory, 'energy-history.csv');
      const rows = [];
      const priorByDevice = new Map();
      const baselineByDevice = new Map();
      if (fs.existsSync(file)) {
        const stream = fs.createReadStream(file, { encoding: 'utf8' });
        const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let header = null;
        for await (const line of lines) {
          if (!line) continue;
          if (!header) { header = parseCsvLine(line).map(value => value.trim()); continue; }
          const fields = parseCsvLine(line);
          const row = Object.fromEntries(header.map((key, index) => [key, fields[index] ?? '']));
          const timestamp = Date.parse(row.timestamp);
          const id = String(row.device_id || '');
          if (!Number.isFinite(timestamp) || (deviceId && id !== deviceId)) continue;
          if (saved?.historyBaselineSuppressed !== true &&
              row.lifetime_wh !== '' && row.month_wh !== '' &&
              Number.isFinite(Number(row.lifetime_wh)) && Number.isFinite(Number(row.month_wh))) {
            const previousBaseline = baselineByDevice.get(id);
            if (!previousBaseline || timestamp < Date.parse(previousBaseline.timestamp)) {
              const counter = saved?.devices?.[id];
              baselineByDevice.set(id, {
                deviceId: id, timestamp: row.timestamp,
                totalWh: row.lifetime_wh, monthWh: row.month_wh,
                accountOffsetWh: counter?.accountOffsetWh || 0,
              });
            }
          }
          if (timestamp < startAt) {
            const previous = priorByDevice.get(id);
            if (!previous || Date.parse(previous.timestamp) < timestamp) priorByDevice.set(id, row);
          } else if (timestamp <= now) rows.push(row);
        }
      }
      // CSV provides the pre-interval-ledger archive; matching hourly buckets
      // from energy.json take precedence so overlapping readings are not counted twice.
      const history = mergeHistorySources([...priorByDevice.values(), ...rows], saved?.intervals || [], {
        range, deviceId, now, timeZone, baselines: [...baselineByDevice.values()],
      });
      return { ...history, timeZone };
    }
    async exportHistory(payload = {}) {
      const requestedNow = Number(payload.now);
      return buildCsvExport({
        directory: this.directory, range: payload.range,
        deviceId: typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null,
        offset: payload.offset, limit: payload.limit,
        now: Number.isFinite(requestedNow) && requestedNow > 0 ? requestedNow : Date.now(),
      });
    }
  }
  new TapoEnergyUiServer();
})().catch(error => {
  process.stderr.write('Tapo Energy UI server failed: ' + error.message + '\n');
  process.exitCode = 1;
});
