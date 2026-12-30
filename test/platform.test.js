'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyPlatform } = require('../platform');

function makePlatform(config = {}, storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-platform-'))) {
  const events = new EventEmitter();
  const calls = { registered: [], updated: [], removed: [] };
  const api = {
    user: { storagePath: () => storagePath },
    on: events.on.bind(events),
    matter: {
      deviceTypes: { ElectricalMeter: 'ElectricalMeter', ElectricalSensor: 'ElectricalSensor' },
      registerPlatformAccessories: async (...args) => calls.registered.push(args),
      updateAccessoryState: async (...args) => calls.updated.push(args),
      unregisterPlatformAccessories: async (...args) => calls.removed.push(args),
    },
    hap: { uuid: { generate: s => `uuid:${s}` } },
  };
  const log = { error(){}, warn(){}, info(){}, debug(){} };
  const platform = new TapoEnergyPlatform(log, { publishElectricalSensorTest: false, ...config }, api);
  return { platform, calls };
}


test('reads H100 child inventory without adding children to the energy-device counters', async () => {
  const { platform } = makePlatform();
  const hub = {
    id: 'hub-100', model: 'H100', name: 'Hall hub', ip: '192.0.2.50',
    getInfo: async () => ({ nickname: 'Hall hub' }),
    getChildren: async () => [{
        device_id: 's200d-child', nickname: 'Wall button',
        model: 'S200D', category: 'button', status: 'online',
      }],
  };
  platform.hubs.set(hub.id, hub);
  await platform.readHubChildren(hub);
  const child = platform.hubChildren.get('s200d-child');
  assert.equal(child.name, 'Wall button');
  assert.equal(child.hubId, 'hub-100');
  assert.equal(child.online, true);
  assert.equal(platform.devices.has('s200d-child'), false);
  assert.equal(platform.store.counters.has('s200d-child'), false);
  assert.equal(hub.lastChildrenError, null);
});


test('refreshes HomeKit accessory state on its own cadence without sampling energy', async () => {
  const { platform } = makePlatform();
  let updates = 0, reachable = null;
  const dev = {
    id: 'switch-1', model: 'S110E', name: 'Wall switch', powerCapable: false,
    transport: { authenticate: async () => ({ authenticated: true }) },
    getInfo: async () => ({ device_on: true, nickname: 'Wall switch' }),
  };
  platform.homeDevices.set(dev.id, dev);
  platform.homeHandlers.set(dev.id, {
    setReachable(value) { reachable = value; },
    update(info) { updates++; assert.equal(info.device_on, true); },
  });
  await platform.pollHomeStates();
  assert.equal(updates, 1);
  assert.equal(reachable, true);
  assert.equal(dev.info.device_on, true);
  assert.equal(platform.store.counters.has(dev.id), false);
});

test('reads actual KLAP energy and live electrical telemetry without changing the transport path', async () => {
  const { platform } = makePlatform();
  const calls = [];
  const dev = {
    id: 'dev-envelope', ip: '192.0.2.10', protocol: 'klap', model: 'P110', mac: 'AA:BB',
    transport: { send: async request => {
      calls.push(request.method);
      if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'VGVzdCBwbHVn' } };
      if (request.method === 'get_energy_usage') return { error_code: 0, result: { current_power: 12500, today_energy: 321, today_energy_mwh: 321456, month_energy: 4321, month_energy_mwh: 4321456 } };
      return { error_code: 0, result: { voltage_mv: 230400, current_ma: 543, power_mw: 12500 } };
    } },
  };
  await platform.readDevice(dev);
  assert.deepEqual(calls, ['get_device_info', 'get_energy_usage', 'get_emeter_data']);
  assert.equal(dev.name, 'Test plug');
  assert.deepEqual(dev.reading, { watts: 12.5, voltage: 230.4, current: 0.543, todayWh: 321.456, monthWh: 4321.456 });
  assert.equal(dev.totalWh, 4321.456);
});

