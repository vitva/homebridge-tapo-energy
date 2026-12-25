'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('mobile CSV export does not open an empty popup and keeps a manual download link', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'),
    'utf8',
  );

  const start = html.indexOf('  async function exportCsv() {');
  const end = html.indexOf("\n  }", start);
  assert.notEqual(start, -1, 'exportCsv handler must exist');
  assert.notEqual(end, -1, 'exportCsv handler must be closed');
  const handler = html.slice(start, end);

  assert.doesNotMatch(handler, /window\.open\s*\(/);
  assert.match(handler, /navigator\.share/);
  assert.match(handler, /link\.download\s*=\s*filename/);
  assert.match(handler, /link\.click\(\)/);
  assert.match(handler, /link\.textContent\s*=\s*'Скачать CSV-файл'/);
});
