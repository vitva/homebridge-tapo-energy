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


test('negative energy counters do not resolve the initial account baseline', async t => {
  const runtime = makeRuntime();
  t.after(() => fs.rmSync(runtime.directory, { recursive: true, force: true }));
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map([['negative-baseline', { resolved: false }]]),
  };
  const dev = {
    id: 'negative-baseline',
    _energyInitialCohort: true,
    rec: { id: 'negative-baseline', model: 'P110M', family: 'kasa' },
    getEnergy: async () => ({ watts: 4, todayWh: -1, monthWh: -25, cumulativeWh: -100 }),
  };
  runtime.attachEnergy(dev);
  await dev.getEnergy();

  assert.equal(runtime.initialEnergyCohort.candidates.get(dev.id).resolved, false,
    'negative counters are invalid data, not a usable initial baseline');
  assert.equal(runtime.store.accountInitialized, false,
    'the account must remain open until a valid baseline or definitive unsupported result arrives');
  runtime.stop();
});

test('Energy Edition dashboard marks removed or offline H100 children unavailable', t => {
  const runtime = makeRuntime();
  t.after(() => fs.rmSync(runtime.directory, { recursive: true, force: true }));
  const handler = {
    childId: 't110-dashboard-child',
    reachable: false,
    lastChild: {
      device_id: 't110-dashboard-child',
      model: 'T110',
      status: 'online',
    },
  };
  const hub = {
    id: 'h100-dashboard',
    kind: 'hub',
    model: 'H100',
    childHandlers: [handler],
  };
  runtime.devices.set(hub.id, hub);

  runtime.refreshEnergyDevices();
  assert.equal(runtime.hubChildren.get(handler.childId).online, false,
    'a child removed from the hub inventory must not remain online in the dashboard');

  handler.reachable = true;
  runtime.refreshEnergyDevices();
  assert.equal(runtime.hubChildren.get(handler.childId).online, true,
    'a child becomes online again when the upstream handler recovers');

  handler.reachable = true;
  handler.lastChild = { ...handler.lastChild, status: 'offline' };
  runtime.refreshEnergyDevices();
  assert.equal(runtime.hubChildren.get(handler.childId).online, false,
    'an explicitly offline child remains unavailable even when its hub is reachable');
  runtime.stop();
});

test('a telemetry read completing during shutdown is persisted after the final stop save', () => {
  const runtime = makeRuntime();
  const stoppedSeenByHandler = [];
  runtime.handlers.set('shutdown-handler', { stop() { stoppedSeenByHandler.push(runtime.stopped); } });
  runtime.stop();
  assert.equal(runtime.stopped, true);
  assert.deepEqual(stoppedSeenByHandler, [true], 'the upstream runtime is marked stopped before accessory teardown');

  runtime.recordEnergySample({ id: 'shutdown-meter', rec: { model: 'P110M' } }, {
    watts: 15,
    todayWh: 3,
    monthWh: 23,
  });
  const state = JSON.parse(fs.readFileSync(path.join(runtime.directory, 'energy.json'), 'utf8'));
  assert.equal(state.devices['shutdown-meter'].totalWh, 23,
    'the last in-flight sample is written after stop() has completed');
  const csv = fs.readFileSync(path.join(runtime.directory, 'energy-history.csv'), 'utf8');
  assert.match(csv, /shutdown-meter/);
  fs.rmSync(runtime.directory, { recursive: true, force: true });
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



test('a relay that disappears and returns with the same ID resumes its persisted energy counter', async () => {
  const runtime = makeRuntime();
  runtime.refreshEnergyDevices = () => {};
  runtime.requestMatterSync = async () => {};
  const parent = {
    id: 's112-reconnect-parent',
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) {
        this.relays = next;
        return 'applied';
      },
    },
  };
  const makeRelay = (id, initialMonthWh) => {
    let monthWh = initialMonthWh;
    return {
      id,
      kind: 'plug',
      parent,
      rec: { id, model: 'S112' },
      getEnergy: async () => ({ watts: 9, todayWh: monthWh, monthWh }),
      setMonthWh(value) { monthWh = value; },
    };
  };

  try {
    const first = makeRelay('s112-reconnect-relay', 100);
    parent.relays.relays.set(first.id, first);
    runtime.installRelayEnergyAdapter(parent);
    await first.getEnergy();
    first.setMonthWh(120);
    await first.getEnergy();
    assert.equal(runtime.store.counter(first.id).totalWh, 120);

    // A complete upstream inventory removes the endpoint from live polling,
    // but its persistent counter and monthly high-water mark must remain.
    await parent.relays.apply(new Map());
    assert.equal(runtime.relayDevices.has(first.id), false);
    assert.equal(runtime.store.counter(first.id).totalWh, 120);

    // The same physical child returns after a hub/network interruption.
    const returned = makeRelay(first.id, 120);
    await parent.relays.apply(new Map([[returned.id, returned]]));
    assert.strictEqual(runtime.relayDevices.get(returned.id), returned);
    await returned.getEnergy();
    assert.equal(runtime.store.counter(returned.id).totalWh, 120,
      'the existing month-to-date baseline is not counted twice on reappearance');

    returned.setMonthWh(127);
    await returned.getEnergy();
    assert.equal(runtime.store.counter(returned.id).totalWh, 127,
      'only the new post-reconnect delta is added');
    assert.equal([...runtime.store.counters.keys()].filter(id => id === returned.id).length, 1,
      'the account keeps one counter for the stable device identity');
  } finally {
    runtime.stop();
  }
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
  runtime.store.counters.set(dev.id, { totalWh: 12.345, started: true });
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

test('Matter outlet does not invent Off when device_on is unknown and retains last confirmed state', async () => {
  const runtime = makeRuntime();
  const registered = [];
  const updates = [];
  const dev = {
    id: 'matter-unknown-on-state',
    kind: 'plug',
    model: 'P110M',
    rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:11' },
    powerCapable: true,
    totalWh: 5,
    info: { device_id: 'matter-unknown-on-state' },
    reading: { watts: 8 },
  };
  runtime.config = { publishEnergy: true, matterEnergyMode: 'individual' };
  runtime.devices = new Map([[dev.id, dev]]);
  runtime.relayDevices = new Map();
  runtime.store.counters.set(dev.id, { totalWh: 5, started: true });
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map();
  runtime.matterRestored = new Set();
  runtime.deviceMatterValues = new Map();
  runtime.devicePreference = () => ({ hidden: false, entity: 'outlet', keepHomeKit: true });
  runtime.matterOutletUuid = item => 'uuid:' + item.id;
  runtime.unregisterHomeAccessory = () => {};
  runtime.homeHandlers = new Map();
  runtime.api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async (uuid, cluster, value) => updates.push({ uuid, cluster, value }),
  };

  const wanted = new Set();
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.equal(registered.length, 0, 'an unknown On/Off state must not be commissioned as Off');

  dev.info.device_on = true;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0].clusters.onOff, { onOff: true });

  dev.info = { device_id: dev.id };
  dev.totalWh = 6;
  dev.reading.watts = 9.5;
  await runtime.syncMatterDeviceAccessories(wanted);
  assert.equal(updates.some(item => item.cluster === 'onOff'), false,
    'a missing field must not overwrite the last confirmed On state');
  assert.ok(updates.some(item => item.cluster === 'electricalPowerMeasurement' &&
    item.value.activePower === 9500),
  'live power continues updating while On/Off is temporarily unknown');
  assert.ok(updates.some(item => item.cluster === 'electricalEnergyMeasurement' &&
    item.value.cumulativeEnergyImported.energy === 6000),
  'cumulative energy continues updating while On/Off is temporarily unknown');
  assert.equal(runtime.deviceMatterValues.get('uuid:' + dev.id).on, true,
    'the last confirmed On state remains in the local Matter value cache');
  assert.equal(wanted.has('uuid:' + dev.id), true, 'the existing endpoint remains registered while state is unknown');
  runtime.stop();
});

