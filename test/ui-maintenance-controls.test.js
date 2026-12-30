'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('maintenance actions are grouped above data retention actions and manual refresh is removed', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'energy.html'), 'utf8');
  const reset = html.indexOf('id="reset-accumulation"');
  const clear = html.indexOf('id="clear-history"');
  const keep = html.indexOf('id="keep-data"');

  assert.ok(reset >= 0, 'reset interval action remains available');
  assert.ok(clear > reset, 'clear history action follows reset interval');
  assert.ok(keep > clear, 'maintenance actions appear above the data retention action');
  assert.ok(!html.includes('id="refresh"'), 'manual refresh button is removed');
  assert.ok(!html.includes("$('refresh')"), 'manual refresh handler references are removed');
  assert.ok(html.includes('setInterval(() => refreshDashboard(false), 15000)'), 'automatic dashboard refresh remains enabled');
});
