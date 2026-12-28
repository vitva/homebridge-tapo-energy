'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatAxisLabel, isPeriodBoundary, getAxisLabelClass } = require('../homebridge-ui/public/chart-layout');

const zone = { timeZone: 'Europe/Berlin' };
const at = value => new Date(value);

test('24-hour chart shows hourly minutes and places the date at local midnight', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'day', zone, at('2026-12-28T15:00:00.000Z')), '17:00');
  assert.equal(formatAxisLabel(at('2026-12-28T17:00:00.000Z'), 'day', zone, at('2026-12-28T16:00:00.000Z')), '18:00');
  assert.equal(formatAxisLabel(at('2026-12-28T23:00:00.000Z'), 'day', zone, at('2026-12-28T22:00:00.000Z')), '29.12');
  assert.equal(formatAxisLabel(at('2026-12-27T23:00:00.000Z'), 'day', zone, at('2026-12-27T22:00:00.000Z')), '28.12');
});

test('7-day chart shows dates at local day boundaries, including non-UTC midnight', () => {
  assert.equal(formatAxisLabel(at('2026-12-28T16:00:00.000Z'), 'week', zone), '17:00');
  assert.equal(formatAxisLabel(at('2026-12-27T23:00:00.000Z'), 'week', zone, at('2026-12-27T22:00:00.000Z')), '28.12');
  assert.equal(formatAxisLabel(at('2026-12-28T00:00:00.000Z'), 'week', zone, at('2026-12-27T23:00:00.000Z')), '01:00');
});

test('hourly and daily views mark month starts blue, never month ends', () => {
  const monthStart = at('2026-12-31T23:00:00.000Z'); // 00:00 on January 1 in Berlin
  const previousHour = at('2026-12-31T22:00:00.000Z');
  assert.equal(getAxisLabelClass(monthStart, 'day', zone, previousHour), 'is-month-boundary');
  assert.equal(getAxisLabelClass(monthStart, 'week', zone, previousHour), 'is-month-boundary');
  assert.equal(getAxisLabelClass(at('2026-12-31T22:00:00.000Z'), 'month', zone), '');
  assert.equal(getAxisLabelClass(at('2027-01-01T12:00:00.000Z'), 'month', zone), 'is-month-boundary');
  assert.equal(getAxisLabelClass(at('2027-01-01T12:00:00.000Z'), 'sixty', zone), 'is-month-boundary');
  assert.equal(getAxisLabelClass(at('2027-01-01T12:00:00.000Z'), 'quarter', zone), 'is-month-boundary');
  assert.equal(getAxisLabelClass(at('2026-12-28T23:00:00.000Z'), 'week', zone, at('2026-12-28T22:00:00.000Z')), 'is-week-boundary');
  assert.equal(getAxisLabelClass(at('2026-12-27T23:00:00.000Z'), 'week', zone, at('2026-12-27T22:00:00.000Z')), 'is-week-boundary');
});

test('six-month weekly labels mark the interval containing the first local day of each month', () => {
  const before = at('2026-12-28T00:00:00.000Z'), weekEnd = at('2027-01-04T00:00:00.000Z');
  const next = at('2027-01-04T00:00:00.000Z'), nextEnd = at('2027-01-11T00:00:00.000Z');
  assert.equal(getAxisLabelClass(before, 'halfyear', zone, null, weekEnd), 'is-month-boundary');
  assert.equal(formatAxisLabel(before, 'halfyear', zone, null, weekEnd), '01.01');
  assert.equal(formatAxisLabel(next, 'halfyear', zone, null, nextEnd), '04.01');
  assert.equal(getAxisLabelClass(next, 'halfyear', zone, null, nextEnd), '');
  assert.equal(getAxisLabelClass(at('2027-01-01T00:00:00.000Z'), 'halfyear', zone, null, at('2027-01-08T00:00:00.000Z')), 'is-month-boundary');
  // A bucket ending exactly at local midnight on the first must not steal
  // the marker; the following bucket beginning on the first owns it.
  assert.equal(getAxisLabelClass(at('2026-11-23T23:00:00.000Z'), 'halfyear', zone, null, at('2026-11-30T23:00:00.000Z')), '');
  assert.equal(getAxisLabelClass(at('2026-11-30T23:00:00.000Z'), 'halfyear', zone, null, at('2026-12-07T23:00:00.000Z')), 'is-month-boundary');
  assert.equal(formatAxisLabel(at('2026-12-01T00:00:00.000Z'), 'halfyear', zone, null, at('2026-12-08T00:00:00.000Z')), '01.12');
  // The month transition is evaluated in the selected timezone, not UTC.
  assert.equal(getAxisLabelClass(at('2026-12-31T23:00:00.000Z'), 'halfyear', zone, null, at('2027-01-07T23:00:00.000Z')), 'is-month-boundary');
  assert.equal(isPeriodBoundary(at('2026-12-01T00:00:00.000Z'), 'year', zone), false);
});