test('restored Matter device endpoints survive the initial sync before discovery', async () => {
  for (const matterEnergyMode of ['individual', 'account']) {
    const runtime = makeRuntime();
    const id = 'restored-before-discovery-' + matterEnergyMode;
    const uuid = 'uuid:' + id;
    const accessory = {
      UUID: uuid,
      displayName: 'Previously commissioned plug',
      context: { deviceId: id, source: 'local-tapo-klap', entity: 'outlet' },
    };
    runtime.config = { publishEnergy: true, matterEnergyMode };
    runtime.deviceDiscoveryReady = false;
    runtime.matterRestored = new Map([[uuid, accessory]]);
    runtime.devices = new Map();
    runtime.relayDevices = new Map();
    try {
      const wanted = new Set();
      await runtime.syncMatterDeviceAccessories(wanted);
      assert.equal(wanted.has(uuid), true,
        `restored endpoint is protected during pre-discovery sync in ${matterEnergyMode} mode`);
      assert.equal(runtime.matterRestored.has(uuid), true,
        'the endpoint remains restored until discovery confirms the live inventory');
    } finally {
      runtime.stop();
    }
  }
});

test('restored Matter outlet keeps its cached On state while power and energy recover', async () => {
  const runtime = makeRuntime();
  const registered = [];
  const updates = [];
  const id = 'matter-restored-unknown-state';
  const uuid = 'uuid:' + id;
  const restored = {
    UUID: uuid,
    displayName: 'Restored plug',
    context: { deviceId: id, source: 'local-tapo-klap', entity: 'outlet' },
  };
  const dev = {
    id,
    kind: 'plug',
    model: 'P110M',
    name: 'Restored plug',
    rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:22' },
    powerCapable: undefined,
    totalWh: 5,
    info: { device_id: id },
    reading: null,
  };
  runtime.config = { publishEnergy: true, matterEnergyMode: 'individual' };
  runtime.devices = new Map([[id, dev]]);
  runtime.relayDevices = new Map();
  runtime.store.counters.set(id, { totalWh: 5, started: true });
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map([[uuid, restored]]);
  runtime.matterRestored = new Map([[uuid, restored]]);
  runtime.deviceMatterValues = new Map();
  runtime.devicePreference = () => ({ hidden: false, entity: 'outlet', keepHomeKit: true });
  runtime.matterOutletUuid = item => 'uuid:' + item.id;
  runtime.unregisterHomeAccessory = () => {};
  runtime.homeHandlers = new Map();
  runtime.api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async (target, cluster, value) => updates.push({ uuid: target, cluster, value }),
  };

  try {
    const wanted = new Set();
    await runtime.syncMatterDeviceAccessories(wanted);
    assert.equal(wanted.has(uuid), true,
      'a restored endpoint remains wanted before the first post-restart power sample');
    assert.equal(registered.length, 0,
      'do not unregister or re-register a restored endpoint while capability is rediscovered');
    assert.equal(updates.length, 0, 'no fabricated telemetry is published before the first sample');

    dev.powerCapable = true;
    dev.reading = { watts: 8 };
    await runtime.syncMatterDeviceAccessories(wanted);
    assert.equal(wanted.has(uuid), true, 'the restored endpoint remains wanted');
    assert.equal(registered.length, 0,
      'do not re-register a restored endpoint before its On/Off state is known');
    assert.ok(updates.some(item => item.cluster === 'electricalPowerMeasurement' &&
      item.value.activePower === 8000), 'fresh power is published immediately');
    assert.ok(updates.some(item => item.cluster === 'electricalEnergyMeasurement' &&
      item.value.cumulativeEnergyImported.energy === 5000), 'fresh cumulative energy is published immediately');
    assert.equal(updates.some(item => item.cluster === 'onOff'), false,
      'unknown device_on never overwrites the cached Matter On/Off state');
    assert.equal(runtime.matterRestored.has(uuid), true,
      'the restored endpoint remains pending until On/Off is confirmed');

    dev.info.device_on = true;
    await runtime.syncMatterDeviceAccessories(wanted);
    assert.equal(registered.length, 1,
      'the restored endpoint is refreshed through the normal registration path once state is confirmed');
    assert.deepEqual(registered[0].clusters.onOff, { onOff: true });
    assert.equal(runtime.matterRestored.has(uuid), false);
    assert.equal(runtime.matterRegistered.has(uuid), true);
  } finally {
    runtime.stop();
  }
});

