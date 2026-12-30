'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyRuntime } = require('../platform.energy-base');
const { RelayBox, Relay, relayKind } = require('../lib/relays');

function makeRuntime() {
  const events = new EventEmitter();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-upstream-adapter-'));
  const api = {
    user: { storagePath: () => storage },
    on: events.on.bind(events),
    hap: { uuid: { generate: value => `uuid:${value}` } },
    matter: null,
  };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return new TapoEnergyRuntime(log, { email: 'owner@example.com', password: 'local-pass' }, api);
}

test('upstream device energy read is enriched and recorded by Energy Edition without a second poller', async () => {
  const runtime = makeRuntime();
  const dev = {
    id: 'p110-energy-adapter',
    kind: 'plug',
    rec: { id: 'p110-energy-adapter', model: 'P110M', family: 'tapo' },
    request: async method => {
      if (method === 'get_energy_usage') return {
        current_power: 12000,
        today_energy_mwh: 125000,
        month_energy_mwh: 850000,
      };
      if (method === 'get_emeter_data') return {
        power_mw: 12345,
        voltage_mv: 230400,
        current_ma: 540,
      };
      throw new Error(`unexpected method ${method}`);
    },
    getEnergy: async () => ({ watts: 12, todayWh: 125, monthWh: 850 }),
  };

  runtime.attachEnergy(dev);
  const reading = await dev.getEnergy();

  assert.deepEqual(reading, {
    watts: 12.345,
    todayWh: 125,
    monthWh: 850,
    voltage: 230.4,
    current: 0.54,
  });
  assert.equal(dev.reading.watts, 12.345);
  assert.equal(dev.reading.voltage, 230.4);
  assert.equal(runtime.store.counter(dev.id).started, true);
  assert.equal(runtime.store.counters.has(dev.id), true);
  runtime.stop();
});

test('upstream RelayBox child energy reads feed the same Energy Edition counter', async () => {
  const runtime = makeRuntime();
  const relay = {
    id: 's112-relay-energy-adapter',
    kind: 'plug',
    parentId: 's112-parent',
    parent: { id: 's112-parent', childCall: async () => [] },
    rec: { id: 's112-relay-energy-adapter', model: 'S112' },
    getEnergy: async () => ({ watts: 8.5, todayWh: 50, monthWh: 400 }),
  };

  runtime.attachEnergy(relay);
  const reading = await relay.getEnergy();

  assert.deepEqual(reading, { watts: 8.5, todayWh: 50, monthWh: 400 });
  assert.equal(runtime.store.counter(relay.id).started, true);
  assert.equal(relay.isRelay, true);
  assert.equal(relay.parentId, 's112-parent');
  runtime.stop();
});


test('live upstream RelayBox changes stay in the Energy Edition relay registry', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  const parent = {
    id: 's112-parent-live',
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) {
        this.relays = next;
        return 'applied';
      },
    },
  };
  const makeRelay = id => ({
    id,
    kind: 'plug',
    parent,
    rec: { id, model: 'S112' },
    getEnergy: async () => ({ watts: 8, todayWh: 40, monthWh: 200 }),
  });
  const first = makeRelay('s112-relay-first');
  parent.relays.relays.set(first.id, first);

  runtime.installRelayEnergyAdapter(parent);
  assert.strictEqual(runtime.relayDevices.get(first.id), first);
  assert.equal(first.isRelay, true);
  assert.equal(first.parentId, parent.id);
  await first.getEnergy();
  assert.equal(runtime.store.counter(first.id).started, true);

  const second = makeRelay('s112-relay-second');
  const result = await parent.relays.apply(new Map([[second.id, second]]));
  assert.equal(result, 'applied');
  assert.equal(runtime.relayDevices.has(first.id), false,
    'a relay removed by a Tapo work-mode change is removed from energy totals');
  assert.strictEqual(runtime.relayDevices.get(second.id), second,
    'a newly-created relay is added without a second polling loop');
  assert.equal(second.isRelay, true);
  assert.equal(second.parentId, parent.id);
  await second.getEnergy();
  assert.equal(runtime.store.counter(second.id).started, true);
  runtime.stop();
});


test('new runtime wires H100 SecuritySystem and optional automation Switch from per-hub preferences', () => {
  const runtime = makeRuntime();
  const servicesByAccessory = new Map();
  const accessories = new Map();
  const removed = [];
  const Service = {
    AccessoryInformation: 'AccessoryInformation',
    Switch: 'Switch',
    SecuritySystem: 'SecuritySystem',
  };
  const Characteristic = {
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    SerialNumber: 'SerialNumber',
    FirmwareRevision: 'FirmwareRevision',
    On: 'On',
    SecuritySystemCurrentState: { AWAY_ARM: 1, ALARM_TRIGGERED: 4 },
    SecuritySystemTargetState: { DISARM: 3 },
  };
  class FakeCharacteristic {
    onGet(fn) { this.get = fn; return this; }
    onSet(fn) { this.set = fn; return this; }
    setProps(props) { this.props = props; return this; }
    updateValue(value) { this.value = value; return this; }
  }
  class FakeService {
    constructor() { this.chars = new Map(); }
    getCharacteristic(key) {
      if (!this.chars.has(key)) this.chars.set(key, new FakeCharacteristic());
      return this.chars.get(key);
    }
    setCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); return this; }
    updateCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); return this; }
  }
  class FakeAccessory {
    constructor(name, category) {
      this.displayName = name;
      this.category = category;
      this.context = {};
      this.services = new Map();
    }
    getService(type) { return this.services.get(type); }
    getServiceById(type, subtype) { return this.services.get(subtype ? `${type}:${subtype}` : type); }
    addService(type, name, subtype) {
      const key = subtype ? `${type}:${subtype}` : type;
      const svc = new FakeService();
      this.services.set(key, svc);
      return svc;
    }
    removeService(type) { this.services.delete(type); }
  }
  runtime.api.hap = {
    Service,
    Characteristic,
    Categories: { SWITCH: 1, ALARM_SYSTEM: 2 },
    uuid: { generate: value => `uuid:${value}` },
    HapStatusError: class extends Error {},
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  };
  runtime.api.platformAccessory = FakeAccessory;
  runtime.api.updatePlatformAccessories = () => {};
  runtime.stopped = false;
  runtime.devicePreference = () => ({ entity: 'alarm', publishAlarmSwitch: true, name: 'Hall siren' });
  runtime.accessoryFor = (id, name, category) => {
    if (!accessories.has(id)) accessories.set(id, new FakeAccessory(name, category));
    return accessories.get(id);
  };
  runtime.unregisterHomeAccessory = id => removed.push(id);
  runtime.hubAlarmHandlers = new Map();
  runtime.hubAlarmSwitchHandlers = new Map();
  runtime.homeHandlers = new Map();
  const hub = { id: 'h100-adapter', name: 'Hall', model: 'H100', soundAlarm: async () => {} };

  runtime.setupHubAlarm(hub, { in_alarm: false });
  const alarm = runtime.hubAlarmHandlers.get(hub.id);
  const automation = runtime.hubAlarmSwitchHandlers.get(hub.id);
  assert.ok(alarm);
  assert.ok(automation);
  assert.strictEqual(alarm.automationSwitchHandler, automation);
  assert.equal(accessories.get(hub.id).category, 2);
  assert.equal(accessories.get(`${hub.id}:siren-switch`).category, 1);

  runtime.devicePreference = () => ({ entity: 'alarm', publishAlarmSwitch: false, name: 'Hall siren' });
  runtime.setupHubAlarm(hub, { in_alarm: false });
  assert.strictEqual(runtime.hubAlarmHandlers.get(hub.id), alarm);
  assert.equal(runtime.hubAlarmSwitchHandlers.has(hub.id), false);
  assert.equal(alarm.automationSwitchHandler, null);
  assert.ok(removed.includes(`${hub.id}:siren-switch`));

  alarm.stop();
  runtime.stop();
});


test('active runtime registers Matter outlets with cumulative energy and throttles energy updates', async () => {
  const runtime = makeRuntime();
  const registered = [];
  const updates = [];
  const dev = {
    id: 'matter-energy-plug',
    kind: 'plug',
    model: 'P110M',
    name: 'Kitchen plug',
    rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:FF' },
    powerCapable: true,
    totalWh: 12.345,
    info: { device_id: 'matter-energy-plug', device_on: true },
    reading: { watts: 20 },
  };
  runtime.config = { publishEnergy: true, matterEnergyMode: 'individual' };
  runtime.devices = new Map([[dev.id, dev]]);
  runtime.relayDevices = new Map();
  runtime.store.counters.set(dev.id, { totalWh: 12.345 });
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map();
  runtime.matterRestored = new Set();
  runtime.deviceMatterValues = new Map();
  runtime.devicePreference = () => ({ hidden: false, entity: 'outlet', keepHomeKit: true, name: 'Kitchen plug' });
  runtime.matterOutletUuid = item => `uuid:${item.id}`;
  runtime.unregisterHomeAccessory = () => {};
  runtime.homeHandlers = new Map();
  runtime.api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async (uuid, cluster, value) => updates.push({ uuid, cluster, value }),
  };

  const wanted = new Set();
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.deepEqual([...wanted], ['uuid:matter-energy-plug']);
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0].clusters.onOff, { onOff: true });
  assert.deepEqual(registered[0].clusters.electricalPowerMeasurement, { activePower: 20000 });
  assert.deepEqual(registered[0].clusters.electricalEnergyMeasurement, {
    cumulativeEnergyImported: { energy: 12345 },
  });

  dev.totalWh = 13;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.ok(updates.some(item => item.cluster === 'electricalEnergyMeasurement' &&
    item.value.cumulativeEnergyImported.energy === 13000));

  dev.totalWh = 14;
  const before = updates.filter(item => item.cluster === 'electricalEnergyMeasurement').length;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.equal(updates.filter(item => item.cluster === 'electricalEnergyMeasurement').length, before,
    'cumulative energy is not resent more than once per minute');
  runtime.stop();
});

test('energy registry drops relays when their upstream parent is retired', () => {
  const runtime = makeRuntime();
  const parent = {
    id: 'retired-s112-parent',
    kind: 'plug',
    rec: { id: 'retired-s112-parent', model: 'S112', family: 'tapo' },
    relays: { relays: new Map() },
  };
  const relay = {
    id: 'retired-s112-child',
    kind: 'plug',
    parent,
    rec: { id: 'retired-s112-child', model: 'S112' },
    getEnergy: async () => ({ watts: 5, todayWh: 20, monthWh: 100 }),
  };
  parent.relays.relays.set(relay.id, relay);
  runtime.devices = new Map([[parent.id, parent]]);
  runtime.refreshEnergyDevices();
  assert.strictEqual(runtime.relayDevices.get(relay.id), relay);

  // Mirrors the upstream Kasa twin-replacement lifecycle: the old parent is
  // removed from the live device map before the registry is rebuilt.
  runtime.devices.delete(parent.id);
  runtime.refreshEnergyDevices();
  assert.equal(runtime.relayDevices.has(relay.id), false);
  runtime.stop();
});

