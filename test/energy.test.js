'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyCounter, EnergyStore } = require('../lib/energy');
test('first Tapo reading seeds the account meter with month-to-date energy, like Evergy', () => {
  const c = new EnergyCounter();
  assert.equal(c.update({ todayWh: 300, monthWh: 5300 }), 5300);
});
test('adds daily growth using monthly delta', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 300, monthWh: 5300 });
  assert.equal(c.update({ todayWh: 350, monthWh: 5350 }), 5350);
});
test('recovers multiple missed days from monthly delta', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 300, monthWh: 5300 });
  assert.equal(c.update({ todayWh: 90, monthWh: 5790 }), 5790);
});
test('handles a missed month rollover using the new month-to-date total', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 500, monthWh: 9500 }, new Date(2026, 0, 31));
  assert.equal(c.update({ todayWh: 40, monthWh: 240 }, new Date(2026, 1, 3)), 9740);
});

test('does not double-count a downward correction within the same month', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 300, monthWh: 9500 }, new Date(2026, 0, 20));
  assert.equal(c.update({ todayWh: 250, monthWh: 9000 }, new Date(2026, 0, 21)), 9500);
  assert.equal(c.update({ todayWh: 270, monthWh: 9050 }, new Date(2026, 0, 22)), 9500);
  assert.equal(c.update({ todayWh: 280, monthWh: 9550 }, new Date(2026, 0, 23)), 9550);
});
test('falls back to daily counter when monthly data is absent', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 10, monthWh: null }, new Date(2026, 0, 1));
  assert.equal(c.update({ todayWh: 25, monthWh: null }, new Date(2026, 0, 1)), 25);
  assert.equal(c.update({ todayWh: 5, monthWh: null }, new Date(2026, 0, 2)), 30);
});
test('tracks monthly-only energy when daily field is absent', () => {
  const c = new EnergyCounter();
  assert.equal(c.update({ todayWh: null, monthWh: 1200 }), 1200);
  assert.equal(c.update({ todayWh: null, monthWh: 1250 }), 1250);
});

test('preserves fractional Wh from Tapo mWh counters', () => {
  const c = new EnergyCounter();
  assert.equal(c.update({ todayWh: 10.125, monthWh: 100.456 }), 100.456);
  assert.ok(Math.abs(c.update({ todayWh: 10.5, monthWh: 100.789 }) - 100.789) < 1e-9);
});

test('does not double-count daily usage while the monthly field is temporarily missing', () => {
  const c = new EnergyCounter();
  c.update({ todayWh: 300, monthWh: 5300 }, new Date(2026, 0, 10));
  assert.equal(c.update({ todayWh: 350, monthWh: null }, new Date(2026, 0, 10)), 5350);
  assert.equal(c.update({ todayWh: 360, monthWh: 5360 }, new Date(2026, 0, 10)), 5360);
});

test('persists the month boundary and high-watermark across a restart', () => {
  const first = new EnergyCounter();
  first.update({ todayWh: 500, monthWh: 9500 }, new Date(2026, 0, 31));
  const restored = new EnergyCounter(JSON.parse(JSON.stringify(first)));
  assert.equal(restored.update({ todayWh: 30, monthWh: 130 }, new Date(2026, 1, 2)), 9630);
});

