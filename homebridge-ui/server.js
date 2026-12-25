'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readHistory } = require('../lib/history');
const { exportHistory: buildCsvExport } = require('../lib/csv-export');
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
      return readHistory(this.directory, {
        range: payload.range,
        deviceId: typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null,
      });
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