test('restored Matter outlet waits for a real energy baseline instead of resetting to zero', async () => {
  const runtime = makeRuntime();
  const registered = [];
  const updates = [];
  const id = 'matter-restored-no-energy-baseline';
  const uuid = 'uuid:' + id;
  const restored = {
    UUID: uuid,
    displayName: 'Restored plug',
    context: { deviceId: id, source: 'local-tapo-klap', entity: 'outlet' },
  };
  const dev = {
    id,
    kind: 'plug',
    model: 'P110M',
    rec: { family: 'tapo', model: 'P110M', mac: 'AA:BB:CC:DD:EE:33' },
    powerCapable: true,
    totalWh: 0,
    info: { device_id: id, device_on: true },
    reading: { watts: 11 },
  };
  runtime.config = { publishEnergy: true, matterEnergyMode: 'individual' };
  runtime.devices = new Map([[id, dev]]);
  runtime.relayDevices = new Map();
  runtime.store.counters.set(id, { totalWh: 0, started: false });
  runtime.matterRegistered = new Set();
  runtime.matterCached = new Map([[uuid, restored]]);
  runtime.matterRestored = new Map([[uuid, restored]]);
  runtime.deviceMatterValues = new Map();
  runtime.devicePreference = () => ({ hidden: false, entity: 'outlet', keepHomeKit: true });
  runtime.matterOutletUuid = item => 'uuid:' + item.id;
  runtime.unregisterHomeAccessory = () => {};
  runtime.homeHandlers = new Map();
  runtime.api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    updateAccessoryState: async (target, cluster, value) => updates.push({ uuid: target, cluster, value }),
  };

  try {
    const wanted = new Set();
    await runtime.syncMatterDeviceAccessories(wanted);
    assert.equal(registered.length, 0,
      'a restored energy endpoint is not re-registered with a fabricated zero baseline');
    assert.equal(updates.some(item => item.cluster === 'electricalEnergyMeasurement'), false,
      'zero is not published as cumulative energy before the first real baseline');
    assert.ok(updates.some(item => item.cluster === 'electricalPowerMeasurement' &&
      item.value.activePower === 11000), 'power continues updating while energy is pending');
    assert.ok(updates.some(item => item.cluster === 'onOff' && item.value.onOff === true),
      'a confirmed On state can still be refreshed');
    assert.equal(runtime.matterRestored.has(uuid), true);

    runtime.store.counters.set(id, { totalWh: 7, started: true });
    dev.totalWh = 7;
    await runtime.syncMatterDeviceAccessories(wanted);
    assert.equal(registered.length, 1, 'registration resumes when the cumulative baseline is available');
    assert.equal(registered[0].clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 7000);
    assert.equal(runtime.matterRestored.has(uuid), false);
  } finally {
    runtime.stop();
  }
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

test('hidden energy-capable Tapo model outside the known model list is polled and accounted without HomeKit', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-unknown-model-energy';
  let energyReads = 0;
  const dev = {
    id,
    kind: 'plug',
    model: 'TapoEnergySwitch-UnknownModel',
    name: 'Hidden energy switch',
    rec: { id, model: 'TapoEnergySwitch-UnknownModel', family: 'tapo' },
    ready: true,
    away: false,
    refused: false,
    info: { device_id: id, device_on: true, nickname: 'Hidden energy switch' },
    lastInfo: Date.now(),
    getInfo: async () => ({ device_id: id, device_on: true, nickname: 'Hidden energy switch' }),
    // Tapo Hub devices expose getEnergy as the scheduler capability; Energy
    // Edition replaces its reader with the local KLAP telemetry adapter.
    getEnergy: async () => ({}),
    request: async method => {
      if (method === 'get_energy_usage') {
        energyReads += 1;
        return { current_power: 7500, today_energy_mwh: 12000, month_energy_mwh: 45000 };
      }
      if (method === 'get_emeter_data') return { power_mw: 7500, voltage_mv: 230000, current_ma: 33 };
      throw new Error('unexpected method ' + method);
    },
  };

  runtime.devices.set(id, dev);
  runtime.overrides.set(id, { hidden: true });
  runtime.schedule = () => {};
  runtime.explain = () => {};
  runtime.attachEnergy(dev);

  try {
    await runtime.poll(dev);
    assert.equal(energyReads, 1, 'the upstream poll lifecycle performs the energy read');
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 45);
    assert.equal(dev.reading.watts, 7.5);
    assert.equal(runtime.devices.has(id), true, 'hidden means not published in HomeKit, not excluded from discovery');
    assert.equal(runtime.handlers.has(id), false, 'no HomeKit handler is created for the hidden device');
    assert.equal(runtime.matterPlugs.has(id), false, 'no individual Matter outlet is created for the hidden device');
  } finally {
    runtime.stop();
  }
});



test('temporary energy transport failure stays capability-unknown and is retried by the same upstream poller', async () => {
  const runtime = makeRuntime();
  const id = 'unknown-model-transient-energy';
  let usageReads = 0;
  const dev = {
    id,
    kind: 'plug',
    model: 'TapoEnergySwitch-Transient',
    rec: { id, model: 'TapoEnergySwitch-Transient', family: 'tapo' },
    ready: true,
    away: false,
    refused: false,
    info: { device_id: id, device_on: true, nickname: 'Transient energy switch' },
    lastInfo: Date.now(),
    lastEnergy: 0,
    getInfo: async () => ({ device_id: id, device_on: true, nickname: 'Transient energy switch' }),
    getEnergy: async () => ({}),
    request: async method => {
      if (method === 'get_energy_usage') {
        usageReads += 1;
        if (usageReads === 1) {
          const error = new Error('temporary LAN timeout');
          error.code = 'ETIMEDOUT';
          throw error;
        }
        return { current_power: 6400, today_energy_mwh: 8000, month_energy_mwh: 24000 };
      }
      if (method === 'get_emeter_data') return { power_mw: 6400, voltage_mv: 230000, current_ma: 28 };
      throw new Error('unexpected method ' + method);
    },
  };
  runtime.devices.set(id, dev);
  runtime.overrides.set(id, { hidden: true });
  runtime.schedule = () => {};
  runtime.explain = () => {};
  runtime.attachEnergy(dev);

  try {
    await runtime.poll(dev);
    assert.equal(dev.energyCapable, undefined,
      'a transport failure must not permanently classify the device as non-metering');
    assert.equal(runtime.store.counter(id).started, false,
      'a failed read must not create an energy baseline');

    dev.lastEnergy = 0; // simulate the next ordinary upstream poll interval
    await runtime.poll(dev);
    assert.equal(usageReads, 2, 'the next upstream poll retries telemetry');
    assert.equal(dev.energyCapable, true);
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 24);
  } finally {
    runtime.stop();
  }
});

