'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { exportHistory: buildCsvExport } = require('../lib/csv-export');
const { buildHistory } = require('../lib/history-chart');
const { enqueueMaintenanceRequest: queueMaintenanceRequest, cancelMaintenanceRequest: cancelQueuedMaintenanceRequest, getMaintenanceStatus: readMaintenanceStatus } = require('../lib/maintenance');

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
      this.onRequest('/maintenance-status', this.getMaintenanceStatus.bind(this));
      this.onRequest('/cancel-maintenance', this.cancelMaintenanceRequest.bind(this));
      this.ready();
    }

    get directory() {
      return path.join(this.homebridgeStoragePath, 'tapo-energy');
    }

    readJson(file) {
      try { return JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')); }
      catch { return null; }
    }


    requestAccumulationReset() {
      queueMaintenanceRequest(this.directory, 'resetAccumulation');
      return { success: true, message: 'Сброс накоплений будет применён при следующем успешном опросе устройства.' };
    }

    requestHistoryClear() {
      queueMaintenanceRequest(this.directory, 'clearHistory');
      return { success: true, message: 'Очистка истории будет применена при следующем успешном опросе устройства.' };
    }

    requestDeleteAllData() {
      queueMaintenanceRequest(this.directory, 'deleteAllData');
      return { success: true, message: 'Удаление сохранённых данных будет применено при следующем успешном опросе устройства.' };
    }

    getMaintenanceStatus() {
      return readMaintenanceStatus(this.directory);
    }

    cancelMaintenanceRequest(payload = {}) {
      return cancelQueuedMaintenanceRequest(this.directory, payload.action);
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
      const range = ['day', 'week', 'month'].includes(payload.range) ? payload.range : 'day';
      const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
      const file = path.join(this.directory, 'energy-history.csv');
      const rows = [];

      if (fs.existsSync(file)) {
        const stream = fs.createReadStream(file, { encoding: 'utf8' });
        const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let header = null;
        for await (const line of lines) {
          if (!line) continue;
          if (!header) {
            header = parseCsvLine(line).map(value => value.trim());
            continue;
          }
          const fields = parseCsvLine(line);
          const row = Object.fromEntries(header.map((key, index) => [key, fields[index] ?? '']));
          rows.push(row);
        }
      }

      return buildHistory(rows, { range, deviceId, now: Date.now() });
    }

    async exportHistory(payload = {}) {
      return buildCsvExport({
        directory: this.directory,
        range: payload.range,
        deviceId: typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null,
      });
    }
  }

  new TapoEnergyUiServer();
})().catch(error => {
  process.stderr.write('Tapo Energy UI server failed: ' + error.message + '\n');
  process.exitCode = 1;
});
