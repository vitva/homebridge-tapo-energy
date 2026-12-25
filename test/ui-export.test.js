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


test('history chart uses exact range timestamps and includes live current power', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  assert.match(server, /rangeStart: startAt/);
  assert.match(server, /rangeEnd: endAt/);
  assert.match(server, /currentPowerW,/);
  assert.match(server, /bucketReadings/);
  assert.match(server, /sample\.at < bucket - selected\.bucketMs \* 3/);
  assert.match(html, /const x = at => left \+/);
  assert.match(html, /Текущее потребление:/);
  assert.match(html, /chart-live-point/);
  assert.match(html, /const history = \(result\.points \|\| \[\]\)/);
  assert.match(html, /line\.setAttribute\('points', history\.map/);
  assert.match(html, /const live = Number\.isFinite\(result\.currentPowerW\)/);
  assert.match(html, /hourCycle: 'h23'/);
  assert.match(html, /chart-peak-label/);
  assert.match(html, /label\.textContent = fmt\(point\.watts, 0\) \+ ' W'/);
  assert.doesNotMatch(html, /\\\\n#chart/);
});
