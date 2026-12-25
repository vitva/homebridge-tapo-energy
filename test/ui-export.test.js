'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('CSV export opens a window synchronously and navigates it to the CSV blob', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'),
    'utf8',
  );

  const start = html.indexOf('  async function exportCsv() {');
  const end = html.indexOf('\n  }\n\n  async function renderSettingsForm()', start);
  assert.notEqual(start, -1, 'exportCsv handler must exist');
  assert.notEqual(end, -1, 'exportCsv handler must be closed');
  const handler = html.slice(start, end);

  assert.match(handler, /window\.open\('about:blank', '_blank'\)/);
  assert.ok(
    handler.indexOf('window.open') < handler.indexOf("homebridge.request('/export'"),
    'result window must open before the asynchronous CSV request',
  );
  assert.match(handler, /URL\.createObjectURL\(blob\)/);
  assert.match(handler, /preview\.location\.replace\(url\)/);
  assert.match(handler, /preview\.close\(\)/);
  assert.doesNotMatch(handler, /navigator\.share|navigator\.canShare/);
  assert.doesNotMatch(handler, /createElement\(['"]a['"]\)|link\.download|Скачать CSV-файл/);
});
