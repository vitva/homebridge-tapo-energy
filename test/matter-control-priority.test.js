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