test('publishes an existing Matter outlet On/Off state before waiting for energy telemetry', async () => {
  const { platform, calls } = makePlatform();
  const order = [];
  let resolveEnergy;
  const energyPending = new Promise(resolve => { resolveEnergy = resolve; });
  const dev = {
    id: 'dev-matter-state-first', ip: '192.0.2.13', protocol: 'klap', model: 'P110',
    transport: { send: async request => {
      order.push(request.method);
      if (request.method === 'get_device_info') return { error_code: 0, result: { device_on: true, nickname: 'Matter plug' } };
      if (request.method === 'get_energy_usage') return energyPending;
      return { error_code: 0, result: {} };
    } },
  };
  const uuid = platform.matterOutletUuid(dev);
  platform.matterRegistered.add(uuid);
  platform.api.matter.updateAccessoryState = async (...args) => {
    order.push('matter-onOff');
    calls.updated.push(args);
  };

  const reading = platform.readDevice(dev);
  while (!order.includes('get_energy_usage')) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(order, ['get_device_info', 'matter-onOff', 'get_energy_usage'],
    'the existing Matter outlet must receive On/Off before the energy endpoint is awaited');
  assert.deepEqual(calls.updated, [[uuid, 'onOff', { onOff: true }]]);
  assert.equal(platform.deviceMatterValues.get(uuid).on, true);

  resolveEnergy({ error_code: 0, result: { current_power: 12000, today_energy: 1, month_energy: 1 } });
  await reading;
});

test('publishes the plug HomeKit state before waiting for energy telemetry', async () => {
  const { platform } = makePlatform();
  let resolveEnergy;
  let energyStarted;
  const energyPending = new Promise(resolve => { resolveEnergy = resolve; });
  const energyRequestStarted = new Promise(resolve => { energyStarted = resolve; });
  const updates = [];
  const dev = {
    id: 'dev-state-first', ip: '192.0.2.12', protocol: 'klap', model: 'P110',
    transport: { send: async request => {
      if (request.method === 'get_device_info') {
        return { error_code: 0, result: { nickname: 'State first plug', device_on: true } };
      }
      if (request.method === 'get_energy_usage') {
        energyStarted();
        return energyPending;
      }
      return { error_code: 0, result: { power_mw: 12000 } };
    } },
  };
  platform.setupHomeAccessory = async () => {};
  platform.homeHandlers.set(dev.id, {
    setReachable(value) { updates.push(['reachable', value]); },
    update(info) { updates.push(['state', info.device_on]); },
    updateEnergy(reading) { updates.push(['energy', reading.watts]); },
  });

  const pendingRead = platform.readDevice(dev);
  await energyRequestStarted;
  assert.deepEqual(updates, [['reachable', true], ['state', true]],
    'HomeKit must receive the fresh On state before the energy endpoint responds');

  resolveEnergy({ error_code: 0, result: {
    current_power: 12000, today_energy_mwh: 1000, month_energy_mwh: 5000,
  } });
  await pendingRead;

  assert.deepEqual(updates, [
    ['reachable', true],
    ['state', true],
    ['energy', 12],
  ], 'energy telemetry follows the already-published HomeKit state');
  assert.equal(dev.reading.watts, 12);
  assert.equal(dev.totalWh, 5);
  platform.stop();
});

test('does not treat a KLAP error envelope as valid telemetry', async () => {
  const { platform } = makePlatform();
  const dev = { id: 'dev-error', model: 'P110', transport: { send: async () => ({ error_code: -1501, result: {} }) } };
  await platform.readDevice(dev);
  assert.equal(dev.reading, null);
});

test('checks Homebridge Matter enablement and supports API versions without isMatterEnabled', async () => {
  const { platform, calls } = makePlatform();
  platform.api.isMatterEnabled = undefined;
  assert.equal(platform.matterEnabled(), true);
  platform.store.counter('dev-a').update({ todayWh: 1, monthWh: 10 });
  platform.devices.set('dev-a', { id: 'dev-a', powerCapable: true, reading: { watts: 1 } });
  await platform.syncMatter();
  assert.equal(calls.registered.length, 1);
});

test('keeps individual device counters and publishes a single aggregate meter after a device is offline', async () => {
  const { platform, calls } = makePlatform();
  const counter = platform.store.counter('dev-a');
  counter.update({ todayWh: 5, monthWh: 50 });
  platform.devices.set('dev-a', { id: 'dev-a', protocol: 'klap', powerCapable: true });
  await platform.syncMatter();
  assert.equal(calls.registered.length, 1);
  assert.equal(calls.registered[0][2][0].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 50000);
  assert.equal(calls.removed.length, 0);
});

