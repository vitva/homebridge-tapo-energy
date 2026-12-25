'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('release chart rendering is retained while maintenance controls are restored', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const release = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="reset-accumulation"/);
  assert.match(html, /id="clear-history"/);
  assert.match(html, /id="keep-data"/);
  assert.match(html, /id="delete-all-data"/);
  assert.match(html, /id="export"/);
  assert.match(html, /Экспорт накоплений CSV/);
  assert.match(html, /function resetAccumulation\(\)/);
  assert.match(html, /function clearHistory\(\)/);
  assert.match(html, /function deleteAllData\(\)/);
  assert.match(html, /function keepData\(\)/);
  assert.match(html, /function renderChart\(result\)/);
  assert.doesNotMatch(html, /chart-viewport|scrollLeft|overflow-x:auto/);
  assert.ok(release.includes('const width = 900, height = 240'));
});

test('server history endpoint reads the release CSV archive and export uses formatted CSV helper', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  assert.match(server, /path\.join\(this\.directory, 'energy-history\.csv'\)/);
  assert.match(server, /async getHistory\(payload = \{\}\)/);
  assert.match(server, /async exportHistory\(payload = \{\}\)/);
  assert.match(server, /buildCsvExport\(/);
  assert.match(server, /onRequest\('\/reset-accumulation'/);
  assert.match(server, /onRequest\('\/clear-history'/);
  assert.match(server, /onRequest\('\/delete-all-data'/);
});

test('export UI adds UTF-8 BOM and downloads a named CSV file', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /new Blob\(\['\\uFEFF', result\.csv\]/);
  assert.match(html, /link\.download = result\.filename/);
  assert.match(html, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 60000\)/);
});
