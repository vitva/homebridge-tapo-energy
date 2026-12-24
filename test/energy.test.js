'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyCounter, EnergyStore } = require('../lib/energy');
test('seeds lifetime total from month-to-date energy', () => {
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
  assert.equal(c.update({ todayWh: 10.5, monthWh: 100.789 }), 100.789);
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
