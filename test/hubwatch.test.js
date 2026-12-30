'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { newEntries, normaliseEntry, HubWatcher } = require('../lib/hubwatch');

test('hub trigger-log cursor baselines without replaying old button presses', () => {
  const logs = [{ id: 8, event: 'single_click' }, { id: 7, event: 'double_click' }];
  assert.deepEqual(newEntries(logs, null), { events: [], cursor: 8 });
  assert.deepEqual(newEntries([{ id: 9, event: 'single_click' }], 8), {
    events: [{ id: 9, event: 'single_click' }], cursor: 9,
  });
});

test('hub trigger-log events map button, rotation and motion payloads', () => {
  assert.deepEqual(normaliseEntry({ event: 'single_click' }), { type: 'single' });
  assert.deepEqual(normaliseEntry({ event: 'double-click' }), { type: 'double' });
  assert.deepEqual(normaliseEntry({ event: 'rotation', params: { rotate_deg: -60 } }), { type: 'rotate', degrees: -60 });
  assert.deepEqual(normaliseEntry({ event: 'motion' }), { type: 'motion' });
});

test('H100 contact, leak and presence log entries become real state events', () => {
  const cases = [
    ['open', { open: true }],
    ['close', { open: false }],
    ['water_leak', { water_leak_status: 'water_leak' }],
    ['water_dry', { water_leak_status: 'water_dry' }],
    ['human_presence', { human_presence: true }],
    ['human_absence', { human_presence: false }],
  ];
  for (const [event, state] of cases) {
    assert.deepEqual(normaliseEntry({ event }), { type: 'state', state }, event);
  }
  assert.equal(normaliseEntry({ event: 'keep_open' }).type, 'other');
});

test('watcher forwards decoded H100 sensor state from trigger logs to the accessory handler', async () => {
  let calls = 0;
  let logs = [];
  const hub = {
    async triggerLogs() {
      calls++;
      return logs;
    },
  };
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  const watcher = new HubWatcher(hub);
  watcher.watch('contact-1', 'contact');
  const received = [];
  watcher.on('event', event => received.push(event));
  try {
    await watcher.pollOnce(); // establish the cursor without replaying old entries
    logs = [{ id: 1, event: 'open', timestamp: 123 }];
    now += 801;
    await watcher.pollOnce();
  } finally {
    Date.now = originalNow;
  }
  assert.equal(calls, 2);
  assert.deepEqual(received, [{
    childId: 'contact-1', id: 1, timestamp: 123,
    raw: { id: 1, event: 'open', timestamp: 123 },
    type: 'state', state: { open: true },
  }]);
});

test('contact, leak and presence trigger logs are rate-limited to the sensor cadence', async () => {
  let calls = 0;
  const watcher = new HubWatcher({ triggerLogs: async () => { calls++; return []; } });
  watcher.watch('contact-1', 'contact');
  await watcher.pollOnce();
  await watcher.pollOnce();
  assert.equal(calls, 1);
});

test('hub trigger-log cursor re-baselines after a hub log reset', () => {
  assert.deepEqual(newEntries([{ id: 1, event: 'motion' }], 10), { events: [], cursor: 1 });
});

test('hub watcher can stop tracking a child that was removed from the hub', () => {
  const watcher = new HubWatcher({ triggerLogs: async () => [] });
  watcher.watch('child-1', 'button');
  watcher.watch('child-2', 'motion');
  watcher.unwatch('child-1');
  assert.equal(watcher.children.has('child-1'), false);
  assert.equal(watcher.children.has('child-2'), true);
});