test('account Matter meter sums each live energy counter once, including hidden relay counters', async () => {
  const runtime = makeRuntime();
  const registered = [];
  runtime.config = {
    ...runtime.config,
    matterEnergyMode: 'account',
    publishEnergy: true,
    publishPower: false,
    publishElectricalSensorTest: false,
  };
  runtime.devices = new Map();
  runtime.relayDevices = new Map();
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map();
  runtime.matterRestored = new Map();
  runtime.lastMatterValues = new Map();
  runtime.deviceMatterValues = new Map();
  runtime.api.isMatterEnabled = () => true;
  runtime.api.matter = {
    deviceTypes: { ElectricalMeter: 'ElectricalMeter', OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async () => {},
    unregisterPlatformAccessories: async () => {},
  };

  // Parent RelayBox is not an energy counter; each metered child is. Hidden
  // children remain in this ledger, regardless of HomeKit visibility.
  runtime.store.counters.set('p110-visible', {
    started: true, totalWh: 120, lastIntervalAt: '2026-12-30T10:00:00.000Z',
  });
  runtime.store.counters.set('s112-hidden-child', {
    started: true, totalWh: 45, lastIntervalAt: '2026-12-30T10:00:00.000Z',
  });
  runtime.store.counters.set('s112-visible-child', {
    started: true, totalWh: 30, lastIntervalAt: '2026-12-30T10:00:00.000Z',
  });
  runtime.store.counters.set('s112-parent-no-counter', {
    started: false, totalWh: 0,
  });

  try {
    await runtime.syncMatter();
    const meter = registered.find(item => item.deviceType === 'ElectricalMeter');
    assert.ok(meter, 'the account-level ElectricalMeter is commissioned');
    assert.deepEqual(meter.clusters.electricalEnergyMeasurement.cumulativeEnergyImported, {
      energy: 195000,
      endTimestamp: Math.floor(Date.parse('2026-12-30T10:00:00.000Z') / 1000),
    }, '120 Wh + 45 Wh + 30 Wh are counted once; the parent contributes nothing');
    assert.equal(registered.filter(item => item.deviceType === 'ElectricalMeter').length, 1,
      'there is exactly one account-level meter');
  } finally {
    runtime.stop();
  }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyRuntime } = require('../platform.energy-base');
const { RelayBox, Relay, relayKind } = require('../lib/relays');

function makeRuntime() {
  const events = new EventEmitter();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-upstream-adapter-'));
  const api = {
    user: { storagePath: () => storage },
    on: events.on.bind(events),
    hap: { uuid: { generate: value => `uuid:${value}` } },
    matter: null,
  };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return new TapoEnergyRuntime(log, { email: 'owner@example.com', password: 'local-pass' }, api);
}

test('upstream device energy read is enriched and recorded by Energy Edition without a second poller', async () => {
  const runtime = makeRuntime();
  const dev = {
    id: 'p110-energy-adapter',
    kind: 'plug',
    rec: { id: 'p110-energy-adapter', model: 'P110M', family: 'tapo' },
    request: async method => {
      if (method === 'get_energy_usage') return {
        current_power: 12000,
        today_energy_mwh: 125000,
        month_energy_mwh: 850000,
      };
      if (method === 'get_emeter_data') return {
        power_mw: 12345,
        voltage_mv: 230400,
        current_ma: 540,
      };
      throw new Error(`unexpected method ${method}`);
    },
    getEnergy: async () => ({ watts: 12, todayWh: 125, monthWh: 850 }),
  };

  runtime.attachEnergy(dev);
  const reading = await dev.getEnergy();

  assert.deepEqual(reading, {
    watts: 12.345,
    todayWh: 125,
    monthWh: 850,
    voltage: 230.4,
    current: 0.54,
  });
  assert.equal(dev.reading.watts, 12.345);
  assert.equal(dev.reading.voltage, 230.4);
  assert.equal(runtime.store.counter(dev.id).started, true);
  assert.equal(runtime.store.counters.has(dev.id), true);
  runtime.stop();
});

test('upstream RelayBox child energy reads feed the same Energy Edition counter', async () => {
  const runtime = makeRuntime();
  const relay = {
    id: 's112-relay-energy-adapter',
    kind: 'plug',
    parentId: 's112-parent',
    parent: { id: 's112-parent', childCall: async () => [] },
    rec: { id: 's112-relay-energy-adapter', model: 'S112' },
    getEnergy: async () => ({ watts: 8.5, todayWh: 50, monthWh: 400 }),
  };

  runtime.attachEnergy(relay);
  const reading = await relay.getEnergy();

  assert.deepEqual(reading, { watts: 8.5, todayWh: 50, monthWh: 400 });
  assert.equal(runtime.store.counter(relay.id).started, true);
  assert.equal(relay.isRelay, true);
  assert.equal(relay.parentId, 's112-parent');
  runtime.stop();
});


test('live upstream RelayBox changes stay in the Energy Edition relay registry', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  const parent = {
    id: 's112-parent-live',
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) {
        this.relays = next;
        return 'applied';
      },
    },
  };
  const makeRelay = id => ({
    id,
    kind: 'plug',
    parent,
    rec: { id, model: 'S112' },
    getEnergy: async () => ({ watts: 8, todayWh: 40, monthWh: 200 }),
  });
  const first = makeRelay('s112-relay-first');
  parent.relays.relays.set(first.id, first);

  runtime.installRelayEnergyAdapter(parent);
  assert.strictEqual(runtime.relayDevices.get(first.id), first);
  assert.equal(first.isRelay, true);
  assert.equal(first.parentId, parent.id);
  await first.getEnergy();
  assert.equal(runtime.store.counter(first.id).started, true);

  const second = makeRelay('s112-relay-second');
  const result = await parent.relays.apply(new Map([[second.id, second]]));
  assert.equal(result, 'applied');
  assert.equal(runtime.relayDevices.has(first.id), false,
    'a relay removed by a Tapo work-mode change is removed from energy totals');
  assert.strictEqual(runtime.relayDevices.get(second.id), second,
    'a newly-created relay is added without a second polling loop');
  assert.equal(second.isRelay, true);
  assert.equal(second.parentId, parent.id);
  await second.getEnergy();
  assert.equal(runtime.store.counter(second.id).started, true);
  runtime.stop();
});


test('new runtime wires H100 SecuritySystem and optional automation Switch from per-hub preferences', () => {
  const runtime = makeRuntime();
  const servicesByAccessory = new Map();
  const accessories = new Map();
  const removed = [];
  const Service = {
    AccessoryInformation: 'AccessoryInformation',
    Switch: 'Switch',
    SecuritySystem: 'SecuritySystem',
  };
  const Characteristic = {
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    SerialNumber: 'SerialNumber',
    FirmwareRevision: 'FirmwareRevision',
    On: 'On',
    SecuritySystemCurrentState: { AWAY_ARM: 1, ALARM_TRIGGERED: 4 },
    SecuritySystemTargetState: { DISARM: 3 },
  };
  class FakeCharacteristic {
    onGet(fn) { this.get = fn; return this; }
    onSet(fn) { this.set = fn; return this; }
    setProps(props) { this.props = props; return this; }
    updateValue(value) { this.value = value; return this; }
  }
  class FakeService {
    constructor() { this.chars = new Map(); }
    getCharacteristic(key) {
      if (!this.chars.has(key)) this.chars.set(key, new FakeCharacteristic());
      return this.chars.get(key);
    }
    setCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); return this; }
    updateCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); return this; }
  }
  class FakeAccessory {
    constructor(name, category) {
      this.displayName = name;
      this.category = category;
      this.context = {};
      this.services = new Map();
    }
    getService(type) { return this.services.get(type); }
    getServiceById(type, subtype) { return this.services.get(subtype ? `${type}:${subtype}` : type); }
    addService(type, name, subtype) {
      const key = subtype ? `${type}:${subtype}` : type;
      const svc = new FakeService();
      this.services.set(key, svc);
      return svc;
    }
    removeService(type) { this.services.delete(type); }
  }
  runtime.api.hap = {
    Service,
    Characteristic,
    Categories: { SWITCH: 1, ALARM_SYSTEM: 2 },
    uuid: { generate: value => `uuid:${value}` },
    HapStatusError: class extends Error {},
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  };
  runtime.api.platformAccessory = FakeAccessory;
  runtime.api.updatePlatformAccessories = () => {};
  runtime.stopped = false;
  runtime.devicePreference = () => ({ entity: 'alarm', publishAlarmSwitch: true, name: 'Hall siren' });
  runtime.accessoryFor = (id, name, category) => {
    if (!accessories.has(id)) accessories.set(id, new FakeAccessory(name, category));
    return accessories.get(id);
  };
  runtime.unregisterHomeAccessory = id => removed.push(id);
  runtime.hubAlarmHandlers = new Map();
  runtime.hubAlarmSwitchHandlers = new Map();
  runtime.homeHandlers = new Map();
  const hub = { id: 'h100-adapter', name: 'Hall', model: 'H100', soundAlarm: async () => {} };

  runtime.setupHubAlarm(hub, { in_alarm: false });
  const alarm = runtime.hubAlarmHandlers.get(hub.id);
  const automation = runtime.hubAlarmSwitchHandlers.get(hub.id);
  assert.ok(alarm);
  assert.ok(automation);
  assert.strictEqual(alarm.automationSwitchHandler, automation);
  assert.equal(accessories.get(hub.id).category, 2);
  assert.equal(accessories.get(`${hub.id}:siren-switch`).category, 1);

  runtime.devicePreference = () => ({ entity: 'alarm', publishAlarmSwitch: false, name: 'Hall siren' });
  runtime.setupHubAlarm(hub, { in_alarm: false });
  assert.strictEqual(runtime.hubAlarmHandlers.get(hub.id), alarm);
  assert.equal(runtime.hubAlarmSwitchHandlers.has(hub.id), false);
  assert.equal(alarm.automationSwitchHandler, null);
  assert.ok(removed.includes(`${hub.id}:siren-switch`));

  alarm.stop();
  runtime.stop();
});


test('active runtime registers Matter outlets with cumulative energy and throttles energy updates', async () => {
  const runtime = makeRuntime();
  const registered = [];
  const updates = [];
  const dev = {
    id: 'matter-energy-plug',
    kind: 'plug',
    model: 'P110M',
    name: 'Kitchen plug',
    rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:FF' },
    powerCapable: true,
    totalWh: 12.345,
    info: { device_id: 'matter-energy-plug', device_on: true },
    reading: { watts: 20 },
  };
  runtime.config = { publishEnergy: true, matterEnergyMode: 'individual' };
  runtime.devices = new Map([[dev.id, dev]]);
  runtime.relayDevices = new Map();
  runtime.store.counters.set(dev.id, { totalWh: 12.345 });
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map();
  runtime.matterRestored = new Set();
  runtime.deviceMatterValues = new Map();
  runtime.devicePreference = () => ({ hidden: false, entity: 'outlet', keepHomeKit: true, name: 'Kitchen plug' });
  runtime.matterOutletUuid = item => `uuid:${item.id}`;
  runtime.unregisterHomeAccessory = () => {};
  runtime.homeHandlers = new Map();
  runtime.api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async (uuid, cluster, value) => updates.push({ uuid, cluster, value }),
  };

  const wanted = new Set();
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.deepEqual([...wanted], ['uuid:matter-energy-plug']);
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0].clusters.onOff, { onOff: true });
  assert.deepEqual(registered[0].clusters.electricalPowerMeasurement, { activePower: 20000 });
  assert.deepEqual(registered[0].clusters.electricalEnergyMeasurement, {
    cumulativeEnergyImported: { energy: 12345 },
  });

  dev.totalWh = 13;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.ok(updates.some(item => item.cluster === 'electricalEnergyMeasurement' &&
    item.value.cumulativeEnergyImported.energy === 13000));

  dev.totalWh = 14;
  const before = updates.filter(item => item.cluster === 'electricalEnergyMeasurement').length;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.equal(updates.filter(item => item.cluster === 'electricalEnergyMeasurement').length, before,
    'cumulative energy is not resent more than once per minute');
  runtime.stop();
});

