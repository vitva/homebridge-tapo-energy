'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHistoryFromIntervals } = require('../lib/history-chart');

test('builds a 24-hour chart from hourly interval deltas without reading CSV samples', () => {
  const now = Date.parse('2026-12-28T12:30:00.000Z');
  const result = buildHistoryFromIntervals([
    { deviceId: 'plug-a', end: '2026-12-28T11:00:00.000Z', wh: 0.5 },
    { deviceId: 'plug-a', end: '2026-12-28T12:00:00.000Z', wh: 1.5 },
    { deviceId: 'plug-b', end: '2026-12-28T12:00:00.000Z', wh: 2 },
  ], { range: 'day', now });
  assert.equal(result.energyWh, 4);
  assert.equal(result.sampleCount, 3);
  assert.equal(result.deviceEnergyWh['plug-a'], 2);
  assert.equal(result.deviceEnergyWh['plug-b'], 2);
  assert.equal(result.points.length, 24);
});

test('applies device filter to interval history', () => {
  const now = Date.parse('2026-12-28T12:30:00.000Z');
  const result = buildHistoryFromIntervals([
    { deviceId: 'plug-a', end: '2026-12-28T12:00:00.000Z', wh: 1.25 },
    { deviceId: 'plug-b', end: '2026-12-28T12:00:00.000Z', wh: 9.5 },
  ], { range: 'day', deviceId: 'plug-a', now });
  assert.equal(result.energyWh, 1.25);
  assert.deepEqual(result.deviceEnergyWh, { 'plug-a': 1.25 });
});
