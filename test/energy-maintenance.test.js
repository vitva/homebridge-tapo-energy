'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyStore } = require('../lib/energy');

test('accumulation reset preserves history and Tapo baselines', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-reset-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    assert.equal(counter.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25)), 350);
    store.record('plug-1', { watts: 800, voltage: 230, current: 3.4, todayWh: 25, monthWh: 350 }, 350);
    store.recordInterval('plug-1', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:30.000Z', 2, 2);
    store.save(true);
    store.resetAccumulation();
    assert.equal(store.intervals.length, 0);
    const reset = store.counters.get('plug-1');
    assert.equal(reset.totalWh, 350, 'Matter cumulative energy must remain monotonic');
    assert.equal(reset.started, true);
    assert.equal(reset.lastToday, 25);
    assert.equal(reset.lastMonth, 350);
    assert.equal(store.rows.length, 1);
    assert.equal(reset.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25, 1)), 350);
    assert.equal(reset.update({ todayWh: 30, monthWh: 355 }, new Date(2026, 11, 25, 2)), 355);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history clearing does not change accumulated counters', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-clear-history-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 25, monthWh: 350 }, new Date(2026, 11, 25));
    store.record('plug-1', { watts: 800, todayWh: 25, monthWh: 350 }, 0);
    store.recordInterval('plug-1', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:30.000Z', 2, 2);
    store.save(true);
    store.clearHistory();
    assert.equal(store.intervals.length, 0);
    assert.equal(counter.totalWh, 350);
    assert.equal(store.rows.length, 0);
    assert.equal(fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8'),
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('maintenance request files are consumed once during next device counter access', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-maintenance-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.record('plug-1', { watts: 100, todayWh: 10, monthWh: 100 }, 100);
    store.save(true);
    fs.writeFileSync(path.join(directory, 'clear-history.request'), JSON.stringify({ requestedAt: new Date().toISOString() }));
    store.counter('plug-1');
    assert.equal(store.rows.length, 0);
    assert.equal(fs.existsSync(path.join(directory, 'clear-history.request')), false);
    assert.equal(store.counters.get('plug-1').totalWh, 100);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('stale maintenance request is discarded without resetting accumulated energy', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-stale-request-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.save(true);
    fs.writeFileSync(path.join(directory, 'reset-accumulation.request'), JSON.stringify({
      requestedAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
    }));
    store.counter('plug-1');
    assert.equal(store.counters.get('plug-1').totalWh, 100);
    assert.equal(fs.existsSync(path.join(directory, 'reset-accumulation.request')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