test('energy registry drops relays when their upstream parent is retired', () => {
  const runtime = makeRuntime();
  const parent = {
    id: 'retired-s112-parent',
    kind: 'plug',
    rec: { id: 'retired-s112-parent', model: 'S112', family: 'tapo' },
    relays: { relays: new Map() },
  };
  const relay = {
    id: 'retired-s112-child',
    kind: 'plug',
    parent,
    rec: { id: 'retired-s112-child', model: 'S112' },
    getEnergy: async () => ({ watts: 5, todayWh: 20, monthWh: 100 }),
  };
  parent.relays.relays.set(relay.id, relay);
  runtime.devices = new Map([[parent.id, parent]]);
  runtime.refreshEnergyDevices();
  assert.strictEqual(runtime.relayDevices.get(relay.id), relay);

  // Mirrors the upstream Kasa twin-replacement lifecycle: the old parent is
  // removed from the live device map before the registry is rebuilt.
  runtime.devices.delete(parent.id);
  runtime.refreshEnergyDevices();
  assert.equal(runtime.relayDevices.has(relay.id), false);
  runtime.stop();
});

test('hidden devices remain in the single energy collection and account ledger', async () => {
  const runtime = makeRuntime();
  const dev = {
    id: 'hidden-p110-energy',
    kind: 'plug',
    rec: { id: 'hidden-p110-energy', model: 'P110M', family: 'tapo' },
    request: async method => {
      if (method === 'get_energy_usage') return {
        current_power: 17500,
        today_energy_mwh: 250000,
        month_energy_mwh: 1250000,
      };
      if (method === 'get_emeter_data') return {
        power_mw: 18000,
        voltage_mv: 230000,
        current_ma: 780,
      };
      throw new Error(`unexpected method ${method}`);
    },
    getEnergy: async () => ({ watts: 17.5, todayWh: 250, monthWh: 1250 }),
  };

  // Visibility preferences must never participate in the collection path.
  runtime.devicePreference = () => ({ hidden: true, entity: 'none' });
  runtime.attachEnergy(dev);
  const reading = await dev.getEnergy();

  assert.equal(runtime.devicePreference(dev.id).hidden, true);
  assert.equal(reading.monthWh, 1250);
  assert.equal(runtime.store.counter(dev.id).started, true);
  assert.ok(runtime.store.counters.has(dev.id));
  assert.equal(runtime.store.rows.at(-1).id, dev.id);
  assert.equal(runtime.store.rows.at(-1).watts, 18);
  runtime.stop();
});


test('hidden P110M stays on the upstream scheduler and is accounted without a HomeKit accessory', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110m-lifecycle';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ dev, delay });
  runtime.purgeHidden = () => {};
  runtime.setupExtras = () => { throw new Error('hidden devices must not publish extras'); };

  const dev = runtime.upsertDevice({
    id,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:10',
    protocol: 'klap',
    family: 'tapo',
    model: 'P110M',
    type: 'SMART.TAPOPLUG',
  });
  assert.ok(dev);
  assert.equal(runtime.collectHiddenEnergy(dev), true);
  assert.equal(scheduled.some(item => item.dev === dev && item.delay === 0), true,
    'hidden device is scheduled by the same Tapo Hub scheduler');

  dev.getInfo = async () => ({ device_id: id, nickname: 'Hidden P110M', device_on: true, fw_ver: '1.0.0' });
  dev.request = async method => {
    if (method === 'get_energy_usage') return {
      current_power: 17500,
      today_energy_mwh: 250000,
      month_energy_mwh: 1250000,
    };
    if (method === 'get_emeter_data') return {
      power_mw: 18000,
      voltage_mv: 230000,
      current_ma: 780,
    };
    throw new Error('unexpected method ' + method);
  };

  await runtime.poll(dev);

  assert.equal(dev.ready, true);
  assert.equal(dev._energySetupReady, true);
  assert.equal(runtime.handlers.has(id), false, 'no HomeKit accessory is created');
  assert.equal(runtime.store.counter(id).started, true, 'the real poll path updates the lifetime counter');
  assert.equal(runtime.store.rows.at(-1).id, id);
  assert.equal(runtime.store.rows.at(-1).watts, 18);
  runtime.stop();
});


test('hidden S112 relay remains in the upstream RelayBox poll and Energy Edition ledger without a tile', async () => {
  const runtime = makeRuntime();
  const parentId = 'hidden-s112-parent';
  const relayId = 'hidden-s112-relay';
  runtime.overrides.set(parentId, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  const parent = {
    id: parentId,
    kind: 'switch',
    name: 'Hidden S112',
    rec: { id: parentId, model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:20' },
    info: { device_id: parentId, nickname: 'Hidden S112', device_mode: 'switch' },
    childCall: async (_id, requests) => requests.map(request => {
      if (request.method === 'get_energy_usage') return {
        method: request.method, error_code: 0,
        result: { current_power: 9000, today_energy_mwh: 30000, month_energy_mwh: 120000 },
      };
      if (request.method === 'get_current_power') return {
        method: request.method, error_code: 0, result: { current_power: 9000 },
      };
      if (request.method === 'get_emeter_data') return {
        method: request.method, error_code: 0, result: { power_mw: 9000 },
      };
      return { method: request.method, error_code: 0, result: {} };
    }),
  };
  runtime.devices.set(parentId, parent);
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  const child = {
    device_id: relayId,
    nickname: 'Hidden relay',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    position: 1,
  };
  await box.build([child], JSON.stringify([[relayId, 'switch']]));

  assert.equal(box.relays.has(relayId), true, 'hidden relay is retained as an energy-only channel');
  assert.equal(runtime.handlers.has(relayId), false, 'no HomeKit handler is created');
  assert.equal(runtime.cached.has(runtime.uuid(relayId)), false, 'no HomeKit tile is registered');

  runtime.installRelayEnergyAdapter(parent);
  assert.equal(runtime.relayDevices.has(relayId), true);
  await box.readEnergy();

  assert.equal(runtime.store.counter(relayId).started, true);
  assert.equal(runtime.store.rows.at(-1).id, relayId);
  assert.equal(runtime.store.rows.at(-1).watts, 9);
  runtime.stop();
});



test('hidden S112 is discovered and its relay energy is collected through the real upstream poll lifecycle', async () => {
  const runtime = makeRuntime();
  const parentId = 'hidden-s112-poll-parent';
  const relayId = 'hidden-s112-poll-relay';
  runtime.overrides.set(parentId, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  runtime.purgeHidden = () => {};
  runtime.setupExtras = () => { throw new Error('hidden S112 must not publish extras'); };
  runtime.requestMatterSync = async () => {};
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });

  const parent = runtime.upsertDevice({
    id: parentId,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:30',
    protocol: 'klap',
    family: 'tapo',
    model: 'S112',
    type: 'SMART.TAPOSWITCH',
  });
  assert.ok(parent);
  assert.equal(parent.kind, 'switch');
  assert.equal(runtime.collectHiddenEnergy(parent), true);
  assert.ok(scheduled.some(item => item.id === parentId && item.delay === 0),
    'Tapo Hub scheduler owns the hidden parent poll');

  const children = [{
    device_id: relayId,
    nickname: 'Hidden relay',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    position: 1,
  }];
  children.complete = true;
  parent.getInfo = async () => ({
    device_id: parentId,
    nickname: 'Hidden S112',
    device_on: false,
    device_mode: 'switch',
    fw_ver: '1.0.0',
  });
  parent.getChildren = async () => children;
  let energyReads = 0;
  let failFirstEnergyRead = true;
  parent.childCall = async (_childId, requests) => {
    if (requests.some(request => request.method === 'get_energy_usage')) {
      energyReads++;
      if (failFirstEnergyRead) {
        failFirstEnergyRead = false;
        throw new Error('temporary KLAP timeout');
      }
    }
    return requests.map(request => {
      if (request.method === 'get_energy_usage') return {
        method: request.method, error_code: 0,
        result: { current_power: 9000, today_energy_mwh: 30000, month_energy_mwh: 120000 },
      };
      if (request.method === 'get_current_power') return {
        method: request.method, error_code: 0, result: { current_power: 9000 },
      };
      if (request.method === 'get_emeter_data') return {
        method: request.method, error_code: 0, result: { power_mw: 9000 },
      };
      return { method: request.method, error_code: 0, result: {} };
    });
  };

  // First poll follows upstream setup: discover RelayBox and build its hidden energy-only child.
  await runtime.poll(parent);
  assert.equal(parent.ready, true);
  assert.ok(parent.relays, 'upstream RelayBox was created');
  assert.ok(parent.relays.relays.has(relayId));
  assert.equal(runtime.handlers.has(parentId), false);
  assert.equal(runtime.handlers.has(relayId), false);
  assert.equal(runtime.cached.has(runtime.uuid(relayId)), false);
  assert.equal(runtime.relayDevices.has(relayId), true,
    'Energy Edition observes the relay created by upstream RelayBox');

  assert.equal(energyReads, 0, 'hidden energy-only relay is not discarded by a one-shot setup probe');

  // Second poll follows the ordinary upstream path. A transient failure is
  // retried by later RelayBox polls rather than permanently disabling metering.
  await runtime.poll(parent);
  const relay = parent.relays.relays.get(relayId);
  assert.equal(energyReads, 1);
  assert.equal(relay.energyCapable, undefined, 'temporary network error is not treated as unsupported meter');
  assert.equal(runtime.store.counter(relayId).started, false);
  relay.lastEnergy = 0; // the real poll cadence is 30 s; advance the test past that gate
  await runtime.poll(parent);
  const counter = runtime.store.counter(relayId);
  assert.equal(energyReads, 2);
  assert.equal(counter.started, true, 'later successful upstream relay poll updates the lifetime counter');
  assert.equal(runtime.store.rows.at(-1).id, relayId);
  assert.equal(runtime.store.rows.at(-1).watts, 9);
  assert.equal(runtime.store.rows.at(-1).todayWh, 30);
  assert.equal(runtime.store.rows.at(-1).monthWh, 120);
  assert.equal(scheduled.filter(item => item.id === parentId).length >= 3, true,
    'the same upstream scheduler continues to own retries and future polls');
  runtime.stop();
});



test('hidden metered devices with unsupported login are not put on the upstream poll scheduler', () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110-unsupported-login';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  runtime.purgeHidden = () => {};
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });

  const dev = runtime.upsertDevice({
    id,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:40',
    protocol: 'dlklap',
    family: 'tapo',
    model: 'P110M',
    type: 'SMART.TAPOPLUG',
  });

  assert.ok(dev);
  assert.equal(dev.kind, 'plug');
  assert.equal(dev.supported, false);
  assert.equal(runtime.collectHiddenEnergy(dev), true);
  assert.deepEqual(scheduled, [], 'unsupported protocol must not create a futile retry loop');
  runtime.stop();
});



test('hidden metered relay accepts a valid month-only energy counter', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-month-only-relay';
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const relay = {
    id,
    kind: 'plug',
    parentId: 'month-only-parent',
    parent: { id: 'month-only-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: 42 }),
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: 'month-only-parent', rec: { model: 'S112' } });
  box.relays.set(id, relay);

  await box.readEnergy();

  assert.equal(relay.energyCapable, true);
  assert.equal(runtime.store.counter(id).started, true);
  assert.equal(runtime.store.rows.at(-1).monthWh, 42);
  runtime.stop();
});


