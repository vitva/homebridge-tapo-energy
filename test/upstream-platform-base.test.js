'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('Tapo Hub 1.0.0-beta.4 development runtime base loads with Energy Edition platform identity', () => {
  const base = require('../platform.base');
  assert.equal(typeof base.TapoHubPlatform, 'function');
  assert.equal(base.PLUGIN, 'homebridge-tapo-energy');
  assert.equal(base.PLATFORM, 'TapoEnergy');
});

test('pinned Tapo Hub device model exposes the shared Tapo and Kasa device factory', () => {
  const device = require('../lib/device');
  assert.equal(typeof device.createDevice, 'function');
  assert.equal(typeof device.kindOf, 'function');
  assert.equal(typeof device.unsupportedReason, 'function');
});

test('Energy Edition runtime is an adapter over the pinned upstream platform', () => {
  const { TapoEnergyRuntime, configuredAccounts } = require('../platform.energy-base');
  const upstream = require('../platform.base');
  assert.equal(Object.getPrototypeOf(TapoEnergyRuntime.prototype), upstream.TapoHubPlatform.prototype);
  assert.deepEqual(configuredAccounts({ email: 'owner@example.com', password: 'local-pass' }), [
    { email: 'owner@example.com', password: 'local-pass', name: 'owner@example.com' },
  ]);
  assert.deepEqual(configuredAccounts({ accounts: [{ email: 'one@example.com', password: 'p1' }, { email: 'two@example.com', password: 'p2' }] }), [
    { email: 'one@example.com', password: 'p1', name: 'one@example.com' },
    { email: 'two@example.com', password: 'p2', name: 'two@example.com' },
  ]);
});


test('plugin entrypoint registers the Energy Edition adapter, not the legacy runtime', () => {
  const { TapoEnergyRuntime } = require('../platform.energy-base');
  let registered;
  require('../index')({ registerPlatform: (...args) => { registered = args; } });
  assert.deepEqual(registered.slice(0, 2), ['homebridge-tapo-energy', 'TapoEnergy']);
  assert.strictEqual(registered[2], TapoEnergyRuntime);
});