test('partial child energy-method failures do not resolve the initial account cohort as unsupported', async () => {
  const runtime = makeRuntime();
  const id = 'relay-partial-energy-cohort';
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map([[id, { resolved: false }]]),
  };
  const dev = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112', family: 'tapo' },
    energyAnswers: null,
    getEnergy: async () => {
      dev.energyAnswers = [
        { method: 'get_energy_usage', error_code: 0, result: {} },
        { method: 'get_current_power', error_code: -1001 },
        { method: 'get_emeter_data', error_code: -1001 },
      ];
      return {};
    },
  };
  runtime.attachEnergy(dev);
  try {
    await dev.getEnergy();
    assert.equal(runtime.initialEnergyCohort.candidates.get(id).resolved, false,
      'mixed successful/failed method answers are inconclusive');
    assert.equal(runtime.store.accountInitialized, false,
      'the initial account cohort must wait for a conclusive energy response');
  } finally {
    runtime.stop();
  }
});

test('definitive unsupported relay methods resolve the initial account cohort', async () => {
  const runtime = makeRuntime();
  const id = 'relay-all-methods-unsupported-cohort';
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map([[id, { resolved: false }]]),
  };
  const dev = {
    id,
    kind: 'switch',
    parent: { id: 'relay-parent', childCall: async () => [] },
    rec: { id, model: 'S112', family: 'tapo' },
    energyAnswers: null,
    getEnergy: async () => {
      dev.energyAnswers = [
        { method: 'get_energy_usage', error_code: -1 },
        { method: 'get_current_power', error_code: -1 },
        { method: 'get_emeter_data', error_code: -1 },
      ];
      return {};
    },
  };
  runtime.attachEnergy(dev);
  try {
    await dev.getEnergy();
    assert.equal(runtime.initialEnergyCohort, null,
      'a definitive unsupported relay does not hold initial account startup open');
    assert.equal(runtime.store.accountInitialized, true);
    assert.equal(runtime.store.counter(id).started, false);
  } finally {
    runtime.stop();
  }
});

test('upstream poll does not disable capability after partial energy-method failures', async () => {
  const runtime = makeRuntime();
  const id = 'poll-partial-energy-method-failures';
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map([[id, { resolved: false }]]),
  };
  runtime.collectEnergy = () => true;
  runtime.schedule = () => {};
  runtime.explain = () => {};
  const dev = {
    id,
    kind: 'plug',
    model: 'P110M',
    rec: { id, model: 'P110M', family: 'tapo' },
    ready: true,
    away: false,
    refused: false,
    info: { device_id: id, device_on: true },
    lastInfo: Date.now(),
    lastEnergy: 0,
    getInfo: async () => ({ device_id: id, device_on: true }),
    getEnergy: async () => {
      dev.energyAnswers = [
        { method: 'get_energy_usage', error_code: 0, result: {} },
        { method: 'get_current_power', error_code: -1001 },
        { method: 'get_emeter_data', error_code: -1001 },
      ];
      return {};
    },
  };
  runtime.attachEnergy(dev);
  try {
    await runtime.poll(dev);
    assert.equal(dev.energyCapable, undefined,
      'the upstream poller must not override the adapter’s inconclusive partial-error result');
    assert.equal(runtime.initialEnergyCohort.candidates.get(id).resolved, false,
      'the initial account cohort remains pending');
    assert.equal(runtime.store.accountInitialized, false);
    dev.lastEnergy = 0;
    await runtime.poll(dev);
    assert.equal(dev.energyCapable, undefined,
      'the next ordinary poll can retry the same incomplete telemetry methods');
  } finally {
    runtime.stop();
  }
});

test('numeric Tapo energy errors keep capability pending and allow a later retry', async () => {
  const runtime = makeRuntime();
  const id = 'unknown-model-energy-error';
  let usageReads = 0;
  let emeterReads = 0;
  let deviceRejectsEnergy = true;
  const deviceError = () => {
    const error = new Error('device rejected telemetry request');
    error.code = -1002;
    return error;
  };
  const dev = {
    id,
    kind: 'plug',
    model: 'TapoSwitch-Unknown',
    rec: { id, model: 'TapoSwitch-Unknown', family: 'tapo' },
    ready: true,
    away: false,
    refused: false,
    info: { device_id: id, device_on: true, nickname: 'Unknown switch' },
    lastInfo: Date.now(),
    getInfo: async () => ({ device_id: id, device_on: true, nickname: 'Unknown switch' }),
    getEnergy: async () => ({}),
    request: async method => {
      if (method === 'get_energy_usage') {
        usageReads += 1;
        if (deviceRejectsEnergy) throw deviceError();
        return { current_power: 6400, today_energy_mwh: 8000, month_energy_mwh: 24000 };
      }
      if (method === 'get_emeter_data') {
        emeterReads += 1;
        if (deviceRejectsEnergy) throw deviceError();
        return { power_mw: 6400, voltage_mv: 230000, current_ma: 28 };
      }
      throw new Error('unexpected method ' + method);
    },
  };
  runtime.attachEnergy(dev);

  try {
    await assert.rejects(dev.getEnergy(), error => error.code === -1002);
    assert.equal(usageReads, 1);
    assert.equal(emeterReads, 0,
      'a transient usage error is propagated rather than disguised as an unsupported endpoint');
    assert.equal(dev.energyCapable, undefined,
      'a numeric device error is not proof that an energy service is unsupported');
    assert.equal(runtime.store.counter(id).started, false);

    deviceRejectsEnergy = false;
    const reading = await dev.getEnergy();
    assert.equal(usageReads, 2, 'the next ordinary upstream poll can retry energy usage');
    assert.equal(emeterReads, 1, 'the emeter endpoint is queried after usage succeeds');
    assert.equal(dev.energyCapable, undefined,
      'capability is assigned by the upstream polling lifecycle, not this adapter');
    assert.equal(reading.todayWh, 8);
    assert.equal(runtime.store.counter(id).started, true);
  } finally {
    runtime.stop();
  }
});