test('hidden metered plug is scheduled by the upstream lifecycle and recorded without a HomeKit accessory', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110m-lifecycle';
  runtime.overrides.set(id, { id, hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  // Avoid the separate one-time cache cleanup read; this test exercises the actual scheduled poll.
  runtime.purgeHidden = () => {};
  const dev = runtime.upsertDevice({
    id, model: 'P110M', type: 'SMART.PLUG', protocol: 'klap',
    ip: '192.0.2.51', mac: 'AA:BB:CC:DD:EE:51',
  });
  assert.ok(dev.supported);
  assert.ok(runtime.loops.has(id), 'hidden metered device must enter Tapo Hub scheduler');
  clearTimeout(runtime.loops.get(id));
  runtime.loops.delete(id);

  const info = { device_id: id, nickname: 'Hidden P110M', device_on: true };
  dev.getInfo = async () => { dev.info = info; return info; };
  const requests = [];
  dev.request = async method => {
    requests.push(method);
    if (method === 'get_energy_usage') {
      return { today_energy_mwh: 12500, month_energy_mwh: 85000, current_power: 12000 };
    }
    if (method === 'get_emeter_data') {
      return { power_mw: 12345, voltage_mv: 230000, current_ma: 540 };
    }
    throw new Error(`unexpected request: ${method}`);
  };

  try {
    await runtime.poll(dev);
    assert.deepEqual(requests, ['get_energy_usage', 'get_emeter_data']);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 85);
    assert.equal(dev.reading.watts, 12.345);
    assert.equal(runtime.handlers.has(id), false, 'hidden device must not create a HomeKit handler');
    assert.equal(runtime.cached.size, 0, 'hidden device must not register a HomeKit accessory');
    assert.ok(runtime.loops.has(id), 'device remains on the same upstream polling loop');
  } finally {
    runtime.stop();
  }
});

test('hidden S112 parent discovers and polls its metered relay through the same upstream RelayBox', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-s112-parent';
  const childId = 'hidden-s112-relay';
  runtime.relayLog = false;
  runtime.overrides.set(id, { id, hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  runtime.purgeHidden = () => {};
  const dev = runtime.upsertDevice({
    id, model: 'S112', type: 'SMART.SWITCH', protocol: 'klap',
    ip: '192.0.2.52', mac: 'AA:BB:CC:DD:EE:52',
  });
  assert.ok(dev.supported);
  clearTimeout(runtime.loops.get(id));
  runtime.loops.delete(id);

  const info = { device_id: id, nickname: 'Hidden S112', device_on: true };
  dev.getInfo = async () => { dev.info = info; return info; };
  const children = [{
    device_id: childId, model: 'S112', nickname: 'Hidden relay',
    category: 'subg.plugswitch', device_on: true, position: 1,
  }];
  dev.getChildren = async () => children;
  dev.childCall = async (_child, requests) => requests.map(request => ({
    error_code: 0,
    result: request.method === 'get_energy_usage'
      ? { today_energy_mwh: 7000, month_energy_mwh: 42000, current_power: 8000 }
      : request.method === 'get_current_power'
        ? { current_power: 8000 }
        : { power_mw: 8500, voltage_mv: 230000, current_ma: 370 },
  }));

  try {
    await runtime.poll(dev); // first poll discovers the RelayBox inventory
    assert.ok(dev.relays, 'hidden S112 still initializes its relay inventory');
    assert.ok(runtime.relayDevices.has(childId), 'hidden metered relay is attached to Energy Edition');
    assert.equal(runtime.handlers.has(childId), false);
    assert.equal(runtime.cached.size, 0);

    await runtime.poll(dev); // next upstream RelayBox poll reads relay energy
    const counter = runtime.store.counter(childId);
    assert.equal(counter.started, true);
    assert.equal(counter.totalWh, 42);
    assert.equal(runtime.relayDevices.has(childId), true);
    assert.equal(runtime.handlers.has(childId), false);
    assert.equal(runtime.cached.size, 0);
  } finally {
    runtime.stop();
  }
});


test('non-metered Tapo device is capability-probed and accounted without relying on an accessory handler', async () => {
  const runtime = makeRuntime();
  const id = 'energy-capable-bulb';
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'L930', family: 'tapo' },
    ready: true,
    getInfo: async () => ({ device_id: id, nickname: 'Energy bulb', device_on: true }),
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: null }),
    request: async method => {
      if (method === 'get_energy_usage') {
        return { current_power: 6400, today_energy_mwh: 12500, month_energy_mwh: 92000 };
      }
      if (method === 'get_emeter_data') return { power_mw: 6700, voltage_mv: 230000, current_ma: 30 };
      throw new Error('unexpected method ' + method);
    },
  };
  runtime.devices.set(id, dev);
  runtime.schedule = () => {};
  runtime.attachEnergy(dev);

  try {
    assert.equal(runtime.collectEnergy(dev), true);
    await runtime.poll(dev);

    assert.equal(dev.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 92);
    assert.equal(runtime.store.rows.at(-1).watts, 6.7);
    assert.equal(runtime.handlers.has(id), false,
      'energy accounting does not depend on a plug/switch HomeKit handler');
  } finally {
    runtime.stop();
  }
});

test('hidden non-metered relay is retained and accounted when its telemetry proves energy capability', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-energy-light-relay';
  const parentId = 'hidden-multi-relay-parent';
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  const relay = {
    id,
    kind: 'light',
    parentId,
    parent: { id: parentId, childCall: async () => [] },
    rec: { id, model: 'L930', family: 'tapo' },
    lastEnergy: 0,
    getEnergy: async () => ({ watts: 4.2, todayWh: 18, monthWh: 63 }),
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: parentId, name: 'Hidden relay box', rec: { model: 'P300' } });
  box.relays.set(id, relay);

  try {
    assert.equal(runtime.collectEnergy(relay), true);
    assert.equal(runtime.collectHiddenEnergy(relay), true,
      'hidden collection is not restricted to plug/switch relay kinds');
    await box.readEnergy();

    assert.equal(relay.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.rows.at(-1).id, id);
    assert.equal(runtime.store.rows.at(-1).watts, 4.2);
  } finally {
    runtime.stop();
  }
});


test('hidden device stops its loop after a definitive no-energy response', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-non-metered-sensor';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'L930', family: 'tapo' },
    ready: true,
    getInfo: async () => ({ device_id: id, device_on: true }),
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: null }),
    request: async () => ({}),
  };
  runtime.devices.set(id, dev);
  runtime.attachEnergy(dev);

  try {
    await runtime.poll(dev);
    assert.equal(dev.energyCapable, false);
    assert.deepEqual(scheduled, [],
      'a hidden non-metered device is not left on a pointless state-poll loop');
  } finally {
    runtime.stop();
  }
});

test('numeric transient relay energy errors do not permanently disable collection', async () => {
  const runtime = makeRuntime();
  const id = 'relay-transient-numeric-energy-error';
  const relay = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    energyCapable: undefined,
    reads: 0,
    async getEnergy() {
      this.reads++;
      if (this.reads === 1) {
        const error = new Error('temporary device busy');
        error.code = -1501;
        throw error;
      }
      return { watts: 7.5, todayWh: 12, monthWh: 48 };
    },
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: 'relay-parent', name: 'S112', rec: { model: 'S112' } });
  box.relays.set(id, relay);

  try {
    await box.readEnergy();
    assert.equal(relay.energyCapable, undefined,
      'a numeric transient error must not be classified as unsupported');
    relay.lastEnergy = 0;
    await box.readEnergy();
    assert.equal(relay.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.rows.at(-1).watts, 7.5);
  } finally {
    runtime.stop();
  }
});

test('explicit unsupported relay energy method is marked non-metered', async () => {
  const runtime = makeRuntime();
  const id = 'relay-unsupported-energy-method';
  const relay = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    async getEnergy() {
      const error = new Error('method not supported');
      error.code = -1;
      throw error;
    },
  };
  const box = new RelayBox(runtime, { id: 'relay-parent', name: 'S112', rec: { model: 'S112' } });
  try {
    assert.equal(await box.hasEnergy(relay), false);
    assert.equal(relay.energyCapable, false);
  } finally {
    runtime.stop();
  }
});

test('energy capability collection is not restricted to plug or switch accessory kinds', () => {
  const runtime = makeRuntime();
  for (const kind of ['plug', 'switch', 'blind', 'light', 'fan', 'bulb']) {
    assert.equal(runtime.collectEnergy({ kind, getEnergy() {} }), true,
      `${kind} endpoints with an energy reader must be eligible for collection`);
  }
  assert.equal(runtime.collectEnergy({ kind: 'plug', getEnergy() {}, energyCapable: false }), false,
    'only a definitive unsupported result disables collection');
  runtime.stop();
});

test('dashboard includes every relay endpoint type, not only plug and switch relays', () => {
  const runtime = makeRuntime();
  const relays = [
    ['relay-socket', 'plug'],
    ['relay-switch', 'switch'],
    ['relay-blind', 'blind'],
    ['relay-light', 'light'],
    ['relay-fan', 'fan'],
  ];
  for (const [id, kind] of relays) {
    runtime.relayDevices.set(id, {
      id, kind, model: 'S112', name: id, parentId: 'multi-relay-parent',
      reading: { watts: 4, todayWh: 12, monthWh: 80 },
      getEnergy() {},
    });
  }
  try {
    runtime.writeDashboardSnapshot();
    const snapshot = JSON.parse(fs.readFileSync(path.join(runtime.directory, 'dashboard.json'), 'utf8'));
    assert.deepEqual(snapshot.relayChildren.map(device => device.id).sort(), relays.map(([id]) => id).sort());
    assert.deepEqual(snapshot.devices.filter(device => device.id.startsWith('relay-')).map(device => device.id).sort(),
      relays.map(([id]) => id).sort());
  } finally {
    runtime.stop();
  }
});

test('Tapo endpoints with emeter-only cumulative telemetry are included in lifetime accounting', async () => {
  const runtime = makeRuntime();
  const id = 'emeter-only-device';
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'energy-capable-bulb', family: 'tapo' },
    async request(method) {
      if (method === 'get_energy_usage') {
        const error = new Error('get_energy_usage is not supported');
        error.code = -1002;
        throw error;
      }
      if (method === 'get_emeter_data') return {
        power_mw: 8500, total_wh: 1234, voltage_mv: 230000, current_ma: 37,
      };
      throw new Error(`unexpected method ${method}`);
    },
    async getEnergy() { return { watts: null, todayWh: null, monthWh: null }; },
  };
  try {
    runtime.attachEnergy(dev);
    const reading = await dev.getEnergy();
    assert.equal(reading.watts, 8.5);
    assert.equal(reading.cumulativeWh, 1234);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 1234);
    assert.equal(dev.energyCapable, undefined,
      'capability remains the poller’s responsibility; successful telemetry is not discarded by accessory kind');
  } finally {
    runtime.stop();
  }
});

test('a relay work-mode/type change keeps its lifetime counter by stable child id', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  const parent = {
    id: 's112-mode-parent',
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) { this.relays = next; },
    },
  };
  const makeRelay = (kind, monthWh) => ({
    id: 's112-same-child-id', kind, parent,
    rec: { id: 's112-same-child-id', model: 'S112' },
    async getEnergy() { return { watts: 5, todayWh: 5, monthWh }; },
  });
  const switchRelay = makeRelay('switch', 40);
  parent.relays.relays.set(switchRelay.id, switchRelay);
  runtime.installRelayEnergyAdapter(parent);
  try {
    await switchRelay.getEnergy();
    assert.equal(runtime.store.counter(switchRelay.id).totalWh, 40);
    const blindRelay = makeRelay('blind', 45);
    await parent.relays.apply(new Map([[blindRelay.id, blindRelay]]));
    assert.strictEqual(runtime.relayDevices.get(blindRelay.id), blindRelay);
    await blindRelay.getEnergy();
    assert.equal(runtime.store.counter(blindRelay.id).totalWh, 45,
      'changing S112 relay mode must continue, not recreate, the energy counter');
  } finally {
    runtime.stop();
  }
});

