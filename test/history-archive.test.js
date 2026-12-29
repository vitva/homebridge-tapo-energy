'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HistoryArchive } = require('../lib/history-archive');
const { mergeHistorySources, getRangeStartAt } = require('../lib/history-chart');

const HEADER = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n';
const row = (at, id, month, total) =>
  `"${at}","${id}","100","230","1","${month}","${total}","0.5"\n`;

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-history-index-'));
  return { directory, file: path.join(directory, 'energy-history.csv') };
}

test('history archive builds compact hourly deltas and consumes only appended bytes', async () => {
  const { directory, file } = fixture();
  try {
    fs.writeFileSync(file, HEADER +
      row('2026-12-25T10:00:00.000Z', 'dev-1', 50, 100) +
      row('2026-12-25T10:05:00.000Z', 'dev-1', 60, 110));
    const archive = new HistoryArchive();
    const now = Date.parse('2026-12-25T10:30:00.000Z');
    const first = await archive.read(file, now);
    assert.equal(first.indexedBytes, fs.statSync(file).size);
    assert.equal(first.baselines.length, 1);
    assert.equal(first.baselines[0].totalWh, 100);
    assert.equal(first.segments.length, 1);
    assert.equal(first.segments[0].wh, 10);

    fs.appendFileSync(file, row('2026-12-25T10:10:00.000Z', 'dev-1', 75, 125));
    const second = await archive.read(file, now);
    assert.equal(second.indexedBytes, fs.statSync(file).size);
    assert.equal(second.segments.length, 1);
    assert.equal(second.segments[0].wh, 25);
    assert.equal(second.baselines[0].totalWh, 100);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history archive leaves an incomplete final append unindexed until its newline arrives', async () => {
  const { directory, file } = fixture();
  try {
    const complete = row('2026-12-25T10:00:00.000Z', 'dev-1', 50, 100);
    const partial = '"2026-12-25T10:10:00.000Z","dev-1","100","230","1","60","110","0.5"';
    fs.writeFileSync(file, HEADER + complete + partial);
    const archive = new HistoryArchive();
    const now = Date.parse('2026-12-25T10:30:00.000Z');
    const first = await archive.read(file, now);
    assert.equal(first.segments.length, 0);
    assert.equal(first.indexedBytes, Buffer.byteLength(HEADER + complete));

    fs.appendFileSync(file, '\n');
    const second = await archive.read(file, now);
    assert.equal(second.segments.length, 1);
    assert.equal(second.segments[0].wh, 10);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history archive rebuilds safely after the CSV file is truncated', async () => {
  const { directory, file } = fixture();
  try {
    fs.writeFileSync(file, HEADER +
      row('2026-12-25T10:00:00.000Z', 'dev-1', 50, 100) +
      row('2026-12-25T10:10:00.000Z', 'dev-1', 60, 110));
    const archive = new HistoryArchive();
    const now = Date.parse('2026-12-25T10:30:00.000Z');
    await archive.read(file, now);

    fs.writeFileSync(file, HEADER + row('2026-12-25T10:20:00.000Z', 'dev-2', 7, 9));
    const rebuilt = await archive.read(file, now);
    assert.deepEqual(rebuilt.baselines.map(item => item.deviceId), ['dev-2']);
    assert.equal(rebuilt.baselines[0].totalWh, 9);
    assert.equal(rebuilt.segments.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history archive prunes hourly data outside its retention window but keeps device baselines', async () => {
  const { directory, file } = fixture();
  try {
    fs.writeFileSync(file, HEADER +
      row('2025-01-01T10:00:00.000Z', 'dev-1', 50, 100) +
      row('2026-12-24T10:00:00.000Z', 'dev-1', 60, 105) +
      row('2026-12-25T10:00:00.000Z', 'dev-1', 70, 110));
    const archive = new HistoryArchive({ retentionDays: 400 });
    const now = Date.parse('2026-12-25T10:30:00.000Z');
    const result = await archive.read(file, now);
    assert.equal(result.baselines[0].totalWh, 100);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0].wh, 5);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history archive returns only the selected chart window and device', async () => {
  const { directory, file } = fixture();
  try {
    fs.writeFileSync(file, HEADER +
      row('2026-12-20T10:00:00.000Z', 'dev-1', 50, 100) +
      row('2026-12-20T10:05:00.000Z', 'dev-1', 55, 105) +
      row('2026-12-25T10:00:00.000Z', 'dev-2', 70, 200) +
      row('2026-12-25T10:05:00.000Z', 'dev-2', 75, 205));
    const archive = new HistoryArchive();
    const now = Date.parse('2026-12-25T10:30:00.000Z');
    const startAt = Date.parse('2026-12-25T00:00:00.000Z');
    const result = await archive.read(file, now, startAt, 'dev-2');
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0].deviceId, 'dev-2');
    assert.equal(result.segments[0].wh, 5);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('indexed weekly chart matches raw CSV deltas across range boundaries and counter resets', async () => {
  const { directory, file } = fixture();
  try {
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const startAt = getRangeStartAt(now, 'week');
    const samples = [
      [startAt - 5 * 60_000, 'dev-1', 1000],
      [startAt + 5 * 60_000, 'dev-1', 1010],
      [startAt + 65 * 60_000, 'dev-1', 1025],
      [startAt + 125 * 60_000, 'dev-1', 5],
      [startAt + 185 * 60_000, 'dev-1', 8],
      [startAt - 15 * 60_000, 'dev-2', 500],
      [startAt + 15 * 60_000, 'dev-2', 520],
      [now - 60 * 60_000, 'dev-2', 530],
    ].sort((a, b) => a[0] - b[0]);
    const csv = HEADER + samples.map(([at, id, total]) =>
      row(new Date(at).toISOString(), id, total, total)).join('');
    fs.writeFileSync(file, csv);
    const rawRows = samples.map(([at, id, total]) => ({
      timestamp: new Date(at).toISOString(), device_id: id, lifetime_wh: String(total),
    }));
    const archive = await new HistoryArchive().read(file, now, startAt);
    const raw = mergeHistorySources(rawRows, [], { range: 'week', now });
    const indexed = mergeHistorySources([], [], {
      range: 'week', now, archiveSegments: archive.segments,
    });
    assert.equal(indexed.energyWh, raw.energyWh);
    assert.deepEqual(indexed.deviceEnergyWh, raw.deviceEnergyWh);
    assert.deepEqual(indexed.points.map(point => point.energyWh), raw.points.map(point => point.energyWh));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('indexed annual chart restores the same first month-to-date baseline as raw CSV', async () => {
  const { directory, file } = fixture();
  try {
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const samples = [
      ['2026-01-01T00:00:00.000Z', 'dev-1', 1000],
      ['2026-02-01T00:00:00.000Z', 'dev-1', 1100],
      ['2026-12-25T11:00:00.000Z', 'dev-1', 1200],
    ];
    fs.writeFileSync(file, HEADER + samples.map(([at, id, total]) =>
      row(at, id, total, total)).join(''));
    const rawRows = samples.map(([at, id, total]) => ({
      timestamp: at, device_id: id, lifetime_wh: String(total),
    }));
    const archive = await new HistoryArchive().read(file, now, getRangeStartAt(now, 'year'));
    const raw = mergeHistorySources(rawRows, [], {
      range: 'year', now, baselines: archive.baselines,
    });
    const indexed = mergeHistorySources([], [], {
      range: 'year', now, baselines: archive.baselines, archiveSegments: archive.segments,
    });
    assert.equal(indexed.energyWh, raw.energyWh);
    assert.deepEqual(indexed.deviceEnergyWh, raw.deviceEnergyWh);
    assert.deepEqual(indexed.points.map(point => point.energyWh), raw.points.map(point => point.energyWh));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
