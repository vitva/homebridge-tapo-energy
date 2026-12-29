'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HistoryArchive } = require('../lib/history-archive');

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