test('persists per-device counter state through the EnergyStore file', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-store-'));
  try {
    const first = new EnergyStore(directory);
    first.counter('plug-a').update({ todayWh: 500, monthWh: 9500 }, new Date(2026, 0, 31));
    first.save(true);
    const restored = new EnergyStore(directory);
    const counter = restored.counter('plug-a');
    assert.equal(counter.totalWh, 9500);
    assert.equal(counter.lastMonthKey, '2026-01');
    assert.equal(counter.monthHighWatermark, 9500);
    assert.equal(counter.update({ todayWh: 30, monthWh: 130 }, new Date(2026, 1, 2)), 9740);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('migrates the six-column archive header, preserves rows, and restores the missing JSON tail once without duplicate rows', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-csv-migration-'));
  const csvPath = path.join(directory, 'energy-history.csv');
  const jsonPath = path.join(directory, 'energy.json');
  const oldCsv = [
    'timestamp,device_id,power_w,today_wh,month_wh,lifetime_wh',
    '"2026-12-24T10:00:00.000Z","plug-a","12.5","225.069","36.599","1530.584","1567.599"',
    '"2026-12-24T10:01:00.000Z","plug-b","0","762","29201","29201"',
  ].join('\n') + '\n';
  const jsonRows = [
    { at: '2026-12-24T10:01:00.000Z', id: 'plug-b', watts: 0, voltage: null, current: null, todayWh: 762, monthWh: 29201, totalWh: 29201 },
    { at: '2026-12-25T13:08:44.893Z', id: 'plug-c', watts: 0, voltage: 224.612, current: 0, todayWh: 0, monthWh: 2134.779, totalWh: 2135 },
  ];
  try {
    fs.writeFileSync(csvPath, oldCsv);
    fs.writeFileSync(jsonPath, JSON.stringify({ devices: {}, rows: jsonRows }));
    const store = new EnergyStore(directory);
    const migrated = fs.readFileSync(csvPath, 'utf8').trimEnd().split('\n');
    assert.equal(fs.readFileSync(`${csvPath}.bak`, 'utf8'), oldCsv);
    assert.equal(migrated[0], 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a');
    assert.equal(migrated.length, 4);
    assert.equal(store.csvReady, true);
    assert.equal(store.parseCsvLine(migrated[1]).length, 8);
    assert.deepEqual(store.parseCsvLine(migrated[1]), [
      '2026-12-24T10:00:00.000Z', 'plug-a', '12.5', '225.069', '36.599', '1530.584', '1567.599', '',
    ]);
    assert.deepEqual(store.parseCsvLine(migrated[2]), [
      '2026-12-24T10:01:00.000Z', 'plug-b', '0', '', '762', '29201', '29201', '',
    ]);
    assert.deepEqual(store.parseCsvLine(migrated[3]), [
      '2026-12-25T13:08:44.893Z', 'plug-c', '0', '224.612', '0', '2134.779', '2135', '0',
    ]);

    const restarted = new EnergyStore(directory);
    const afterRestart = fs.readFileSync(csvPath, 'utf8').trimEnd().split('\n');
    assert.equal(afterRestart.length, 4, 'recovery must not append duplicate rows after restart');
    assert.equal(restarted.csvReady, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('creates a persistent hourly interval ledger and restores it after restart', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-intervals-'));
  try {
    const store = new EnergyStore(directory);
    store.recordInterval('plug-a', '2026-12-28T10:00:00.000Z', '2026-12-28T10:00:30.000Z', 1.25, 1.25);
    store.recordInterval('plug-a', '2026-12-28T10:00:30.000Z', '2026-12-28T10:01:00.000Z', 0.75, 2);
    store.recordInterval('plug-a', '2026-12-28T11:00:00.000Z', '2026-12-28T11:00:30.000Z', 0.5, 2.5);
    store.save(true);
    const restored = new EnergyStore(directory);
    assert.equal(restored.intervals.length, 2);
    assert.equal(restored.intervals[0].wh, 2);
    assert.equal(restored.intervals[0].cumulativeWh, 2);
    assert.equal(restored.intervals[1].wh, 0.5);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('first Tapo reading establishes a baseline and later monthly deltas become new consumption', () => {
  const c = new EnergyCounter();
  assert.equal(c.update({ todayWh: 120, monthWh: 61200 }, new Date(2026, 11, 28)), 61200);
  assert.equal(c.lastDeltaWh, 0);
  assert.equal(c.update({ todayWh: 121.5, monthWh: 61201.5 }, new Date(2026, 11, 28)), 61201.5);
  assert.equal(c.lastDeltaWh, 1.5);
});

test('migrates a beta.37 zero-only counter to the current month-to-date baseline exactly once', () => {
  const legacy = new EnergyCounter({ started: true, totalWh: 0, lastMonth: 61200, lastMonthKey: '2026-12', monthHighWatermark: 61200 });
  assert.equal(legacy.update({ todayWh: 121, monthWh: 61210 }, new Date(2026, 11, 28)), 61210);
  assert.equal(legacy.lastDeltaWh, 0, 'historical baseline must not be recorded as new interval consumption');
  assert.equal(legacy.update({ todayWh: 122, monthWh: 61211 }, new Date(2026, 11, 28)), 61211);
  assert.equal(legacy.lastDeltaWh, 1);
});

test('preserves a previously accumulated counter across upgrade and continues from its saved high-watermark', () => {
  const saved = {
    totalWh: 1234.5,
    lastToday: 40,
    lastTodayKey: '2026-12-28',
    todayHighWatermark: 40,
    lastMonth: 500,
    lastMonthKey: '2026-12',
    monthHighWatermark: 500,
    started: true,
  };
  const counter = new EnergyCounter(saved);
  assert.equal(counter.totalWh, 1234.5);
  assert.equal(counter.update({ todayWh: 41, monthWh: 501 }, new Date(2026, 11, 28)), 1235.5);
});
