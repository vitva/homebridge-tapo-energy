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
    assert.equal(counter.update({ todayWh: 30, monthWh: 130 }, new Date(2026, 1, 2)), 9630);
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

test('migrates a legacy CSV with a truncated final row and restores it from JSON', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-legacy-truncated-'));
  const csvPath = path.join(directory, 'energy-history.csv');
  const header = 'timestamp,device_id,power_w,today_wh,month_wh,lifetime_wh';
  const complete = '"2026-12-24T10:00:00.000Z","plug-a","12","40","400","1400"';
  const partial = '"2026-12-24T10:01:00.000Z","plug-a","13","41","401","14';
  const restoredRow = {
    at: '2026-12-24T10:01:00.000Z', id: 'plug-a', watts: 13, voltage: null,
    todayWh: 41, monthWh: 401, totalWh: 1401, current: null,
  };
  try {
    const original = [header, complete, partial].join('\n');
    fs.writeFileSync(csvPath, original);
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({ devices: {}, rows: [restoredRow], intervals: [] }));
    const store = new EnergyStore(directory);
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    assert.equal(fs.readFileSync(`${csvPath}.bak`, 'utf8'), original);
    assert.equal(store.csvReady, true);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a');
    assert.deepEqual(store.parseCsvLine(lines[1]), [
      '2026-12-24T10:00:00.000Z', 'plug-a', '12', '', '40', '400', '1400', '',
    ]);
    assert.deepEqual(store.parseCsvLine(lines[2]), [
      restoredRow.at, 'plug-a', '13', '', '41', '401', '1401', '',
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('truncates an incomplete final CSV append and restores the sample from JSON', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-csv-truncated-tail-'));
  const csvPath = path.join(directory, 'energy-history.csv');
  const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
  const complete = '"2026-12-28T10:00:00.000Z","plug-a","12","230","50","500","1500","0.1"';
  const partial = '"2026-12-28T10:01:00.000Z","plug-a","13","230","51","501","150';
  const restoredRow = {
    at: '2026-12-28T10:01:00.000Z', id: 'plug-a', watts: 13, voltage: 230,
    todayWh: 51, monthWh: 501, totalWh: 1501, current: 0.1,
  };
  try {
    fs.writeFileSync(csvPath, [header, complete, partial].join('\n'));
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({ devices: {}, rows: [restoredRow], intervals: [] }));
    const store = new EnergyStore(directory);
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    assert.equal(store.csvReady, true);
    assert.equal(lines.length, 3);
    assert.match(lines[1], /2026-12-28T10:00:00.000Z/);
    assert.deepEqual(store.parseCsvLine(lines[2]), [
      restoredRow.at, 'plug-a', '13', '230', '51', '501', '1501', '0.1',
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('refreshes daily and monthly baselines from a newer CSV row when cumulative energy is unchanged', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-csv-equal-total-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      devices: {
        'plug-a': {
          totalWh: 1500, started: true, baselineIncluded: true,
          lastIntervalAt: '2026-12-28T09:00:00.000Z',
          lastToday: 10, todayHighWatermark: 10, lastTodayKey: '2026-12-28',
          lastMonth: 500, monthHighWatermark: 500, lastMonthKey: '2026-12',
        },
      },
      rows: [], intervals: [],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-28T10:00:00.000Z","plug-a","0","230","25","600","1500","0"',
      '',
    ].join('\n'));
    const restored = new EnergyStore(directory);
    const counter = restored.counters.get('plug-a');
    assert.equal(counter.totalWh, 1500);
    assert.equal(counter.lastToday, 25);
    assert.equal(counter.todayHighWatermark, 25);
    assert.equal(counter.lastMonth, 600);
    assert.equal(counter.monthHighWatermark, 600);
    assert.equal(counter.lastIntervalAt, '2026-12-28T10:00:00.000Z');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('recovers JSON samples missing in the middle of an existing CSV archive', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-csv-gap-recovery-'));
  const csvPath = path.join(directory, 'energy-history.csv');
  const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
  const csvRow = '"2026-12-28T10:00:00.000Z","plug-a","12","230","50","500","1500","0.1"';
  const missingRow = { at: '2026-12-28T09:00:00.000Z', id: 'plug-a', watts: 10, voltage: 230, todayWh: 40, monthWh: 490, totalWh: 1490, current: 0.08 };
  try {
    fs.writeFileSync(csvPath, [header, csvRow].join('\n') + '\n');
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({ devices: {}, rows: [missingRow], intervals: [] }));
    new EnergyStore(directory);
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3, 'older missing JSON sample is restored even though CSV has a newer timestamp');
    assert.match(lines[1], /2026-12-28T10:00:00.000Z/);
    assert.match(lines[2], /2026-12-28T09:00:00.000Z/);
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
    // A restored 400-day ledger must update an existing device-hour in O(1),
    // rather than creating a duplicate bucket or scanning the whole archive.
    restored.recordInterval('plug-a', '2026-12-28T10:01:00.000Z', '2026-12-28T10:02:00.000Z', 1, 3);
    assert.equal(restored.intervals.length, 2);
    assert.equal(restored.intervals[0].wh, 3);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('interval recovery writes missing hourly cumulative checkpoints back to CSV', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-interval-csv-recovery-'));
  const csvPath = path.join(directory, 'energy-history.csv');
  try {
    const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
    fs.writeFileSync(csvPath, [
      header,
      '"2026-12-28T08:00:00.000Z","plug-a","10","230","10","100","1000","0.1"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      devices: {},
      rows: [],
      intervals: [
        { deviceId: 'plug-a', start: '2026-12-28T09:00:00.000Z', end: '2026-12-28T09:59:00.000Z', wh: 20, cumulativeWh: 1020 },
        { deviceId: 'plug-a', start: '2026-12-28T10:00:00.000Z', end: '2026-12-28T10:59:00.000Z', wh: 15, cumulativeWh: 1035 },
      ],
    }));
    new EnergyStore(directory);
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 4);
    assert.match(lines[2], /2026-12-28T09:59:00.000Z.*plug-a/);
    assert.match(lines[3], /2026-12-28T10:59:00.000Z.*plug-a/);
    const restored = new EnergyStore(directory);
    assert.equal(restored.csvReady, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('interval ledger retains at least the full annual chart window', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-interval-retention-'));
  try {
    const store = new EnergyStore(directory);
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    store.recordInterval('plug-a', now - 401 * 86400000, now - 401 * 86400000 + 1000, 1, 100);
    store.recordInterval('plug-a', now - 399 * 86400000, now - 399 * 86400000 + 1000, 1, 101);
    store.recordInterval('plug-a', now, now + 1000, 1, 102);
    assert.equal(store.intervals.length, 2);
    assert.ok(store.intervals.every(item => Date.parse(item.end) >= now - 400 * 86400000));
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


test('reset accumulation preserves the monotonic cumulative counter', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-reset-monotonic-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-a');
    counter.update({ todayWh: 50, monthWh: 500 }, new Date(2026, 11, 28));
    const before = counter.totalWh;
    store.resetAccumulation();
    assert.equal(counter.totalWh, before);
    counter.update({ todayWh: 60, monthWh: 510 }, new Date(2026, 11, 28));
    assert.equal(counter.totalWh, before + 10);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('delete all history preserves cumulative counters and account identity state', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-delete-preserve-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-a');
    counter.update({ todayWh: 50, monthWh: 500 }, new Date(2026, 11, 28));
    store.accountInitialized = true;
    store.record('plug-a', { watts: 10, todayWh: 50, monthWh: 500 }, counter.totalWh);
    store.save(true);
    store.clearAllData();
    const restored = new EnergyStore(directory);
    assert.equal(restored.counters.get('plug-a').totalWh, 500);
    assert.equal(restored.accountInitialized, true);
    assert.equal(restored.rows.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV recovery restores cumulative counters after energy.json corruption', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-corrupt-json-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), '{broken');
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-28T10:00:00.000Z","plug-a","12","230","50","500","1500","0.1"',
    ].join('\n') + '\n');
    const restored = new EnergyStore(directory);
    assert.equal(restored.counters.get('plug-a').totalWh, 1500);
    assert.equal(restored.counters.get('plug-a').lastMonth, 500);
    assert.equal(restored.accountInitialized, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV recovery restores missing devices at the same latest timestamp', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-csv-same-time-'));
  try {
    const at = '2026-12-28T10:00:00.000Z';
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"' + at + '","plug-a","12","230","50","500","1500","0.1"',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      devices: {},
      rows: [
        { at, id: 'plug-a', watts: 12, voltage: 230, todayWh: 50, monthWh: 500, totalWh: 1500, current: 0.1 },
        { at, id: 'plug-b', watts: 8, voltage: 229, todayWh: 40, monthWh: 400, totalWh: 900, current: 0.08 },
      ],
      intervals: [],
    }));
    new EnergyStore(directory);
    const lines = fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[2], /plug-b/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('CSV counter recovery preserves unavailable daily and monthly readings as null', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-recover-null-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-28T10:00:00.000Z","plug-a","12","230","","","1500","0.1"',
    ].join('\n') + '\n');
    const restored = new EnergyStore(directory);
    const counter = restored.counters.get('plug-a');
    assert.equal(counter.totalWh, 1500);
    assert.equal(counter.lastToday, null);
    assert.equal(counter.lastMonth, null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('persists late-device account baseline offsets and migrates beta38 account state', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-account-offset-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      savedAt: '2026-12-28T10:00:00.000Z',
      devices: {
        'plug-a': {
          totalWh: 5000, accountOffsetWh: 5000, started: true, baselineIncluded: true,
          lastMonth: 5000, lastMonthKey: '2026-12', monthHighWatermark: 5000,
        },
      },
      rows: [], intervals: [],
    }));
    const store = new EnergyStore(directory);
    assert.equal(store.accountInitialized, true, 'existing beta38 counters migrate to an initialized account');
    const counter = store.counters.get('plug-a');
    assert.equal(counter.accountOffsetWh, 5000);
    assert.equal(counter.update({ todayWh: 110, monthWh: 5010 }, new Date(2026, 11, 28)), 5010);
    const aggregateWh = Math.max(0, counter.totalWh - counter.accountOffsetWh);
    assert.equal(aggregateWh, 10);
    store.save(true);
    const restored = new EnergyStore(directory);
    assert.equal(restored.counters.get('plug-a').accountOffsetWh, 5000);
    assert.equal(restored.accountInitialized, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('reconciles newer and missing per-device counters from CSV when JSON is only partially stale', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-partial-json-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      savedAt: '2026-12-28T09:00:00.000Z',
      devices: {
        'plug-a': { totalWh: 100, started: true, baselineIncluded: true, lastMonth: 100, lastMonthKey: '2026-12', monthHighWatermark: 100 },
      },
      rows: [], intervals: [],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-28T10:00:00.000Z","plug-a","12","230","20","120","120","0.1"',
      '"2026-12-28T10:00:00.000Z","plug-b","8","229","30","230","230","0.08"',
    ].join('\n') + '\n');
    const restored = new EnergyStore(directory);
    assert.equal(restored.counters.get('plug-a').totalWh, 120);
    assert.equal(restored.counters.get('plug-b').totalWh, 230);
    assert.equal(restored.accountInitialized, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('CSV recovery keeps late-device offsets when energy.json is corrupted', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-recover-offset-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), 'broken');
    fs.writeFileSync(path.join(directory, 'energy-account-state.json'), JSON.stringify({
      accountInitialized: true,
      offsets: { 'plug-late': 5000 },
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-28T10:00:00.000Z","plug-late","12","230","20","5010","5010","0.1"',
    ].join('\n') + '\n');
    const restored = new EnergyStore(directory);
    const counter = restored.counters.get('plug-late');
    assert.equal(counter.totalWh, 5010);
    assert.equal(counter.accountOffsetWh, 5000);
    assert.equal(counter.totalWh - counter.accountOffsetWh, 10);
    assert.equal(restored.accountInitialized, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('history clearing suppresses legacy initial-baseline reconstruction after reset', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-history-baseline-reset-'));
  try {
    const store = new EnergyStore(directory);
    store.clearHistory();
    const saved = JSON.parse(fs.readFileSync(path.join(directory, 'energy.json'), 'utf8'));
    assert.equal(saved.historyBaselineSuppressed, true);
    const restored = new EnergyStore(directory);
    assert.equal(restored.historyBaselineSuppressed, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('daily fallback survives restart and reconciles a returning monthly counter without double-counting', () => {
  const first = new EnergyCounter();
  first.update({ todayWh: 300, monthWh: 5300 }, new Date(2026, 0, 10));
  assert.equal(first.update({ todayWh: 350, monthWh: null }, new Date(2026, 0, 10)), 5350);

  const restored = new EnergyCounter(JSON.parse(JSON.stringify(first.toJSON())));
  assert.equal(restored.dailyFallbackActive, true);
  assert.equal(restored.update({ todayWh: 20, monthWh: null }, new Date(2026, 0, 11)), 5370);
  assert.equal(restored.update({ todayWh: 30, monthWh: null }, new Date(2026, 0, 11)), 5380);
  assert.equal(restored.update({ todayWh: 35, monthWh: 5385 }, new Date(2026, 0, 11)), 5385);
  assert.equal(restored.update({ todayWh: 36, monthWh: 5386 }, new Date(2026, 0, 11)), 5386);
});

test('daily fallback reconciles correctly when the month rolls over before monthly data returns', () => {
  const counter = new EnergyCounter();
  counter.update({ todayWh: 500, monthWh: 9500 }, new Date(2026, 0, 31));
  assert.equal(counter.update({ todayWh: 510, monthWh: null }, new Date(2026, 0, 31)), 9510);
  assert.equal(counter.update({ todayWh: 30, monthWh: null }, new Date(2026, 1, 1)), 9540);
  // Each new day contributes its full daily counter: 30 Wh on Feb 1,
  // then 40 Wh on Feb 2. The returning monthly counter must reflect 70 Wh.
  assert.equal(counter.update({ todayWh: 40, monthWh: null }, new Date(2026, 1, 2)), 9580);
  assert.equal(counter.update({ todayWh: 45, monthWh: 70 }, new Date(2026, 1, 2)), 9580);
  assert.equal(counter.update({ todayWh: 46, monthWh: 71 }, new Date(2026, 1, 2)), 9581);
});

test('cumulative-only readings are included in fallback reconciliation after restart', () => {
  const first = new EnergyCounter();
  first.update({ todayWh: 300, monthWh: 5300, cumulativeWh: 10000 }, new Date(2026, 0, 10));
  assert.equal(first.update({ todayWh: null, monthWh: null, cumulativeWh: 10050 }, new Date(2026, 0, 10)), 5350);

  const restored = new EnergyCounter(JSON.parse(JSON.stringify(first.toJSON())));
  assert.equal(restored.update({ todayWh: null, monthWh: null, cumulativeWh: 10070 }, new Date(2026, 0, 11)), 5370);
  assert.equal(restored.update({ todayWh: 20, monthWh: 5380, cumulativeWh: 10080 }, new Date(2026, 0, 11)), 5380);
  assert.equal(restored.update({ todayWh: 21, monthWh: 5381, cumulativeWh: 10081 }, new Date(2026, 0, 11)), 5381);
});

test('cumulative-only fallback resets its reconciliation window at a month boundary', () => {
  const counter = new EnergyCounter();
  counter.update({ todayWh: 500, monthWh: 9500, cumulativeWh: 100000 }, new Date(2026, 0, 31));
  assert.equal(counter.update({ todayWh: null, monthWh: null, cumulativeWh: 100010 }, new Date(2026, 0, 31)), 9510);
  assert.equal(counter.update({ todayWh: null, monthWh: null, cumulativeWh: 100040 }, new Date(2026, 1, 1)), 9540);
  assert.equal(counter.update({ todayWh: null, monthWh: null, cumulativeWh: 100050 }, new Date(2026, 1, 2)), 9550);
  assert.equal(counter.update({ todayWh: 45, monthWh: 45, cumulativeWh: 100055 }, new Date(2026, 1, 2)), 9555);
});
