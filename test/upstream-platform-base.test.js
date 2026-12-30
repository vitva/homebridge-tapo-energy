'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('pinned Tapo Hub beta.3 runtime base loads with Energy Edition platform identity', () => {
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