test('prefers live emeter power over stale zero current_power', async () => {
  const { platform } = makePlatform();
  const dev = {
    id: 'dev-live-power', ip: '192.0.2.11', protocol: 'klap', model: 'P110',
    transport: { send: async request => {
      if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'Live plug' } };
      if (request.method === 'get_energy_usage') return { error_code: 0, result: { current_power: 0, today_energy_mwh: 1000, month_energy_mwh: 5000 } };
      return { error_code: 0, result: { power_mw: 897700, voltage_mv: 223300, current_ma: 4011 } };
    } },
  };
  await platform.readDevice(dev);
  assert.equal(dev.reading.watts, 897.7);
  assert.equal(dev.powerCapable, true);
});

test('writes a read-only dashboard snapshot with aggregate and per-device telemetry', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-dashboard-'));
  try {
    const { platform } = makePlatform({}, directory);
    const counter = platform.store.counter('plug-a');
    counter.update({ todayWh: 25, monthWh: 125 });
    platform.devices.set('plug-a', {
      id: 'plug-a', name: 'Kitchen', model: 'P110', ip: '192.0.2.20',
      powerCapable: true, lastSeen: '2026-12-24T10:00:00.000Z',
      reading: { watts: 850, voltage: 230, current: 3.7, todayWh: 25, monthWh: 125 },
      totalWh: 125,
    });
    platform.writeDashboardSnapshot();
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'tapo-energy', 'dashboard.json'), 'utf8'));
    assert.equal(snapshot.totals.deviceCount, 1);
    assert.equal(snapshot.totals.onlineCount, 1);
    assert.equal(snapshot.totals.activePowerW, 850);
    assert.equal(snapshot.totals.totalWh, 125);
    assert.equal(snapshot.devices[0].name, 'Kitchen');
    assert.equal(snapshot.devices[0].current, 3.7);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('refreshes cumulative Matter energy on each poll without an app-side delay', async () => {
  const { platform, calls } = makePlatform();
  const counter = platform.store.counter('dev-energy-update');
  counter.update({ todayWh: 5, monthWh: 50 });
  platform.devices.set('dev-energy-update', {
    id: 'dev-energy-update',
    powerCapable: true,
    reading: { watts: 10 },
  });

  await platform.syncMatter();
  assert.equal(calls.registered.length, 1);
  assert.equal(calls.updated.length, 0);

  counter.update({ todayWh: 6, monthWh: 51 });
  platform.devices.get('dev-energy-update').reading = { watts: 12 };
  await platform.syncMatter();

  const energyUpdate = calls.updated.find(call => call[1] === 'electricalEnergyMeasurement');
  const powerUpdate = calls.updated.find(call => call[1] === 'electricalPowerMeasurement');
  assert.ok(energyUpdate, 'energy must be published on this poll');
  assert.equal(calls.updated.length, 2, 'both energy and power clusters are refreshed');
  assert.equal(energyUpdate[2].cumulativeEnergyImported.energy, 51000);
  assert.ok(Number.isInteger(energyUpdate[2].cumulativeEnergyImported.endTimestamp));
  assert.equal(powerUpdate[2].activePower, 12000);
});

test('does not send duplicate Matter cumulative updates when energy is unchanged', async () => {
  const { platform, calls } = makePlatform();
  const counter = platform.store.counter('dev-unchanged');
  counter.update({ todayWh: 5, monthWh: 50 });
  counter.lastIntervalAt = '2026-12-28T10:00:00.000Z';
  platform.devices.set('dev-unchanged', {
    id: 'dev-unchanged',
    powerCapable: true,
    reading: { watts: 10 },
  });

  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    await platform.syncMatter();
    const initialTimestamp = calls.registered[0][2][0]
      .clusters.electricalEnergyMeasurement.cumulativeEnergyImported.endTimestamp;
    counter.lastIntervalAt = new Date(initialTimestamp * 1000).toISOString();

    clock += 10_000;
    await platform.syncMatter();

    assert.equal(calls.updated.filter(call => call[1] === 'electricalEnergyMeasurement').length, 0);
    assert.equal(calls.updated.filter(call => call[1] === 'electricalPowerMeasurement').length, 0);
    assert.equal(initialTimestamp, calls.registered[0][2][0].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.endTimestamp);
  } finally {
    Date.now = realNow;
  }
});

