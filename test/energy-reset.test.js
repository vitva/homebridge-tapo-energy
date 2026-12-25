'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyStore } = require('../lib/energy');

test('reset clears accumulated total and history while preserving Tapo baselines', () => {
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
    assert.equal(store.rows.length, 0);

    const csv = fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8');
    assert.equal(csv, 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n');

    // The same Tapo values do not get counted again after reset.
    assert.equal(reset.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25, 1)), 0);
    // Only consumption after the reset is accumulated.
    assert.equal(reset.update({ todayWh: 30, monthWh: 355 }, new Date(2026, 11, 25, 2)), 5);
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

test('reset request is consumed once by the normal store counter path', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-reset-request-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.save(true);
    fs.writeFileSync(path.join(directory, 'reset-accumulation.request'), JSON.stringify({ requestedAt: new Date().toISOString() }));

    const same = store.counter('plug-1');
    assert.equal(same.totalWh, 0);
    assert.equal(fs.existsSync(path.join(directory, 'reset-accumulation.request')), false);
    assert.equal(same.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25, 1)), 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