test('24-hour chart marks each local midnight date label orange and month starts blue', () => {
  const before = at('2026-12-28T22:00:00.000Z');
  const ordinaryMidnight = at('2026-12-28T23:00:00.000Z'); // 00:00 on Dec 29 in Berlin
  const monthStart = at('2026-12-31T23:00:00.000Z'); // 00:00 on Jan 1 in Berlin
  assert.equal(getAxisLabelClass(ordinaryMidnight, 'day', zone, before), 'is-week-boundary');
  assert.equal(isPeriodBoundary(ordinaryMidnight, 'day', zone, before), true);
  assert.equal(getAxisLabelClass(monthStart, 'day', zone, at('2026-12-31T22:00:00.000Z')), 'is-month-boundary');
});

test('hourly day-boundary labels work in half-hour offset timezones', () => {
  const india = { timeZone: 'Asia/Kolkata' };
  const before = at('2026-12-27T18:00:00.000Z'); // Sunday 23:30 locally
  const after = at('2026-12-27T19:00:00.000Z'); // Monday 00:30 locally
  assert.equal(formatAxisLabel(after, 'week', india, before), '28.12');
  assert.equal(isPeriodBoundary(after, 'week', india, before), true);
});

test('30, 60 and 90-day labels use DD.MM and highlight only weekly/monthly boundaries', () => {
  for (const range of ['month', 'sixty', 'quarter']) {
    assert.equal(formatAxisLabel(at('2026-12-01T12:00:00.000Z'), range, zone), '01.12');
    assert.equal(isPeriodBoundary(at('2026-12-01T12:00:00.000Z'), range, zone), true);
    assert.equal(isPeriodBoundary(at('2026-12-02T12:00:00.000Z'), range, zone), false);
  }
});

test('six-month and annual labels keep their natural cadence without orange boundaries', () => {
  assert.equal(formatAxisLabel(at('2026-12-02T00:00:00.000Z'), 'halfyear', zone), '02.12');
  assert.equal(formatAxisLabel(at('2026-12-01T00:00:00.000Z'), 'year', zone), 'дек.');
  assert.equal(isPeriodBoundary(at('2026-12-02T00:00:00.000Z'), 'halfyear', zone), false);
  assert.equal(isPeriodBoundary(at('2026-12-01T00:00:00.000Z'), 'year', zone), false);
});

test('seven-day view marks every local day boundary, while month boundaries are blue', () => {
  const monday = at('2026-12-27T23:00:00.000Z');
  const tuesday = at('2026-12-28T23:00:00.000Z');
  const wednesday = at('2026-12-29T23:00:00.000Z');
  assert.equal(getAxisLabelClass(monday, 'week', zone, at('2026-12-27T22:00:00.000Z')), 'is-week-boundary');
  assert.equal(getAxisLabelClass(tuesday, 'week', zone, at('2026-12-28T22:00:00.000Z')), 'is-week-boundary');
  assert.equal(getAxisLabelClass(wednesday, 'week', zone, at('2026-12-29T22:00:00.000Z')), 'is-week-boundary');
  assert.equal(getAxisLabelClass(at('2027-01-01T00:00:00.000Z'), 'week', zone, at('2026-12-31T22:00:00.000Z')), 'is-month-boundary');
});

test('month start and month end are blue in daily ranges, but not in six-month or annual views', () => {
  for (const range of ['month', 'sixty', 'quarter']) {
    assert.equal(getAxisLabelClass(at('2026-12-01T12:00:00.000Z'), range, zone), 'is-month-boundary');
    assert.equal(getAxisLabelClass(at('2026-12-31T12:00:00.000Z'), range, zone), '');
  }
  assert.equal(getAxisLabelClass(at('2026-12-31T12:00:00.000Z'), 'halfyear', zone), '');
  assert.equal(getAxisLabelClass(at('2026-12-31T12:00:00.000Z'), 'year', zone), '');
});

test('hourly chart marks the month transition blue and keeps ordinary day changes orange in seven-day view', () => {
  const before = at('2026-12-31T22:00:00.000Z');
  const after = at('2026-12-31T23:00:00.000Z');
  assert.equal(getAxisLabelClass(after, 'week', zone, before), 'is-month-boundary');
  assert.equal(getAxisLabelClass(after, 'day', zone, before), 'is-month-boundary');
});
