'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exportHistory } = require('../lib/csv-export');

test('CSV export uses readable device identity and accumulated-energy columns', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-export-'));
  try {
    fs.writeFileSync(path.join(directory, 'dashboard.json'), JSON.stringify({
      devices: [{ id: 'dev-1', name: 'Кухня', model: 'P110M', ip: '192.168.1.10' }],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-25T10:00:00.000Z","dev-1","800","230","10","200","500","3.4"',
      '',
    ].join('\n'));
    const result = await exportHistory({ directory, range: 'day', now: Date.parse('2026-12-25T12:00:00.000Z') });
    assert.match(result.csv, /^sep=;/);
    assert.match(result.csv, /Дата и время;Устройство;Модель;IP-адрес/);
    assert.match(result.csv, /Накопленная энергия, Вт·ч/);
    assert.match(result.csv, /Кухня/);
    assert.match(result.csv, /P110M/);
    assert.match(result.csv, /192\.168\.1\.10/);
    assert.match(result.csv, /"500"/);
    assert.match(result.csv, /"3,4"/);
    assert.doesNotMatch(result.csv, /dev-1/);
    assert.equal(result.filename, 'tapo-energy-day.csv');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV export filters by selected device and period', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-filter-'));
  try {
    fs.writeFileSync(path.join(directory, 'dashboard.json'), JSON.stringify({
      devices: [
        { id: 'dev-1', name: 'Кухня', model: 'P110M', ip: '192.168.1.10' },
        { id: 'dev-2', name: 'Обогреватель', model: 'P110M', ip: '192.168.1.11' },
      ],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-24T10:00:00.000Z","dev-1","100","230","1","20","300","0.5"',
      '"2026-12-25T10:00:00.000Z","dev-2","900","230","9","200","700","4"',
      '',
    ].join('\n'));
    const result = await exportHistory({
      directory, range: 'day', deviceId: 'dev-2', now: Date.parse('2026-12-25T12:00:00.000Z'),
    });
    assert.match(result.csv, /Обогреватель/);
    assert.doesNotMatch(result.csv, /Кухня/);
    assert.match(result.csv, /"700"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV export supports 90-day, six-month and one-year periods', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-long-range-'));
  try {
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-09-01T10:00:00.000Z","dev-1","100","230","1","20","300","0.5"',
      '',
    ].join('\n'));
    const quarter = await exportHistory({ directory, range: 'quarter', now });
    const halfyear = await exportHistory({ directory, range: 'halfyear', now });
    const year = await exportHistory({ directory, range: 'year', now });
    assert.doesNotMatch(quarter.csv, /dev-1/);
    assert.match(halfyear.csv, /dev-1/);
    assert.match(year.csv, /dev-1/);
    assert.equal(year.filename, 'tapo-energy-year.csv');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV export keeps devices distinguishable when dashboard metadata is missing', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-no-dashboard-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-12-25T10:00:00.000Z","abcdef123456","100","230","1","20","300","0.5"',
      '',
    ].join('\n'));
    const result = await exportHistory({
      directory, range: 'day', now: Date.parse('2026-12-25T12:00:00.000Z'),
    });
    assert.match(result.csv, /Устройство Tapo · 123456/);
    assert.match(result.csv, /"300"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('CSV export uses the same calendar boundaries as the 30-day and annual charts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-chart-boundaries-'));
  try {
    fs.writeFileSync(path.join(directory, 'dashboard.json'), JSON.stringify({ timeZone: 'UTC', devices: [] }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), [
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a',
      '"2026-11-28T23:59:59.000Z","dev-1","100","230","1","20","300","0.5"',
      '"2026-11-29T00:00:00.000Z","dev-1","100","230","1","20","301","0.5"',
      '"2025-12-31T23:59:59.000Z","dev-1","100","230","1","20","302","0.5"',
      '"2026-01-01T00:00:00.000Z","dev-1","100","230","1","20","303","0.5"',
      '',
    ].join('\n'));
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const month = await exportHistory({ directory, range: 'month', now });
    assert.doesNotMatch(month.csv, /"300"/);
    assert.match(month.csv, /"301"/);
    assert.doesNotMatch(month.csv, /"302"/);
    const year = await exportHistory({ directory, range: 'year', now });
    assert.doesNotMatch(year.csv, /"302"/);
    assert.match(year.csv, /"303"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('CSV export paginates by byte cursor without repeating headers or skipping source rows', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-pages-'));
  try {
    const rows = ['timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a'];
    for (let i = 0; i < 5; i++) rows.push(`"2026-12-25T${String(10 + i).padStart(2, '0')}:00:00.000Z","dev-1","100","230","1","20","${300 + i}","0.5"`);
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), rows.join('\n') + '\n');
    const now = Date.parse('2026-12-25T16:00:00.000Z');
    const first = await exportHistory({ directory, range: 'day', now, offset: 0, limit: 2, archiveEndOffset: null });
    const second = await exportHistory({
      directory, range: 'day', now, offset: first.nextOffset,
      archiveEndOffset: first.archiveEndOffset, limit: 2,
    });
    const third = await exportHistory({
      directory, range: 'day', now, offset: second.nextOffset,
      archiveEndOffset: second.archiveEndOffset, limit: 2,
    });
    assert.equal(first.done, false); assert.equal(second.done, false); assert.equal(third.done, true);
    assert.ok(first.nextOffset > 2, 'cursor is a byte offset, not a row count');
    assert.ok(second.nextOffset > first.nextOffset);
    assert.equal(first.archiveEndOffset, second.archiveEndOffset);
    assert.match(first.csv, /^sep=;/); assert.doesNotMatch(second.csv, /sep=;/); assert.doesNotMatch(third.csv, /Дата и время/);
    const combined = first.csv + second.csv + third.csv;
    for (let total = 300; total <= 304; total++) assert.match(combined, new RegExp(`"${total}"`));
    assert.equal((combined.match(/Дата и время/g) || []).length, 1);
    assert.equal(first.exportAt, now); assert.equal(second.exportAt, now);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('CSV export cursor does not include rows appended after the first page', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-snapshot-'));
  try {
    const file = path.join(directory, 'energy-history.csv');
    const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n';
    const row = value => `"2026-12-25T10:00:00.000Z","dev-1","100","230","1","20","${value}","0.5"\n`;
    fs.writeFileSync(file, header + row(300) + row(301) + row(302));
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const first = await exportHistory({ directory, range: 'day', now, offset: 0, limit: 1 });
    fs.appendFileSync(file, row(999));
    const second = await exportHistory({
      directory, range: 'day', now, offset: first.nextOffset,
      archiveEndOffset: first.archiveEndOffset, limit: 10,
    });
    const combined = first.csv + second.csv;
    assert.match(combined, /"300"/);
    assert.match(combined, /"301"/);
    assert.match(combined, /"302"/);
    assert.doesNotMatch(combined, /"999"/);
    assert.equal(second.done, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV export skips an incomplete trailing row until its newline is written', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-csv-partial-tail-'));
  try {
    const file = path.join(directory, 'energy-history.csv');
    const header = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n';
    const complete = '"2026-12-25T10:00:00.000Z","dev-1","100","230","1","20","300","0.5"\n';
    const partial = '"2026-12-25T10:05:00.000Z","dev-1","100","230","1","20","999","0.5"';
    fs.writeFileSync(file, header + complete + partial);
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const first = await exportHistory({ directory, range: 'day', now });
    assert.match(first.csv, /"300"/);
    assert.doesNotMatch(first.csv, /"999"/);
    fs.appendFileSync(file, '\n');
    const second = await exportHistory({ directory, range: 'day', now });
    assert.match(second.csv, /"300"/);
    assert.match(second.csv, /"999"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
