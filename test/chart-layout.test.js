'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatAxisLabel, isPeriodBoundary } = require('../homebridge-ui/public/chart-layout');

const zone = { timeZone: 'Europe/Berlin' };
const at = value => new Date(value);

test('24-hour chart axis labels include minutes', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'day', zone), '17:00');
});

test('7-day chart hourly labels include minutes and midnight retains its date', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'week', zone), '17:00');
  assert.equal(formatAxisLabel(at('2026-12-28T23:00:00.000Z'), 'week', zone), '29.12');
});

test('daily and hourly charts mark Monday and first-of-month boundaries', () => {
  assert.equal(isPeriodBoundary(at('2026-12-28T00:00:00.000Z'), 'week', zone), true);
  assert.equal(isPeriodBoundary(at('2026-12-27T23:00:00.000Z'), 'week', zone), false);
  assert.equal(isPeriodBoundary(at('2027-01-01T00:00:00.000Z'), 'month', zone), true);
  assert.equal(isPeriodBoundary(at('2026-12-29T00:00:00.000Z'), 'quarter', zone), false);
});

test('weekly and monthly aggregate charts highlight each new period label', () => {
  assert.equal(isPeriodBoundary(at('2026-12-02T00:00:00.000Z'), 'halfyear', zone), true);
  assert.equal(isPeriodBoundary(at('2026-12-01T00:00:00.000Z'), 'year', zone), true);
});

test('24-hour chart does not mark hourly labels as week or month boundaries', () => {
  assert.equal(isPeriodBoundary(at('2026-12-28T00:00:00.000Z'), 'day', zone), false);
});