test('hidden non-outlet relay kinds are capability-probed and included in energy accounting', async () => {
  const cases = [
    { kind: 'blind', category: 'motor.sub-motor' },
    { kind: 'light', category: 'light.sub-bulb' },
    { kind: 'fan', category: 'fan.sub-fan' },
  ];
  for (const [index, item] of cases.entries()) {
    const runtime = makeRuntime();
    const parentId = `hidden-multitype-parent-${index}`;
    const relayId = `hidden-multitype-relay-${index}`;
    runtime.overrides.set(parentId, { hidden: true });
    runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
      { id: parentId, hidden: true, entity: 'none' },
    ]);
    runtime.requestMatterSync = async () => {};
    const parent = {
      id: parentId,
      name: 'Hidden relay box',
      rec: { id: parentId, model: 'P300', family: 'tapo' },
      info: { device_id: parentId },
      _energySetupReady: true,
      childCall: async (_childId, requests) => requests.map(request => ({
        method: request.method,
        error_code: 0,
        result: request.method === 'get_energy_usage'
          ? { today_energy_mwh: 1000, month_energy_mwh: 9000, current_power: 5000 }
          : request.method === 'get_current_power'
            ? { current_power: 5000 }
            : { power_mw: 5100, total_wh: 9000 },
      })),
    };
    const box = new RelayBox(runtime, parent);
    parent.relays = box;
    await box.build([{
      device_id: relayId, nickname: 'Hidden energy relay',
      category: item.category, device_on: true, position: 1,
    }], JSON.stringify([[relayId, item.kind]]));
    runtime.installRelayEnergyAdapter(parent);

    try {
      assert.ok(box.relays.has(relayId), `${item.kind} is retained as a hidden energy candidate`);
      assert.equal(runtime.handlers.has(relayId), false);
      assert.equal(runtime.collectHiddenEnergy(box.relays.get(relayId)), true);
      await box.readEnergy();
      assert.equal(runtime.store.counter(relayId).started, true,
        `${item.kind} relay with valid telemetry is accounted`);
      assert.equal(runtime.store.rows.at(-1).id, relayId);
      assert.equal(runtime.store.rows.at(-1).watts, 5.1);
    } finally {
      runtime.stop();
    }
  }
});



test('S112 mode transition replaces HomeKit service on the same accessory without duplicates', async () => {
  const runtime = makeRuntime();
  const { RelayAccessory, BlindAccessory } = require('../accessories/relay-base');
  const services = {
    AccessoryInformation: 'AccessoryInformation',
    Switch: 'Switch',
    WindowCovering: 'WindowCovering',
    Outlet: 'Outlet',
    Lightbulb: 'Lightbulb',
    Fanv2: 'Fanv2',
  };
  const characteristics = {
    Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber',
    FirmwareRevision: 'FirmwareRevision', On: 'On', CurrentPosition: 'CurrentPosition',
    PositionState: Object.assign({ key: 'PositionState' }, { DECREASING: 0, INCREASING: 1, STOPPED: 2 }),
    TargetPosition: 'TargetPosition', HoldPosition: 'HoldPosition',
    ObstructionDetected: 'ObstructionDetected',
  };
  const makeService = type => {
    const chars = new Map();
    return {
      type,
      getCharacteristic(key) {
        if (!chars.has(key)) chars.set(key, {
          onGet(fn) { this.get = fn; return this; },
          onSet(fn) { this.set = fn; return this; },
        });
        return chars.get(key);
      },
      updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; return this; },
      setCharacteristic(key, value) { this.getCharacteristic(key).value = value; return this; },
    };
  };
  const accessories = new Map();
  runtime.accessoryFor = (id, name, category, parentId) => {
    if (!accessories.has(id)) {
      const byType = new Map();
      accessories.set(id, {
        UUID: runtime.uuid(id), displayName: name, category,
        context: { deviceId: id, parentId },
        getService(type) { return byType.get(type); },
        addService(type) { const svc = makeService(type); byType.set(type, svc); return svc; },
        removeService(svc) { byType.delete(svc.type); },
        listServices() { return [...byType.values()]; },
      });
    }
    return accessories.get(id);
  };
  runtime.api.hap.Service = services;
  runtime.api.hap.Characteristic = characteristics;
  runtime.api.hap.Categories = { WINDOW_COVERING: 1, OUTLET: 2, SWITCH: 3, LIGHTBULB: 4, FAN: 5 };
  runtime.wantsMatter = () => false;
  runtime.explain = () => {};
  runtime.unregister = () => {};
  const unregisteredMatter = [];
  runtime.api.isMatterEnabled = () => true;
  runtime.api.matter = {
    unregisterPlatformAccessories: async (_plugin, _platform, items) => unregisteredMatter.push(...items),
  };
  const staleOutletUuid = 'uuid:s112-old-individual-outlet';
  const accountMeterUuid = 'uuid:virtual-account-meter';
  const staleOutlet = {
    UUID: staleOutletUuid,
    displayName: 'Hall relay',
    context: { deviceId: 's112-hk-stable-child', parentId: 's112-hk-transition-parent', entity: 'outlet' },
  };
  const accountMeter = {
    UUID: accountMeterUuid,
    displayName: 'Whole home energy',
    context: { deviceId: 'virtual-account-meter', virtualMeter: true },
  };
  runtime.matterCached.set(staleOutletUuid, staleOutlet);
  runtime.matterCached.set(accountMeterUuid, accountMeter);
  runtime.matterRegistered.add(staleOutletUuid);
  runtime.matterRegistered.add(accountMeterUuid);
  runtime.lastMatterValues.set(staleOutletUuid, { publicationMode: 'individual-energy' });
  runtime.deviceMatterValues.set(staleOutletUuid, { on: false, power: 0 });
  const parent = {
    id: 's112-hk-transition-parent',
    rec: { id: 's112-hk-transition-parent', model: 'S112', family: 'tapo' },
    info: { device_id: 's112-hk-transition-parent' },
    childCall: async () => [],
  };
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  runtime.installRelayEnergyAdapter(parent);
  const childId = 's112-hk-stable-child';
  const switchChild = {
    device_id: childId, model: 'S112', nickname: 'Hall relay',
    category: 'plug.relaymodel.sub-plug', active_status: 'active',
    position: 1, device_on: false,
  };
  const motorChild = {
    ...switchChild, category: 'plug.relaymodel.sub-motor',
    active_status: 'active', full_action_time: 20000, motor_status: 'pause',
    current_pos: 0, target_pos: 0,
  };
  try {
    await box.apply([switchChild]);
    const accessory = accessories.get(childId);
    assert.ok(accessory);
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'Switch'].sort());

    await box.apply([motorChild]); // first observation only records a candidate layout
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    await box.apply([motorChild]); // second matching observation applies the mode
    assert.strictEqual(accessories.get(childId), accessory,
      'the same HomeKit accessory object and UUID are retained');
    assert.strictEqual(runtime.handlers.get(childId).constructor, BlindAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'WindowCovering'].sort(),
      'the old Switch service is removed and exactly one WindowCovering is present');
    assert.equal(parent.childHandlers.length, 1);

    // RelayBox performs stale-endpoint cleanup on the next confirmed, stable
    // inventory poll. The old individual Matter outlet must be dropped when
    // the same physical child is now a blind; the account meter is not matched.
    await box.apply([motorChild]);
    assert.ok(unregisteredMatter.some(item => item.UUID === staleOutletUuid),
      'the stale per-relay Matter outlet is actually unregistered after the mode settles');
    assert.equal(runtime.matterCached.has(staleOutletUuid), false);
    assert.equal(runtime.matterRegistered.has(staleOutletUuid), false);
    assert.equal(runtime.lastMatterValues.has(staleOutletUuid), false);
    assert.equal(runtime.deviceMatterValues.has(staleOutletUuid), false);
    assert.equal(runtime.matterCached.has(accountMeterUuid), true,
      'cleanup leaves the independent account-level ElectricalMeter registered');
    assert.equal(runtime.matterRegistered.has(accountMeterUuid), true);

    await box.apply([switchChild]);
    await box.apply([switchChild]);
    assert.strictEqual(accessories.get(childId), accessory);
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'Switch'].sort(),
      'switching back removes WindowCovering instead of leaving duplicate services');
    assert.equal(parent.childHandlers.length, 1);
  } finally {
    runtime.stop();
  }
});

test('S112 confirmed mode transition rebuilds the upstream relay set and keeps Energy Edition counters by child id', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  runtime.relayLog = false;
  const parent = {
    id: 's112-confirmed-mode-parent',
    rec: { id: 's112-confirmed-mode-parent', model: 'S112', family: 'tapo' },
    info: { device_id: 's112-confirmed-mode-parent', device_mode: 'switch' },
    childCall: async () => [],
  };
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  const switchId = 's112-switch-child';
  const motorId = 's112-motor-child';
  const makeChild = (id, category, activeStatus, position) => ({
    device_id: id, model: 'S112', nickname: id, category,
    active_status: activeStatus, position, device_on: false,
  });
  const switchLayout = [
    makeChild(switchId, 'plug.relaymodel.sub-plug', 'active', 1),
    makeChild(motorId, 'plug.relaymodel.sub-motor', 'inactive', 2),
  ];
  const motorLayout = [
    makeChild(switchId, 'plug.relaymodel.sub-plug', 'inactive', 1),
    makeChild(motorId, 'plug.relaymodel.sub-motor', 'active', 2),
  ];
  const built = [];
  box.build = async (used, layout) => {
    const next = new Map();
    for (const child of used) {
      const kind = relayKind(child);
      const relay = new Relay(parent, child, kind);
      relay.monthWh = child.device_id === switchId ? 40 : 45;
      relay.getEnergy = async () => ({ watts: 4, todayWh: 4, monthWh: relay.monthWh });
      next.set(child.device_id, relay);
    }
    box.relays = next;
    box.layout = layout;
    box.pending = null;
    built.push([...next.keys()]);
  };
  try {
    await box.apply(switchLayout);
    assert.deepEqual([...box.relays.keys()], [switchId]);
    runtime.installRelayEnergyAdapter(parent);
    const firstRelay = box.relays.get(switchId);
    await firstRelay.getEnergy();
    assert.equal(runtime.store.counter(switchId).totalWh, 40);

    await box.apply(motorLayout);
    assert.deepEqual([...box.relays.keys()], [switchId],
      'one observation of a changed work mode must not replace the live relay set');
    assert.equal(box.pending, JSON.stringify([[motorId, 'blind']]));

    await box.apply(motorLayout);
    assert.deepEqual([...box.relays.keys()], [motorId],
      'the second matching observation confirms and applies the new work mode');
    assert.deepEqual(built, [[switchId], [motorId]]);
    assert.equal(runtime.relayDevices.has(switchId), false,
      'the inactive switch relay is removed from the live Energy Edition registry');
    assert.equal(runtime.relayDevices.has(motorId), true,
      'the newly active motor relay is attached to Energy Edition');
    await box.relays.get(motorId).getEnergy();
    assert.equal(runtime.store.counter(motorId).totalWh, 45);

    // Re-enter the original switch mode: its lifetime counter is retained in
    // storage even though that child was temporarily absent from the live map.
    await box.apply(switchLayout);
    await box.apply(switchLayout);
    assert.equal(runtime.relayDevices.has(motorId), false);
    assert.equal(runtime.relayDevices.has(switchId), true);
    const restoredSwitch = box.relays.get(switchId);
    restoredSwitch.monthWh = 44;
    await restoredSwitch.getEnergy();
    assert.equal(runtime.store.counter(switchId).totalWh, 44,
      'returning to the same physical child id continues its prior lifetime counter');
  } finally {
    runtime.stop();
  }
});

  const runtime = makeRuntime();
  const dev = {
    id: 'hidden-p110-energy',
    kind: 'plug',
    rec: { id: 'hidden-p110-energy', model: 'P110M', family: 'tapo' },
    request: async method => {
      if (method === 'get_energy_usage') return {
        current_power: 17500,
        today_energy_mwh: 250000,
        month_energy_mwh: 1250000,
      };
      if (method === 'get_emeter_data') return {
        power_mw: 18000,
        voltage_mv: 230000,
        current_ma: 780,
      };
      throw new Error(`unexpected method ${method}`);
    },
    getEnergy: async () => ({ watts: 17.5, todayWh: 250, monthWh: 1250 }),
  };

  // Visibility preferences must never participate in the collection path.
  runtime.devicePreference = () => ({ hidden: true, entity: 'none' });
  runtime.attachEnergy(dev);
  const reading = await dev.getEnergy();

  assert.equal(runtime.devicePreference(dev.id).hidden, true);
  assert.equal(reading.monthWh, 1250);
  assert.equal(runtime.store.counter(dev.id).started, true);
  assert.ok(runtime.store.counters.has(dev.id));
  assert.equal(runtime.store.rows.at(-1).id, dev.id);
  assert.equal(runtime.store.rows.at(-1).watts, 18);
  runtime.stop();
});


