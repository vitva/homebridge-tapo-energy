'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DeviceScheduler } = require('../lib/device-scheduler');

const tick = () => new Promise(resolve => setImmediate(resolve));

test('per-device loops run independently: a slow poll does not block another device', async () => {
  const started = [];
  let releaseSlow;
  const slowPending = new Promise(resolve => { releaseSlow = resolve; });
  let fastDone;
  const fastFinished = new Promise(resolve => { fastDone = resolve; });
  const scheduler = new DeviceScheduler({
    poll: async device => {
      started.push(device.id);
      if (device.id === 'slow') await slowPending;
      else fastDone();
    },
    intervalFor: () => 60_000,
  });
  const slow = { id: 'slow' };
  const fast = { id: 'fast' };
  scheduler.schedule(slow);
  scheduler.schedule(fast);
  await fastFinished;
  assert.deepEqual(started.sort(), ['fast', 'slow']);
  assert.equal(scheduler.running.has('slow'), true);
  assert.equal(scheduler.running.has('fast'), false);
  releaseSlow();
  await tick();
  scheduler.stop();
});

test('one device never has overlapping polls and reschedules after completion', async () => {
  let release;
  let calls = 0;
  let active = 0;
  let maximum = 0;
  const scheduler = new DeviceScheduler({
    poll: async () => {
      calls++;
      active++;
      maximum = Math.max(maximum, active);
      if (calls === 1) await new Promise(resolve => { release = resolve; });
      active--;
    },
    intervalFor: () => 60_000,
  });
  const device = { id: 'one' };
  scheduler.schedule(device);
  await tick();
  scheduler.schedule(device);
  assert.equal(calls, 1);
  release();
  await tick();
  assert.equal(maximum, 1);
  assert.equal(scheduler.timers.has('one'), true);
  scheduler.stop();
});

test('failed device polls use retry policy and reset failure count after recovery', async () => {
  const delays = [];
  let calls = 0;
  const scheduler = new DeviceScheduler({
    poll: async () => {
      calls++;
      if (calls === 1) throw new Error('offline');
    },
    intervalFor: () => 60_000,
    retryFor: (_device, failures) => { delays.push(failures); return 60_000; },
  });
  const device = { id: 'retry' };
  scheduler.schedule(device);
  while (calls < 1) await tick();
  // Let the first run's finally block enqueue its retry timer.
  await tick();
  assert.deepEqual(delays, [1]);
  scheduler.cancel(device);
  scheduler.schedule(device);
  while (calls < 2) await tick();
  await tick();
  assert.equal(scheduler.failures.get('retry'), 0);
  scheduler.stop();
});

test('stopping scheduler clears timers and prevents late rescheduling', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const scheduler = new DeviceScheduler({
    poll: async () => pending,
    intervalFor: () => 1000,
  });
  const device = { id: 'pending' };
  scheduler.schedule(device);
  await tick();
  scheduler.stop();
  release();
  await tick();
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.stopped, true);
});
