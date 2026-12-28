'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyCounter, EnergyStore } = require('../lib/energy');

function withDirectory(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-store-'));
  try { run(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('monthly Tapo readings accumulate monotonically and roll into the next month', () => {
  const counter = new EnergyCounter();
  assert.equal(counter.update({ todayWh: 20, monthWh: 500 }, new Date(2026, 10, 30)), 500);
  assert.equal(counter.update({ todayWh: 25, monthWh: 550 }, new Date(2026, 10, 30, 1)), 550);
  // A downward correction must not reduce or double-count the lifetime value.
  assert.equal(counter.update({ todayWh: 1, monthWh: 400 }, new Date(2026, 10, 30, 2)), 550);
  assert.equal(counter.update({ todayWh: 5, monthWh: 5 }, new Date(2026, 11, 1)), 555);
  assert.equal(counter.update({ todayWh: 15, monthWh: 15 }, new Date(2026, 11, 1, 1)), 565);
});

test('daily-only devices accumulate across day boundaries without double counting', () => {
  const counter = new EnergyCounter();
  assert.equal(counter.update({ todayWh: 10 }, new Date(2026, 10, 30)), 10);
  assert.equal(counter.update({ todayWh: 15 }, new Date(2026, 10, 30, 1)), 15);
  assert.equal(counter.update({ todayWh: 3 }, new Date(2026, 11, 1)), 18);
  assert.equal(counter.update({ todayWh: 8 }, new Date(2026, 11, 1, 1)), 23);
});

test('persists counters and complete per-device readings including current in JSON and CSV', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    const total = counter.update({ todayWh: 12, monthWh: 120 }, new Date(2026, 11, 24));
    store.record('plug-1', { watts: 850, voltage: 228.5, current: 3.72, todayWh: 12, monthWh: 120 }, total);
    store.save(true);

    const csv = fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8');
    assert.match(csv.split('\n')[0], /current_a$/);
    assert.match(csv, /"850","228.5","12","120","120","3.72"/);

    const json = JSON.parse(fs.readFileSync(path.join(directory, 'energy.json'), 'utf8'));
    assert.equal(json.devices['plug-1'].totalWh, 120);
    assert.equal(json.rows[0].current, 3.72);

    const restored = new EnergyStore(directory);
    assert.equal(restored.counter('plug-1').totalWh, 120);
    assert.equal(restored.counter('plug-1').lastIntervalAt, restored.rows[0].at);
    assert.equal(restored.rows[0].current, 3.72);
  });
});

test('upgrades existing seven-column CSV history without discarding old rows', () => {
  withDirectory(directory => {
    const file = path.join(directory, 'energy-history.csv');
    fs.writeFileSync(file,
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh\n' +
      '"2026-12-24T10:00:00.000Z","plug-1","100","230","1","10","10"\n');
    const store = new EnergyStore(directory);
    store.record('plug-1', { watts: 110, voltage: 229, current: 0.48, todayWh: 2, monthWh: 11 }, 11);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines[0], 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a');
    assert.equal(lines[1].split(',').length, 8);
    assert.equal(lines[1].endsWith(',""'), true);
    assert.equal(lines[2].split(',').length, 8);
    assert.match(lines[2], /"0.48"$/);
  });
});


test('bridges temporary monthly-counter gaps with daily deltas and reconciles the returning monthly total', () => {
  const counter = new EnergyCounter();
  assert.equal(counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 10, 30)), 100);
  assert.equal(counter.update({ todayWh: 15, monthWh: null }, new Date(2026, 10, 30, 1)), 105);
  assert.equal(counter.update({ todayWh: 4, monthWh: null }, new Date(2026, 11, 1)), 109);
  assert.equal(counter.update({ todayWh: 9, monthWh: null }, new Date(2026, 11, 1, 1)), 114);
  assert.equal(counter.update({ todayWh: 12, monthWh: 12 }, new Date(2026, 11, 1, 2)), 117);
  assert.equal(counter.update({ todayWh: 14, monthWh: 14 }, new Date(2026, 11, 1, 3)), 119);
});

test('persists monthly-gap reconciliation state across a restart', () => {
  const first = new EnergyCounter();
  first.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 10, 30));
  first.update({ todayWh: 15, monthWh: null }, new Date(2026, 10, 30, 1));
  const restored = new EnergyCounter(JSON.parse(JSON.stringify(first)));
  assert.equal(restored.update({ todayWh: 4, monthWh: null }, new Date(2026, 11, 1)), 109);
  assert.equal(restored.update({ todayWh: 8, monthWh: 8 }, new Date(2026, 11, 1, 1)), 113);
  assert.equal(restored.update({ todayWh: 10, monthWh: 10 }, new Date(2026, 11, 1, 2)), 115);
});

