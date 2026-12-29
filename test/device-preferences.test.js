'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const configSchema = require('../config.schema.json');
const {
  DEVICE_ENTITY_TYPES,
  normalizeDevicePreferences,
  getDevicePreference,
  shouldPublishDevice,
  getDeviceEntityType,
} = require('../lib/device-preferences');

test('config schema exposes every entity type accepted by device preferences', () => {
  assert.deepEqual(configSchema.schema.properties.devices.items.properties.entity.enum, DEVICE_ENTITY_TYPES);
});

test('device preference defaults keep discovered devices visible with automatic entity', () => {
  const preferences = normalizeDevicePreferences([]);
  assert.deepEqual(getDevicePreference(preferences, 'device-1'), {
    id: 'device-1', hidden: false, keepHomeKit: false, publishAlarmSwitch: false, garageSensorId: '', entity: 'auto',
  });
  assert.equal(shouldPublishDevice(preferences, 'device-1'), true);
  assert.equal(getDeviceEntityType(preferences, 'device-1'), 'auto');
});

test('hidden preference affects publication only and remains keyed by stable device id', () => {
  const preferences = normalizeDevicePreferences([
    { id: ' device-1 ', hidden: true, entity: 'outlet', name: 'Kitchen plug' },
  ]);
  assert.equal(shouldPublishDevice(preferences, 'device-1'), false);
  assert.deepEqual(getDevicePreference(preferences, 'device-1'), {
    id: 'device-1', hidden: true, keepHomeKit: false, publishAlarmSwitch: false, garageSensorId: '', entity: 'outlet', name: 'Kitchen plug',
  });
  assert.equal(shouldPublishDevice(preferences, 'device-2'), true);
});

test('unsupported entity values safely fall back to automatic detection', () => {
  const preferences = normalizeDevicePreferences([
    { id: 'device-1', entity: 'arbitrary-service', hidden: false },
  ]);
  assert.equal(getDeviceEntityType(preferences, 'device-1'), 'auto');
  assert.ok(DEVICE_ENTITY_TYPES.includes('valve'));
  assert.ok(DEVICE_ENTITY_TYPES.includes('fan'));
});

test('invalid and duplicate entries are handled deterministically', () => {
  const preferences = normalizeDevicePreferences([
    null,
    {},
    { id: 12, hidden: true },
    { id: 'device-1', hidden: true },
    { id: 'device-1', hidden: false, entity: 'lightbulb' },
  ]);
  assert.equal(preferences.size, 1);
  assert.equal(shouldPublishDevice(preferences, 'device-1'), true);
  assert.equal(getDeviceEntityType(preferences, 'device-1'), 'lightbulb');
});

test('keepHomeKit is an explicit per-device override and defaults to false', () => {
  const preferences = normalizeDevicePreferences([{ id: 'relay-1', keepHomeKit: true }]);
  assert.equal(getDevicePreference(preferences, 'relay-1').keepHomeKit, true);
  assert.equal(getDevicePreference(preferences, 'relay-2').keepHomeKit, false);
});

test('H100 additional automation switch preference defaults off and can be enabled', () => {
  assert.equal(getDevicePreference(normalizeDevicePreferences([]), 'h100').publishAlarmSwitch, false);
  assert.equal(getDevicePreference(normalizeDevicePreferences([{ id: 'h100', publishAlarmSwitch: true }]), 'h100').publishAlarmSwitch, true);
});

test('garageSensorId is preserved as an optional S110E contact sensor binding', () => {
  const preferences = normalizeDevicePreferences([{ id: 's110e', garageSensorId: 't110-child' }]);
  assert.equal(getDevicePreference(preferences, 's110e').garageSensorId, 't110-child');
  assert.equal(getDevicePreference(preferences, 'other').garageSensorId, '');
});
