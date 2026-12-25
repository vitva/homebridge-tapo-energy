'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildHistory, readHistory } = require('../lib/history');

const now = Date.parse('2026-12-25T12:00:00.000Z');
const sample = (hoursAgo, id, watts, totalWh) => ({
  at: new Date(now - hoursAgo * 3600000).toISOString(),
  id,
  watts,
  totalWh,
});

test('reads recent history from energy.json rows for 24 hours, 7 days and 30 days', () => {
  const rows = [
    sample(40, 'plug-1', 0, 100),
    sample(20, 'plug-1', 100, 110),
    sample(10, 'plug-1', 0, 115),
    sample(2, 'plug-1', 250, 125),
  ];

  const day = buildHistory(rows, { range: 'day' }, now);
  assert.equal(day.sampleCount, 3);
  assert.equal(day.energyWh, 25);
  assert.equal(day.points.length, 3);

  const week = buildHistory(rows, { range: 'week' }, now);
  assert.equal(week.sampleCount, 4);
  assert.equal(week.energyWh, 25);

  const month = buildHistory(rows, { range: 'month' }, now);
  assert.equal(month.sampleCount, 4);
  assert.equal(month.energyWh, 25);
});

test('filters JSON history by device and sorts rows by timestamp', () => {
  const rows = [
    sample(1, 'plug-2', 50, 20),
    sample(2, 'plug-1', 100, 15),
    sample(3, 'plug-1', 75, 10),
  ];
  const result = buildHistory(rows, { range: 'day', deviceId: 'plug-1' }, now);
  assert.equal(result.sampleCount, 2);
  assert.equal(result.energyWh, 5);
  assert.deepEqual(result.deviceEnergyWh, { 'plug-1': 5 });
});

test('readHistory uses energy.json and does not depend on the CSV archive', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-json-history-'));
  try {
    fs.writeFileSync(path.join(directory, 'energy.json'), JSON.stringify({
      devices: {},
      rows: [sample(3, 'plug-1', 123, 40), sample(1, 'plug-1', 0, 45)],
    }));
    fs.writeFileSync(path.join(directory, 'energy-history.csv'), 'invalid,csv\n');
    const result = readHistory(directory, { range: 'day' }, now);
    assert.equal(result.sampleCount, 2);
    assert.equal(result.energyWh, 5);
    assert.equal(result.points.length, 2);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
