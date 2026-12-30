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
  t.after(() => platform.stop());
  return { platform, updates };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('polls metered devices in independent per-device loops without a global worker pool', async t => {
  const { platform } = makePlatform(t);
  const found = Array.from({ length: 7 }, (_, index) => ({
    id: `plug-${index}`, ip: `192.0.2.${index + 10}`, mac: `AA:BB:CC:DD:EE:${index}`,
    model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
  }));
  platform.discover = async () => found;
  let active = 0, maximum = 0, completed = 0;
  platform.readDevice = async (dev, options = {}) => {
    if (options.stateOnly) return true;
    active++;
    maximum = Math.max(maximum, active);
    await pause(15);
    dev.reading = { watts: 10, voltage: 230, current: 0.1, todayWh: 1, monthWh: 1 };
    completed++;
    active--;
    return true;
  };

  for (const dev of found) {
    const device = { ...dev, kind: 'plug' };
    platform.devices.set(device.id, device);
  }
  await Promise.all([...platform.devices.values()].map(dev => platform.pollScheduledEnergyDevice(dev)));

  assert.equal(completed, found.length);
  assert.equal(maximum, found.length, 'each device owns its poll loop; a slow peer does not serialize the others');
  assert.equal(active, 0);
});

test('marks a device unavailable after two failed polls and restores it after recovery', async t => {
  const { platform } = makePlatform(t);
  const dev = { id: 'flaky-switch', model: 'S110E' };
  platform.homeDevices.set(dev.id, dev);
  const reachable = [];
  platform.homeHandlers.set(dev.id, { setReachable(value) { reachable.push(value); }, update() {} });
  platform.readHomeDevice = async () => { dev.lastError = 'connection timeout'; return false; };

  await platform.deviceScheduler.run(dev);
  assert.equal(dev.away, undefined, 'one transient failure must not mark the accessory away');
  assert.deepEqual(reachable, []);

  await platform.deviceScheduler.run(dev);
  assert.equal(dev.away, true, 'two consecutive failures mark the device away');
  assert.deepEqual(reachable, [false]);

  platform.readHomeDevice = async () => {
    dev.lastError = null;
    platform.homeHandlers.get(dev.id).setReachable(true);
    return true;
  };
  await platform.deviceScheduler.run(dev);
  assert.equal(dev.away, false, 'a successful poll restores the device');
  assert.deepEqual(reachable, [false, true]);
  platform.deviceScheduler.stop();
});

