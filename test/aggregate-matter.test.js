'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyPlatform } = require('../platform');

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
  const platform = new TapoEnergyPlatform({ info() {}, warn() {}, error() {}, debug() {} }, config, api);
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
    assert.match(accessory.serialNumber, /^TAPO-[0-9A-F]{12}$/);
    assert.equal(accessory.deviceType, 'ElectricalMeterType');
    assert.match(accessory.UUID, /matter:ElectricalMeter$/);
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

test('restores the account meter and unregisters legacy per-device meters', async () => {
  const ctx = makePlatform();
  try {
    const { platform, unregistered, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 1, monthWh: 10 });
    platform.configureMatterAccessory({ UUID: 'uuid:legacy-device-meter' });
    platform.configureMatterAccessory({ UUID: 'uuid:homebridge-tapo-energy:electric-account:matter:ElectricalMeter' });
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

test('does not commission a non-conformant power-only ElectricalMeter when energy is disabled', async () => {
  const ctx = makePlatform({ publishEnergy: false, publishPower: true });
  try {
    ctx.platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await ctx.platform.syncMatter();
    assert.equal(ctx.registered.length, 0);
    assert.equal(ctx.updates.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('preserves an already commissioned meter when energy publication is disabled, without altering its energy value', async () => {
  const ctx = makePlatform({ publishEnergy: false, publishPower: true });
  try {
    const { platform, updates, unregistered } = ctx;
    const uuid = 'uuid:homebridge-tapo-energy:electric-account:matter:ElectricalMeter';
    platform.configureMatterAccessory({ UUID: uuid });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 125 } });
    await platform.syncMatter();
    assert.equal(updates.length, 1);
    assert.equal(updates[0][0], uuid);
    assert.equal(updates[0][1], 'electricalPowerMeasurement');
    assert.equal(updates[0][2].activePower, 125000);
    assert.equal(unregistered.length, 0);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('does not emit repeated Matter energy events when the cumulative value is unchanged', async () => {
  const ctx = makePlatform();
  try {
    const { platform, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 50 } });
    await platform.syncMatter();
    await platform.syncMatter();
    const energyUpdates = updates.filter(update => update[1] === 'electricalEnergyMeasurement');
    const powerUpdates = updates.filter(update => update[1] === 'electricalPowerMeasurement');
    assert.equal(energyUpdates.length, 1);
    assert.equal(energyUpdates[0][2].cumulativeEnergyImported.energy, 1000000);
    assert.ok(Number.isInteger(energyUpdates[0][2].cumulativeEnergyImported.endTimestamp));
    assert.equal(powerUpdates.length, 1);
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


test('aggregate Matter energy does not jump when a new Tapo device is first discovered', async () => {
  const ctx = makePlatform();
  try {
    const { platform, registered, updates } = ctx;
    platform.store.counter('plug-a').update({ todayWh: 10, monthWh: 1000 });
    platform.devices.set('plug-a', { powerCapable: true, reading: { watts: 10 } });
    await platform.syncMatter();
    const uuid = registered[0][2][0].UUID;
    assert.equal(registered[0][2][0].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1000000);

    platform.store.counter('plug-b').update({ todayWh: 7, monthWh: 700 });
    platform.devices.set('plug-b', { powerCapable: true, reading: { watts: 20 } });
    await platform.syncMatter();
    const energyAfterOnboarding = updates.filter(call => call[1] === 'electricalEnergyMeasurement').at(-1);
    assert.equal(energyAfterOnboarding[0], uuid);
    assert.equal(energyAfterOnboarding[2].cumulativeEnergyImported.energy, 1000000);

    platform.store.counter('plug-b').update({ todayWh: 8, monthWh: 710 });
    await platform.syncMatter();
    const energyAfterUsage = updates.filter(call => call[1] === 'electricalEnergyMeasurement').at(-1);
    assert.equal(energyAfterUsage[2].cumulativeEnergyImported.energy, 1010000);
  } finally {
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});
