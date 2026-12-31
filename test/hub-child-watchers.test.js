'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TapoHubPlatform } = require('../platform.base');

test('removed H100 children stop log polling and resume when paired again', async () => {
  const calls = [];
  const watcher = {
    unwatch(id) { calls.push(['unwatch', id]); },
    watch(id, kind) { calls.push(['watch', id, kind]); },
  };
  const platform = Object.create(TapoHubPlatform.prototype);
  platform.watchers = new Map([['hub-1', watcher]]);
  platform.handlers = new Map();
  platform.log = { debug() {}, info() {}, warn() {} };
  platform.label = () => 'Hall hub';
  platform.addChildren = () => {};

  const reachable = [];
  const handler = {
    childId: 'contact-1',
    hubKind: 'contact',
    setReachable(value) { reachable.push(value); },
    updateChild() {},
  };
  // refreshChildren updates existing handlers from the fresh inventory snapshot.
  platform.handlers.set('contact-1', handler);
  const hub = {
    id: 'hub-1',
    childHandlers: [handler],
    listFails: 0,
    getChildren: async () => Object.assign([], { complete: true }),
  };

  await platform.refreshChildren(hub);
  assert.deepEqual(calls, [['unwatch', 'contact-1']]);
  assert.deepEqual(reachable, [false]);

  hub.getChildren = async () => Object.assign([{
    device_id: 'contact-1', status: 'online',
  }], { complete: true });
  await platform.refreshChildren(hub);

  assert.deepEqual(calls, [
    ['unwatch', 'contact-1'],
    ['watch', 'contact-1', 'contact'],
  ]);
  assert.deepEqual(reachable, [false, true]);
});

test('incomplete hub child inventories do not mutate confirmed accessory state', async () => {
  const calls = [];
  const platform = Object.create(TapoHubPlatform.prototype);
  platform.watchers = new Map();
  platform.handlers = new Map();
  platform.log = { debug() {}, info() {}, warn() {} };
  platform.label = () => 'Hall hub';
  platform.addChildren = (_hub, children) => calls.push(['add', children.length]);

  const reachable = [];
  const updates = [];
  const handler = {
    childId: 'contact-1',
    hubKind: 'contact',
    setReachable(value) { reachable.push(value); },
    updateChild(value) { updates.push(value); },
  };
  platform.handlers.set('contact-1', handler);
  const hub = {
    id: 'hub-1',
    childHandlers: [handler],
    listFails: 0,
    getChildren: async () => Object.assign([{
      device_id: 'partial-new-child', status: 'online',
    }], { complete: false }),
  };

  await platform.refreshChildren(hub);
  assert.deepEqual(calls, [], 'partial rows are not admitted');
  assert.deepEqual(reachable, [], 'confirmed child reachability is left unchanged');
  assert.deepEqual(updates, [], 'confirmed child state is left unchanged');
  assert.equal(hub.listFails, 1, 'the incomplete snapshot is retried');
});

test('initial hub setup rejects an incomplete child inventory', async () => {
  const calls = [];
  const platform = Object.create(TapoHubPlatform.prototype);
  platform.overrides = new Map();
  platform.api = { hap: {} };
  platform.uuid = id => id;
  platform.unregister = (...args) => calls.push(['unregister', ...args]);
  platform.label = () => 'Hall hub';
  platform.addChildren = (_hub, children) => calls.push(['add', children.length]);

  const hub = {
    id: 'hub-1',
    info: { device_id: 'hub-1' },
    getChildren: async () => Object.assign([{
      device_id: 'partial-child', status: 'online',
    }], { complete: false }),
  };

  await assert.rejects(platform.setupHub(hub), /incomplete child inventory/);
  assert.deepEqual(calls, [], 'partial children are not admitted or used to change accessories');
  assert.equal(hub.known, undefined);
});

test('repeated incomplete hub inventories never mark confirmed children unreachable', async () => {
  const reachable = [];
  const platform = Object.create(TapoHubPlatform.prototype);
  platform.watchers = new Map();
  platform.handlers = new Map();
  platform.log = { debug() {}, info() {}, warn() {} };
  platform.label = () => 'Hall hub';
  platform.addChildren = () => { throw new Error('partial inventory must not be admitted'); };
  const handler = {
    childId: 'contact-1',
    fromList: true,
    hubKind: 'contact',
    setReachable(value) { reachable.push(value); },
    updateChild() { throw new Error('partial inventory must not update confirmed state'); },
  };
  platform.handlers.set('contact-1', handler);
  const hub = {
    id: 'hub-incomplete-repeat',
    childHandlers: [handler],
    listFails: 0,
    getChildren: async () => Object.assign([{
      device_id: 'partial-new-child', status: 'online',
    }], { complete: false }),
  };

  for (let i = 0; i < 5; i++) await platform.refreshChildren(hub);
  assert.equal(hub.listFails, 5);
  assert.deepEqual(reachable, [], 'incomplete snapshots never change confirmed reachability');
});