test('restored Matter meter receives current energy and power state at startup', async () => {
  const { platform, calls } = makePlatform();
  const uuid = `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`;
  platform.configureMatterAccessory({ UUID: uuid });
  platform.store.counter('dev-restored').update({ todayWh: 5, monthWh: 50 });
  platform.devices.set('dev-restored', {
    id: 'dev-restored',
    powerCapable: true,
    reading: { watts: 10 },
  });

  await platform.syncMatter();

  assert.equal(calls.registered.length, 1);
  assert.deepEqual(calls.updated.map(call => call[1]).sort(), [
    'electricalEnergyMeasurement',
    'electricalPowerMeasurement',
  ]);
  assert.equal(platform.matterRestored.has(uuid), false);
});

test('registers the experimental ElectricalSensor when enabled, even before energy baseline', async () => {
  const { platform, calls } = makePlatform({ publishElectricalSensorTest: true });
  platform.devices.set('dev-sensor-test', {
    id: 'dev-sensor-test',
    powerCapable: true,
    reading: { watts: 42 },
  });

  await platform.syncMatter();

  const sensor = calls.registered.flatMap(call => call[2])
    .find(accessory => accessory.deviceType === 'ElectricalSensor');
  assert.ok(sensor, 'ElectricalSensor must be registered for the beta comparison');
  assert.equal(sensor.displayName, 'Electricity (ElectricalSensor test)');
  assert.equal(sensor.clusters.electricalPowerMeasurement.activePower, 42000);
  assert.deepEqual(sensor.clusters.electricalEnergyMeasurement, {});
});

test('updates ElectricalSensor with cumulative energy after its baseline becomes available', async () => {
  const { platform, calls } = makePlatform({ publishElectricalSensorTest: true });
  platform.devices.set('dev-sensor-energy', {
    id: 'dev-sensor-energy',
    powerCapable: true,
    reading: { watts: 12 },
  });

  await platform.syncMatter();
  const sensorUuid = 'uuid:homebridge-tapo-energy:electric-account:matter:ElectricalSensor:test:account-energy';
  assert.ok(platform.matterRegistered.has(sensorUuid));

  platform.store.counter('dev-sensor-energy').update({ todayWh: 5, monthWh: 50 });
  await platform.syncMatter();

  const energyUpdate = calls.updated.find(call =>
    call[0] === sensorUuid && call[1] === 'electricalEnergyMeasurement');
  assert.ok(energyUpdate, 'sensor should receive cumulative energy once the baseline exists');
  assert.equal(energyUpdate[2].cumulativeEnergyImported.energy, 50000);
});

test('records observed intervals and publishes the latest successful reading timestamp', async () => {
  const { platform, calls } = makePlatform();
  const dev = {
    id: 'dev-interval', ip: '192.0.2.31', protocol: 'klap', model: 'P110',
    transport: { send: async request => {
      if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'Interval plug' } };
      if (request.method === 'get_energy_usage') return { error_code: 0, result: { today_energy_mwh: 10000, month_energy_mwh: 50000 } };
      return { error_code: 0, result: { power_mw: 1000 } };
    } },
  };
  try {
    await platform.readDevice(dev);
    assert.equal(dev.totalWh, 50, 'first reading seeds the month-to-date baseline');
    assert.equal(platform.store.intervals[0].wh, 0);
    dev.transport.send = async request => {
      if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'Interval plug' } };
      if (request.method === 'get_energy_usage') return { error_code: 0, result: { today_energy_mwh: 11000, month_energy_mwh: 51000 } };
      return { error_code: 0, result: { power_mw: 1000 } };
    };
    await platform.readDevice(dev);
    assert.equal(dev.totalWh, 51);
    assert.equal(platform.store.intervals.length, 1, 'samples in the same hour are merged');
    assert.equal(platform.store.intervals[0].wh, 1);
    assert.equal(platform.store.intervals[0].cumulativeWh, 51);
    platform.devices.set(dev.id, dev);
    await platform.syncMatter();
    const accessory = calls.registered[0][2][0];
    const measurement = accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported;
    assert.equal(measurement.energy, 51000);
    assert.equal(measurement.endTimestamp, Math.floor(Date.parse(dev.counter.lastIntervalAt) / 1000));
  } finally {
    platform.stop();
  }
});

