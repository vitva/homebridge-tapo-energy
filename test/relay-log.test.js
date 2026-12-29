'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitize, changes, isBeta } = require('../lib/relay-log');

test('relay diagnostics remove names, ids, network and account secrets recursively', () => {
  const raw = {
    device_id: 'private-id', mac: '34-EA-34-5A-C0-01', nickname: 'Kitchen',
    ip: '192.168.1.4', email: 'person@example.com', latitude: 50, longitude: 8,
    category: 'plug.relaymodel.sub-plug', device_on: true, current_pos: 35,
    unknown: 'AA:BB:CC:DD:EE:FF', nested: { owner_id: 'secret', fw_ver: '1.2.3' },
  };
  assert.deepEqual(sanitize(raw), {
    category: 'plug.relaymodel.sub-plug', device_on: true, current_pos: 35,
    unknown: '(hidden)', nested: { fw_ver: '1.2.3' },
  });
});

test('relay diagnostics suppress changing noise and only return real state differences', () => {
  assert.deepEqual(changes({ device_on: true, on_time: 1 }, { device_on: false, on_time: 9 }), { device_on: false });
  assert.equal(changes({ device_on: true, on_time: 1 }, { device_on: true, on_time: 2 }), null);
  assert.equal(isBeta('0.1.10-beta.104'), true);
  assert.equal(isBeta('0.1.10'), false);
});
