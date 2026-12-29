'use strict';

const DEVICE_ENTITY_TYPES = Object.freeze([
  'auto',
  'outlet',
  'lightbulb',
  'switch',
  'fan',
  'valve',
  'motion',
  'contact',
  'leak',
  'climate',
  'presence',
  'temperature',
  'humidity',
  'button',
  'alarm',
]);

const ENTITY_TYPE_SET = new Set(DEVICE_ENTITY_TYPES);

/**
 * Convert the user-editable per-device settings into a stable lookup map.
 *
 * The settings are intentionally independent of energy counters and archive
 * state: hiding an accessory must never remove a device from energy polling.
 */
function normalizeDevicePreferences(entries) {
  const result = new Map();
  if (!Array.isArray(entries)) {
    return result;
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) {
      continue;
    }

    const preference = {
      id,
      hidden: entry.hidden === true,
      keepHomeKit: entry.keepHomeKit === true,
      publishAlarmSwitch: entry.publishAlarmSwitch === true,
      garageSensorId: typeof entry.garageSensorId === 'string' ? entry.garageSensorId.trim() : '',
      entity: ENTITY_TYPE_SET.has(entry.entity) ? entry.entity : 'auto',
    };
    if (typeof entry.name === 'string' && entry.name.trim()) {
      preference.name = entry.name.trim();
    }
    result.set(id, preference);
  }

  return result;
}

function getDevicePreference(preferences, deviceId) {
  const id = typeof deviceId === 'string' ? deviceId.trim() : '';
  const stored = id && preferences instanceof Map ? preferences.get(id) : null;
  return stored ? { ...stored } : { id, hidden: false, keepHomeKit: false, publishAlarmSwitch: false, garageSensorId: '', entity: 'auto' };
}

function shouldPublishDevice(preferences, deviceId) {
  return !getDevicePreference(preferences, deviceId).hidden;
}

function getDeviceEntityType(preferences, deviceId) {
  return getDevicePreference(preferences, deviceId).entity;
}

module.exports = {
  DEVICE_ENTITY_TYPES,
  normalizeDevicePreferences,
  getDevicePreference,
  shouldPublishDevice,
  getDeviceEntityType,
};