test('uses the account-scoped Matter UUID and retires the legacy installation-wide UUID', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-identity-'));
  try {
    const { platform, calls } = makePlatform({ companyName: 'Tapo Energy' }, directory);
    const legacyUuid = 'uuid:homebridge-tapo-energy:electric-account:matter:ElectricalMeter';
    const uuid = `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`;
    platform.configureMatterAccessory({ UUID: legacyUuid, manufacturer: 'Old name', serialNumber: 'TAPO-ENERGY-ACCOUNT' });
    platform.store.counter('dev-identity').update({ todayWh: 1, monthWh: 10 });
    platform.devices.set('dev-identity', { id: 'dev-identity', powerCapable: true, reading: { watts: 1 } });

    await platform.syncMatter();

    const accessory = calls.registered[0][2][0];
    assert.equal(accessory.UUID, uuid);
    assert.equal(accessory.manufacturer, 'Tapo Energy');
    assert.equal(accessory.model, 'Electric account');
    assert.equal(accessory.serialNumber, platform.utilityAccount.account.number);
    assert.equal(accessory.UUID, `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`);
    assert.equal(calls.removed.length, 1);
    assert.equal(calls.removed[0][2][0].UUID, legacyUuid);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('authenticates each discovered device through the utility login before reading KLAP telemetry', async () => {
  const { platform } = makePlatform();
  const order = [];
  const dev = {
    id: 'dev-auth', ip: '192.0.2.44', protocol: 'klap', model: 'P110',
    transport: {
      authenticate: async () => { order.push('authenticate'); return { authenticated: true }; },
      send: async request => {
        order.push(request.method);
        if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'Authenticated plug' } };
        if (request.method === 'get_energy_usage') return { error_code: 0, result: { today_energy_mwh: 1000, month_energy_mwh: 5000 } };
        return { error_code: 0, result: { power_mw: 1200 } };
      },
    },
  };
  await platform.readDevice(dev);
  assert.deepEqual(order, ['authenticate', 'get_device_info', 'get_energy_usage', 'get_emeter_data']);
  assert.equal(dev.lastError, null);
});

test('registers the production meter with the same Matter identity and measurement shape as Evergy', async () => {
  const { platform, calls } = makePlatform({ companyName: 'Tapo Energy', accountName: 'House' });
  const counter = platform.store.counter('dev-account-meter');
  counter.update({ todayWh: 5, monthWh: 50 });
  platform.devices.set('dev-account-meter', {
    id: 'dev-account-meter',
    powerCapable: true,
    reading: { watts: 42 },
  });

  await platform.syncMatter();
  assert.equal(calls.registered.length, 1);
  const accessory = calls.registered[0][2][0];
  assert.equal(accessory.deviceType, 'ElectricalMeter');
  assert.equal(accessory.displayName, 'Tapo Energy Meter');
  assert.equal(accessory.manufacturer, 'Tapo Energy');
  assert.equal(accessory.model, 'Electric account');
  assert.equal(accessory.serialNumber, platform.utilityAccount.account.number);
  assert.equal(accessory.UUID, `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`);
  assert.deepEqual(Object.keys(accessory.clusters).sort(), [
    'electricalEnergyMeasurement',
    'electricalPowerMeasurement',
  ]);
  assert.deepEqual(Object.keys(accessory.clusters.electricalEnergyMeasurement), ['cumulativeEnergyImported']);
  assert.deepEqual(Object.keys(accessory.clusters.electricalPowerMeasurement), ['activePower']);
  assert.equal(accessory.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 50000);
  assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, 42000);
  assert.equal(accessory.context.electricityAccount.label, 'House');
  assert.equal(accessory.context.electricityAccount.id, accessory.context.electricityMeter.accountId);
  assert.equal(accessory.context.electricityMeter.serialNumber, accessory.serialNumber);
  assert.equal(accessory.context.electricityMeter.id, platform.utilityAccount.meter.id);
  assert.equal(accessory.context.electricityMeter.accountId, accessory.context.electricityAccount.id);
  assert.equal(accessory.context.utility.id, 'tapo-energy');
});

