'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatAxisLabel, isPeriodBoundary } = require('../homebridge-ui/public/chart-layout');

const zone = { timeZone: 'Europe/Berlin' };
const at = value => new Date(value);

test('24-hour chart axis labels include minutes', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'day', zone), '17:00');
});

test('24-hour chart shows the date at the first bar and at a local day transition', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'day', zone), '28.12');
  assert.equal(formatAxisLabel(at('2026-12-28T17:00:00.000Z'), 'day', zone, at('2026-12-28T16:00:00.000Z')), '18:00');
  assert.equal(formatAxisLabel(at('2026-12-28T23:00:00.000Z'), 'day', zone, at('2026-12-28T22:00:00.000Z')), '29.12');
});

test('7-day chart shows dates at local day boundaries, including non-UTC midnight', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'week', zone), '17:00');
  assert.equal(formatAxisLabel(at('2026-12-27T23:00:00.000Z'), 'week', zone, at('2026-12-27T22:00:00.000Z')), '28.12');
  assert.equal(formatAxisLabel(at('2026-12-28T00:00:00.000Z'), 'week', zone, at('2026-12-27T23:00:00.000Z')), '01:00');
});

test('hourly and daily views highlight only actual Monday and month-start transitions', () => {
  assert.equal(isPeriodBoundary(at('2026-12-27T23:00:00.000Z'), 'week', zone, at('2026-12-27T22:00:00.000Z')), true);
  assert.equal(isPeriodBoundary(at('2026-12-28T00:00:00.000Z'), 'week', zone, at('2026-12-27T23:00:00.000Z')), false);
  assert.equal(isPeriodBoundary(at('2026-12-31T23:00:00.000Z'), 'month', zone), true);
  assert.equal(isPeriodBoundary(at('2026-12-29T23:00:00.000Z'), 'quarter', zone), false);
  assert.equal(isPeriodBoundary(at('2026-12-28T23:00:00.000Z'), 'day', zone, at('2026-12-28T22:00:00.000Z')), false);
});

test('six-month weekly and annual monthly labels are not orange', () => {
  assert.equal(isPeriodBoundary(at('2026-12-02T00:00:00.000Z'), 'halfyear', zone), false);
  assert.equal(isPeriodBoundary(at('2026-12-01T00:00:00.000Z'), 'year', zone), false);
});

test('24-hour chart does not mark hourly labels as week or month boundaries', () => {
  assert.equal(isPeriodBoundary(at('2026-12-28T00:00:00.000Z'), 'day', zone), false);
});
