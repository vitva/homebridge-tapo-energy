'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyPlatform } = require('../platform');

function makePlatform(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-poll-concurrency-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events = new EventEmitter();
  const updates = [];
  const api = {
    user: { storagePath: () => directory },
    on: events.on.bind(events),
    matter: {
      deviceTypes: { ElectricalMeter: 'ElectricalMeter', OnOffOutlet: 'OnOffOutlet' },
      updateAccessoryState: async (...args) => updates.push(args),
      registerPlatformAccessories: async () => {},
      unregisterPlatformAccessories: async () => {},
    },
    isMatterEnabled: () => true,
    hap: { uuid: { generate: value => `uuid:${value}` } },
  };
  const log = { error(){}, warn(){}, info(){}, debug(){} };
  const platform = new TapoEnergyPlatform(log, { email: 'test@example.invalid', password: 'test' }, api);
  platform.syncMatter = async () => {};
  return { platform, updates };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('polls independent Tapo devices concurrently with a bounded worker pool', async t => {
  const { platform } = makePlatform(t);
  const found = Array.from({ length: 7 }, (_, index) => ({
    id: `plug-${index}`, ip: `192.0.2.${index + 10}`, mac: `AA:BB:CC:DD:EE:${index}`,
    model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
  }));
  platform.discover = async () => found;
  let active = 0, maximum = 0, completed = 0;
  platform.readDevice = async dev => {
    active++;
    maximum = Math.max(maximum, active);
    await pause(15);
    dev.reading = { watts: 10, voltage: 230, current: 0.1, todayWh: 1, monthWh: 1 };
    completed++;
    active--;
  };

  await platform.poll();

  assert.equal(completed, found.length);
  assert.equal(maximum, 3, 'three independent devices should be read at once, not one at a time');
  assert.equal(active, 0);
});

test('refreshes HomeKit state for several devices concurrently without overlapping a device read', async t => {
  const { platform } = makePlatform(t);
  let active = 0, maximum = 0, updates = 0;
  for (let index = 0; index < 6; index++) {
    const id = `switch-${index}`;
    platform.homeDevices.set(id, {
      id, model: 'S110E', powerCapable: false, transport: {},
      getInfo: async () => {
        active++;
        maximum = Math.max(maximum, active);
        await pause(12);
        active--;
        return { device_on: true, nickname: id };
      },
    });
    platform.homeHandlers.set(id, {
      setReachable() {},
      update(info) { assert.equal(info.device_on, true); updates++; },
    });
  }

  await platform.pollHomeStates();

  assert.equal(updates, 6);
  assert.equal(maximum, 3, 'Home state refresh should use the same bounded concurrency');
  assert.equal(platform.deviceReadBusy.size, 0);
});

test('Matter power refresh updates only live watts and leaves cumulative energy untouched', async t => {
  const { platform, updates } = makePlatform(t);
  const uuid = 'uuid:homebridge-tapo-energy:plug-power-fast:matter:OnOffOutlet:power-only';
  const dev = {
    id: 'plug-power-fast', model: 'P110M', powerCapable: true, emeterSupported: true,
    reading: { watts: 1, todayWh: 5, monthWh: 20 },
    totalWh: 20,
    transport: { send: async request => {
      assert.equal(request.method, 'get_emeter_data');
      return { error_code: 0, result: { power_mw: 7650 } };
    } },
  };
  platform.devices.set(dev.id, dev);
  platform.matterRegistered.add(uuid);
  platform.deviceMatterValues.set(uuid, { on: true, power: 1000, energy: 20000, energySentAt: 1234 });
  const counter = platform.store.counter(dev.id);
  counter.update({ todayWh: 5, monthWh: 20 });
  const totalBefore = counter.totalWh;

  await platform.pollMatterPower();

  assert.equal(dev.reading.watts, 7.65);
  assert.deepEqual(updates, [[uuid, 'electricalPowerMeasurement', { activePower: 7650 }]]);
  assert.equal(counter.totalWh, totalBefore);
  assert.equal(platform.deviceMatterValues.get(uuid).energy, 20000);
  assert.equal(platform.deviceMatterValues.get(uuid).energySentAt, 1234);
});

test('skips a Matter power read while another poll owns that device session', async t => {
  const { platform, updates } = makePlatform(t);
  const uuid = 'uuid:homebridge-tapo-energy:plug-busy:matter:OnOffOutlet:power-only';
  const dev = {
    id: 'plug-busy', model: 'P110M', powerCapable: true, emeterSupported: true,
    transport: { send: async () => ({ error_code: 0, result: { power_mw: 5000 } }) },
  };
  platform.devices.set(dev.id, dev);
  platform.matterRegistered.add(uuid);
  platform.deviceReadBusy.add(dev.id);

  await platform.pollMatterPower();

  assert.equal(updates.length, 0);
  assert.equal(platform.deviceReadBusy.has(dev.id), true);
});


test('uses a 10-second telemetry default and keeps network discovery on a 2-minute cadence', async t => {
  const { platform } = makePlatform(t);
  assert.equal(platform.pollIntervalMs, 10000);
  assert.equal(platform.discoveryIntervalMs, 120000);

  let discoveries = 0, reads = 0;
  platform.discover = async () => {
    discoveries++;
    return [{
      id: 'plug-discovery-cadence', ip: '192.0.2.90', mac: 'AA:BB:CC:DD:EE:90',
      model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
    }];
  };
  platform.readDevice = async dev => {
    reads++;
    dev.reading = { watts: 5, todayWh: 1, monthWh: 1 };
  };

  await platform.poll();
  await platform.poll();

  assert.equal(discoveries, 1, 'LAN discovery must not run on every 10-second telemetry cycle');
  assert.equal(reads, 2, 'known devices must still be sampled on every telemetry cycle');
});

test('honours an explicitly configured longer telemetry interval', t => {
  const { platform } = makePlatform(t);
  platform.stop();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-poll-custom-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events = new EventEmitter();
  const api = {
    user: { storagePath: () => directory },
    on: events.on.bind(events),
    matter: {},
    isMatterEnabled: () => false,
  };
  const custom = new TapoEnergyPlatform({ error(){}, warn(){}, info(){}, debug(){} }, {
    email: 'test@example.invalid', password: 'test', pollSeconds: 30,
  }, api);
  t.after(() => custom.stop());
  assert.equal(custom.pollIntervalMs, 30000);
});
