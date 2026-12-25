'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('CSV export prepares a downloadable file with a fallback link', () => {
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
  assert.ok(handler.indexOf('window.open') < handler.indexOf("homebridge.request('/export'"));
  assert.match(handler, /new Blob/);
  assert.ok(handler.includes('text/csv;charset=utf-8'));
  assert.match(handler, /link\.download = filename/);
  assert.match(handler, /link\.click\(\)/);
  assert.match(handler, /Скачать CSV-файл/);
  assert.doesNotMatch(handler, /preview\.location\.replace/);
});


test('device labels hide raw UUIDs and reset controls share one horizontal row', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'),
    'utf8',
  );
  assert.match(html, /function deviceDisplayName\(device\)/);
  assert.match(html, /const candidates = \[device\.name, device\.nickname, device\.alias, device\.model\]/);
  assert.match(html, /deviceDisplayName\(device\) \+ \(device\.ip/);
  assert.match(html, /cell\(tr, \[device\.model, device\.ip\]\.filter\(Boolean\)/);
  assert.doesNotMatch(html, /'ID: ' \+ device\.id/);
  assert.match(html, />Сброс накоплений<\/button>/);
  assert.doesNotMatch(html, />Сбросить накопления<\/button>/);
  assert.match(html, /d-flex gap-2 mb-3 energy-actions/);
  assert.match(html, /energy-actions>button\{flex:1 1 0;min-width:0;white-space:nowrap\}/);
});


test('device labels reject UUID variants and daily graph is horizontally scrollable', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /candidates\.find\(value => typeof value === 'string'/);
  assert.match(html, /chart-viewport/);
  assert.ok(html.includes("const width = range === 'month' ? 2100 : range === 'week' ? 1800 : 1500"));
  assert.ok(html.includes('host.scrollLeft = Math.max(0, host.scrollWidth - host.clientWidth)'));

});


test('history chart reads energy.json while retaining horizontal period scrolling', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  const history = fs.readFileSync(path.join(__dirname, '..', 'lib', 'history.js'), 'utf8');
  assert.match(server, /readHistory\(this\.directory/);
  assert.match(history, /path\.join\(directory, 'energy\.json'\)/);
  assert.match(history, /saved\?\.rows/);
  assert.doesNotMatch(server, /createReadStream\(file/);
  assert.match(html, /const width = range === 'month' \? 2100 : range === 'week' \? 1800 : 1500/);
  assert.match(html, /svg\.setAttribute\('width', width\)/);
  assert.match(html, /host\.scrollLeft = Math\.max\(0, host\.scrollWidth - host\.clientWidth\)/);
  assert.match(html, /#chart\{overflow-x:auto/);
});
