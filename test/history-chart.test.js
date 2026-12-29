'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHistory, mergeHistorySources, RANGE_CONFIG } = require('../lib/history-chart');

const now = Date.parse('2026-12-25T12:00:00.000Z');
const iso = value => new Date(value).toISOString();
const row = (at, id, total) => ({ timestamp: iso(at), device_id: id, power_w: '0', lifetime_wh: String(total) });

test('24-hour range creates 24 hourly energy buckets from cumulative deltas', () => {
  const start = now - 23 * 60 * 60 * 1000;
  const rows = [row(start - 1000, 'a', 1000), row(start + 10 * 3600000, 'a', 1100), row(start + 11 * 3600000, 'a', 1125), row(start + 23 * 3600000, 'a', 1200)];
  const result = buildHistory(rows, { range: 'day', now });
  assert.equal(result.points.length, 24);
  assert.equal(result.points[10].energyWh, 100);
  assert.equal(result.points[11].energyWh, 25);
  assert.equal(result.points[23].energyWh, 75);
  assert.equal(result.energyWh, 200);
});

test('daily and hourly bars align to calendar boundaries', () => {
  const result = buildHistory([row(now - 86400000, 'a', 100), row(now - 1000, 'a', 110)], { range: 'day', now });
  assert.equal(new Date(result.startAt).getMinutes(), 0);
  assert.equal(new Date(result.startAt).getSeconds(), 0);
  assert.equal(result.points.length, 24);
  assert.equal(new Date(result.points[23].at).getMinutes(), 0);
});

test('7-day range creates 168 hourly bars and 30-day range creates daily bars', () => {
  const week = buildHistory([row(now - 8 * 86400000, 'a', 100), row(now - 6 * 86400000, 'a', 110), row(now - 2 * 86400000, 'a', 150)], { range: 'week', now });
  const month = buildHistory([row(now - 31 * 86400000, 'a', 100), row(now - 29 * 86400000, 'a', 110), row(now - 15 * 86400000, 'a', 140), row(now - 1 * 86400000, 'a', 170)], { range: 'month', now });
  assert.equal(week.points.length, 168);
  assert.equal(week.energyWh, 50);
  assert.equal(month.points.length, 30);
  assert.equal(month.energyWh, 70);
  assert.equal(week.bucketMs, 3600000);
  assert.equal(month.bucketMs, 86400000);
});

test('multiple devices are summed without mixing their cumulative baselines', () => {
  const rows = [row(now - 2 * 86400000, 'a', 100), row(now - 2 * 86400000, 'b', 500), row(now - 1000, 'a', 150), row(now - 1000, 'b', 530)];
  const result = buildHistory(rows, { range: 'week', now });
  assert.equal(result.energyWh, 80);
  assert.equal(result.deviceEnergyWh.a, 50);
  assert.equal(result.deviceEnergyWh.b, 30);
});

test('device filtering excludes other devices and retains its own baseline', () => {
  const rows = [row(now - 2 * 86400000, 'a', 100), row(now - 2 * 86400000, 'b', 500), row(now - 1000, 'a', 150), row(now - 1000, 'b', 530)];
  const result = buildHistory(rows, { range: 'week', deviceId: 'a', now });
  assert.equal(result.energyWh, 50);
  assert.deepEqual(Object.keys(result.deviceEnergyWh), ['a']);
  assert.equal(result.sampleCount, 2);
});

test('empty buckets are null rather than fabricated zero readings', () => {
  const result = buildHistory([row(now - 2 * 60 * 60 * 1000 + 1000, 'a', 100), row(now - 60 * 60 * 1000 + 1000, 'a', 110)], { range: 'week', now });
  assert.equal(result.points.length, 168);
  assert.equal(result.points[0].energyWh, null);
  assert.equal(result.points[166].energyWh, 10);
});

test('bucket with samples but no cumulative baseline is unknown, not zero', () => {
  const result = buildHistory([row(now - 1000, 'a', 100)], { range: 'week', now });
  const latest = result.points[166];
  assert.equal(latest.sampleCount, 1);
  assert.equal(latest.deltaCount, 0);
  assert.equal(latest.energyWh, null);
});

test('counter reset does not create negative energy or a false positive spike', () => {
  const result = buildHistory([row(now - 2 * 86400000, 'a', 500), row(now - 86400000, 'a', 20), row(now - 1000, 'a', 25)], { range: 'week', now });
  assert.equal(result.energyWh, 5);
});

test('daily buckets follow Europe/Berlin calendar midnights across spring DST', () => {
  const dstDay = Date.parse('2026-03-29T12:00:00.000Z');
  const result = buildHistory([], { range: 'month', now: dstDay, timeZone: 'Europe/Berlin' });
  assert.equal(result.points.length, 30);
  const springDay = result.points.find(point =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(point.at)) === '2026-03-29');
  assert.ok(springDay);
  assert.equal(springDay.endAt - springDay.at, 23 * 60 * 60 * 1000);
  for (const point of result.points) {
    assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .format(new Date(point.at)), '00:00');
  }
});