test('coalesces concurrent Matter publications instead of running overlapping full syncs', async t => {
  const { platform } = makePlatform(t);
  let releaseFirst;
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  platform.syncMatter = async () => {
    calls++;
    active++;
    maximumActive = Math.max(maximumActive, active);
    if (calls === 1) await new Promise(resolve => { releaseFirst = resolve; });
    active--;
  };

  const first = platform.requestMatterSync();
  while (calls === 0) await pause(1);
  const second = platform.requestMatterSync();
  const third = platform.requestMatterSync();
  releaseFirst();
  await Promise.all([first, second, third]);

  assert.equal(calls, 2, 'several device samples during one sync collapse into one follow-up sync');
  assert.equal(maximumActive, 1, 'Matter sync transactions never overlap');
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


test('uses Tapo Hub per-device telemetry cadence and keeps discovery on a 2-minute cadence', async t => {
  const { platform } = makePlatform(t);
  assert.equal(platform.matterPollIntervalMs, 10000);
  assert.equal(platform.nonMatterPollIntervalMs, 30000);
  assert.equal(platform.pollIntervalMs, 10000);
  assert.equal(platform.discoveryIntervalMs, 120000);

  let discoveries = 0, reads = 0;
  platform.ensureDeviceLoops = () => {};
  platform.discover = async () => {
    discoveries++;
    return [{
      id: 'plug-discovery-cadence', ip: '192.0.2.90', mac: 'AA:BB:CC:DD:EE:90',
      model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
    }];
  };
  platform.readDevice = async (dev, options = {}) => {
    if (options.stateOnly) { dev.powerCapable = false; return; }
    reads++;
    dev.powerCapable = false;
    dev.reading = { watts: 5, todayWh: 1, monthWh: 1 };
  };

  await platform.poll();
  await platform.poll();
  const cadenceDevice = platform.devices.get('plug-discovery-cadence');
  await platform.pollScheduledEnergyDevice(cadenceDevice);
  await platform.pollScheduledEnergyDevice(cadenceDevice);
  assert.equal(discoveries, 1, 'LAN discovery must not run on every scheduler tick');
  assert.equal(reads, 1, 'non-Matter devices must not be sampled twice within 30 seconds');
  platform.deviceTelemetryAt.set('plug-discovery-cadence', Date.now() - 30001);
  await platform.pollScheduledEnergyDevice(cadenceDevice);
  assert.equal(reads, 2, 'non-Matter devices become due after 30 seconds');
});

test('Matter outlets are sampled every 10 seconds while non-Matter devices wait 30 seconds', async t => {
  const { platform } = makePlatform(t);
  platform.discover = async () => [];
  const matter = {
    id: 'matter-plug', ip: '192.0.2.91', mac: 'AA:BB:CC:DD:EE:91',
    model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
    powerCapable: true, reading: { watts: 1 },
  };
  const ordinary = {
    id: 'ordinary-plug', ip: '192.0.2.92', mac: 'AA:BB:CC:DD:EE:92',
    model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
    powerCapable: false, reading: { watts: 1 },
  };
  platform.devices.set(matter.id, matter);
  platform.devices.set(ordinary.id, ordinary);
  platform.matterRegistered.add(platform.matterOutletUuid(matter));
  let matterReads = 0, ordinaryReads = 0, syncs = 0;
  platform.writeDashboardSnapshot = () => {};
  platform.requestMatterSync = async () => { syncs++; };
  platform.readDevice = async (dev, options = {}) => {
    if (options.stateOnly) { dev.powerCapable = dev.id === matter.id; return true; }
    if (dev.id === matter.id) { matterReads++; dev.powerCapable = true; }
    else { ordinaryReads++; dev.powerCapable = false; }
    return true;
  };

  await platform.pollScheduledEnergyDevice(matter);
  await platform.pollScheduledEnergyDevice(ordinary);
  await platform.pollScheduledEnergyDevice(matter);
  await platform.pollScheduledEnergyDevice(ordinary);
  assert.equal(matterReads, 1);
  assert.equal(ordinaryReads, 1);
  assert.equal(syncs, 2, 'each successful due energy sample requests a Matter refresh');
  platform.deviceTelemetryAt.set(matter.id, Date.now() - 10001);
  platform.deviceTelemetryAt.set(ordinary.id, Date.now() - 10001);
  await platform.pollScheduledEnergyDevice(matter);
  await platform.pollScheduledEnergyDevice(ordinary);
  assert.equal(matterReads, 2, 'Matter outlet is due after 10 seconds');
  assert.equal(ordinaryReads, 1, 'non-Matter device remains on its 30-second cadence');
  assert.equal(syncs, 3, 'a new Matter sample immediately requests another publication');
});

test('uses the slower cadence when a Matter outlet falls back to HomeKit', async t => {
  const { platform } = makePlatform(t);
  platform.discover = async () => [];
  const dev = {
    id: 'fallback-plug', ip: '192.0.2.93', mac: 'AA:BB:CC:DD:EE:93',
    model: 'P110M', type: 'SMART.TAPOPLUG', protocol: 'klap', port: 80,
    powerCapable: true, forceHomeKitFallback: true,
  };
  platform.devices.set(dev.id, dev);
  let reads = 0;
  platform.readDevice = async (dev, options = {}) => { if (options.energyOnly) reads++; return true; };
  await platform.pollScheduledEnergyDevice(dev);
  await platform.pollScheduledEnergyDevice(dev);
  assert.equal(reads, 1, 'HomeKit fallback device must use the 30-second non-Matter cadence');
});

test('honours an explicitly configured non-Matter telemetry interval', t => {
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
    email: 'test@example.invalid', password: 'test', pollSeconds: 45,
  }, api);
  t.after(() => custom.stop());
  assert.equal(custom.nonMatterPollIntervalMs, 45000);
  assert.equal(custom.pollIntervalMs, 10000);
});