test('hidden metered relay is read by RelayBox polling without HomeKit or Matter publication', async () => {
  const runtime = makeRuntime();
  const parent = {
    id: 'hidden-s112-parent',
    kind: 'plug',
    name: 'Hidden S112',
    rec: { id: 'hidden-s112-parent', model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { nickname: 'Hidden S112' },
    childCall: async (_id, requests) => requests.map(request => {
      if (request.method === 'get_energy_usage') {
        return { method: request.method, error_code: 0, result: { current_power: 9200, today_energy_mwh: 12500, month_energy_mwh: 68000 } };
      }
      if (request.method === 'get_current_power') return { method: request.method, error_code: 0, result: { current_power: 9200 } };
      if (request.method === 'get_emeter_data') return { method: request.method, error_code: 0, result: { power_mw: 9200 } };
      return { method: request.method, error_code: -1002 };
    }),
  };
  const relay = new Relay(parent, {
    device_id: 'hidden-s112-relay',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    nickname: 'Hidden channel',
    position: 1,
  }, 'switch');
  runtime.overrides.set(parent.id, { hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === parent.id });
  runtime.attachEnergy(relay);
  runtime.relayDevices.set(relay.id, relay);
  const box = new RelayBox(runtime, parent);
  box.relays.set(relay.id, relay);

  try {
    assert.equal(runtime.collectHiddenEnergy(relay), true);
    assert.equal(runtime.handlers.has(relay.id), false);
    assert.equal(runtime.matterPlugs.has(relay.id), false);
    await box.readEnergy();
    assert.equal(runtime.store.counter(relay.id).started, true,
      'the ordinary RelayBox poll path records energy for a hidden child');
    assert.equal(runtime.store.counter(relay.id).totalWh, 68);
    assert.equal(relay.reading.watts, 9.2);
  } finally {
    runtime.stop();
  }
});


test('energy-capable relay child is retained for accounting before its first confirmed On/Off state', async () => {
  const runtime = makeRuntime();
  const parentId = 's112-energy-only-parent';
  const relayId = 's112-energy-only-child';
  const parent = {
    id: parentId,
    kind: 'plug',
    rec: { id: parentId, model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { nickname: 'S112 energy-only' },
    childCall: async (_childId, requests) => requests.map(request => ({
      method: request.method,
      error_code: 0,
      result: request.method === 'get_energy_usage'
        ? { current_power: 9200, today_energy_mwh: 12500, month_energy_mwh: 68000 }
        : request.method === 'get_current_power'
          ? { current_power: 9200 }
          : { power_mw: 9200 },
    })),
  };
  runtime.overrides.set(parentId, { hidden: true });
  runtime.devicePreference = id => ({ hidden: id === parentId });
  const box = new RelayBox(runtime, parent);
  parent.relays = box;
  runtime.devices.set(parentId, parent);
  runtime.installRelayEnergyAdapter(parent);

  try {
    await box.apply(Object.assign([{
      device_id: relayId,
      category: 'plug.relaymodel.sub-plug',
      nickname: 'Energy-only channel',
      position: 1,
      // device_on is intentionally absent: no HomeKit state may be fabricated.
    }], { complete: true }));

    const relay = box.relays.get(relayId);
    assert.ok(relay, 'the child remains in the RelayBox inventory');
    assert.equal(relay.kind, null, 'the child has no confirmed controllable state');
    assert.equal(runtime.relayDevices.has(relayId), true,
      'the Energy Edition registry tracks the energy-only child');
    assert.equal(runtime.handlers.has(relayId), false);
    assert.equal(runtime.matterPlugs.has(relayId), false);

    await box.readEnergy();
    assert.equal(runtime.store.counter(relayId).started, true,
      'the existing RelayBox poller records its cumulative energy');
    assert.equal(runtime.store.counter(relayId).totalWh, 68);
    assert.equal(relay.reading.watts, 9.2);
  } finally {
    runtime.stop();
  }
});

test('hidden metered relay is accounted through the complete upstream parent poll lifecycle', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-s112-parent-full-poll';
  const parent = {
    id,
    kind: 'plug',
    name: 'Hidden S112',
    model: 'S112',
    rec: { id, model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { nickname: 'Hidden S112', device_on: true, device_mode: 'switch' },
    ready: true,
    away: false,
    refused: false,
    lastInfo: Date.now(),
    getInfo: async () => ({ nickname: 'Hidden S112', device_on: true, device_mode: 'switch' }),
    getChildren: async () => [{
      device_id: 'hidden-s112-relay-full-poll',
      category: 'plug.relaymodel.sub-plug',
      device_on: true,
      nickname: 'Hidden channel',
      position: 1,
    }],
    childCall: async (_childId, requests) => requests.map(request => {
      if (request.method === 'get_energy_usage') {
        return { method: request.method, error_code: 0, result: { current_power: 9200, today_energy_mwh: 12500, month_energy_mwh: 68000 } };
      }
      if (request.method === 'get_current_power') return { method: request.method, error_code: 0, result: { current_power: 9200 } };
      if (request.method === 'get_emeter_data') return { method: request.method, error_code: 0, result: { power_mw: 9200 } };
      return { method: request.method, error_code: -1002 };
    }),
  };
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  runtime.schedule = () => {};
  runtime.explain = () => {};
  runtime.writeDashboardSnapshot = () => {};
  parent.relays = new RelayBox(runtime, parent);
  runtime.devices.set(id, parent);
  runtime.installRelayEnergyAdapter(parent);

  try {
    await runtime.poll(parent);
    const relayId = 'hidden-s112-relay-full-poll';
    assert.equal(parent.relays.relays.has(relayId), true,
      'hidden metered relay remains in the RelayBox inventory');
    assert.equal(runtime.relayDevices.has(relayId), true,
      'the Energy Edition registry tracks the live child relay');
    assert.equal(runtime.store.counter(relayId).started, true,
      'the upstream parent poll invokes RelayBox polling and records its child energy');
    assert.equal(runtime.store.counter(relayId).totalWh, 68);
    assert.equal(runtime.handlers.has(relayId), false);
    assert.equal(runtime.matterPlugs.has(relayId), false);
  } finally {
    runtime.stop();
  }
});


test('hidden metered relay retries after a temporary child transport failure', async () => {
  const runtime = makeRuntime();
  const id = 'hidden-s112-parent-retry';
  let reads = 0;
  const parent = {
    id,
    kind: 'plug',
    model: 'S112',
    rec: { id, model: 'S112', family: 'tapo', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { nickname: 'Hidden S112', device_on: true, device_mode: 'switch' },
    ready: true,
    away: false,
    refused: false,
    lastInfo: Date.now(),
    getInfo: async () => ({ nickname: 'Hidden S112', device_on: true, device_mode: 'switch' }),
    getChildren: async () => [{
      device_id: 'hidden-s112-relay-retry',
      category: 'plug.relaymodel.sub-plug',
      device_on: true,
      nickname: 'Hidden channel',
      position: 1,
    }],
    childCall: async (_childId, requests) => {
      reads += 1;
      if (reads === 1) {
        const error = new Error('temporary child LAN timeout');
        error.code = 'ETIMEDOUT';
        throw error;
      }
      return requests.map(request => {
        if (request.method === 'get_energy_usage') {
          return { method: request.method, error_code: 0, result: { current_power: 5100, today_energy_mwh: 7000, month_energy_mwh: 19000 } };
        }
        if (request.method === 'get_current_power') return { method: request.method, error_code: 0, result: { current_power: 5100 } };
        if (request.method === 'get_emeter_data') return { method: request.method, error_code: 0, result: { power_mw: 5100 } };
        return { method: request.method, error_code: -1002 };
      });
    },
  };
  runtime.overrides.set(id, { hidden: true });
  runtime.devicePreference = deviceId => ({ hidden: deviceId === id });
  runtime.schedule = () => {};
  runtime.explain = () => {};
  runtime.writeDashboardSnapshot = () => {};
  parent.relays = new RelayBox(runtime, parent);
  runtime.devices.set(id, parent);
  runtime.installRelayEnergyAdapter(parent);

  try {
    await parent.relays.poll();
    const relay = parent.relays.relays.get('hidden-s112-relay-retry');
    assert.ok(relay);
    assert.equal(relay.energyCapable, undefined,
      'a temporary child transport error does not mark the relay as non-metering');
    assert.equal(runtime.store.counter(relay.id).started, false);

    relay.lastEnergy = 0;
    await parent.relays.poll();
    assert.equal(relay.energyCapable, true);
    assert.equal(runtime.store.counter(relay.id).started, true,
      'the next ordinary RelayBox poll records energy after recovery');
    assert.equal(runtime.store.counter(relay.id).totalWh, 19);
  } finally {
    runtime.stop();
  }
});


test('hidden relay becomes visible again without replacing its energy counter', async () => {
  const runtime = makeRuntime();
  const hidden = new Set(['s112-visibility-parent', 's112-visibility-child']);
  runtime.devicePreference = id => ({ hidden: hidden.has(id), entity: 'outlet' });
  runtime.overrides = new Map([...hidden].map(id => [id, { hidden: true }]));
  runtime.handlers = new Map();
  runtime.matterPlugs = new Map();
  runtime.relayLog = false;
  runtime.label = dev => dev.name || dev.id;
  runtime.uuid = id => `uuid:${id}`;
  runtime.unregister = () => {};
  runtime.dropMatter = () => {};
  runtime.wantsMatter = id => !hidden.has(id);
  runtime.setupMatterPlug = async relay => {
    runtime.matterPlugs.set(relay.id, { relay });
    return true;
  };

  const parent = {
    id: 's112-visibility-parent',
    name: 'S112 visibility test',
    rec: { id: 's112-visibility-parent', model: 'S112', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { device_mode: 'switch' },
    childHandlers: [],
    childCall: async (_id, requests) => requests.map(request => {
      if (request.method === 'get_energy_usage') {
        return { method: request.method, error_code: 0, result: { current_power: 5000, today_energy_mwh: 1000, month_energy_mwh: 2000 } };
      }
      if (request.method === 'get_current_power') return { method: request.method, error_code: 0, result: { current_power: 5000 } };
      if (request.method === 'get_emeter_data') return { method: request.method, error_code: 0, result: { power_mw: 5000 } };
      return { method: request.method, error_code: -1002 };
    }),
  };
  const box = new RelayBox(runtime, parent);
  const children = [{
    device_id: 's112-visibility-child',
    category: 'plug.relaymodel.sub-plug',
    device_on: true,
    nickname: 'Hidden channel',
    position: 1,
  }];

  try {
    await box.build(children, 'switch-layout');
    const relay = box.relays.get(children[0].device_id);
    assert.ok(relay, 'hidden metered relay stays alive for accounting');
    runtime.attachEnergy(relay);
    await relay.getEnergy();
    const counter = runtime.store.counter(relay.id);
    assert.equal(counter.totalWh, 2);

    hidden.delete(parent.id);
    hidden.delete(relay.id);
    runtime.overrides.clear();
    await box.build(children, 'switch-layout');

    assert.strictEqual(box.relays.get(relay.id), relay,
      'visibility transition reuses the same relay object');
    assert.strictEqual(runtime.matterPlugs.get(relay.id).relay, relay,
      'individual Matter publication is recreated for the existing relay');
    assert.strictEqual(runtime.store.counter(relay.id), counter,
      'the persistent energy counter is not replaced');
    assert.equal(counter.totalWh, 2,
      'the transition itself does not add energy or reset the lifetime total');
  } finally {
    runtime.stop();
  }
});


test('S112 work-mode replacement keeps retired lifetime energy and excludes the new relay baseline', async () => {
  const runtime = makeRuntime();
  const makeRelay = (id, initialMonthWh) => {
    let monthWh = initialMonthWh;
    return {
      id,
      kind: 'plug',
      parent: { id: 's112-mode-parent', childCall: async () => [] },
      rec: { id, model: 'S112' },
      getEnergy: async () => ({ watts: 10, todayWh: monthWh, monthWh }),
      setMonthWh(value) { monthWh = value; },
    };
  };
  const accountTotal = () => [...runtime.store.counters.values()].reduce((sum, counter) =>
    sum + (counter.started ? Math.max(0, counter.totalWh - counter.accountOffsetWh) : 0), 0);

  try {
    const oldRelay = makeRelay('s112-mode-relay-switch', 2000);
    runtime.attachEnergy(oldRelay);
    await oldRelay.getEnergy();
    assert.equal(runtime.store.counter(oldRelay.id).totalWh, 2000);
    assert.equal(accountTotal(), 2000);

    // The account meter is already commissioned before the work-mode change.
    runtime.store.accountInitialized = true;
    runtime.relayDevices.set(oldRelay.id, oldRelay);

    // Tapo Hub replaces the old switch child with a new child ID in motor mode.
    runtime.relayDevices.delete(oldRelay.id);
    const newRelay = makeRelay('s112-mode-relay-motor', 1500);
    runtime.attachEnergy(newRelay);
    await newRelay.getEnergy();

    assert.equal(runtime.relayDevices.has(oldRelay.id), false,
      'retired relay leaves the live polling registry');
    assert.equal(runtime.store.counter(oldRelay.id).totalWh, 2000,
      'retired relay lifetime history remains persisted');
    assert.equal(runtime.store.counter(newRelay.id).accountOffsetWh, 1500,
      'new relay month-to-date baseline is excluded from an existing account');
    assert.equal(accountTotal(), 2000,
      'historical month usage is not added a second time during mode replacement');

    await newRelay.getEnergy();
    assert.equal(runtime.store.counter(newRelay.id).totalWh, 1500,
      'unchanged source counter does not increase lifetime energy');
    assert.equal(accountTotal(), 2000);

    newRelay.setMonthWh(1510);
    await newRelay.getEnergy();
    assert.equal(runtime.store.counter(newRelay.id).totalWh, 1510);
    assert.equal(accountTotal(), 2010,
      'only post-discovery consumption from the new relay enters the account total');
  } finally {
    runtime.stop();
  }
});


test('retired S112 child before first sample no longer blocks initial account cohort', async () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map(),
  };
  const id = 'retired-before-baseline-relay';
  const relay = {
    id,
    parent: null,
    getEnergy: async () => ({}),
  };
  const parent = {
    id: 'retired-before-baseline-parent',
    _energyInitialCohort: true,
    rec: { id: 'retired-before-baseline-parent', model: 'S112' },
    relays: {
      relays: new Map([[id, relay]]),
      async apply() { this.relays.clear(); },
    },
  };
  relay.parent = parent;
  runtime.installRelayEnergyAdapter(parent);
  assert.equal(runtime.initialEnergyCohort.candidates.get(id).resolved, false);
  await parent.relays.apply();
  assert.equal(runtime.initialEnergyCohort, null,
    'a child removed from a complete inventory must not hold startup cohort open forever');
  assert.equal(runtime.store.accountInitialized, true);
  assert.equal(runtime.relayDevices.has(id), false);
  runtime.stop();
});

test('initial account cohort waits for direct devices and S112 child relays before accepting late baselines', async () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(['p110-startup', 's112-startup']),
    candidates: new Map(),
  };
  const makeMeter = (id, monthWh) => ({
    id,
    _energyInitialCohort: true,
    rec: { id, model: 'P110M', family: 'kasa' },
    getEnergy: async () => ({ watts: 10, todayWh: monthWh, monthWh }),
  });
  const plug = makeMeter('p110-startup', 120);
  const parent = {
    id: 's112-startup',
    _energyInitialCohort: true,
    childCall: async () => [],
    relays: {
      relays: new Map(),
      async apply(next) { this.relays = next; },
    },
  };
  const relay = {
    id: 's112-startup-relay',
    parent,
    rec: { id: 's112-startup-relay', model: 'S112' },
    getEnergy: async () => ({ watts: 8, todayWh: 40, monthWh: 200 }),
  };
  parent.relays.relays.set(relay.id, relay);

  runtime.attachEnergy(plug);
  runtime.finishInitialDeviceSetup(plug);
  runtime.installRelayEnergyAdapter(parent);
  runtime.finishInitialDeviceSetup(parent);
  assert.equal(runtime.store.accountInitialized, false,
    'the account remains uninitialized while the child relay has no first sample');

  const lateDuringStartup = { id: 'late-during-startup', rec: { model: 'P110M' } };
  runtime.recordEnergySample(lateDuringStartup, { watts: 3, todayWh: 18, monthWh: 700 });
  assert.equal(runtime.store.counter(lateDuringStartup.id).accountOffsetWh, 700,
    'a device discovered after the first successful scan is late even while an offline startup member is pending');

  await plug.getEnergy();
  assert.equal(runtime.store.accountInitialized, false,
    'one successful direct endpoint must not close a cohort with pending relay data');
  await relay.getEnergy();
  assert.equal(runtime.store.accountInitialized, true,
    'the cohort closes only after both the direct endpoint and relay have a baseline; state: ' +
    JSON.stringify({
      pending: [...(runtime.initialEnergyCohort?.setupPending || [])],
      candidates: [...(runtime.initialEnergyCohort?.candidates || [])].map(([id, value]) => [id, value]),
      relayMarked: relay._energyInitialCohort,
      relayWrapped: runtime.energyWrapped.has(relay),
    }));
  assert.equal(runtime.store.counter(plug.id).totalWh, 120);
  assert.equal(runtime.store.counter(relay.id).totalWh, 200);

  const late = { id: 'late-p110', rec: { model: 'P110M' } };
  runtime.recordEnergySample(late, { watts: 4, todayWh: 25, monthWh: 900 });
  assert.equal(runtime.store.counter(late.id).totalWh, 900);
  assert.equal(runtime.store.counter(late.id).accountOffsetWh, 900);
  assert.equal(runtime.store.counters.get(plug.id).totalWh -
    runtime.store.counters.get(plug.id).accountOffsetWh +
    runtime.store.counters.get(relay.id).totalWh -
    runtime.store.counters.get(relay.id).accountOffsetWh, 320,
  'the aggregate keeps the initial cohort baseline but excludes the late endpoint baseline');
  runtime.stop();
});

