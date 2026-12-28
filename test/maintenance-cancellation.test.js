'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EnergyStore } = require('../lib/energy');
const {
  enqueueMaintenanceRequest,
  cancelMaintenanceRequest,
  getMaintenanceStatus,
  recoverInterruptedMaintenanceRequests,
} = require('../lib/maintenance');

function temporaryDirectory(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('pending maintenance action is visible and can be cancelled before the next poll', () => {
  const directory = temporaryDirectory('tapo-maintenance-cancel-');
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.save(true);

    enqueueMaintenanceRequest(directory, 'resetAccumulation');
    assert.equal(getMaintenanceStatus(directory).actions.find(a => a.id === 'resetAccumulation').status, 'pending');

    const cancelled = cancelMaintenanceRequest(directory, 'resetAccumulation');
    assert.equal(cancelled.success, true);
    assert.equal(getMaintenanceStatus(directory).actions.find(a => a.id === 'resetAccumulation').status, 'idle');

    store.counter('plug-1');
    assert.equal(store.counters.get('plug-1').totalWh, 100);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('cancelling one action does not remove another pending action', () => {
  const directory = temporaryDirectory('tapo-maintenance-isolated-');
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.record('plug-1', { watts: 100, todayWh: 10, monthWh: 100 }, 100);
    store.save(true);

    enqueueMaintenanceRequest(directory, 'resetAccumulation');
    enqueueMaintenanceRequest(directory, 'clearHistory');
    assert.equal(cancelMaintenanceRequest(directory, 'resetAccumulation').success, true);

    const states = getMaintenanceStatus(directory).actions;
    assert.equal(states.find(a => a.id === 'resetAccumulation').status, 'idle');
    assert.equal(states.find(a => a.id === 'clearHistory').status, 'pending');

    store.counter('plug-1');
    assert.equal(store.counters.get('plug-1').totalWh, 100);
    assert.equal(store.rows.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a claimed action is reported as processing and cannot be cancelled', () => {
  const directory = temporaryDirectory('tapo-maintenance-processing-');
  try {
    enqueueMaintenanceRequest(directory, 'deleteAllData');
    const pending = path.join(directory, 'delete-all-data.request');
    const processing = pending + '.processing';
    fs.renameSync(pending, processing);

    const status = getMaintenanceStatus(directory).actions.find(a => a.id === 'deleteAllData');
    assert.equal(status.status, 'processing');
    const cancelled = cancelMaintenanceRequest(directory, 'deleteAllData');
    assert.equal(cancelled.success, false);
    assert.equal(cancelled.status, 'processing');
    assert.equal(fs.existsSync(processing), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('interrupted processing request is recovered as pending and remains cancellable', () => {
  const directory = temporaryDirectory('tapo-maintenance-recovery-');
  try {
    enqueueMaintenanceRequest(directory, 'clearHistory');
    const pending = path.join(directory, 'clear-history.request');
    fs.renameSync(pending, pending + '.processing');
    recoverInterruptedMaintenanceRequests(directory);
    assert.equal(fs.existsSync(pending), true);
    assert.equal(fs.existsSync(pending + '.processing'), false);
    assert.equal(cancelMaintenanceRequest(directory, 'clearHistory').success, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('completed action is consumed once and its completion is reported', () => {
  const directory = temporaryDirectory('tapo-maintenance-completed-');
  try {
    const store = new EnergyStore(directory);
    const counter = store.counter('plug-1');
    counter.update({ todayWh: 10, monthWh: 100 }, new Date(2026, 11, 25));
    store.save(true);
    enqueueMaintenanceRequest(directory, 'resetAccumulation');

    store.counter('plug-1');
    assert.equal(store.counters.get('plug-1').totalWh, 100);
    const status = getMaintenanceStatus(directory);
    assert.equal(status.actions.find(a => a.id === 'resetAccumulation').status, 'idle');
    assert.equal(status.lastCompleted.action, 'resetAccumulation');
    assert.equal(fs.existsSync(path.join(directory, 'reset-accumulation.request.processing')), false);

    store.counter('plug-1');
    assert.equal(store.counters.get('plug-1').totalWh, 100);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown action cannot be cancelled or used to select an arbitrary file', () => {
  const directory = temporaryDirectory('tapo-maintenance-invalid-');
  try {
    const result = cancelMaintenanceRequest(directory, '../../energy.json');
    assert.equal(result.success, false);
    assert.equal(result.status, 'invalid');
    assert.equal(fs.existsSync(path.join(directory, 'energy.json')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('duplicate enqueue is rejected without replacing the original request', () => {
  const directory = temporaryDirectory('tapo-maintenance-duplicate-');
  try {
    enqueueMaintenanceRequest(directory, 'resetAccumulation', new Date('2026-12-25T10:00:00.000Z'));
    assert.throws(() => enqueueMaintenanceRequest(directory, 'resetAccumulation', new Date('2026-12-25T10:01:00.000Z')), /ожидает|выполняется/);
    const status = getMaintenanceStatus(directory).actions.find(a => a.id === 'resetAccumulation');
    assert.equal(status.status, 'pending');
    assert.equal(status.requestedAt, '2026-12-25T10:00:00.000Z');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('failed maintenance action is restored to pending instead of being silently lost', () => {
  const directory = temporaryDirectory('tapo-maintenance-failure-');
  try {
    const store = new EnergyStore(directory);
    enqueueMaintenanceRequest(directory, 'clearHistory');
    store.clearHistory = () => { throw new Error('simulated file failure'); };
    assert.throws(() => store.counter('plug-1'), /simulated file failure/);
    const status = getMaintenanceStatus(directory).actions.find(a => a.id === 'clearHistory');
    assert.equal(status.status, 'pending');
    assert.equal(fs.existsSync(path.join(directory, 'clear-history.request.processing')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
