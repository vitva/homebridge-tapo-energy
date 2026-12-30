'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('Tapo Hub 1.0.0-beta.4 development runtime base loads with Energy Edition platform identity', () => {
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

test('Energy Edition runtime is an adapter over the pinned upstream platform', () => {
  const { TapoEnergyRuntime, configuredAccounts } = require('../platform.energy-base');
  const upstream = require('../platform.base');
  assert.equal(Object.getPrototypeOf(TapoEnergyRuntime.prototype), upstream.TapoHubPlatform.prototype);
  assert.deepEqual(configuredAccounts({ email: 'owner@example.com', password: 'local-pass' }), [
    { email: 'owner@example.com', password: 'local-pass', name: 'owner@example.com' },
  ]);
  assert.deepEqual(configuredAccounts({ accounts: [{ email: 'one@example.com', password: 'p1' }, { email: 'two@example.com', password: 'p2' }] }), [
    { email: 'one@example.com', password: 'p1', name: 'one@example.com' },
    { email: 'two@example.com', password: 'p2', name: 'two@example.com' },
  ]);
});


test('plugin entrypoint registers the Energy Edition adapter, not the legacy runtime', () => {
  const { TapoEnergyRuntime } = require('../platform.energy-base');
  let registered;
  require('../index')({ registerPlatform: (...args) => { registered = args; } });
  assert.deepEqual(registered.slice(0, 2), ['homebridge-tapo-energy', 'TapoEnergy']);
  assert.strictEqual(registered[2], TapoEnergyRuntime);
});



test('plugin entrypoint adopts KasaPython cached accessories before registering Energy Edition', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-entrypoint-'));
  const configPath = path.join(storage, 'config.json');
  const accessoriesDir = path.join(storage, 'accessories');
  fs.mkdirSync(accessoriesDir);
  const username = '0E:11:22:33:44:55';
  const config = {
    platforms: [{
      platform: 'TapoEnergy',
      _bridge: { username, port: 50000 },
    }],
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const cachePath = path.join(accessoriesDir, 'cachedAccessories.0E1122334455');
  fs.writeFileSync(cachePath, JSON.stringify([
    { plugin: 'homebridge-kasa-python', platform: 'KasaPython', UUID: 'keep-this-uuid' },
  ]));
  let registered;
  require('../index')({
    user: { configPath: () => configPath, storagePath: () => storage },
    registerPlatform: (...args) => { registered = args; },
  });
  assert.deepEqual(registered.slice(0, 2), ['homebridge-tapo-energy', 'TapoEnergy']);
  const adopted = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.deepEqual(adopted, [{
    plugin: 'homebridge-tapo-energy',
    platform: 'TapoEnergy',
    UUID: 'keep-this-uuid',
  }]);
  assert.ok(fs.existsSync(`${cachePath}.before-tapo-energy`));
});



test('voltage/current-only readings remain eligible for energy capability retries', () => {
  const { hasElectricalTelemetry } = require('../platform.base');
  assert.equal(hasElectricalTelemetry({ voltage: 230 }), true);
  assert.equal(hasElectricalTelemetry({ current: 0.12 }), true);
  assert.equal(hasElectricalTelemetry({ voltage: null, current: undefined }), false);
  assert.equal(hasElectricalTelemetry({}), false);
});


test('only an explicit unsupported-method response disables energy capability', () => {
  const { unsupportedEnergyError } = require('../platform.base');
  for (const code of [-1, -1001, -1002]) assert.equal(unsupportedEnergyError({ code }), true, `Tapo unsupported code ${code}`);
  for (const code of [-100001, -1101, -1501, 1002, 9999, 'ETIMEDOUT']) {
    assert.equal(unsupportedEnergyError({ code }), false, `error ${code} must be retried`);
  }
  assert.equal(unsupportedEnergyError(new Error('temporary KLAP failure')), false);
});