test('initial cohort waits for cumulative energy when the first response contains power only', async () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map(),
  };
  let reads = 0;
  const dev = {
    id: 'initial-power-only-meter',
    _energyInitialCohort: true,
    rec: { id: 'initial-power-only-meter', model: 'P110M', family: 'kasa' },
    getEnergy: async () => {
      reads += 1;
      return reads === 1
        ? { watts: 18, todayWh: null, monthWh: null }
        : { watts: 18, todayWh: 35, monthWh: 120 };
    },
  };
  runtime.registerInitialEnergyCandidate(dev);
  runtime.attachEnergy(dev);

  try {
    await dev.getEnergy();
    assert.equal(runtime.store.accountInitialized, false,
      'power-only telemetry must not close the initial account cohort');
    assert.equal(runtime.initialEnergyCohort.candidates.get(dev.id).resolved, false,
      'the candidate remains pending until an energy counter is available');
    await dev.getEnergy();
    assert.equal(runtime.store.accountInitialized, true,
      'the next upstream poll finalizes the cohort after cumulative energy arrives');
    assert.equal(runtime.store.counter(dev.id).totalWh, 120);
  } finally {
    runtime.stop();
  }
});

test('current-only telemetry does not resolve an initial energy candidate as unsupported', async () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map(),
  };
  let reads = 0;
  const dev = {
    id: 'initial-current-only-meter',
    _energyInitialCohort: true,
    rec: { id: 'initial-current-only-meter', model: 'P110M', family: 'kasa' },
    getEnergy: async () => {
      reads++;
      return reads === 1
        ? { watts: null, voltage: null, current: 0.08, todayWh: null, monthWh: null }
        : { watts: 9, current: 0.08, todayWh: 25, monthWh: 90 };
    },
  };
  runtime.registerInitialEnergyCandidate(dev);
  runtime.attachEnergy(dev);
  try {
    await dev.getEnergy();
    assert.equal(runtime.initialEnergyCohort.candidates.get(dev.id).resolved, false,
      'current-only electrical telemetry is inconclusive');
    assert.equal(runtime.store.accountInitialized, false);
    await dev.getEnergy();
    assert.equal(runtime.store.accountInitialized, true,
      'the later cumulative sample resolves the initial cohort');
    assert.equal(runtime.store.counter(dev.id).totalWh, 90);
  } finally {
    runtime.stop();
  }
});

