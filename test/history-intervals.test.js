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

test('supports hourly 7-day, daily 60/90-day, weekly 180-day and monthly yearly history', () => {
  const now = Date.parse('2026-12-28T12:30:00.000Z');
  for (const [range, count] of [['week', 168], ['sixty', 60], ['quarter', 90], ['halfyear', 26], ['year', 12]]) {
    const result = buildHistoryFromIntervals([
      { deviceId: 'plug-a', end: new Date(now - 1000).toISOString(), wh: 1.25 },
    ], { range, now });
    assert.equal(result.points.length, count);
    assert.equal(result.energyWh, 1.25);
    assert.equal(result.points.at(-1).energyWh, 1.25);
    assert.equal(result.points.at(-1).endAt > result.points.at(-1).at, true);
    if (range === 'week') assert.equal(result.bucketMs, 3600000);
    if (range === 'sixty' || range === 'quarter') assert.equal(result.bucketMs, 86400000);
    if (range === 'halfyear') assert.equal(result.points[2].at - result.points[1].at, 7 * 86400000);
  }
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