test('leaves a restored Matter meter untouched until its cumulative energy baseline is available', async () => {
  const { platform, calls } = makePlatform();
  const uuid = `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`;
  platform.configureMatterAccessory({ UUID: uuid });
  platform.devices.set('dev-no-baseline', {
    id: 'dev-no-baseline',
    powerCapable: true,
    reading: { watts: 20 },
  });

  await platform.syncMatter();
  assert.equal(calls.registered.length, 0);
  assert.equal(calls.updated.length, 0);
  assert.equal(calls.removed.length, 0);
  assert.equal(platform.matterRestored.has(uuid), true);
});


test('publishes an individual energy-capable Tapo device as a Matter outlet and controls it locally', async () => {
  const { platform, calls } = makePlatform({ matterEnergyMode: 'individual' });
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const sent = [];
  const dev = {
    id: 'dev-outlet-live', name: 'Kitchen P110M', model: 'P110M', mac: 'AA:BB:CC',
    powerCapable: true, info: { device_on: true },
    reading: { watts: 42.5 }, totalWh: 123.4,
    transport: { send: async request => { sent.push(request); return { error_code: 0, result: {} }; } },
  };
  platform.devices.set(dev.id, dev);
  const counter = platform.store.counter(dev.id);
  counter.update({ todayWh: 1, monthWh: 123.4 });
  dev.counter = counter;
  await platform.syncMatter();

  const outlet = calls.registered.flatMap(call => call[2]).find(item => item.deviceType === 'OnOffOutlet');
  assert.ok(outlet, 'individual plug must be registered separately from the account meter');
  assert.equal(outlet.displayName, 'Kitchen P110M');
  assert.equal(outlet.clusters.onOff.onOff, true);
  assert.equal(outlet.clusters.electricalPowerMeasurement.activePower, 42500);
  assert.equal(outlet.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 123400);
  assert.equal(outlet.context.deviceId, dev.id);

  await outlet.handlers.onOff.off();
  assert.deepEqual(sent, [{ method: 'set_device_info', params: { device_on: false } }]);
  assert.deepEqual(calls.updated.find(call => call[1] === 'onOff')[2], { onOff: false });

  await platform.syncMatter();
  assert.equal(calls.updated.filter(call => call[0] === outlet.UUID && call[1] === 'onOff').length, 1,
    'the next poll must not repeat the on/off event already sent by the control handler');
});


test('publishes cumulative energy in the selected Matter location only', async () => {
  const { platform, calls } = makePlatform();
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const counter = platform.store.counter('dev-energy-mode');
  counter.update({ todayWh: 3, monthWh: 80 });
  const dev = {
    id: 'dev-energy-mode', name: 'Mode test plug', model: 'P110M',
    powerCapable: true, reading: { watts: 24 }, totalWh: 80,
    info: { device_on: true },
    transport: { send: async () => ({ error_code: 0, result: {} }) },
  };
  platform.devices.set(dev.id, dev);

  await platform.syncMatter();
  let accessories = calls.registered.flatMap(call => call[2]);
  let outlet = accessories.find(item => item.deviceType === 'OnOffOutlet');
  let meter = accessories.find(item => item.deviceType === 'ElectricalMeter');
  assert.ok(outlet && meter);
  assert.equal(outlet.clusters.electricalPowerMeasurement.activePower, 24000);
  assert.equal('electricalEnergyMeasurement' in outlet.clusters, false,
    'default account mode must not publish cumulative energy on individual outlets');
  assert.equal(meter.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 80000);

  platform.config.matterEnergyMode = 'individual';
  await platform.syncMatter();
  accessories = calls.registered.flatMap(call => call[2]);
  outlet = accessories.filter(item => item.deviceType === 'OnOffOutlet').at(-1);
  meter = accessories.filter(item => item.deviceType === 'ElectricalMeter').at(-1);
  assert.ok(outlet && meter);
  assert.equal(outlet.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 80000);
  assert.deepEqual(meter.clusters.electricalEnergyMeasurement, {},
    'individual mode must keep the account meter but suppress its cumulative-energy value');
  assert.equal(meter.clusters.electricalPowerMeasurement.activePower, 24000);
  assert.equal(counter.totalWh, 80, 'changing publication mode must not mutate the stored counter');
  assert.ok(calls.removed.some(call => call[2].some(item => item.UUID ===
    'uuid:homebridge-tapo-energy:dev-energy-mode:matter:OnOffOutlet:power-only')),
  'switching modes retires the previous Matter outlet endpoint');
  assert.ok(calls.removed.some(call => call[2].some(item =>
    item.UUID === `uuid:homebridge-tapo-energy:${platform.utilityAccount.account.id}:matter:ElectricalMeter`)),
  'switching modes re-commissions the account meter with the matching Matter feature map');
});

