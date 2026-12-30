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


test('recovers the latest cumulative counter from the append-only CSV when JSON state is damaged', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-recovery');
    counter.update({ todayWh: 20, monthWh: 500 }, new Date('2026-12-24T10:00:00.000Z'));
    store.record('plug-recovery', { watts: 300, todayWh: 20, monthWh: 500 }, 500);
    counter.update({ todayWh: 24, monthWh: 504 }, new Date('2026-12-24T11:00:00.000Z'));
    store.record('plug-recovery', { watts: 320, todayWh: 24, monthWh: 504 }, 504);
    store.save(true);

    fs.writeFileSync(path.join(directory, 'energy.json'), '{ damaged json');
    const restored = new EnergyStore(directory);
    assert.equal(restored.counter('plug-recovery').totalWh, 504);
    assert.equal(restored.counter('plug-recovery').started, true);
    assert.equal(restored.counter('plug-recovery').lastMonth, 504);
    const csv = fs.readFileSync(path.join(directory, 'energy-history.csv'), 'utf8');
    assert.match(csv, /"plug-recovery","320"/);
  });
});

test('recovers a sample appended to CSV when Homebridge stops before the next JSON save', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-crash-recovery-'));
  try {
    const first = new EnergyStore(directory);
    const counter = first.counter('plug-crash');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date('2026-12-24T10:00:00.000Z'));
    first.record('plug-crash', { watts: 100, todayWh: 10, monthWh: 100 }, 100);
    first.save(true);

    await new Promise(resolve => setTimeout(resolve, 5));
    counter.update({ todayWh: 13, monthWh: 103 }, new Date('2026-12-24T11:00:00.000Z'));
    first.record('plug-crash', { watts: 130, todayWh: 13, monthWh: 103 }, 103);
    // Deliberately skip first.save(true): CSV is ahead of the persisted JSON state.

    const restored = new EnergyStore(directory);
    assert.equal(restored.counter('plug-crash').totalWh, 103);
    assert.equal(restored.counter('plug-crash').lastMonth, 103);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('repairs a truncated CSV tail from the last persisted JSON sample without losing earlier rows', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-tail-recovery-'));
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-tail');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date('2026-12-24T10:00:00.000Z'));
    store.record('plug-tail', { watts: 100, todayWh: 10, monthWh: 100 }, 100);
    store.save(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    counter.update({ todayWh: 12, monthWh: 102 }, new Date('2026-12-24T11:00:00.000Z'));
    store.record('plug-tail', { watts: 120, todayWh: 12, monthWh: 102 }, 102);
    store.save(true);

    const archive = path.join(directory, 'energy-history.csv');
    const lines = fs.readFileSync(archive, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(archive, lines.slice(0, -1).join('\n') + '\n' + '"2026-12-24T11:00:00.000Z","plug-tail","120","230');

    const restored = new EnergyStore(directory);
    const repaired = fs.readFileSync(archive, 'utf8');
    assert.equal(repaired.trimEnd().split('\n').length, 3);
    assert.match(repaired, /"plug-tail","100"/);
    assert.match(repaired, /"plug-tail","120","","12","102","102",""/);
    assert.equal(restored.counter('plug-tail').totalWh, 102);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('cumulative-only meters build a monotonic lifetime counter and survive resets/restarts', () => {
  withDirectory(directory => {
    const store = new EnergyStore(directory);
    const counter = store.counter('cumulative-only');
    assert.equal(counter.update({ cumulativeWh: 1250 }, new Date('2026-12-30T10:00:00.000Z')), 1250);
    assert.equal(counter.update({ cumulativeWh: 1264 }, new Date('2026-12-30T10:01:00.000Z')), 1264);
    // A device-side reset must not make the lifetime counter go backwards.
    assert.equal(counter.update({ cumulativeWh: 0 }, new Date('2026-12-30T10:02:00.000Z')), 1264);
    assert.equal(counter.update({ cumulativeWh: 7 }, new Date('2026-12-30T10:03:00.000Z')), 1271);
    store.save(true);
    const restored = new EnergyStore(directory);
    const afterRestart = restored.counter('cumulative-only');
    assert.equal(afterRestart.totalWh, 1271);
    assert.equal(afterRestart.lastCumulativeWh, 7);
    assert.equal(afterRestart.update({ cumulativeWh: 10 }, new Date('2026-12-30T10:04:00.000Z')), 1274);
  });
});

test('cumulative-only fallback starts from its baseline when monthly telemetry becomes unavailable', () => {
  const counter = new EnergyCounter();
  assert.equal(counter.update({ monthWh: 500, cumulativeWh: 2500 }, new Date('2026-12-30T10:00:00.000Z')), 500);
  assert.equal(counter.update({ cumulativeWh: 2510 }, new Date('2026-12-30T10:01:00.000Z')), 510);
  assert.equal(counter.update({ cumulativeWh: 2520 }, new Date('2026-12-30T10:02:00.000Z')), 520);
});



test('late relay account offset survives restart and only counts post-discovery energy', () => {
  withDirectory(directory => {
    const first = new EnergyStore(directory);
    first.accountInitialized = true;
    const relay = first.counter('s112-late-relay');
    relay.update({ todayWh: 900, monthWh: 900 }, new Date('2026-12-30T10:00:00.000Z'));
    first.setAccountOffset('s112-late-relay', relay.totalWh);
    first.record('s112-late-relay', { watts: 0, todayWh: 900, monthWh: 900 }, relay.totalWh);
    first.save(true);

    const restored = new EnergyStore(directory);
    const afterRestart = restored.counter('s112-late-relay');
    assert.equal(restored.accountInitialized, true);
    assert.equal(afterRestart.totalWh, 900);
    assert.equal(afterRestart.accountOffsetWh, 900);

    afterRestart.update({ todayWh: 925, monthWh: 925 }, new Date('2026-12-30T10:05:00.000Z'));
    const accountTotal = [...restored.counters.values()].reduce((sum, counter) =>
      sum + (counter.started ? Math.max(0, counter.totalWh - counter.accountOffsetWh) : 0), 0);
    assert.equal(afterRestart.totalWh, 925, 'device lifetime total continues from its persisted baseline');
    assert.equal(accountTotal, 25, 'account total includes only energy consumed after the relay was discovered');
  });
});
