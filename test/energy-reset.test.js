'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyStore } = require('../lib/energy');

test('reset clears accumulated total but preserves history and Tapo baselines', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-reset-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    assert.equal(counter.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25)), 350);
    store.record('plug-1', { watts: 800, voltage: 230, current: 3.4, todayWh: 25, monthWh: 350 }, 350);
    store.save(true);

    store.resetAccumulation();

    const reset = store.counters.get('plug-1');
    assert.equal(reset.totalWh, 0);
    assert.equal(reset.started, true);
    assert.equal(reset.lastToday, 25);
    assert.equal(reset.lastMonth, 350);
    assert.equal(reset.todayHighWatermark, 25);
    assert.equal(reset.monthHighWatermark, 350);
    assert.equal(store.rows.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8').trimEnd().split('\\n').length, 2);

    assert.equal(reset.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25, 1)), 0);
    assert.equal(reset.update({ todayWh: 30, monthWh: 355 }, new Date(2026, 11, 25, 2)), 5);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history can be cleared without changing accumulated counters', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-history-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25));
    store.record('plug-1', { watts: 800, todayWh: 25, monthWh: 350 }, 350);
    store.save(true);

    store.clearHistory();

    assert.equal(counter.totalWh, 350);
    assert.equal(store.rows.length, 0);
    assert.equal(fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8'),
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('reset rebases an active daily fallback without restoring pre-reset energy', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-reset-fallback-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    assert.equal(counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 10, 30)), 100);
    assert.equal(counter.update({ todayWh: 15, monthWh: null }, new Date(2026, 10, 30, 1)), 105);

    store.resetAccumulation();
    assert.equal(counter.totalWh, 0);
    assert.equal(counter.dailyFallbackBaseWh, 105);
    assert.equal(counter.dailyFallbackMonthWh, 0);

    assert.equal(counter.update({ todayWh: 20, monthWh: null }, new Date(2026, 10, 30, 2)), 5);
    assert.equal(counter.update({ todayWh: 25, monthWh: 120 }, new Date(2026, 10, 30, 3)), 15);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('maintenance requests are consumed once through the normal counter path', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-maintenance-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.record('plug-1', { watts: 100, todayWh: 10, monthWh: 100 }, 100);
    store.save(true);
    fs.writeFileSync(path.join(directory, 'clear-history.request'), '{}');

    const same = store.counter('plug-1');
    assert.equal(same.totalWh, 100);
    assert.equal(store.rows.length, 0);
    assert.equal(fs.existsSync(path.join(directory, 'clear-history.request')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('delete-all-data request clears saved state before the next sample is stored', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-delete-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.save(true);
    fs.writeFileSync(path.join(directory, 'dashboard.json'), '{}');
    fs.writeFileSync(path.join(directory, 'devices.json'), '[]');
    fs.writeFileSync(path.join(directory, 'delete-all-data.request'), '{}');

    const fresh = store.counter('plug-2');
    assert.equal(fresh.totalWh, 0);
    assert.equal(store.counters.has('plug-1'), false);
    assert.equal(fs.existsSync(path.join(directory, 'energy.json')), false);
    assert.equal(fs.existsSync(path.join(directory, 'energy-history.csv')), false);
    assert.equal(fs.existsSync(path.join(directory, 'dashboard.json')), false);
    assert.equal(fs.existsSync(path.join(directory, 'devices.json')), false);
    assert.equal(fs.existsSync(path.join(directory, 'delete-all-data.request')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