test('hiding an individual Matter outlet does not remove its energy counter or aggregate meter contribution', async () => {
  const { platform, calls } = makePlatform({ devices: [{ id: 'dev-hidden-outlet', hidden: true, entity: 'outlet' }] });
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const counter = platform.store.counter('dev-hidden-outlet');
  counter.update({ todayWh: 2, monthWh: 250 });
  platform.devices.set('dev-hidden-outlet', {
    id: 'dev-hidden-outlet', model: 'P110M', powerCapable: true,
    reading: { watts: 10 }, totalWh: 250, info: { device_on: true },
  });

  await platform.syncMatter();

  const accessories = calls.registered.flatMap(call => call[2]);
  assert.equal(accessories.filter(item => item.deviceType === 'OnOffOutlet').length, 0);
  const accountMeter = accessories.find(item => item.deviceType === 'ElectricalMeter');
  assert.ok(accountMeter, 'aggregate meter remains published');
  assert.equal(accountMeter.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 250000);
  assert.equal(platform.store.counters.get('dev-hidden-outlet').totalWh, 250);
});


test('declares per-outlet cumulative energy before the first baseline and fills it later', async () => {
  const { platform, calls } = makePlatform({ matterEnergyMode: 'individual' });
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const dev = {
    id: 'dev-outlet-no-baseline', name: 'Plug without initial energy', model: 'P110M',
    powerCapable: true, reading: { watts: 18 }, info: { device_on: true },
    transport: { send: async () => ({ error_code: 0, result: {} }) },
  };
  platform.devices.set(dev.id, dev);

  await platform.syncMatter();
  const outlet = calls.registered.flatMap(call => call[2])
    .find(item => item.deviceType === 'OnOffOutlet');
  assert.ok(outlet);
  assert.deepEqual(outlet.clusters.electricalEnergyMeasurement, {
    cumulativeEnergyImported: { energy: 0 },
  });

  const counter = platform.store.counter(dev.id);
  counter.update({ todayWh: 2, monthWh: 12 });
  dev.totalWh = 12;
  await platform.syncMatter();

  const energyUpdate = calls.updated.find(call =>
    call[0] === outlet.UUID && call[1] === 'electricalEnergyMeasurement');
  assert.ok(energyUpdate, 'the first real baseline must populate the already-declared feature');
  assert.equal(energyUpdate[2].cumulativeEnergyImported.energy, 12000);
});

test('throttles individual Matter outlet energy reports to one per minute like Tapo Hub', async () => {
  const { platform, calls } = makePlatform({ matterEnergyMode: 'individual' });
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const counter = platform.store.counter('dev-outlet-throttle');
  counter.update({ todayWh: 5, monthWh: 50 });
  const dev = {
    id: 'dev-outlet-throttle', name: 'Metered plug', model: 'P110M',
    powerCapable: true, reading: { watts: 10 }, totalWh: 50,
    info: { device_on: true },
    transport: { send: async () => ({ error_code: 0, result: {} }) },
  };
  platform.devices.set(dev.id, dev);

  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    await platform.syncMatter();
    const outlet = calls.registered.flatMap(call => call[2])
      .find(item => item.deviceType === 'OnOffOutlet');
    assert.ok(outlet);
    assert.equal(outlet.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 50000);

    dev.totalWh = 51;
    clock += 1_000;
    await platform.syncMatter();
    assert.equal(calls.updated.filter(call =>
      call[0] === outlet.UUID && call[1] === 'electricalEnergyMeasurement').length, 1);

    dev.totalWh = 52;
    clock += 30_000;
    await platform.syncMatter();
    assert.equal(calls.updated.filter(call =>
      call[0] === outlet.UUID && call[1] === 'electricalEnergyMeasurement').length, 1,
    'a second energy event inside the minute must be suppressed');

    dev.totalWh = 53;
    clock += 30_000;
    await platform.syncMatter();
    const energyUpdates = calls.updated.filter(call =>
      call[0] === outlet.UUID && call[1] === 'electricalEnergyMeasurement');
    assert.equal(energyUpdates.length, 2);
    assert.equal(energyUpdates[1][2].cumulativeEnergyImported.energy, 53000);
  } finally {
    Date.now = realNow;
    platform.stop();
  }
});