test('stopping a watcher during an in-flight poll prevents late events and timer rescheduling', async () => {
  let resolveLogs;
  const watcher = new HubWatcher({
    triggerLogs: () => new Promise(resolve => { resolveLogs = resolve; }),
  });
  watcher.watch('button-1', 'button');
  const received = [];
  watcher.on('event', event => received.push(event));
  watcher.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveLogs, 'function');
  watcher.stop();
  resolveLogs([{ id: 1, event: 'single_click' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, []);
  assert.equal(watcher.timer, null);
  assert.equal(watcher.running, false);
});


test('unwatching a child during an in-flight poll suppresses late events', async () => {
  let resolveLogs;
  const watcher = new HubWatcher({
    triggerLogs: () => new Promise(resolve => { resolveLogs = resolve; }),
  });
  watcher.watch('contact-1', 'contact');
  const received = [];
  watcher.on('event', event => received.push(event));
  const pending = watcher.pollOnce();
  await new Promise(resolve => setImmediate(resolve));
  watcher.unwatch('contact-1');
  resolveLogs([{ id: 1, event: 'open' }]);
  await pending;
  assert.deepEqual(received, []);
});

test('stopping during a rejected in-flight poll suppresses late offline and error events', async () => {
  let rejectLogs;
  const watcher = new HubWatcher({
    triggerLogs: () => new Promise((resolve, reject) => { rejectLogs = reject; }),
  });
  watcher.watch('button-1', 'button');
  let offline = 0;
  let errors = 0;
  watcher.on('offline', () => offline++);
  watcher.on('error', () => errors++);
  const pending = watcher.pollOnce();
  await new Promise(resolve => setImmediate(resolve));
  watcher.stop();
  rejectLogs(new Error('late failure'));
  await pending;
  assert.equal(offline, 0);
  assert.equal(errors, 0);
  assert.equal(watcher.failures, 0);
});


test('unwatching one child during a poll does not starve the remaining watched children', async () => {
  let resolveFirst;
  const calls = [];
  const watcher = new HubWatcher({
    triggerLogs: (id) => {
      calls.push(id);
      if (id === 'removed-child') return new Promise(resolve => { resolveFirst = resolve; });
      return Promise.resolve([]);
    },
  });
  watcher.watch('removed-child', 'button');
  watcher.watch('remaining-child', 'button');
  const pending = watcher.pollOnce();
  await new Promise(resolve => setImmediate(resolve));
  watcher.unwatch('removed-child');
  resolveFirst([]);
  await pending;
  assert.deepEqual(calls, ['removed-child', 'remaining-child']);
  assert.equal(watcher.children.has('remaining-child'), true);
});

test('a trigger-log failure for one H100 child does not starve other children', async () => {
  const calls = [];
  const watcher = new HubWatcher({
    triggerLogs: async id => {
      calls.push(id);
      if (id === 'unreachable-child') throw new Error('temporary network failure');
      return [{ id: 1, event: 'single_click', timestamp: 456 }];
    },
  });
  watcher.watch('unreachable-child', 'button');
  watcher.watch('available-child', 'button');
  // The first trigger-log response seeds a cursor; start this child after that baseline.
  watcher.children.get('available-child').cursor = 0;
  const received = [];
  const errors = [];
  watcher.on('event', event => received.push(event));
  watcher.on('error', error => errors.push(error));

  await watcher.pollOnce();

  assert.deepEqual(calls, ['unreachable-child', 'available-child']);
  assert.equal(errors.length, 1);
  assert.deepEqual(received.map(event => [event.childId, event.type]), [['available-child', 'single']]);
  assert.equal(watcher.children.get('available-child').cursor, 1);
});

test('H100 watcher reports its event stream online after repeated failures recover', async () => {
  let available = false;
  const watcher = new HubWatcher({
    triggerLogs: async () => {
      if (!available) throw new Error('temporary network failure');
      return [];
    },
  });
  watcher.watch('button-1', 'button');
  let offline = 0;
  let online = 0;
  watcher.on('error', () => {});
  watcher.on('offline', () => offline++);
  watcher.on('online', () => online++);

  await watcher.pollOnce();
  await watcher.pollOnce();
  await watcher.pollOnce();
  assert.equal(offline, 1);
  assert.equal(online, 0);

  available = true;
  await watcher.pollOnce();
  assert.equal(online, 1);
  assert.equal(watcher.failures, 0);
});
