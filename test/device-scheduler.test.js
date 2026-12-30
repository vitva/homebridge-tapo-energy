'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DeviceScheduler } = require('../lib/device-scheduler');

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error('timed out waiting for scheduler condition');
}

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
  await waitFor(() => !scheduler.running.has('fast'));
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
  await waitFor(() => calls === 1);
  scheduler.schedule(device);
  assert.equal(calls, 1);
  release();
  await waitFor(() => scheduler.timers.has('one'));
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
  await waitFor(() => calls >= 1 && scheduler.timers.has('retry'));
  assert.deepEqual(delays, [1]);
  scheduler.cancel(device);
  scheduler.schedule(device);
  await waitFor(() => calls >= 2 && scheduler.timers.has('retry'));
  assert.equal(scheduler.failures.get('retry'), 0);
  scheduler.stop();
});

test('cancelling an in-flight device prevents its next scheduled poll', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const scheduler = new DeviceScheduler({
    poll: async () => pending,
    intervalFor: () => 1000,
  });
  const device = { id: 'cancel-running' };
  scheduler.schedule(device);
  await waitFor(() => scheduler.running.has(device.id));
  scheduler.cancel(device);
  release();
  await tick();
  assert.equal(scheduler.timers.has(device.id), false);
  assert.equal(scheduler.cancelled.has(device.id), true);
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
  await waitFor(() => scheduler.running.has('pending'));
  scheduler.stop();
  release();
  await tick();
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.stopped, true);
});