test('an unplugged direct Matter outlet clears stale live watts without touching cumulative energy', async () => {
  const { platform, calls } = makePlatform();
  platform.api.matter.deviceTypes.OnOffOutlet = 'OnOffOutlet';
  const dev = {
    id: 'dev-direct-offline', name: 'Direct plug', model: 'P110M',
    powerCapable: true, reading: { watts: 18.5, voltage: 230, current: 0.08 },
    transport: { send: async () => ({ error_code: -1501, result: {} }) },
  };
  platform.devices.set(dev.id, dev);
  const uuid = platform.matterOutletUuid(dev);
  platform.matterRegistered.add(uuid);
  platform.deviceMatterValues.set(uuid, { power: 18500, on: true });
  const counter = platform.store.counter(dev.id);
  counter.update({ todayWh: 3, monthWh: 80 });
  const totalWh = counter.totalWh;

  await platform.pollMatterPower();

  assert.equal(dev.reading, null, 'the last live telemetry sample must not remain visible');
  assert.ok(calls.updated.some(call =>
    call[0] === uuid && call[1] === 'electricalPowerMeasurement' && call[2].activePower === null
  ), 'Matter activePower is cleared on communication failure');
  assert.equal(platform.deviceMatterValues.get(uuid).power, null);
  assert.equal(counter.totalWh, totalWh, 'the cumulative energy counter is not changed');
});

test('does not start timers or Fast Lane when shutdown interrupts the initial poll', async () => {
  const { platform } = makePlatform({
    email: 'test@example.com', password: 'test-password', matterFastLane: true,
  });
  let finishPoll;
  platform.loadDeviceCache = () => {};
  platform.removeHiddenHomeAccessories = () => {};
  platform.poll = () => new Promise(resolve => { finishPoll = resolve; });

  const starting = platform.start();
  await Promise.resolve();
  platform.stop();
  finishPoll();
  await starting;

  assert.equal(platform.pollTimer, undefined);
  assert.equal(platform.homeStateTimer, undefined);
  assert.equal(platform.saveTimer, undefined);
  assert.equal(platform.fastLane, null);
});

test('does not set up H100 accessories when shutdown interrupts the hub info request', async () => {
  const { platform } = makePlatform();
  let resolveInfo;
  let alarmSetups = 0;
  platform.setupHubAlarm = () => { alarmSetups++; };
  const hub = {
    id: 'hub-shutdown', model: 'H100', name: 'Hall hub',
    getInfo: () => new Promise(resolve => { resolveInfo = resolve; }),
    getChildren: async () => [],
  };

  const reading = platform.readHubChildren(hub);
  await new Promise(resolve => setImmediate(resolve));
  platform.stop();
  resolveInfo({ nickname: 'Hall hub', in_alarm: true });
  await reading;

  assert.equal(alarmSetups, 0, 'shutdown must prevent late accessory registration');
  assert.equal(platform.hubChildren.size, 0);
});

test('does not set up an H100 alarm directly after platform shutdown', () => {
  const { platform } = makePlatform();
  let accessoryRequests = 0;
  platform.api.hap = { Categories: { SWITCH: 8, ALARM_SYSTEM: 9 }, Service: {} };
  platform.api.platformAccessory = class PlatformAccessory {};
  platform.accessoryFor = () => { accessoryRequests++; throw new Error('must not create accessories'); };
  platform.stopped = true;

  platform.setupHubAlarm({ id: 'hub-stopped', model: 'H100' }, { in_alarm: true });

  assert.equal(accessoryRequests, 0);
  assert.equal(platform.hubAlarmHandlers.size, 0);
});
