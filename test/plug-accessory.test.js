'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PlugAccessory } = require('../accessories/plug');

function fixture() {
  const Service = { AccessoryInformation: 'AccessoryInformation', Outlet: 'Outlet' };
  const Characteristic = { Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision', On: 'On', OutletInUse: 'OutletInUse' };
  const hap = {
    Service, Characteristic,
    HapStatusError: class extends Error {},
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  };
  const services = new Map();
  const accessory = {
    displayName: 'Plug',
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
  const platform = { api: { hap }, log: { warn() {}, info() {}, debug() {} }, devicePolled() {}, config: {} };
  const device = { setInfo: async () => {}, info: {} };
  return new PlugAccessory(platform, accessory, device);
}

test('plug does not fabricate off or not-in-use when device_on is absent', () => {
  const handler = fixture();
  const on = handler.svc.getCharacteristic('On');
  const inUse = handler.svc.getCharacteristic('OutletInUse');
  assert.throws(() => on.getter(), /-70402/);
  assert.throws(() => inUse.getter(), /-70402/);
  handler.update({ device_on: true });
  assert.equal(on.getter(), true);
  assert.equal(inUse.getter(), true);
  handler.update({ nickname: 'missing state' });
  assert.throws(() => on.getter(), /-70402/);
  assert.throws(() => inUse.getter(), /-70402/);
});

test('failed plug command does not publish the requested state', async () => {
  const handler = fixture();
  handler.update({ device_on: false });
  handler.device.setInfo = async () => { throw new Error('device offline'); };
  await assert.rejects(handler.svc.getCharacteristic('On').setter(true), /-70402/);
  assert.equal(handler.readOn(), false);
});

test('plug immediately clears In Use when switched off after an energy reading', async () => {
  const handler = fixture();
  handler.update({ device_on: true });
  handler.updateEnergy({ watts: 35 });
  assert.equal(handler.readInUse(), true);
  handler.device.lastEnergy = Date.now();
  await handler.svc.getCharacteristic('On').setter(false);
  assert.equal(handler.readInUse(), false);
  assert.equal(handler.device.lastEnergy, 0);
});

test('metered plug waits for a fresh power sample after switching on', async () => {
  const handler = fixture();
  handler.update({ device_on: false });
  handler.updateEnergy({ watts: 0 });
  await handler.svc.getCharacteristic('On').setter(true);
  assert.equal(handler.readInUse(), false, 'do not reuse the previous zero-watt sample');
  assert.equal(handler.device.lastEnergy, 0);
  handler.updateEnergy({ watts: 28 });
  assert.equal(handler.readInUse(), true);
});

test('metered plug clears In Use on a polled transition to off', () => {
  const handler = fixture();
  handler.update({ device_on: true });
  handler.updateEnergy({ watts: 28 });
  assert.equal(handler.readInUse(), true);
  handler.update({ device_on: false });
  assert.equal(handler.readInUse(), false);
});
