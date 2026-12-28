'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EnergyCounter } = require('../lib/energy');
const { getRangeStartAt } = require('../lib/history-chart');

test('uses configured device timezone for monthly rollover', () => {
  const counter = new EnergyCounter();
  counter.update({ todayWh: 20, monthWh: 1000 }, new Date('2027-01-01T00:30:00.000Z'), 'America/Los_Angeles');
  assert.equal(counter.lastMonthKey, '2026-12');
  assert.equal(counter.update(
    { todayWh: 5, monthWh: 5 },
    new Date('2027-01-01T08:30:00.000Z'),
    'America/Los_Angeles',
  ), 1005);
  assert.equal(counter.lastMonthKey, '2027-01');
});

test('aligns daily history buckets to the configured timezone', () => {
  const now = Date.parse('2027-01-01T00:30:00.000Z');
  assert.equal(
    new Date(getRangeStartAt(now, 'day', 'Europe/Berlin')).toISOString(),
    '2026-12-31T23:00:00.000Z',
  );
  assert.equal(
    new Date(getRangeStartAt(now, 'day', 'America/Los_Angeles')).toISOString(),
    '2026-12-31T08:00:00.000Z',
  );
});