test('daily buckets follow Europe/Berlin calendar midnights across autumn DST', () => {
  const dstDay = Date.parse('2026-10-25T12:00:00.000Z');
  const result = buildHistory([], { range: 'month', now: dstDay, timeZone: 'Europe/Berlin' });
  const autumnDay = result.points.find(point =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(point.at)) === '2026-10-25');
  assert.ok(autumnDay);
  assert.equal(autumnDay.endAt - autumnDay.at, 25 * 60 * 60 * 1000);
});

test('hourly rolling windows remain exact elapsed hours through DST changes', () => {
  const now = Date.parse('2026-03-29T12:30:00.000Z');
  const day = buildHistory([], { range: 'day', now, timeZone: 'Europe/Berlin' });
  const week = buildHistory([], { range: 'week', now, timeZone: 'Europe/Berlin' });
  assert.equal(day.points.length, 24);
  assert.equal(week.points.length, 168);
  assert.ok(day.points.every(point => point.endAt - point.at === 3600000));
  assert.ok(week.points.every(point => point.endAt - point.at === 3600000));
});

test('half-year weekly buckets retain calendar-week lengths across DST changes', () => {
  const now = Date.parse('2026-03-30T12:00:00.000Z');
  const result = buildHistory([], { range: 'halfyear', now, timeZone: 'Europe/Berlin' });
  assert.equal(result.points.length, 26);
  assert.equal(result.points[0].endAt - result.points[0].at, 5 * 24 * 3600000);
  for (const point of result.points.slice(1)) {
    const start = new Date(point.at);
    const end = new Date(point.endAt);
    const startParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
    const endParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(end);
    const [sy, sm, sd] = startParts.split('-').map(Number);
    const [ey, em, ed] = endParts.split('-').map(Number);
    assert.equal((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000, 7);
  }
});

test('unknown range safely falls back to 24 hours', () => {
  const result = buildHistory([row(now - 1000, 'a', 100)], { range: 'unknown', now });
  assert.equal(result.range, 'day');
  assert.equal(result.bucketMs, RANGE_CONFIG.day.bucketMs);
  assert.equal(result.points.length, 24);
});

test('beta.30 CSV history remains visible when interval journal is empty', () => {
  const rows = [row(now - 3 * 86400000, 'legacy', 1000), row(now - 2 * 86400000, 'legacy', 1125), row(now - 1000, 'legacy', 1300)];
  const result = mergeHistorySources(rows, [], { range: 'week', now });
  assert.equal(result.energyWh, 300);
  assert.equal(result.deviceEnergyWh.legacy, 300);
});

test('new interval journal replaces overlapping CSV device-hour bucket without double counting', () => {
  const hour = Math.floor((now - 1000) / 3600000) * 3600000;
  const rows = [row(hour - 60000, 'plug', 1000), row(hour + 60000, 'plug', 1020)];
  const intervals = [{ deviceId: 'plug', start: iso(hour - 60000), end: iso(hour + 60000), wh: 20 }];
  const result = mergeHistorySources(rows, intervals, { range: 'day', now });
  assert.equal(result.energyWh, 20);
  assert.equal(result.deviceEnergyWh.plug, 20);
});

test('multiple interval journal records in one device-hour are summed before replacing CSV backfill', () => {
  const hour = Math.floor((now - 1000) / 3600000) * 3600000;
  const rows = [row(hour - 60000, 'plug', 1000), row(hour + 60000, 'plug', 1020)];
  const intervals = [
    { deviceId: 'plug', start: iso(hour - 60000), end: iso(hour + 10000), wh: 4 },
    { deviceId: 'plug', start: iso(hour + 10000), end: iso(hour + 30000), wh: 5 },
    { deviceId: 'plug', start: iso(hour + 30000), end: iso(hour + 60000), wh: 6 },
  ];
  const result = mergeHistorySources(rows, intervals, { range: 'day', now });
  assert.equal(result.energyWh, 15);
  assert.equal(result.deviceEnergyWh.plug, 15);
});

test('CSV backfill and new interval journal both contribute in separate hours', () => {
  const oldAt = now - 2 * 3600000;
  const newAt = now - 1000;
  const rows = [row(oldAt - 1000, 'plug', 100), row(oldAt, 'plug', 110), row(newAt, 'plug', 110)];
  const intervals = [{ deviceId: 'plug', start: iso(newAt - 60000), end: iso(newAt), wh: 7 }];
  const result = mergeHistorySources(rows, intervals, { range: 'day', now });
  assert.equal(result.energyWh, 17);
});


test('annual chart restores the initial month-to-date baseline exactly once', () => {
  const baselineAt = '2026-12-01T10:00:00.000Z';
  const laterAt = '2026-12-25T11:59:00.000Z';
  const rows = [
    { timestamp: baselineAt, device_id: 'plug', lifetime_wh: '55000' },
    { timestamp: laterAt, device_id: 'plug', lifetime_wh: '90000' },
  ];
  const result = mergeHistorySources(rows, [], {
    range: 'year', now,
    baselines: [{
      deviceId: 'plug', timestamp: baselineAt,
      totalWh: 55000, monthWh: 55000, accountOffsetWh: 0,
    }],
  });
  assert.equal(result.energyWh, 90000);
  assert.equal(result.deviceEnergyWh.plug, 90000);
  const december = result.points.find(point => new Date(point.at).getUTCMonth() === 11);
  assert.equal(december.energyWh, 90000);
});

test('annual baseline does not include late-added device offsets or non-baseline totals', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const result = mergeHistorySources([], [], {
    range: 'year', now,
    baselines: [
      { deviceId: 'late', timestamp: at, totalWh: 50000, monthWh: 50000, accountOffsetWh: 50000 },
      { deviceId: 'old', timestamp: at, totalWh: 90000, monthWh: 50000, accountOffsetWh: 0 },
    ],
  });
  assert.equal(result.energyWh, 0);
});