test('each plug publishes its own state before its energy request without blocking other plugs', async t => {
  const { platform } = makePlatform(t);
  platform.discover = async () => [];
  platform.lastDiscoveryAt = Date.now();
  const order = [];
  const energyResolvers = [];
  let energyStartedResolve;
  const energyStarted = new Promise(resolve => { energyStartedResolve = resolve; });
  let energyCalls = 0;

  for (const id of ['plug-state-a', 'plug-state-b']) {
    const dev = {
      id, ip: '192.0.2.101', mac: 'AA:BB:CC:DD:EE:' + (id.endsWith('a') ? 'A1' : 'B1'),
      model: 'P110', kind: 'plug', rec: { id, model: 'P110', type: 'SMART.TAPOPLUG' },
      transport: { send: async request => {
        if (request.method === 'get_device_info') {
          order.push('info:' + id);
          return { error_code: 0, result: { device_on: true, nickname: id } };
        }
        if (request.method === 'get_energy_usage') {
          order.push('energy:' + id);
          energyCalls++;
          if (energyCalls === 2) energyStartedResolve();
          return new Promise(resolve => energyResolvers.push(resolve));
        }
        return { error_code: 0, result: { power_mw: 1000 } };
      } },
    };
    platform.devices.set(id, dev);
    platform.homeHandlers.set(id, {
      setReachable() {},
      update(info) { assert.equal(info.device_on, true); order.push('state:' + id); },
    });
  }

  const deviceA = platform.devices.get('plug-state-a');
  const deviceB = platform.devices.get('plug-state-b');
  const pollingA = platform.pollScheduledEnergyDevice(deviceA);
  const pollingB = platform.pollScheduledEnergyDevice(deviceB);
  await energyStarted;
  assert.ok(order.indexOf('state:plug-state-a') < order.indexOf('energy:plug-state-a'),
    'device A must publish its state before its own energy request');
  assert.ok(order.indexOf('state:plug-state-b') < order.indexOf('energy:plug-state-b'),
    'device B must publish its state before its own energy request');
  assert.equal(energyCalls, 2, 'device B must start energy polling while device A is still waiting');

  for (const resolve of energyResolvers) {
    resolve({ error_code: 0, result: { current_power: 1000, today_energy: 1, month_energy: 1 } });
  }
  await Promise.all([pollingA, pollingB]);
  assert.equal(energyCalls, 2);
});
test('initial state synchronization reads hubs and ordinary HomeKit devices before energy telemetry', async t => {
  const { platform } = makePlatform(t);
  platform.discover = async () => [];
  platform.lastDiscoveryAt = Date.now();
  const order = [];
  platform.hubs.set('hub-first', {
    id: 'hub-first',
    childrenCheckedAt: 0,
  });
  platform.homeDevices.set('switch-first', {
    id: 'switch-first',
    kind: 'switch',
    powerCapable: false,
  });
  platform.devices.set('plug-energy', {
    id: 'plug-energy',
    kind: 'plug',
  });
  platform.homeDevices.set('plug-energy', platform.devices.get('plug-energy'));
  platform.readHubChildren = async hub => {
    order.push('hub');
    hub.childrenCheckedAt = Date.now();
  };
  platform.readHomeDevice = async () => { order.push('homekit-device'); };
  platform.readDevice = async (dev, options = {}) => { order.push(options.stateOnly ? 'plug-state' : 'energy-device'); };

  await platform.poll();

  assert.deepEqual(order, [],
    'the discovery cycle must not serialize device state reads');
  platform.ensureDeviceLoops = TapoEnergyPlatform.prototype.ensureDeviceLoops.bind(platform);
  platform.ensureDeviceLoops();
  assert.ok(platform.deviceScheduler.timers.has('hub-first') &&
    platform.deviceScheduler.timers.has('switch-first') &&
    platform.deviceScheduler.timers.has('plug-energy'),
    'hubs, ordinary accessories and metered plugs each receive their own loop');
  platform.deviceScheduler.stop();
  platform.readHubChildren = async hub => { order.push('hub'); hub.childrenCheckedAt = Date.now(); return true; };
  platform.readHomeDevice = async () => { order.push('homekit-device'); return true; };
  platform.readDevice = async (_dev, options = {}) => { order.push(options.stateOnly ? 'plug-state' : 'energy-device'); return true; };
  await platform.pollScheduledDevice(platform.hubs.get('hub-first'));
  await platform.pollScheduledDevice(platform.homeDevices.get('switch-first'));
  await platform.pollScheduledDevice(platform.devices.get('plug-energy'));
  assert.deepEqual(order, ['hub', 'homekit-device', 'plug-state', 'energy-device'],
    'each device executes its own state-first sequence');
});


