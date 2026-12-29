'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FanAccessory } = require('../accessories/fan');

test('KS240 fan does not publish an initial off state before the first reading', () => {
  const Service = { Fanv2: 'Fanv2', AccessoryInformation: 'AccessoryInformation' };
  const Characteristic = {
    Active: 'Active',
    RotationSpeed: 'RotationSpeed',
    Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision',
  };
  const hap = {
    Service, Characteristic,
    HapStatusError: class extends Error { constructor(status) { super(String(status)); this.status = status; } },
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  };
  const service = {
    chars: new Map(),
    getCharacteristic(key) {
      if (!this.chars.has(key)) this.chars.set(key, {
        value: undefined,
        onGet(fn) { this.getter = fn; return this; },
        onSet(fn) { this.setter = fn; return this; },
        setProps() { return this; },
      });
      return this.chars.get(key);
    },
    updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; },
  };
  const accessory = { displayName: 'Fan', getService: () => null, addService: () => service };
  const platform = { api: { hap }, log: { warn() {} }, devicePolled() {} };
  const device = { setInfo: async () => {} };
  const handler = new FanAccessory(platform, accessory, device);
  const active = service.getCharacteristic(Characteristic.Active);
  assert.throws(() => active.getter(), error => error.status === -70402);
  handler.update({ device_on: true });
  assert.equal(active.getter(), 1);
  handler.update({ device_id: 'fan-1' });
  assert.throws(() => active.getter(), error => error.status === -70402);
});


test('failed KS240 fan command keeps the last confirmed state', async () => {
  const Service = { Fanv2: 'Fanv2', AccessoryInformation: 'AccessoryInformation' };
  const Characteristic = { Active: 'Active', RotationSpeed: 'RotationSpeed', Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision' };
  const hap = { Service, Characteristic, HapStatusError: class extends Error { constructor(status) { super(String(status)); this.status = status; } }, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } };
  const service = { chars: new Map(), getCharacteristic(key) { if (!this.chars.has(key)) this.chars.set(key, { onGet(fn) { this.getter = fn; return this; }, onSet(fn) { this.setter = fn; return this; }, setProps() { return this; } }); return this.chars.get(key); }, updateCharacteristic() {} };
  const accessory = { displayName: 'Fan', getService: () => null, addService: () => service };
  const device = { setInfo: async () => {} };
  const handler = new FanAccessory({ api: { hap }, log: { warn() {} }, devicePolled() {} }, accessory, device);
  handler.update({ device_on: true, fan_speed_level: 2 });
  device.setInfo = async () => { throw new Error('device offline'); };
  await assert.rejects(handler.apply({ on: false }), error => error.status === -70402);
  assert.equal(handler.state.on, true);
  assert.equal(handler.readActive(), 1);
});