test('does not read the growing CSV archive during each telemetry record', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    const csvFile = path.join(directory, 'energy-history.csv');
    const originalReadFileSync = fs.readFileSync;
    let csvReads = 0;
    fs.readFileSync = function (file, ...args) {
      if (file === csvFile) csvReads++;
      return originalReadFileSync.call(this, file, ...args);
    };
    try {
      store.record('plug-1', { watts: 100, voltage: 230, current: 0.4, todayWh: 1, monthWh: 10 }, 10);
      store.record('plug-1', { watts: 110, voltage: 230, current: 0.5, todayWh: 2, monthWh: 11 }, 11);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
    assert.equal(csvReads, 0);
  });
});

test('retains the newest 5000 JSON samples while CSV remains a full append-only archive', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    for (let i = 0; i < 5002; i++) {
      store.record('plug-1', { watts: i, voltage: 230, current: 0.5, todayWh: i, monthWh: i }, i);
    }
    store.save(true);
    assert.equal(store.rows.length, 5000);
    const csv = fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8').trim().split('\n');
    assert.equal(csv.length, 5003); // header plus every sample
  });
});


test('account meter seeds once, ignores a late device baseline, then adds only its new deltas', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    assert.equal(store.updateAccountMeter(), 1000);
    store.save(true);

    store.counter('plug-b').update({ todayWh: 7, monthWh: 700 });
    assert.equal(store.updateAccountMeter(), 1000, 'late device month-to-date baseline is not new account usage');
    store.counter('plug-b').update({ todayWh: 8, monthWh: 710 });
    assert.equal(store.updateAccountMeter(), 1010, 'only consumption after onboarding is added');
  });
});

test('account meter remains monotonic through per-device resets and persists across restart', () => {
  withDirectory(directory => {
    const first = new EnergyStore(directory);
    const counter = first.counter('plug-a');
    counter.update({ todayWh: 10, monthWh: 1000 });
    assert.equal(first.updateAccountMeter(), 1000);
    first.save(true);

    counter.totalWh = 0;
    assert.equal(first.updateAccountMeter(), 1000, 'local reset must not reduce the account meter');
    counter.totalWh = 5;
    assert.equal(first.updateAccountMeter(), 1005);
    first.save(true);

    const restored = new EnergyStore(directory);
    assert.equal(restored.updateAccountMeter(), 1005);
    restored.counter('plug-b').update({ todayWh: 3, monthWh: 300 });
    assert.equal(restored.updateAccountMeter(), 1005, 'new device baseline after restart is ignored');
    restored.counter('plug-b').update({ todayWh: 4, monthWh: 305 });
    assert.equal(restored.updateAccountMeter(), 1010);
  });
});

test('full local-data clear preserves the Matter account total and re-baselines current devices', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    assert.equal(store.updateAccountMeter(), 1000);
    store.save(true);

    store.clearAllData();
    store.counter('plug-a').update({ todayWh: 12, monthWh: 1200 });
    assert.equal(store.updateAccountMeter(), 1000);
    store.counter('plug-a').update({ todayWh: 13, monthWh: 1205 });
    assert.equal(store.updateAccountMeter(), 1005);
  });
});

test('CSV tail recovery restores a missing second device row with the same timestamp', () => {
  withDirectory(directory => {
    const csv = path.join(directory, 'energy-history.csv');
    const timestamp = '2026-12-28T10:00:00.000Z';
    fs.writeFileSync(csv,
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\\n' +
      '"2026-12-28T10:00:00.000Z","plug-a","10","","1","10","10",""\\n');
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      devices: {},
      rows: [
        { at: timestamp, id: 'plug-a', watts: 10, todayWh: 1, monthWh: 10, totalWh: 10 },
        { at: timestamp, id: 'plug-b', watts: 20, todayWh: 2, monthWh: 20, totalWh: 20 },
      ],
    }));
    new EnergyStore(directory);
    const lines = fs.readFileSync(csv, 'utf8').trim().split('\\n');
    assert.equal(lines.length, 3);
    assert.match(lines[2], /"plug-b"/);
  });
});
