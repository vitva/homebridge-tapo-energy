'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exportHistory } = require('../lib/csv-export');

test('CSV export formats Russian Excel table, resolves device names and keeps all measurements', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-export-'));
  try {
    const id = 'aabbccdd-1122-3344-5566-aabbccddeeff';
    const at = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(directory, 'dashboard.json'), JSON.stringify({
      devices: [{ id, name: 'Обогреватель «Бытовка»', ip: '192.168.1.20' }],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'),
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n' +
      [at, id, 860.5, 229.4, 125.25, 1825.5, 54321.75, 3.75].map(value => '"' + value + '"').join(',') + '\n');
    const result = await exportHistory({ directory, range: 'day' });
    const lines = result.csv.trim().split('\n');
    assert.equal(result.filename, 'tapo-energy-day.csv');
    assert.equal(lines[0], 'sep=;');
    assert.equal(lines[1], 'Дата и время;Устройство;Мощность, Вт;Напряжение, В;Ток, А;Энергия за день, Вт·ч;Энергия за месяц, Вт·ч;Накопленная энергия, Вт·ч');
    assert.equal(lines.length, 3);
    assert.match(lines[2], /Обогреватель «Бытовка»/);
    assert.doesNotMatch(lines[2], new RegExp(id));
    assert.match(lines[2], /860,5/);
    assert.match(lines[2], /229,4/);
    assert.match(lines[2], /3,75/);
    assert.match(lines[2], /125,25/);
    assert.match(lines[2], /1825,5/);
    assert.match(lines[2], /54321,75/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV export applies the selected period and device filter', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-export-filter-'));
  try {
    const now = Date.now();
    const old = new Date(now - 8 * 86400000).toISOString();
    const recent = new Date(now - 60_000).toISOString();
    const first = '11111111-1111-1111-1111-111111111111';
    const second = '22222222-2222-2222-2222-222222222222';
    fs.writeFileSync(path.join(directory, 'energy-history.csv'),
      'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n' +
      [old, first, 10, 220, 1, 2, 3, 0.1].join(',') + '\n' +
      [recent, second, 20, 230, 4, 5, 6, 0.2].join(',') + '\n');
    const result = await exportHistory({ directory, range: 'week', deviceId: second, now });
    assert.equal(result.csv.trim().split('\n').length, 3);
    assert.match(result.csv, /20/);
    assert.doesNotMatch(result.csv, /10/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
