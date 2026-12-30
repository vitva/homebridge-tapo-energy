'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyRuntime } = require('../platform.energy-base');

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