test('per-device retry policy matches Tapo Hub login recovery and rediscovery behavior', async t => {
  const { platform } = makePlatform(t);
  const retry = platform.deviceScheduler.retryFor;
  assert.equal(retry({ lastErrorCode: 'LOGIN_CHANGED' }, 1), 5000);
  assert.equal(retry({ lastErrorCode: 'NO_ACCOUNT' }, 1), 600000);
  assert.equal(retry({ lastErrorCode: 'WRONG_LOGIN' }, 1), 600000);
  assert.equal(retry({ lastErrorCode: 'BRIDGE_FULL' }, 1), 600000);
  assert.equal(retry({ lastErrorCode: null }, 2), 12000);
  assert.equal(retry({ lastErrorCode: null }, 8), 30000);

  platform.lastDiscoveryAt = Date.now();
  platform.deviceScheduler.onError(new Error('login changed'), { id: 'login', lastErrorCode: 'LOGIN_CHANGED' }, 1);
  assert.equal(platform.lastDiscoveryAt, 0, 'a changed device login must trigger discovery promptly');

  platform.lastDiscoveryAt = Date.now();
  platform.deviceScheduler.onError(new Error('offline'), { id: 'offline', lastErrorCode: null }, 2);
  assert.equal(platform.lastDiscoveryAt, 0, 'repeated device failures must trigger discovery');
});


test('per-device loops skip unsupported discovered accessories but retain unknown energy candidates', async t => {
  const { platform } = makePlatform(t);
  const camera = { id: 'camera-unsupported', kind: 'camera' };
  const button = { id: 'button-unsupported', kind: 'button' };
  const switchDevice = { id: 'switch-supported', kind: 'switch' };
  const unknownPlug = { id: 'unknown-energy-candidate', kind: 'unknown' };
  platform.homeDevices.set(camera.id, camera);
  platform.homeDevices.set(button.id, button);
  platform.homeDevices.set(switchDevice.id, switchDevice);
  platform.homeDevices.set(unknownPlug.id, unknownPlug);
  platform.devices.set(unknownPlug.id, unknownPlug);

  platform.ensureDeviceLoops();

  assert.equal(platform.deviceScheduler.timers.has(camera.id), false);
  assert.equal(platform.deviceScheduler.timers.has(button.id), false);
  assert.equal(platform.deviceScheduler.timers.has(switchDevice.id), true);
  assert.equal(platform.deviceScheduler.timers.has(unknownPlug.id), true);
});


test('accessory writes schedule the owning device loop, including relay parent boxes', async t => {
  const { platform } = makePlatform(t);
  const scheduled = [];
  platform.deviceScheduler.schedule = (device, delay) => scheduled.push([device.id, delay]);
  const parent = { id: 'relay-parent' };
  platform.devicePolled({ id: 'relay-child', parent }, 'soon');
  platform.devicePolled({ id: 'ordinary-switch' }, 'soon');
  platform.devicePolled({ id: 'ignored-switch' }, 'later');
  assert.deepEqual(scheduled, [['relay-parent', 1200], ['ordinary-switch', 1200]]);

  platform.stopped = true;
  platform.devicePolled({ id: 'stopped-switch' }, 'soon');
  assert.equal(scheduled.length, 2);
});


test('H100 device loops use the Tapo Hub sensor-state and inventory cadences', t => {
  const { platform } = makePlatform(t);
  platform.hubs.set('h100-with-sensors', { id: 'h100-with-sensors' });
  platform.hubs.set('h100-buttons-only', { id: 'h100-buttons-only' });
  const interval = platform.deviceScheduler.intervalFor;
  assert.equal(interval({ id: 'h100-with-sensors', hasStates: true }), 1500);
  assert.equal(interval({ id: 'h100-buttons-only', hasStates: false }), 60000);
  assert.equal(interval({ id: 'ordinary-device' }), 3000);
});
