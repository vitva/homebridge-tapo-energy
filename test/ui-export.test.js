'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('device labels hide raw UUIDs', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /function deviceDisplayName\(device\)/);
  assert.match(html, /const candidates = \[device\.name, device\.nickname, device\.alias, device\.model\]/);
  assert.match(html, /deviceDisplayName\(device\) \+ \(device\.ip/);
  assert.match(html, /cell\(tr, \[device\.model, device\.ip\]\.filter\(Boolean\)/);
  assert.doesNotMatch(html, /'ID: ' \+ device\.id/);
});

test('daily, weekly and monthly graph keeps horizontal period scrolling', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /chart-viewport/);
  assert.ok(html.includes("const width = range === 'month' ? 2100 : range === 'week' ? 1800 : 1500"));
  assert.ok(html.includes("host.scrollLeft = Math.max(0, host.scrollWidth - host.clientWidth)"));
  assert.match(html, /#chart\{overflow-x:auto/);
});

test('history chart reads energy.json while retaining horizontal period scrolling', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  const history = fs.readFileSync(path.join(__dirname, '..', 'lib', 'history.js'), 'utf8');
  assert.match(server, /readHistory\(this\.directory/);
  assert.match(history, /path\.join\(directory, 'energy\.json'\)/);
  assert.match(history, /saved\?\.rows/);
  const historyHandler = server.slice(server.indexOf('    async getHistory('), server.indexOf('    async exportHistory('));
  assert.doesNotMatch(historyHandler, /createReadStream/);
  assert.match(html, /const width = range === 'month' \? 2100 : range === 'week' \? 1800 : 1500/);
  assert.match(html, /svg\.setAttribute\('width', width\)/);
  assert.match(html, /host\.scrollLeft = Math\.max\(0, host\.scrollWidth - host\.clientWidth\)/);
  assert.match(html, /#chart\{overflow-x:auto/);
});
