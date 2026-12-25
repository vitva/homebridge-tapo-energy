'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHistory, RANGE_CONFIG } = require('../lib/history-chart');

const now = Date.parse('2026-12-25T12:00:00.000Z');
const iso = value => new Date(value).toISOString();
const row = (at, id, watts, total) => ({
  timestamp: iso(at), device_id: id, power_w: String(watts), lifetime_wh: String(total),
});

test('combines interleaved device samples into one chronological point per bucket', () => {
  const rows = [
    row(Date.parse('2026-12-25T10:29:50Z'), 'a', 100, 1000),
    row(Date.parse('2026-12-25T10:29:55Z'), 'b', 50, 500),
    row(Date.parse('2026-12-25T10:30:05Z'), 'a', 110, 1010),
    row(Date.parse('2026-12-25T10:30:10Z'), 'b', 60, 510),
    row(Date.parse('2026-12-25T11:00:02Z'), 'a', 120, 1020),
    row(Date.parse('2026-12-25T11:00:03Z'), 'b', 70, 520),
  ];
  const result = buildHistory(rows, { range: 'day', now });
  assert.equal(result.points.length, 3);
  assert.deepEqual(result.points.map(point => point.watts), [150, 170, 190]);
  assert.deepEqual(result.points.map(point => point.at), [
    Date.parse('2026-12-25T10:25:00Z'),
    Date.parse('2026-12-25T10:30:00Z'),
    Date.parse('2026-12-25T11:00:00Z'),
  ]);
});

test('sorts out-of-order CSV rows before aggregating buckets', () => {
  const rows = [
    row(Date.parse('2026-12-25T10:30:10Z'), 'b', 60, 510),
    row(Date.parse('2026-12-25T10:29:55Z'), 'b', 50, 500),
    row(Date.parse('2026-12-25T10:30:05Z'), 'a', 110, 1010),
    row(Date.parse('2026-12-25T10:29:50Z'), 'a', 100, 1000),
  ];
  const result = buildHistory(rows, { range: 'day', now });
  assert.equal(result.points.length, 2);
  assert.deepEqual(result.points.map(point => point.watts), [150, 170]);
});

test('week and month requests use their full configured history windows', () => {
  const weekOld = now - 6 * 86400000;
  const monthOld = now - 29 * 86400000;
  const rows = [
    row(weekOld, 'a', 10, 100),
    row(now - 3 * 86400000, 'a', 20, 200),
    row(monthOld, 'a', 30, 300),
    row(now - 2 * 86400000, 'a', 40, 400),
  ];
  const week = buildHistory(rows, { range: 'week', now });
  const month = buildHistory(rows, { range: 'month', now });
  assert.equal(week.sampleCount, 3);
  assert.equal(month.sampleCount, 4);
  assert.equal(week.range, 'week');
  assert.equal(month.range, 'month');
  assert.equal(week.bucketMs, 30 * 60000);
  assert.equal(month.bucketMs, 2 * 3600000);
});

test('device filtering and cumulative energy baseline remain independent', () => {
  const rows = [
    row(now - 2 * 86400000, 'a', 10, 100),
    row(now - 2 * 86400000, 'b', 20, 200),
    row(now - 1000, 'a', 15, 150),
    row(now - 1000, 'b', 25, 250),
  ];
  const result = buildHistory(rows, { range: 'week', deviceId: 'a', now });
  assert.equal(result.sampleCount, 2);
  assert.equal(result.points.length, 2);
  assert.deepEqual(result.points.map(point => point.watts), [10, 15]);
  assert.equal(result.energyWh, 50);
});

test('unknown range safely falls back to 24 hours', () => {
  const result = buildHistory([row(now - 1000, 'a', 10, 100)], { range: 'unknown', now });
  assert.equal(result.range, 'day');
  assert.equal(result.bucketMs, RANGE_CONFIG.day.bucketMs);
});