test('initial month-to-date baseline is not assigned to daily or weekly chart buckets', () => {
  const at = '2026-12-25T10:00:00.000Z';
  const baseline = [{ deviceId: 'plug', timestamp: at, totalWh: 5000, monthWh: 5000, accountOffsetWh: 0 }];
  const day = mergeHistorySources([], [], { range: 'day', now, baselines: baseline });
  const week = mergeHistorySources([], [], { range: 'week', now, baselines: baseline });
  assert.equal(day.energyWh, 0);
  assert.equal(week.energyWh, 0);
});


test('half-year total restores verified initial baseline without inflating weekly bars', () => {
  const baselineAt = '2026-12-01T10:00:00.000Z';
  const laterAt = '2026-12-25T11:59:00.000Z';
  const rows = [
    { timestamp: baselineAt, device_id: 'plug', lifetime_wh: '55000' },
    { timestamp: laterAt, device_id: 'plug', lifetime_wh: '90000' },
  ];
  const result = mergeHistorySources(rows, [], {
    range: 'halfyear', now,
    baselines: [{
      deviceId: 'plug', timestamp: baselineAt,
      totalWh: 55000, monthWh: 55000, accountOffsetWh: 0,
    }],
  });
  assert.equal(result.points.length, 26);
  assert.equal(result.energyWh, 90000);
  assert.equal(result.baselineWh, 55000);
  assert.equal(result.points.reduce((sum, point) => sum + (point.energyWh || 0), 0), 35000);
  assert.equal(result.deviceEnergyWh.plug, 90000);
});

test('half-year baseline excludes late-added devices and baselines before the selected period', () => {
  const result = mergeHistorySources([], [], {
    range: 'halfyear', now,
    baselines: [
      { deviceId: 'late', timestamp: '2026-12-01T10:00:00.000Z', totalWh: 50000, monthWh: 50000, accountOffsetWh: 50000 },
      { deviceId: 'old', timestamp: '2026-01-01T10:00:00.000Z', totalWh: 40000, monthWh: 40000, accountOffsetWh: 0 },
    ],
  });
  assert.equal(result.energyWh, 0);
  assert.equal(result.baselineWh, 0);
});

test('indexed CSV segments preserve partial calendar-boundary filtering and interval precedence', () => {
  const localNow = Date.parse('2026-12-25T12:00:00.000Z');
  const startAt = require('../lib/history-chart').getRangeStartAt(localNow, 'month', 'Asia/Kathmandu');
  const before = iso(startAt - 5 * 60 * 1000);
  const after = iso(startAt + 5 * 60 * 1000);
  const result = mergeHistorySources([], [{
    deviceId: 'plug', start: before, end: after, wh: 6,
  }], {
    range: 'month', now: localNow, timeZone: 'Asia/Kathmandu',
    archiveSegments: [
      { deviceId: 'plug', start: before, end: before, wh: 100 },
      { deviceId: 'plug', start: after, end: after, wh: 10 },
    ],
  });
  assert.equal(result.energyWh, 6);
  assert.equal(result.deviceEnergyWh.plug, 6);
});

test('annual chart filters indexed account baselines by selected device', () => {
  const result = mergeHistorySources([], [], {
    range: 'year', now, deviceId: 'selected',
    baselines: [
      { deviceId: 'selected', timestamp: '2026-12-01T10:00:00.000Z', totalWh: 1000, monthWh: 1000, accountOffsetWh: 0 },
      { deviceId: 'other', timestamp: '2026-12-01T10:00:00.000Z', totalWh: 5000, monthWh: 5000, accountOffsetWh: 0 },
    ],
  });
  assert.equal(result.energyWh, 1000);
  assert.deepEqual(Object.keys(result.deviceEnergyWh), ['selected']);
});
