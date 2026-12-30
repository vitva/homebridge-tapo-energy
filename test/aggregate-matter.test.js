'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyRuntime } = require('../platform.energy-base');

function makePlatform(config = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-matter-'));
  const registered = [];
  const updates = [];
  const unregistered = [];
  const matter = {
    deviceTypes: { ElectricalMeter: 'ElectricalMeterType', ElectricalSensor: 'ElectricalSensorType' },
    registerPlatformAccessories: async (...args) => registered.push(args),
    updateAccessoryState: async (...args) => updates.push(args),
    unregisterPlatformAccessories: async (...args) => unregistered.push(args),
  };
  const api = {
    matter,
    isMatterEnabled: () => true,
    hap: { uuid: { generate: value => 'uuid:' + value } },
    user: { storagePath: () => directory },
    on() {},
  };
  const platform = new TapoEnergyRuntime({ info() {}, warn() {}, error() {}, debug() {} }, config, api);
  return { platform, directory, registered, updates, unregistered };
}

test('uses the electricity-company meter identity by default and keeps the sensor experiment off', async () => {
  const ctx = makePlatform();
  try {
    const { platform, registered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });

    await platform.syncMatter();

    assert.equal(registered.length, 1);
    const accessory = registered[0][2][0];
    assert.equal(accessory.displayName, 'Tapo Energy Meter');
    assert.equal(accessory.manufacturer, 'Tapo Energy');
    assert.equal(accessory.model, 'Electric account');
    assert.equal(accessory.serialNumber, platform.utilityAccount.account.number);
    assert.equal(accessory.deviceType, 'ElectricalMeterType');
    assert.equal(accessory.UUID, `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`);
    assert.equal(accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1000000);
    assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, 125000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('upgrades the legacy generic Electricity label to the company-style meter name', async () => {
  const ctx = makePlatform({ meterName: 'Electricity' });
  try {
    const { platform, registered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 1, monthWh: 10 });
    await platform.syncMatter();
    assert.equal(registered.length, 1);
    assert.equal(registered[0][2][0].displayName, 'Tapo Energy Meter');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('publishes one virtual electricity-company meter with aggregate power and energy', async () => {
  const ctx = makePlatform({ companyName: 'My Electricity', meterName: 'Home electricity' });
  try {
    const { platform, registered, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.store.counter('plug-b').update({ todayWh: 20, monthWh: 2000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125.5, voltage: 230, current: 0.55 } });
    platform.devices.set('plug-b', { powerCapable: true, reading: { watts: 74.5, voltage: 229, current: 0.33 } });

    await platform.syncMatter();

    assert.equal(registered.length, 1);
    const accessory = registered[0][2][0];
    assert.equal(accessory.displayName, 'Home electricity');
    assert.equal(accessory.manufacturer, 'My Electricity');
    assert.equal(accessory.model, 'Electric account');
    assert.equal(accessory.deviceType, 'ElectricalMeterType');
    assert.equal(accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 3000000);
    assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, 200000);
    assert.deepEqual(Object.keys(accessory.clusters.electricalPowerMeasurement), ['activePower']);
    assert.equal(updates.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('publishes an opt-in ElectricalSensor beside the unchanged ElectricalMeter', async () => {
  const ctx = makePlatform({ publishElectricalSensorTest: true, companyName: 'Test utility', meterName: 'Home electricity' });
  try {
    const { platform, registered, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.store.counter('plug-b').update({ todayWh: 20, monthWh: 2000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125.5 } });
    platform.devices.set('plug-b', { powerCapable: true, reading: { watts: 74.5 } });

    await platform.syncMatter();

    assert.equal(registered.length, 2);
    const accessories = registered.map(call => call[2][0]);
    const meter = accessories.find(accessory => accessory.deviceType === 'ElectricalMeterType');
    const sensor = accessories.find(accessory => accessory.deviceType === 'ElectricalSensorType');
    assert.ok(meter);
    assert.ok(sensor);
    assert.notEqual(meter.UUID, sensor.UUID);
    assert.equal(meter.displayName, 'Home electricity');
    assert.equal(sensor.displayName, 'Home electricity (ElectricalSensor test)');
    assert.equal(meter.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 3000000);
    assert.equal(sensor.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 3000000);
    assert.equal(meter.clusters.electricalPowerMeasurement.activePower, 200000);
    assert.equal(sensor.clusters.electricalPowerMeasurement.activePower, 200000);

    platform.store.counter('plug-a').update({ todayWh: 11, monthWh: 1001 });
    await platform.syncMatter();
    assert.equal(updates.filter(call => call[0] === sensor.UUID && call[1] === 'electricalEnergyMeasurement').length, 1);
    assert.equal(updates.filter(call => call[0] === sensor.UUID && call[1] === 'electricalPowerMeasurement').length, 1);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not publish the ElectricalSensor comparison when explicitly disabled', async () => {
  const ctx = makePlatform({ publishElectricalSensorTest: false });
  try {
    ctx.platform.store.counter('plug-a').update({ todayWh: 1, monthWh: 10 });
    ctx.platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 10 } });
    await ctx.platform.syncMatter();
    assert.equal(ctx.registered.length, 1);
    assert.equal(ctx.registered[0][2][0].deviceType, 'ElectricalMeterType');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('updates the same virtual meter on subsequent polls', async () => {
  const ctx = makePlatform();
  try {
    const { platform, registered, updates } = ctx;
    const counter = platform.store.counter('plug-a');
    counter.update({ todayWh: 10, monthWh: 1000 });
    counter.lastIntervalAt = '2026-12-28T10:00:00.000Z';
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 50 } });
    await platform.syncMatter();
    counter.update({ todayWh: 20, monthWh: 1010 });
    platform.devices.get('plug-a').reading.watts = 75;
    await platform.syncMatter();

    // Every successful poll refreshes both clusters, matching Evergy.
    assert.equal(registered.length, 1);
    assert.equal(updates.length, 2);
    assert.deepEqual(updates.map(update => update[1]).sort(), [
      'electricalEnergyMeasurement',
      'electricalPowerMeasurement',
    ]);
    const energyUpdate = updates.find(update => update[1] === 'electricalEnergyMeasurement');
    const powerUpdate = updates.find(update => update[1] === 'electricalPowerMeasurement');
    assert.equal(energyUpdate[2].cumulativeEnergyImported.energy, 1010000);
    assert.equal(powerUpdate[2].activePower, 75000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('restores the account-scoped meter and unregisters legacy per-device meters', async () => {
  const ctx = makePlatform();
  try {
    const { platform, unregistered, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 1, monthWh: 10 });
    platform.configureMatterAccessory({ UUID: 'uuid:legacy-device-meter', context: { source: 'local-tapo-klap', deviceId: 'plug-a' } });
    platform.configureMatterAccessory({ UUID: `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`, context: { virtualMeter: true } });
    await platform.syncMatter();
    assert.equal(unregistered.length, 1);
    assert.equal(unregistered[0][2][0].UUID, 'uuid:legacy-device-meter');
    assert.deepEqual(updates.map(update => update[1]), ['electricalEnergyMeasurement', 'electricalPowerMeasurement']);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not register a meter until a device has a valid energy counter', async () => {
  const ctx = makePlatform();
  try {
    await ctx.platform.syncMatter();
    assert.equal(ctx.registered.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not register an energy meter with a null initial cumulative reading', async () => {
  const ctx = makePlatform({ publishEnergy: true, publishPower: true });
  try {
    ctx.platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await ctx.platform.syncMatter();
    assert.equal(ctx.registered.length, 0);
    assert.equal(ctx.updates.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('preserves the last valid cumulative energy if the local counter is temporarily unavailable', async () => {
  const ctx = makePlatform({ publishEnergy: true, publishPower: true });
  try {
    const { platform, registered, updates } = ctx;
    const counter = platform.store.counter('plug-a');
    counter.update({ todayWh: 5, monthWh: 50 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await platform.syncMatter();
    counter.started = false;
    platform.devices.get('plug-a').reading = { watts: 100 };
    await platform.syncMatter();
    assert.equal(registered.length, 1);
    assert.equal(updates.filter(update => update[1] === 'electricalEnergyMeasurement').length, 0);
    const powerUpdate = updates.find(update => update[1] === 'electricalPowerMeasurement');
    assert.equal(powerUpdate[2].activePower, 100000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not publish a partial live power total while a known meter is offline', async () => {
  const ctx = makePlatform();
  try {
    const { platform, registered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 1, monthWh: 10 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 50 } });
    platform.devices.set('plug-b', { powerCapable: true, reading: null });
    await platform.syncMatter();
    assert.equal(registered.length, 1);
    assert.equal(registered[0][2][0].clusters.electricalPowerMeasurement.activePower, null);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('can publish live power without an energy counter when energy publication is disabled', async () => {
  const ctx = makePlatform({ publishEnergy: false, publishPower: true });
  try {
    ctx.platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await ctx.platform.syncMatter();
    assert.equal(ctx.registered.length, 1);
    const accessory = ctx.registered[0][2][0];
    assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, 125000);
    assert.deepEqual(accessory.clusters.electricalEnergyMeasurement, {}, 'the mandatory EEM cluster remains present without cumulative-energy features');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('keeps a power-only Matter meter registered while its known device is offline', async () => {
  const ctx = makePlatform({ publishEnergy: false, publishPower: true });
  try {
    const { platform, registered, updates, unregistered } = ctx;
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await platform.syncMatter();
    platform.devices.get('plug-a').reading = null;
    await platform.syncMatter();
    assert.equal(registered.length, 1);
    assert.equal(updates.length, 1);
    const powerUpdate = updates.find(update => update[1] === 'electricalPowerMeasurement');
    assert.equal(powerUpdate[2].activePower, null);
    assert.equal(updates.some(update => update[1] === 'electricalEnergyMeasurement'), false);
    assert.equal(unregistered.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('refreshes Matter energy endTimestamp when the cumulative value is unchanged', async () => {
  const ctx = makePlatform();
  try {
    const { platform, updates } = ctx;
    const counter = platform.store.counter('plug-a');
    counter.update({ todayWh: 10, monthWh: 1000 });
    counter.lastIntervalAt = '2026-12-28T10:00:00.000Z';
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 50 } });
    await platform.syncMatter();

    const firstTimestamp = Math.floor(Date.parse(counter.lastIntervalAt) / 1000);
    counter.lastIntervalAt = new Date((firstTimestamp + 60) * 1000).toISOString();
    await platform.syncMatter();

    const energyUpdates = updates.filter(update => update[1] === 'electricalEnergyMeasurement');
    assert.equal(energyUpdates.length, 1);
    assert.equal(energyUpdates[0][2].cumulativeEnergyImported.energy, 1000000);
    assert.equal(
      energyUpdates[0][2].cumulativeEnergyImported.endTimestamp,
      Math.floor(Date.parse(counter.lastIntervalAt) / 1000),
    );

    // A repeated poll with the same energy and same timestamp stays quiet.
    await platform.syncMatter();
    assert.equal(updates.filter(update => update[1] === 'electricalEnergyMeasurement').length, 1);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not emit repeated Matter energy events when the cumulative value is unchanged', async () => {
  const ctx = makePlatform();
  try {
    const { platform, updates, registered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 50 } });
    await platform.syncMatter();
    await platform.syncMatter();
    await platform.syncMatter();
    const energyUpdates = updates.filter(update => update[1] === 'electricalEnergyMeasurement');
    const powerUpdates = updates.filter(update => update[1] === 'electricalPowerMeasurement');
    const accessory = registered[0][2][0];
    assert.equal(accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1000000);
    assert.equal(energyUpdates.length, 0);
    assert.equal(powerUpdates.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('can disable live power while retaining cumulative energy in the same meter', async () => {
  const ctx = makePlatform({ publishPower: false, publishEnergy: true });
  try {
    const { platform, registered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 5, monthWh: 50 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 80 } });
    await platform.syncMatter();
    const accessory = registered[0][2][0];
    assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, null);
    assert.equal(accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 50000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});


test('late-discovered device contributes only consumption after its first baseline', async () => {
  const ctx = makePlatform();
  try {
    const { platform } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 100, monthWh: 10000 });
    platform.store.accountInitialized = true;
    let monthWh = 5000;
    const dev = {
      id: 'plug-b', ip: '192.168.100.55', model: 'P110M',
      getEnergy: async () => ({}),
      rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:FF' },
      transport: {
        send: async ({ method }) => {
          if (method === 'get_device_info') return { error_code: 0, result: { nickname: 'Late plug' } };
          if (method === 'get_energy_usage') return { error_code: 0, result: {
            today_energy_mwh: 1000, month_energy_mwh: monthWh * 1000, current_power: 12000,
          } };
          if (method === 'get_emeter_data') return { error_code: 1, result: {} };
          throw new Error('unexpected method ' + method);
        },
      },
    };
    dev.request = async method => {
      const response = await dev.transport.send({ method });
      if (response.error_code !== 0) {
        const error = new Error(`Tapo request failed: ${response.error_code}`);
        error.code = response.error_code;
        throw error;
      }
      return response.result;
    };
    platform.devices.set('plug-b', dev);
    platform.attachEnergy(dev);
    await dev.getEnergy();
    assert.equal(platform.store.counters.get(dev.id).accountOffsetWh, 5000);
    const totalBefore = [...platform.store.counters.values()].reduce((sum, counter) =>
      sum + Math.max(0, counter.totalWh - counter.accountOffsetWh), 0);
    monthWh = 5010;
    await dev.getEnergy();
    const totalAfter = [...platform.store.counters.values()].reduce((sum, counter) =>
      sum + Math.max(0, counter.totalWh - counter.accountOffsetWh), 0);
    assert.equal(totalAfter - totalBefore, 10);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('individual Matter outlets are not created for non-outlet energy endpoints', async () => {
  const ctx = makePlatform({ matterEnergyMode: 'individual', publishEnergy: true, publishPower: true });
  try {
    const { platform } = ctx;
    platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutletType';
    const blind = {
      id: 'relay-blind',
      kind: 'blind',
      parent: { id: 's112-parent', childCall: async () => [] },
      rec: { id: 'relay-blind', model: 'S112' },
      powerCapable: true,
      reading: { watts: 18 },
      totalWh: 300,
    };
    platform.relayDevices.set(blind.id, blind);
    const wanted = new Set();
    await platform.syncMatterDeviceAccessories(wanted);
    assert.equal(wanted.size, 0,
      'a powered shutter motor remains in aggregate energy accounting, not an OnOffOutlet accessory');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});


test('restores the account meter cumulative total after a Homebridge restart while all devices are offline', async () => {
  const ctx = makePlatform();
  try {
    const { platform } = ctx;
    const counter = platform.store.counter('plug-persisted');
    counter.update({ todayWh: 25, monthWh: 1250 }, new Date('2026-12-30T10:00:00.000Z'));
    counter.lastIntervalAt = '2026-12-30T10:00:00.000Z';
    platform.store.save(true);

    const restored = new TapoEnergyRuntime(
      { info() {}, warn() {}, error() {}, debug() {} },
      {},
      {
        matter: platform.api.matter,
        isMatterEnabled: () => true,
        hap: { uuid: { generate: value => 'uuid:' + value } },
        user: { storagePath: () => ctx.directory },
        on() {},
      },
    );
    const uuid = 'uuid:' + 'homebridge-tapo-energy:' +
      restored.utilityAccount.account.id + ':matter:ElectricalMeter';
    restored.configureMatterAccessory({
      UUID: uuid,
      displayName: 'Home electricity',
      context: { virtualMeter: true, matterEnergyPublicationMode: 'account-energy' },
    });

    await restored.syncMatter();

    const energyUpdate = ctx.updates.find(update =>
      update[0] === uuid && update[1] === 'electricalEnergyMeasurement');
    assert.ok(energyUpdate, 'the restored account meter receives its saved cumulative value');
    assert.equal(energyUpdate[2].cumulativeEnergyImported.energy, 1250000);
    assert.equal(energyUpdate[2].cumulativeEnergyImported.endTimestamp,
      Math.floor(Date.parse('2026-12-30T10:00:00.000Z') / 1000));
    assert.equal(restored.store.counter('plug-persisted').totalWh, 1250);
    assert.equal(restored.devices.size, 0, 'no physical device needs to be online to restore the meter');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('switching account to individual Matter mode preserves energy and replaces the account meter shape', async () => {
  const ctx = makePlatform({ matterEnergyMode: 'account', publishEnergy: true, publishPower: true });
  try {
    const { platform, registered, unregistered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    const dev = {
      id: 'plug-a', kind: 'plug', model: 'P110M', powerCapable: true,
      reading: { watts: 125 }, info: { device_on: true },
      rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:01' },
    };
    platform.devices.set(dev.id, dev);
    platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutletType';

    await platform.syncMatter();
    const accountBefore = registered[0][2][0];
    assert.equal(accountBefore.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1000000);

    platform.config.matterEnergyMode = 'individual';
    await platform.syncMatter();

    assert.equal(unregistered.length, 1, 'the previous account-energy feature map is retired');
    const allRegistered = registered.flatMap(call => call[2]);
    const accountMeters = allRegistered.filter(accessory => accessory.context?.virtualMeter);
    const outlets = allRegistered.filter(accessory => accessory.context?.deviceId === 'plug-a');
    assert.equal(accountMeters.length, 2, 'account meter is recreated with the power-only feature map');
    assert.deepEqual(accountMeters[1].clusters.electricalEnergyMeasurement, {});
    assert.equal(outlets.length, 1);
    assert.equal(outlets[0].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1000000);
    assert.equal(platform.store.counter('plug-a').totalWh, 1000, 'the individual counter is not reset');
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('switching individual to account Matter mode removes outlet endpoints and restores aggregate energy', async () => {
  const ctx = makePlatform({ matterEnergyMode: 'individual', publishEnergy: true, publishPower: true });
  try {
    const { platform, registered, unregistered } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.store.counter('plug-b').update({ todayWh: 20, monthWh: 2000 });
    const plug = {
      id: 'plug-a', kind: 'plug', model: 'P110M', powerCapable: true,
      reading: { watts: 125 }, info: { device_on: true },
      rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:01' },
    };
    platform.devices.set(plug.id, plug);
    platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutletType';

    await platform.syncMatter();
    assert.equal(registered.flatMap(call => call[2]).filter(accessory =>
      accessory.context?.deviceId === 'plug-a').length, 1);

    platform.config.matterEnergyMode = 'account';
    await platform.syncMatter();

    assert.equal(unregistered.length, 2, 'the old power-only account meter and individual outlet are retired');
    const accountMeters = registered.flatMap(call => call[2]).filter(accessory => accessory.context?.virtualMeter);
    assert.equal(accountMeters.length, 2, 'the account meter is recreated with cumulative energy');
    assert.equal(accountMeters[1].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 3000000);
    assert.equal(registered.flatMap(call => call[2]).some(accessory =>
      accessory.context?.deviceId === 'plug-a'), true, 'historical registration remains in the call log');
    assert.equal(platform.matterRegistered.has(platform.matterOutletUuid(plug)), false,
      'the individual endpoint is no longer registered');
    assert.equal(platform.store.counter('plug-a').totalWh, 1000);
    assert.equal(platform.store.counter('plug-b').totalWh, 2000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

