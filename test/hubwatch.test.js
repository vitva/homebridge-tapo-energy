'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { newEntries, normaliseEntry } = require('../lib/hubwatch');

test('hub trigger-log cursor baselines without replaying old button presses', () => {
  const logs = [{ id: 8, event: 'single_click' }, { id: 7, event: 'double_click' }];
  assert.deepEqual(newEntries(logs, null), { events: [], cursor: 8 });
  assert.deepEqual(newEntries([{ id: 9, event: 'single_click' }], 8), {
    events: [{ id: 9, event: 'single_click' }], cursor: 9,
  });
});

test('hub trigger-log events map single, double, rotation and motion payloads', () => {
  assert.deepEqual(normaliseEntry({ event: 'single_click' }), { type: 'single' });
  assert.deepEqual(normaliseEntry({ event: 'double-click' }), { type: 'double' });
  assert.deepEqual(normaliseEntry({ event: 'rotation', params: { rotate_deg: -60 } }), { type: 'rotate', degrees: -60 });
  assert.deepEqual(normaliseEntry({ event: 'motion' }), { type: 'motion' });
});

test('hub trigger-log cursor re-baselines after a hub log reset', () => {
  assert.deepEqual(newEntries([{ id: 1, event: 'motion' }], 10), { events: [], cursor: 1 });
});

test('hub watcher can stop tracking a child that was removed from the hub', () => {
  const { HubWatcher } = require('../lib/hubwatch');
  const watcher = new HubWatcher({ triggerLogs: async () => [] });
  watcher.watch('child-1', 'button');
  watcher.watch('child-2', 'motion');
  watcher.unwatch('child-1');
  assert.equal(watcher.children.has('child-1'), false);
  assert.equal(watcher.children.has('child-2'), true);
});