test('hidden P110M stays on the upstream scheduler and is accounted without a HomeKit accessory', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110m-lifecycle';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ dev, delay });
  runtime.purgeHidden = () => {};
  runtime.setupExtras = () => { throw new Error('hidden devices must not publish extras'); };

  const dev = runtime.upsertDevice({
    id,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:10',
    protocol: 'klap',
    family: 'tapo',
    model: 'P110M',
    type: 'SMART.TAPOPLUG',
  });
  assert.ok(dev);
  assert.equal(runtime.collectHiddenEnergy(dev), true);
  assert.equal(scheduled.some(item => item.dev === dev && item.delay === 0), true,
    'hidden device is scheduled by the same Tapo Hub scheduler');

  dev.getInfo = async () => ({ device_id: id, nickname: 'Hidden P110M', device_on: true, fw_ver: '1.0.0' });
  dev.request = async method => {
    if (method === 'get_energy_usage') return {
      current_power: 17500,
      today_energy_mwh: 250000,
      month_energy_mwh: 1250000,
    };
    if (method === 'get_emeter_data') return {
      power_mw: 18000,
      voltage_mv: 230000,
      current_ma: 780,
    };
    throw new Error('unexpected method ' + method);
  };

  await runtime.poll(dev);

  assert.equal(dev.ready, true);
  assert.equal(dev._energySetupReady, true);
  assert.equal(runtime.handlers.has(id), false, 'no HomeKit accessory is created');
  assert.equal(runtime.store.counter(id).started, true, 'the real poll path updates the lifetime counter');
  assert.equal(runtime.store.rows.at(-1).id, id);
  assert.equal(runtime.store.rows.at(-1).watts, 18);
  runtime.stop();
});


test('hidden S112 relay remains in the upstream RelayBox poll and Energy Edition ledger without a tile', async () => {
  const runtime = makeRuntime();
  const parentId = 'hidden-s112-parent';
  const relayId = 'hidden-s112-relay';
  runtime.overrides.set(parentId, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  const parent = {
    id: parentId,
    kind: 'switch',
    name: 'Hidden S112',
    rec: { id: parentId, model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:20' },
    info: { device_id: parentId, nickname: 'Hidden S112', device_mode: 'switch' },
    childCall: async (_id, requests) => requests.map(request => {
      if (request.method === 'get_energy_usage') return {
        method: request.method, error_code: 0,
        result: { current_power: 9000, today_energy_mwh: 30000, month_energy_mwh: 120000 },
      };
      if (request.method === 'get_current_power') return {
        method: request.method, error_code: 0, result: { current_power: 9000 },
      };
      if (request.method === 'get_emeter_data') return {
        method: request.method, error_code: 0, result: { power_mw: 9000 },
      };
      return { method: request.method, error_code: 0, result: {} };
    }),
  };
  runtime.devices.set(parentId, parent);
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  const child = {
    device_id: relayId,
    nickname: 'Hidden relay',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    position: 1,
  };
  await box.build([child], JSON.stringify([[relayId, 'switch']]));

  assert.equal(box.relays.has(relayId), true, 'hidden relay is retained as an energy-only channel');
  assert.equal(runtime.handlers.has(relayId), false, 'no HomeKit handler is created');
  assert.equal(runtime.cached.has(runtime.uuid(relayId)), false, 'no HomeKit tile is registered');

  runtime.installRelayEnergyAdapter(parent);
  assert.equal(runtime.relayDevices.has(relayId), true);
  await box.readEnergy();

  assert.equal(runtime.store.counter(relayId).started, true);
  assert.equal(runtime.store.rows.at(-1).id, relayId);
  assert.equal(runtime.store.rows.at(-1).watts, 9);
  runtime.stop();
});



test('hidden S112 is discovered and its relay energy is collected through the real upstream poll lifecycle', async () => {
  const runtime = makeRuntime();
  const parentId = 'hidden-s112-poll-parent';
  const relayId = 'hidden-s112-poll-relay';
  runtime.overrides.set(parentId, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  runtime.purgeHidden = () => {};
  runtime.setupExtras = () => { throw new Error('hidden S112 must not publish extras'); };
  runtime.requestMatterSync = async () => {};
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });

  const parent = runtime.upsertDevice({
    id: parentId,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:30',
    protocol: 'klap',
    family: 'tapo',
    model: 'S112',
    type: 'SMART.TAPOSWITCH',
  });
  assert.ok(parent);
  assert.equal(parent.kind, 'switch');
  assert.equal(runtime.collectHiddenEnergy(parent), true);
  assert.ok(scheduled.some(item => item.id === parentId && item.delay === 0),
    'Tapo Hub scheduler owns the hidden parent poll');

  const children = [{
    device_id: relayId,
    nickname: 'Hidden relay',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    position: 1,
  }];
  children.complete = true;
  parent.getInfo = async () => ({
    device_id: parentId,
    nickname: 'Hidden S112',
    device_on: false,
    device_mode: 'switch',
    fw_ver: '1.0.0',
  });
  parent.getChildren = async () => children;
  let energyReads = 0;
  let failFirstEnergyRead = true;
  parent.childCall = async (_childId, requests) => {
    if (requests.some(request => request.method === 'get_energy_usage')) {
      energyReads++;
      if (failFirstEnergyRead) {
        failFirstEnergyRead = false;
        throw new Error('temporary KLAP timeout');
      }
    }
    return requests.map(request => {
      if (request.method === 'get_energy_usage') return {
        method: request.method, error_code: 0,
        result: { current_power: 9000, today_energy_mwh: 30000, month_energy_mwh: 120000 },
      };
      if (request.method === 'get_current_power') return {
        method: request.method, error_code: 0, result: { current_power: 9000 },
      };
      if (request.method === 'get_emeter_data') return {
        method: request.method, error_code: 0, result: { power_mw: 9000 },
      };
      return { method: request.method, error_code: 0, result: {} };
    });
  };

  // First poll follows upstream setup: discover RelayBox and build its hidden energy-only child.
  await runtime.poll(parent);
  assert.equal(parent.ready, true);
  assert.ok(parent.relays, 'upstream RelayBox was created');
  assert.ok(parent.relays.relays.has(relayId));
  assert.equal(runtime.handlers.has(parentId), false);
  assert.equal(runtime.handlers.has(relayId), false);
  assert.equal(runtime.cached.has(runtime.uuid(relayId)), false);
  assert.equal(runtime.relayDevices.has(relayId), true,
    'Energy Edition observes the relay created by upstream RelayBox');

  assert.equal(energyReads, 0, 'hidden energy-only relay is not discarded by a one-shot setup probe');

  // Second poll follows the ordinary upstream path. A transient failure is
  // retried by later RelayBox polls rather than permanently disabling metering.
  await runtime.poll(parent);
  const relay = parent.relays.relays.get(relayId);
  assert.equal(energyReads, 1);
  assert.equal(relay.energyCapable, undefined, 'temporary network error is not treated as unsupported meter');
  assert.equal(runtime.store.counter(relayId).started, false);
  relay.lastEnergy = 0; // the real poll cadence is 30 s; advance the test past that gate
  await runtime.poll(parent);
  const counter = runtime.store.counter(relayId);
  assert.equal(energyReads, 2);
  assert.equal(counter.started, true, 'later successful upstream relay poll updates the lifetime counter');
  assert.equal(runtime.store.rows.at(-1).id, relayId);
  assert.equal(runtime.store.rows.at(-1).watts, 9);
  assert.equal(runtime.store.rows.at(-1).todayWh, 30);
  assert.equal(runtime.store.rows.at(-1).monthWh, 120);
  assert.equal(scheduled.filter(item => item.id === parentId).length >= 3, true,
    'the same upstream scheduler continues to own retries and future polls');
  runtime.stop();
});



test('hidden metered devices with unsupported login are not put on the upstream poll scheduler', () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110-unsupported-login';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  runtime.purgeHidden = () => {};
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });

  const dev = runtime.upsertDevice({
    id,
    ip: '127.0.0.1',
    port: 80,
    mac: 'AA:BB:CC:DD:EE:40',
    protocol: 'dlklap',
    family: 'tapo',
    model: 'P110M',
    type: 'SMART.TAPOPLUG',
  });

  assert.ok(dev);
  assert.equal(dev.kind, 'plug');
  assert.equal(dev.supported, false);
  assert.equal(runtime.collectHiddenEnergy(dev), true);
  assert.deepEqual(scheduled, [], 'unsupported protocol must not create a futile retry loop');
  runtime.stop();
});



test('hidden metered relay accepts a valid month-only energy counter', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-month-only-relay';
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const relay = {
    id,
    kind: 'plug',
    parentId: 'month-only-parent',
    parent: { id: 'month-only-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: 42 }),
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: 'month-only-parent', rec: { model: 'S112' } });
  box.relays.set(id, relay);

  await box.readEnergy();

  assert.equal(relay.energyCapable, true);
  assert.equal(runtime.store.counter(id).started, true);
  assert.equal(runtime.store.rows.at(-1).monthWh, 42);
  runtime.stop();
});


test('hidden metered plug is scheduled by the upstream lifecycle and recorded without a HomeKit accessory', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-p110m-lifecycle';
  runtime.overrides.set(id, { id, hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  // Avoid the separate one-time cache cleanup read; this test exercises the actual scheduled poll.
  runtime.purgeHidden = () => {};
  const dev = runtime.upsertDevice({
    id, model: 'P110M', type: 'SMART.PLUG', protocol: 'klap',
    ip: '192.0.2.51', mac: 'AA:BB:CC:DD:EE:51',
  });
  assert.ok(dev.supported);
  assert.ok(runtime.loops.has(id), 'hidden metered device must enter Tapo Hub scheduler');
  clearTimeout(runtime.loops.get(id));
  runtime.loops.delete(id);

  const info = { device_id: id, nickname: 'Hidden P110M', device_on: true };
  dev.getInfo = async () => { dev.info = info; return info; };
  const requests = [];
  dev.request = async method => {
    requests.push(method);
    if (method === 'get_energy_usage') {
      return { today_energy_mwh: 12500, month_energy_mwh: 85000, current_power: 12000 };
    }
    if (method === 'get_emeter_data') {
      return { power_mw: 12345, voltage_mv: 230000, current_ma: 540 };
    }
    throw new Error(`unexpected request: ${method}`);
  };

  try {
    await runtime.poll(dev);
    assert.deepEqual(requests, ['get_energy_usage', 'get_emeter_data']);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 85);
    assert.equal(dev.reading.watts, 12.345);
    assert.equal(runtime.handlers.has(id), false, 'hidden device must not create a HomeKit handler');
    assert.equal(runtime.cached.size, 0, 'hidden device must not register a HomeKit accessory');
    assert.ok(runtime.loops.has(id), 'device remains on the same upstream polling loop');
  } finally {
    runtime.stop();
  }
});

