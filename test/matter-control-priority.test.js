'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyPlatform } = require('../platform');

test('Matter outlet OnOff handlers send a high-priority KLAP write and report the acknowledged state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-matter-control-'));
  const updates = [];
  const registrations = [];
  const matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutletType' },
    registerPlatformAccessories: async (...args) => registrations.push(args),
    updateAccessoryState: async (...args) => updates.push(args),
    unregisterPlatformAccessories: async () => {},
  };
  const platform = new TapoEnergyPlatform(
    { info() {}, warn() {}, error() {}, debug() {} },
    { publishEnergy: false },
    {
      matter,
      isMatterEnabled: () => true,
      hap: { uuid: { generate: value => 'uuid:' + value } },
      user: { storagePath: () => directory },
      on() {},
    },
  );
  const sends = [];
  const dev = {
    id: 'plug-1', name: 'Test plug', model: 'P110M', mac: 'AABBCC',
    powerCapable: true, info: { device_on: false }, reading: { watts: 12.5 },
    transport: { send: async (request, options) => {
      sends.push({ request, options });
      return { error_code: 0 };
    } },
  };
  platform.devices.set(dev.id, dev);
  try {
    await platform.syncMatterDeviceAccessories(new Set());
    assert.equal(registrations.length, 1);
    const accessory = registrations[0][2][0];
    await accessory.handlers.onOff.on();
    assert.deepEqual(sends[0].options, { priority: 'control' });
    assert.equal(sends[0].request.params.device_on, true);
    assert.deepEqual(updates.at(-1), [accessory.UUID, 'onOff', { onOff: true }]);
    assert.equal(dev.info.device_on, true);
  } finally {
    platform.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('Matter commands to separate devices execute concurrently on their independent KLAP sessions', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-matter-multi-control-'));
  const registrations = [];
  const updates = [];
  const matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (...args) => registrations.push(args),
    updateAccessoryState: async (...args) => updates.push(args),
    unregisterPlatformAccessories: async () => {},
  };
  const platform = new TapoEnergyPlatform(
    { info() {}, warn() {}, error() {}, debug() {} },
    { publishEnergy: false },
    {
      matter,
      isMatterEnabled: () => true,
      hap: { uuid: { generate: value => 'uuid:' + value } },
      user: { storagePath: () => directory },
      on() {},
    },
  );
  let active = 0, maximum = 0;
  const makeDevice = id => ({
    id, name: id, model: 'P110M', mac: id, powerCapable: true,
    info: { device_on: false }, reading: { watts: 5 },
    transport: { send: async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return { error_code: 0 };
    } },
  });
  try {
    platform.devices.set('plug-a', makeDevice('plug-a'));
    platform.devices.set('plug-b', makeDevice('plug-b'));
    await platform.syncMatterDeviceAccessories(new Set());
    const accessories = registrations.flatMap(call => call[2]);
    assert.equal(accessories.length, 2);
    await Promise.all([
      accessories[0].handlers.onOff.on(),
      accessories[1].handlers.onOff.off(),
    ]);
    assert.equal(maximum, 2, 'independent device sessions must not share a global command queue');
    assert.equal(updates.filter(call => call[1] === 'onOff').length, 2);
  } finally {
    platform.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
