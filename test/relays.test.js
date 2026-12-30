'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { relayKind, usedRelays, relayNames, mayHaveRelays } = require('../lib/relay-box');
const { Relay } = require('../lib/relays');

test('relay model detection follows Tapo Hub beta 1.0.0-beta.3', () => {
  assert.equal(mayHaveRelays({ model: 'S112' }, { device_on: false }), true);
  assert.equal(mayHaveRelays({ model: 'S110E' }, { device_on: false }), true);
  assert.equal(mayHaveRelays({ model: 'P316M' }, { device_on: false }), true);
  assert.equal(mayHaveRelays({ model: 'P110M' }, { device_on: false }), false);
  assert.equal(mayHaveRelays({ model: 'unknown' }, {}), true);
});

test('relay categories map to switch, outlet, light, fan and window covering', () => {
  assert.equal(relayKind({ category: 'plug.relaymodel.sub-plug', device_on: true }), 'switch');
  assert.equal(relayKind({ category: 'plug.relaymodel.sub-plug' }), 'switch', 'a missing state must not erase a known relay type');
  assert.equal(relayKind({ category: 'plug.powerstrip.sub-plug' }), 'plug', 'a power strip socket remains an outlet when its state is missing');
  assert.equal(relayKind({ category: 'plug.powerstrip.sub-plug', device_on: true }), 'plug');
  assert.equal(relayKind({ category: 'light.sub-bulb', device_on: true }), 'light');
  assert.equal(relayKind({ category: 'fan.sub-fan', device_on: true }), 'fan');
  assert.equal(relayKind({ category: 'plug.relaymodel.sub-motor' }), 'blind');
  assert.equal(relayKind({ category: 'new-category' }), null);
});

test('only active relays in the selected S112 mode are exposed and order is stable', () => {
  const children = [
    { device_id: 'motor', category: 'plug.relaymodel.sub-motor', position: 3 },
    { device_id: 'b', category: 'plug.relaymodel.sub-plug', device_on: false, position: 2 },
    { device_id: 'a', category: 'plug.relaymodel.sub-plug', device_on: true, position: 1 },
  ];
  assert.deepEqual(usedRelays(children, { device_mode: 'switch' }).map(c => c.device_id), ['a', 'b']);
  assert.deepEqual(usedRelays(children, { device_mode: 'motor' }).map(c => c.device_id), ['motor']);
  children[1].sub_device_mode = 'wireless_switch';
  assert.deepEqual(usedRelays(children, { device_mode: 'switch' }).map(c => c.device_id), ['a']);
});

test('relay names keep unique Tapo names and disambiguate duplicate or empty names', () => {
  const relays = [
    { device_id: 'a', nickname: 'Relay', position: 1 },
    { device_id: 'b', nickname: 'Relay', position: 2 },
    { device_id: 'c', nickname: '', position: 3 },
  ];
  assert.deepEqual([...relayNames(relays, 'S112').values()], ['Relay 1', 'Relay 2', 'S112 3']);
});

test('Relay uses the parent KLAP child transaction for control and per-channel energy', async () => {
  const calls = [];
  const parent = {
    id: 's112-parent', ip: '192.0.2.10', rec: { id: 's112-parent', model: 'S112', mac: 'AA:BB' },
    childCall: async (id, requests, options) => {
      calls.push({ id, requests, options });
      if (requests[0].method === 'set_device_info') return [{ method: 'set_device_info', error_code: 0, result: {} }];
      return [
        { method: 'get_energy_usage', error_code: 0, result: { current_power: 12345, today_energy_mwh: 4567, month_energy: 80 } },
        { method: 'get_current_power', error_code: -1001 },
        { method: 'get_emeter_data', error_code: 0, result: { power_mw: 12000 } },
      ];
    },
  };
  const relay = new Relay(parent, { device_id: 'relay-a', category: 'plug.relaymodel.sub-plug', device_on: true }, 'switch');
  await relay.setInfo({ device_on: false });
  assert.deepEqual(await relay.getEnergy(), { watts: 12, todayWh: 4.567, monthWh: 80 });
  assert.equal(calls[0].id, 'relay-a');
  assert.deepEqual(calls[0].requests[0], { method: 'set_device_info', params: { device_on: false } });
  assert.equal(calls[1].options.partial, true);
});

test('Relay energy reports missing metering as null rather than fabricated zero', async () => {
  const relay = new Relay({ rec: { model: 'S112' }, childCall: async () => [
    { method: 'get_energy_usage', error_code: -1001 },
    { method: 'get_current_power', error_code: -1001 },
    { method: 'get_emeter_data', error_code: -1001 },
  ] }, { device_id: 'relay-no-meter' }, 'switch');
  assert.deepEqual(await relay.getEnergy(), { watts: null, todayWh: null, monthWh: null });
});

test('Relay exposes cumulative-only energy from its emeter response', async () => {
  const relay = new Relay({
    rec: { model: 'S112' },
    childCall: async () => [
      { method: 'get_energy_usage', error_code: -1002 },
      { method: 'get_current_power', error_code: -1002 },
      { method: 'get_emeter_data', error_code: 0, result: { power_mw: 4200, total_wh: 765 } },
    ],
  }, { device_id: 'relay-cumulative-only' }, 'switch');
  assert.deepEqual(await relay.getEnergy(), {
    watts: 4.2, todayWh: null, monthWh: null, cumulativeWh: 765,
  });
});