test('hidden S112 parent discovers and polls its metered relay through the same upstream RelayBox', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-s112-parent';
  const childId = 'hidden-s112-relay';
  runtime.relayLog = false;
  runtime.overrides.set(id, { id, hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  runtime.purgeHidden = () => {};
  const dev = runtime.upsertDevice({
    id, model: 'S112', type: 'SMART.SWITCH', protocol: 'klap',
    ip: '192.0.2.52', mac: 'AA:BB:CC:DD:EE:52',
  });
  assert.ok(dev.supported);
  clearTimeout(runtime.loops.get(id));
  runtime.loops.delete(id);

  const info = { device_id: id, nickname: 'Hidden S112', device_on: true };
  dev.getInfo = async () => { dev.info = info; return info; };
  const children = [{
    device_id: childId, model: 'S112', nickname: 'Hidden relay',
    category: 'subg.plugswitch', device_on: true, position: 1,
  }];
  dev.getChildren = async () => children;
  dev.childCall = async (_child, requests) => requests.map(request => ({
    error_code: 0,
    result: request.method === 'get_energy_usage'
      ? { today_energy_mwh: 7000, month_energy_mwh: 42000, current_power: 8000 }
      : request.method === 'get_current_power'
        ? { current_power: 8000 }
        : { power_mw: 8500, voltage_mv: 230000, current_ma: 370 },
  }));

  try {
    await runtime.poll(dev); // first poll discovers the RelayBox inventory
    assert.ok(dev.relays, 'hidden S112 still initializes its relay inventory');
    assert.ok(runtime.relayDevices.has(childId), 'hidden metered relay is attached to Energy Edition');
    assert.equal(runtime.handlers.has(childId), false);
    assert.equal(runtime.cached.size, 0);

    await runtime.poll(dev); // next upstream RelayBox poll reads relay energy
    const counter = runtime.store.counter(childId);
    assert.equal(counter.started, true);
    assert.equal(counter.totalWh, 42);
    assert.equal(runtime.relayDevices.has(childId), true);
    assert.equal(runtime.handlers.has(childId), false);
    assert.equal(runtime.cached.size, 0);
  } finally {
    runtime.stop();
  }
});


test('non-metered Tapo device is capability-probed and accounted without relying on an accessory handler', async () => {
  const runtime = makeRuntime();
  const id = 'energy-capable-bulb';
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'L930', family: 'tapo' },
    ready: true,
    getInfo: async () => ({ device_id: id, nickname: 'Energy bulb', device_on: true }),
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: null }),
    request: async method => {
      if (method === 'get_energy_usage') {
        return { current_power: 6400, today_energy_mwh: 12500, month_energy_mwh: 92000 };
      }
      if (method === 'get_emeter_data') return { power_mw: 6700, voltage_mv: 230000, current_ma: 30 };
      throw new Error('unexpected method ' + method);
    },
  };
  runtime.devices.set(id, dev);
  runtime.schedule = () => {};
  runtime.attachEnergy(dev);

  try {
    assert.equal(runtime.collectEnergy(dev), true);
    await runtime.poll(dev);

    assert.equal(dev.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 92);
    assert.equal(runtime.store.rows.at(-1).watts, 6.7);
    assert.equal(runtime.handlers.has(id), false,
      'energy accounting does not depend on a plug/switch HomeKit handler');
  } finally {
    runtime.stop();
  }
});

test('hidden non-metered relay is retained and accounted when its telemetry proves energy capability', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-energy-light-relay';
  const parentId = 'hidden-multi-relay-parent';
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
    { id: parentId, hidden: true, entity: 'none' },
  ]);
  const relay = {
    id,
    kind: 'light',
    parentId,
    parent: { id: parentId, childCall: async () => [] },
    rec: { id, model: 'L930', family: 'tapo' },
    lastEnergy: 0,
    getEnergy: async () => ({ watts: 4.2, todayWh: 18, monthWh: 63 }),
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: parentId, name: 'Hidden relay box', rec: { model: 'P300' } });
  box.relays.set(id, relay);

  try {
    assert.equal(runtime.collectEnergy(relay), true);
    assert.equal(runtime.collectHiddenEnergy(relay), true,
      'hidden collection is not restricted to plug/switch relay kinds');
    await box.readEnergy();

    assert.equal(relay.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.rows.at(-1).id, id);
    assert.equal(runtime.store.rows.at(-1).watts, 4.2);
  } finally {
    runtime.stop();
  }
});


test('hidden device stops its loop after a definitive no-energy response', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-non-metered-sensor';
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
    { id, hidden: true, entity: 'none' },
  ]);
  const scheduled = [];
  runtime.schedule = (dev, delay) => scheduled.push({ id: dev.id, delay });
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'L930', family: 'tapo' },
    ready: true,
    getInfo: async () => ({ device_id: id, device_on: true }),
    getEnergy: async () => ({ watts: null, todayWh: null, monthWh: null }),
    request: async () => ({}),
  };
  runtime.devices.set(id, dev);
  runtime.attachEnergy(dev);

  try {
    await runtime.poll(dev);
    assert.equal(dev.energyCapable, false);
    assert.deepEqual(scheduled, [],
      'a hidden non-metered device is not left on a pointless state-poll loop');
  } finally {
    runtime.stop();
  }
});

test('numeric transient relay energy errors do not permanently disable collection', async () => {
  const runtime = makeRuntime();
  const id = 'relay-transient-numeric-energy-error';
  const relay = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    energyCapable: undefined,
    reads: 0,
    async getEnergy() {
      this.reads++;
      if (this.reads === 1) {
        const error = new Error('temporary device busy');
        error.code = -1501;
        throw error;
      }
      return { watts: 7.5, todayWh: 12, monthWh: 48 };
    },
  };
  runtime.attachEnergy(relay);
  const box = new RelayBox(runtime, { id: 'relay-parent', name: 'S112', rec: { model: 'S112' } });
  box.relays.set(id, relay);

  try {
    await box.readEnergy();
    assert.equal(relay.energyCapable, undefined,
      'a numeric transient error must not be classified as unsupported');
    relay.lastEnergy = 0;
    await box.readEnergy();
    assert.equal(relay.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.rows.at(-1).watts, 7.5);
  } finally {
    runtime.stop();
  }
});

test('explicit unsupported relay energy method is marked non-metered', async () => {
  const runtime = makeRuntime();
  const id = 'relay-unsupported-energy-method';
  const relay = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112' },
    lastEnergy: 0,
    async getEnergy() {
      const error = new Error('method not supported');
      error.code = -1;
      throw error;
    },
  };
  const box = new RelayBox(runtime, { id: 'relay-parent', name: 'S112', rec: { model: 'S112' } });
  try {
    assert.equal(await box.hasEnergy(relay), false);
    assert.equal(relay.energyCapable, false);
  } finally {
    runtime.stop();
  }
});

test('energy capability collection is not restricted to plug or switch accessory kinds', () => {
  const runtime = makeRuntime();
  for (const kind of ['plug', 'switch', 'blind', 'light', 'fan', 'bulb']) {
    assert.equal(runtime.collectEnergy({ kind, getEnergy() {} }), true,
      `${kind} endpoints with an energy reader must be eligible for collection`);
  }
  assert.equal(runtime.collectEnergy({ kind: 'plug', getEnergy() {}, energyCapable: false }), false,
    'only a definitive unsupported result disables collection');
  runtime.stop();
});

test('dashboard includes every relay endpoint type, not only plug and switch relays', () => {
  const runtime = makeRuntime();
  const relays = [
    ['relay-socket', 'plug'],
    ['relay-switch', 'switch'],
    ['relay-blind', 'blind'],
    ['relay-light', 'light'],
    ['relay-fan', 'fan'],
  ];
  for (const [id, kind] of relays) {
    runtime.relayDevices.set(id, {
      id, kind, model: 'S112', name: id, parentId: 'multi-relay-parent',
      reading: { watts: 4, todayWh: 12, monthWh: 80 },
      getEnergy() {},
    });
  }
  try {
    runtime.writeDashboardSnapshot();
    const snapshot = JSON.parse(fs.readFileSync(path.join(runtime.directory, 'dashboard.json'), 'utf8'));
    assert.deepEqual(snapshot.relayChildren.map(device => device.id).sort(), relays.map(([id]) => id).sort());
    assert.deepEqual(snapshot.devices.filter(device => device.id.startsWith('relay-')).map(device => device.id).sort(),
      relays.map(([id]) => id).sort());
  } finally {
    runtime.stop();
  }
});

test('Tapo endpoints with emeter-only cumulative telemetry are included in lifetime accounting', async () => {
  const runtime = makeRuntime();
  const id = 'emeter-only-device';
  const dev = {
    id,
    kind: 'bulb',
    rec: { id, model: 'energy-capable-bulb', family: 'tapo' },
    async request(method) {
      if (method === 'get_energy_usage') {
        const error = new Error('get_energy_usage is not supported');
        error.code = -1002;
        throw error;
      }
      if (method === 'get_emeter_data') return {
        power_mw: 8500, total_wh: 1234, voltage_mv: 230000, current_ma: 37,
      };
      throw new Error(`unexpected method ${method}`);
    },
    async getEnergy() { return { watts: null, todayWh: null, monthWh: null }; },
  };
  try {
    runtime.attachEnergy(dev);
    const reading = await dev.getEnergy();
    assert.equal(reading.watts, 8.5);
    assert.equal(reading.cumulativeWh, 1234);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 1234);
    assert.equal(dev.energyCapable, undefined,
      'capability remains the poller’s responsibility; successful telemetry is not discarded by accessory kind');
  } finally {
    runtime.stop();
  }
});

test('a relay work-mode/type change keeps its lifetime counter by stable child id', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  const parent = {
    id: 's112-mode-parent',
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) { this.relays = next; },
    },
  };
  const makeRelay = (kind, monthWh) => ({
    id: 's112-same-child-id', kind, parent,
    rec: { id: 's112-same-child-id', model: 'S112' },
    async getEnergy() { return { watts: 5, todayWh: 5, monthWh }; },
  });
  const switchRelay = makeRelay('switch', 40);
  parent.relays.relays.set(switchRelay.id, switchRelay);
  runtime.installRelayEnergyAdapter(parent);
  try {
    await switchRelay.getEnergy();
    assert.equal(runtime.store.counter(switchRelay.id).totalWh, 40);
    const blindRelay = makeRelay('blind', 45);
    await parent.relays.apply(new Map([[blindRelay.id, blindRelay]]));
    assert.strictEqual(runtime.relayDevices.get(blindRelay.id), blindRelay);
    await blindRelay.getEnergy();
    assert.equal(runtime.store.counter(blindRelay.id).totalWh, 45,
      'changing S112 relay mode must continue, not recreate, the energy counter');
  } finally {
    runtime.stop();
  }
});