test('upstream poll retries energy capability after voltage/current-only telemetry', async () => {
  const runtime = makeRuntime();
  let reads = 0;
  const id = 'poll-partial-energy-telemetry';
  const dev = {
    id,
    kind: 'plug',
    model: 'P110M',
    rec: { id, model: 'P110M', family: 'kasa' },
    ready: true,
    away: false,
    refused: false,
    info: { device_id: id },
    lastInfo: Date.now(),
    lastEnergy: 0,
    getInfo: async () => ({ device_id: id }),
    getEnergy: async () => {
      reads += 1;
      return reads === 1
        ? { watts: null, todayWh: null, monthWh: null, voltage: 230, current: 0.12 }
        : { watts: 8, todayWh: 20, monthWh: 100, voltage: 230, current: 0.12 };
    },
  };

  try {
    runtime.collectEnergy = () => true;
    runtime.explain = () => {};
    runtime.schedule = () => {};
    runtime.attachEnergy(dev);

    await runtime.poll(dev);
    assert.equal(reads, 1);
    assert.equal(dev.energyCapable, undefined,
      'electrical values without accumulated energy must not disable capability probing');

    // The upstream poll interval is intentionally preserved; force the next
    // scheduled poll to be due without waiting 30 seconds in the test.
    dev.lastEnergy = 0;
    await runtime.poll(dev);
    assert.equal(reads, 2);
    assert.equal(dev.energyCapable, true,
      'a later cumulative-energy response confirms the meter through the same poller');
    assert.equal(runtime.store.counter(id).started, true);
    assert.equal(runtime.store.counter(id).totalWh, 100);
  } finally {
    runtime.stop();
  }
});


