'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SimpleAccessory } = require('../accessories/simple');

function fixture() {
  const characteristics = new Map();
  const services = new Map();
  const Service = { Fan: 'Fan', Switch: 'Switch', Valve: 'Valve', AccessoryInformation: 'AccessoryInformation' };
  const Characteristic = {
    On: 'On',
    Active: Object.assign('Active', { ACTIVE: 1, INACTIVE: 0 }),
    InUse: Object.assign('InUse', { IN_USE: 1, NOT_IN_USE: 0 }),
    ValveType: Object.assign('ValveType', { GENERIC_VALVE: 0 }),
    Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision',
  };
  const hap = { Service, Characteristic, HapStatusError: class extends Error {}, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -1 } };
  const accessory = {
    displayName: 'Test device',
    getService: type => services.get(type),
    getServiceById: (type, subtype) => services.get(type + ':' + subtype),
    addService: (type, name, subtype) => {
      const service = {
        chars: new Map(),
        getCharacteristic(key) {
          if (!this.chars.has(key)) this.chars.set(key, {
            value: undefined,
            onGet(fn) { this.getter = fn; return this; },
            onSet(fn) { this.setter = fn; return this; },
          });
          return this.chars.get(key);
        },
        updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; },
        setCharacteristic(key, value) { this.getCharacteristic(key).value = value; },
      };
      services.set(subtype ? type + ':' + subtype : type, service);
      return service;
    },
  };
  const writes = [];
  const platform = {
    api: { hap }, log: { warn() {}, info() {}, debug() {} },
    devicePolled() {},
  };
  const device = { setInfo: async value => writes.push(value), info: {} };
  return { handler: entity => new SimpleAccessory(platform, accessory, device, entity), writes, characteristics, services, Characteristic };
}

test('fan entity exposes on/off and sends local KLAP power writes', async () => {
  const f = fixture();
  const handler = f.handler('fan');
  await handler.svc.getCharacteristic('On').setter(true);
  assert.deepEqual(f.writes, [{ device_on: true }]);
  assert.equal(handler.svc.getCharacteristic('On').value, true);
  handler.update({ device_on: false });
  assert.equal(handler.svc.getCharacteristic('On').value, false);
});

test('valve entity exposes Active, InUse and a stable generic valve type', async () => {
  const f = fixture();
  const handler = f.handler('valve');
  assert.equal(handler.svc.getCharacteristic(f.Characteristic.ValveType).getter(), 0);
  await handler.svc.getCharacteristic(f.Characteristic.Active).setter(1);
  assert.deepEqual(f.writes, [{ device_on: true }]);
  assert.equal(handler.svc.getCharacteristic(f.Characteristic.InUse).getter(), 1);
  handler.update({ device_on: false });
  assert.equal(handler.svc.getCharacteristic(f.Characteristic.Active).value, 0);
  assert.equal(handler.svc.getCharacteristic(f.Characteristic.InUse).value, 0);
});


test('simple accessories report No Response instead of inventing off when device_on is missing', async () => {
  const f = fixture();
  const handler = f.handler('switch');
  const on = handler.svc.getCharacteristic('On');
  assert.throws(() => on.getter(), /HAP status/);
  handler.update({ device_on: true });
  assert.equal(on.getter(), true);
  handler.update({ nickname: 'switch without state' });
  assert.throws(() => on.getter(), /HAP status/);
});

test('valve Active and InUse are unavailable until a boolean device_on reading exists', () => {
  const f = fixture();
  const handler = f.handler('valve');
  const active = handler.svc.getCharacteristic(f.Characteristic.Active);
  const inUse = handler.svc.getCharacteristic(f.Characteristic.InUse);
  assert.throws(() => active.getter(), /HAP status/);
  assert.throws(() => inUse.getter(), /HAP status/);
  handler.update({ device_on: true });
  assert.equal(active.getter(), 1);
  assert.equal(inUse.getter(), 1);
  handler.update({});
  assert.throws(() => active.getter(), /HAP status/);
  assert.throws(() => inUse.getter(), /HAP status/);
});

test('failed simple accessory command does not change its reported state', async () => {
  const f = fixture();
  const handler = f.handler('switch');
  handler.update({ device_on: false });
  handler.device.setInfo = async () => { throw new Error('device offline'); };
  await assert.rejects(handler.setOn(true), /HAP status/);
  assert.equal(handler.readOn(), false);
});