test('hidden non-outlet relay kinds are capability-probed and included in energy accounting', async () => {
  const cases = [
    { kind: 'blind', category: 'motor.sub-motor' },
    { kind: 'light', category: 'light.sub-bulb' },
    { kind: 'fan', category: 'fan.sub-fan' },
  ];
  for (const [index, item] of cases.entries()) {
    const runtime = makeRuntime();
    const parentId = `hidden-multitype-parent-${index}`;
    const relayId = `hidden-multitype-relay-${index}`;
    runtime.overrides.set(parentId, { hidden: true });
    runtime.devicePreferences = require('../lib/device-preferences').normalizeDevicePreferences([
      { id: parentId, hidden: true, entity: 'none' },
    ]);
    runtime.requestMatterSync = async () => {};
    const parent = {
      id: parentId,
      name: 'Hidden relay box',
      rec: { id: parentId, model: 'P300', family: 'tapo' },
      info: { device_id: parentId },
      _energySetupReady: true,
      childCall: async (_childId, requests) => requests.map(request => ({
        method: request.method,
        error_code: 0,
        result: request.method === 'get_energy_usage'
          ? { today_energy_mwh: 1000, month_energy_mwh: 9000, current_power: 5000 }
          : request.method === 'get_current_power'
            ? { current_power: 5000 }
            : { power_mw: 5100, total_wh: 9000 },
      })),
    };
    const box = new RelayBox(runtime, parent);
    parent.relays = box;
    await box.build([{
      device_id: relayId, nickname: 'Hidden energy relay',
      category: item.category, device_on: true, position: 1,
    }], JSON.stringify([[relayId, item.kind]]));
    runtime.installRelayEnergyAdapter(parent);

    try {
      assert.ok(box.relays.has(relayId), `${item.kind} is retained as a hidden energy candidate`);
      assert.equal(runtime.handlers.has(relayId), false);
      assert.equal(runtime.collectHiddenEnergy(box.relays.get(relayId)), true);
      await box.readEnergy();
      assert.equal(runtime.store.counter(relayId).started, true,
        `${item.kind} relay with valid telemetry is accounted`);
      assert.equal(runtime.store.rows.at(-1).id, relayId);
      assert.equal(runtime.store.rows.at(-1).watts, 5.1);
    } finally {
      runtime.stop();
    }
  }
});



test('S112 mode transition replaces HomeKit service on the same accessory without duplicates', async () => {
  const runtime = makeRuntime();
  const { RelayAccessory, BlindAccessory } = require('../accessories/relay-base');
  const services = {
    AccessoryInformation: 'AccessoryInformation',
    Switch: 'Switch',
    WindowCovering: 'WindowCovering',
    Outlet: 'Outlet',
    Lightbulb: 'Lightbulb',
    Fanv2: 'Fanv2',
  };
  const characteristics = {
    Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber',
    FirmwareRevision: 'FirmwareRevision', On: 'On', CurrentPosition: 'CurrentPosition',
    PositionState: Object.assign({ key: 'PositionState' }, { DECREASING: 0, INCREASING: 1, STOPPED: 2 }),
    TargetPosition: 'TargetPosition', HoldPosition: 'HoldPosition',
    ObstructionDetected: 'ObstructionDetected',
  };
  const makeService = type => {
    const chars = new Map();
    return {
      type,
      getCharacteristic(key) {
        if (!chars.has(key)) chars.set(key, {
          onGet(fn) { this.get = fn; return this; },
          onSet(fn) { this.set = fn; return this; },
        });
        return chars.get(key);
      },
      updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; return this; },
      setCharacteristic(key, value) { this.getCharacteristic(key).value = value; return this; },
    };
  };
  const accessories = new Map();
  runtime.accessoryFor = (id, name, category, parentId) => {
    if (!accessories.has(id)) {
      const byType = new Map();
      accessories.set(id, {
        UUID: runtime.uuid(id), displayName: name, category,
        context: { deviceId: id, parentId },
        getService(type) { return byType.get(type); },
        addService(type) { const svc = makeService(type); byType.set(type, svc); return svc; },
        removeService(svc) { byType.delete(svc.type); },
        listServices() { return [...byType.values()]; },
      });
    }
    return accessories.get(id);
  };
  runtime.api.hap.Service = services;
  runtime.api.hap.Characteristic = characteristics;
  runtime.api.hap.Categories = { WINDOW_COVERING: 1, OUTLET: 2, SWITCH: 3, LIGHTBULB: 4, FAN: 5 };
  runtime.wantsMatter = () => false;
  runtime.explain = () => {};
  runtime.unregister = () => {};
  const unregisteredMatter = [];
  runtime.api.isMatterEnabled = () => true;
  runtime.api.matter = {
    unregisterPlatformAccessories: async (_plugin, _platform, items) => unregisteredMatter.push(...items),
  };
  const staleOutletUuid = 'uuid:s112-old-individual-outlet';
  const accountMeterUuid = 'uuid:virtual-account-meter';
  const staleOutlet = {
    UUID: staleOutletUuid,
    displayName: 'Hall relay',
    context: { deviceId: 's112-hk-stable-child', parentId: 's112-hk-transition-parent', entity: 'outlet' },
  };
  const accountMeter = {
    UUID: accountMeterUuid,
    displayName: 'Whole home energy',
    context: { deviceId: 'virtual-account-meter', virtualMeter: true },
  };
  runtime.matterCached.set(staleOutletUuid, staleOutlet);
  runtime.matterCached.set(accountMeterUuid, accountMeter);
  runtime.matterRegistered.add(staleOutletUuid);
  runtime.matterRegistered.add(accountMeterUuid);
  runtime.lastMatterValues.set(staleOutletUuid, { publicationMode: 'individual-energy' });
  runtime.deviceMatterValues.set(staleOutletUuid, { on: false, power: 0 });
  const parent = {
    id: 's112-hk-transition-parent',
    rec: { id: 's112-hk-transition-parent', model: 'S112', family: 'tapo' },
    info: { device_id: 's112-hk-transition-parent' },
    childCall: async () => [],
  };
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  runtime.installRelayEnergyAdapter(parent);
  const childId = 's112-hk-stable-child';
  const switchChild = {
    device_id: childId, model: 'S112', nickname: 'Hall relay',
    category: 'plug.relaymodel.sub-plug', active_status: 'active',
    position: 1, device_on: false,
  };
  const motorChild = {
    ...switchChild, category: 'plug.relaymodel.sub-motor',
    active_status: 'active', full_action_time: 20000, motor_status: 'pause',
    current_pos: 0, target_pos: 0,
  };
  try {
    await box.apply([switchChild]);
    const accessory = accessories.get(childId);
    assert.ok(accessory);
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'Switch'].sort());

    await box.apply([motorChild]); // first observation only records a candidate layout
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    await box.apply([motorChild]); // second matching observation applies the mode
    assert.strictEqual(accessories.get(childId), accessory,
      'the same HomeKit accessory object and UUID are retained');
    assert.strictEqual(runtime.handlers.get(childId).constructor, BlindAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'WindowCovering'].sort(),
      'the old Switch service is removed and exactly one WindowCovering is present');
    assert.equal(parent.childHandlers.length, 1);

    // RelayBox performs stale-endpoint cleanup on the next confirmed, stable
    // inventory poll. The old individual Matter outlet must be dropped when
    // the same physical child is now a blind; the account meter is not matched.
    await box.apply([motorChild]);
    assert.ok(unregisteredMatter.some(item => item.UUID === staleOutletUuid),
      'the stale per-relay Matter outlet is actually unregistered after the mode settles');
    assert.equal(runtime.matterCached.has(staleOutletUuid), false);
    assert.equal(runtime.matterRegistered.has(staleOutletUuid), false);
    assert.equal(runtime.lastMatterValues.has(staleOutletUuid), false);
    assert.equal(runtime.deviceMatterValues.has(staleOutletUuid), false);
    assert.equal(runtime.matterCached.has(accountMeterUuid), true,
      'cleanup leaves the independent account-level ElectricalMeter registered');
    assert.equal(runtime.matterRegistered.has(accountMeterUuid), true);

    await box.apply([switchChild]);
    await box.apply([switchChild]);
    assert.strictEqual(accessories.get(childId), accessory);
    assert.strictEqual(runtime.handlers.get(childId).constructor, RelayAccessory);
    assert.deepEqual(accessory.listServices().map(s => s.type).sort(),
      ['AccessoryInformation', 'Switch'].sort(),
      'switching back removes WindowCovering instead of leaving duplicate services');
    assert.equal(parent.childHandlers.length, 1);
  } finally {
    runtime.stop();
  }
});

test('S112 confirmed mode transition rebuilds the upstream relay set and keeps Energy Edition counters by child id', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  runtime.relayLog = false;
  const parent = {
    id: 's112-confirmed-mode-parent',
    rec: { id: 's112-confirmed-mode-parent', model: 'S112', family: 'tapo' },
    info: { device_id: 's112-confirmed-mode-parent', device_mode: 'switch' },
    childCall: async () => [],
  };
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  const switchId = 's112-switch-child';
  const motorId = 's112-motor-child';
  const makeChild = (id, category, activeStatus, position) => ({
    device_id: id, model: 'S112', nickname: id, category,
    active_status: activeStatus, position, device_on: false,
  });
  const switchLayout = [
    makeChild(switchId, 'plug.relaymodel.sub-plug', 'active', 1),
    makeChild(motorId, 'plug.relaymodel.sub-motor', 'inactive', 2),
  ];
  const motorLayout = [
    makeChild(switchId, 'plug.relaymodel.sub-plug', 'inactive', 1),
    makeChild(motorId, 'plug.relaymodel.sub-motor', 'active', 2),
  ];
  const built = [];
  box.build = async (used, layout) => {
    const next = new Map();
    for (const child of used) {
      const kind = relayKind(child);
      const relay = new Relay(parent, child, kind);
      relay.monthWh = child.device_id === switchId ? 40 : 45;
      relay.getEnergy = async () => ({ watts: 4, todayWh: 4, monthWh: relay.monthWh });
      next.set(child.device_id, relay);
    }
    box.relays = next;
    box.layout = layout;
    box.pending = null;
    built.push([...next.keys()]);
  };
  try {
    await box.apply(switchLayout);
    assert.deepEqual([...box.relays.keys()], [switchId]);
    runtime.installRelayEnergyAdapter(parent);
    const firstRelay = box.relays.get(switchId);
    await firstRelay.getEnergy();
    assert.equal(runtime.store.counter(switchId).totalWh, 40);

    await box.apply(motorLayout);
    assert.deepEqual([...box.relays.keys()], [switchId],
      'one observation of a changed work mode must not replace the live relay set');
    assert.equal(box.pending, JSON.stringify([[motorId, 'blind']]));

    await box.apply(motorLayout);
    assert.deepEqual([...box.relays.keys()], [motorId],
      'the second matching observation confirms and applies the new work mode');
    assert.deepEqual(built, [[switchId], [motorId]]);
    assert.equal(runtime.relayDevices.has(switchId), false,
      'the inactive switch relay is removed from the live Energy Edition registry');
    assert.equal(runtime.relayDevices.has(motorId), true,
      'the newly active motor relay is attached to Energy Edition');
    await box.relays.get(motorId).getEnergy();
    assert.equal(runtime.store.counter(motorId).totalWh, 45);

    // Re-enter the original switch mode: its lifetime counter is retained in
    // storage even though that child was temporarily absent from the live map.
    await box.apply(switchLayout);
    await box.apply(switchLayout);
    assert.equal(runtime.relayDevices.has(motorId), false);
    assert.equal(runtime.relayDevices.has(switchId), true);
    const restoredSwitch = box.relays.get(switchId);
    restoredSwitch.monthWh = 44;
    await restoredSwitch.getEnergy();
    assert.equal(runtime.store.counter(switchId).totalWh, 44,
      'returning to the same physical child id continues its prior lifetime counter');
  } finally {
    runtime.stop();
  }
});
