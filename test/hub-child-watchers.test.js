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