test('initial cohort does not close on a transient telemetry failure', async () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: false,
    discoveryComplete: true,
    setupPending: new Set(),
    candidates: new Map(),
  };
  const dev = {
    id: 'initial-transient-meter',
    _energyInitialCohort: true,
    rec: { id: 'initial-transient-meter', model: 'P110M', family: 'kasa' },
    getEnergy: async () => {
      const error = new Error('temporary timeout');
      error.code = 'ETIMEDOUT';
      throw error;
    },
  };
  runtime.registerInitialEnergyCandidate(dev);
  runtime.attachEnergy(dev);
  await assert.rejects(dev.getEnergy(), /temporary timeout/);
  assert.equal(runtime.store.accountInitialized, false);
  assert.equal(runtime.initialEnergyCohort.candidates.get(dev.id).resolved, false);
  runtime.stop();
});


test('initial cohort stays open after a failed first discovery and closes on a later successful scan', () => {
  const runtime = makeRuntime();
  runtime.initialEnergyCohort = {
    open: true,
    discoveryComplete: false,
    setupPending: new Set(),
    candidates: new Map(),
  };
  runtime.discoveryResult(true, false);
  assert.equal(runtime.initialEnergyCohort.open, true);
  assert.equal(runtime.store.accountInitialized, false);
  runtime.discoveryResult(false, true);
  assert.equal(runtime.initialEnergyCohort, null);
  assert.equal(runtime.store.accountInitialized, true);
  runtime.stop();
});
