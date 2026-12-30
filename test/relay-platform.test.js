'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyPlatform } = require('../platform');
const { normalizeDevicePreferences } = require('../lib/device-preferences');
const { ContactAccessory } = require('../accessories/hub-devices');

function fakeHap() {
  const Service = Object.fromEntries([
    'AccessoryInformation', 'Switch', 'WindowCovering', 'Outlet', 'Lightbulb', 'Fan', 'Fanv2', 'GarageDoorOpener', 'ContactSensor', 'Battery',
  ].map(name => [name, { name }]));
  const Characteristic = Object.fromEntries([
    'Manufacturer', 'Model', 'SerialNumber', 'FirmwareRevision', 'On',
    'CurrentPosition', 'TargetPosition', 'PositionState', 'HoldPosition', 'ObstructionDetected', 'CurrentDoorState', 'TargetDoorState', 'ContactSensorState', 'BatteryLevel', 'StatusLowBattery', 'ChargingState',
  ].map(name => [name, { name }]));
  Object.assign(Characteristic.PositionState, { DECREASING: 0, INCREASING: 1, STOPPED: 2 });
  Object.assign(Characteristic.CurrentDoorState, { OPEN: 0, CLOSED: 1, OPENING: 2, CLOSING: 3 });
  Object.assign(Characteristic.TargetDoorState, { OPEN: 0, CLOSED: 1 });
  const Categories = { SWITCH: 1, WINDOW_COVERING: 2, OUTLET: 3, LIGHTBULB: 4, FAN: 5, GARAGE_DOOR_OPENER: 6, SENSOR: 7 };
  class FakeService {
    constructor(type, name, subtype) { this.type = type; this.name = name; this.subtype = subtype; this.chars = new Map(); }
    getCharacteristic(type) {
      if (!this.chars.has(type)) {
        const c = { value: undefined, onGet(fn) { this.get = fn; return this; }, onSet(fn) { this.set = fn; return this; } };
        this.chars.set(type, c);
      }
      return this.chars.get(type);
    }
    updateCharacteristic(type, value) { this.getCharacteristic(type).value = value; return this; }
    setCharacteristic(type, value) { this.updateCharacteristic(type, value); return this; }
    removeCharacteristic(type) { this.chars.delete(type); }
    testCharacteristic(type) { return this.chars.has(type); }
  }
  class FakeHapStatusError extends Error { constructor(status) { super('HAP status ' + status); this.status = status; } }
  class FakeAccessory {
    constructor(displayName, UUID, category) {
      this.displayName = displayName; this.UUID = UUID; this.category = category;
      this.context = {}; this.services = [];
    }
    getService(type) { return this.services.find(s => s.type === type); }
    addService(type, name, subtype) { const s = new FakeService(type, name, subtype); this.services.push(s); return s; }
    removeService(service) { this.services = this.services.filter(s => s !== service); }
  }
  return { Service, Characteristic, Categories, FakeAccessory, HapStatusError: FakeHapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } };
}

function makePlatform(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-relay-platform-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events = new EventEmitter();
  const hap = fakeHap();
  const registered = [];
  const unregistered = [];
  const api = {
    user: { storagePath: () => directory },
    on: events.on.bind(events),
    hap: { ...hap, uuid: { generate: value => 'uuid:' + value } },
    platformAccessory: hap.FakeAccessory,
    registerPlatformAccessories: async (_plugin, _platform, accessories) => registered.push(...accessories),
    unregisterPlatformAccessories: async (_plugin, _platform, accessories) => unregistered.push(...accessories),
  };
  const log = { error(){}, warn(){}, info(){}, debug(){} };
  const platform = new TapoEnergyPlatform(log, { email: 'test@example.invalid', password: 'test' }, api);
  platform.matterEnabled = () => false;
  t.after(() => platform.stop());
  return { platform, api, registered, unregistered, hap };
}

function s112Parent() {
  const children = [
    { device_id: 's112-relay-a', nickname: 'Pump', category: 'plug.relaymodel.sub-plug', device_on: false, position: 1, fw_ver: '1.4.1' },
    { device_id: 's112-relay-b', nickname: 'Heater', category: 'plug.relaymodel.sub-plug', device_on: true, position: 2, fw_ver: '1.4.1' },
  ];
  const calls = [];
  const parent = {
    id: 's112-parent', name: 'S112', model: 'S112', mac: 'AA:BB:CC:DD:EE:FF',
    ip: '192.0.2.10', rec: { id: 's112-parent', model: 'S112', mac: 'AA:BB:CC:DD:EE:FF' },
    info: { device_id: 's112-parent', fw_ver: '1.4.1', device_mode: 'switch' },
    getChildren: async () => Object.assign(children.map(c => ({ ...c })), { complete: true }),
    childCall: async (id, requests, options) => {
      calls.push({ id, requests, options });
      return requests.map(request => {
        if (request.method === 'set_device_info') return { method: request.method, error_code: 0, result: {} };
        if (request.method === 'get_energy_usage') return { method: request.method, error_code: 0, result: { current_power: 12000, today_energy_mwh: id.endsWith('a') ? 1000 : 2000, month_energy_mwh: 5000 } };
        if (request.method === 'get_current_power') return { method: request.method, error_code: 0, result: { current_power: 12000 } };
        if (request.method === 'get_emeter_data') return { method: request.method, error_code: 0, result: { power_mw: 12000 } };
        return { method: request.method, error_code: -1001 };
      });
    },
  };
  return { parent, children, calls };
}

test('S112 publishes two independent HomeKit switches and records per-relay energy', async t => {
  const { platform, registered, hap } = makePlatform(t);
  const { parent, calls } = s112Parent();

  assert.equal(await platform.setupHomeAccessory(parent, parent.info), undefined);
  assert.equal(parent.homeReady, true);
  assert.deepEqual([...parent.relayBox.keys()], ['s112-relay-a', 's112-relay-b']);
  assert.ok(platform.homeHandlers.has('s112-relay-a'));
  assert.ok(platform.homeHandlers.has('s112-relay-b'));
  assert.equal(registered.length, 2);
  assert.equal(registered[0].context.parentId, 's112-parent');

  const handler = platform.homeHandlers.get('s112-relay-a');
  await handler.svc.getCharacteristic(hap.Characteristic.On).set(true);
  assert.ok(calls.some(c => c.id === 's112-relay-a' && c.requests[0].method === 'set_device_info'));
  assert.equal(handler.state.on, true);

  await platform.pollRelayTelemetry();
  assert.equal(platform.store.counters.has('s112-relay-a'), true);
  assert.equal(platform.store.counters.has('s112-relay-b'), true);
  assert.equal(platform.store.counters.get('s112-relay-a').started, true);
  assert.equal(platform.store.counters.get('s112-relay-b').started, true);
  assert.equal(platform.relayDevices.get('s112-relay-a').reading.watts, 12);
  assert.equal(platform.relayDevices.get('s112-relay-b').reading.watts, 12);
  platform.writeDashboardSnapshot();
  const snapshot = JSON.parse(fs.readFileSync(path.join(platform.directory, 'dashboard.json'), 'utf8'));
  assert.deepEqual(snapshot.devices.filter(d => d.id.startsWith('s112-relay-')).map(d => d.id).sort(), ['s112-relay-a', 's112-relay-b']);
  assert.deepEqual(snapshot.relayChildren.map(d => d.id).sort(), ['s112-relay-a', 's112-relay-b']);
});

test('a complete empty relay inventory removes stale child accessories', async t => {
  const { platform, unregistered } = makePlatform(t);
  const { parent } = s112Parent();
  parent.transport = {};
  await platform.setupRelayBox(parent, parent.info);
  assert.deepEqual([...parent.relayBox.keys()], ['s112-relay-a', 's112-relay-b']);
  assert.equal(platform.homeHandlers.has('s112-relay-a'), true);
  assert.equal(platform.homeHandlers.has('s112-relay-b'), true);

  parent.getChildren = async () => Object.assign([], { complete: true });
  assert.equal(await platform.pollRelayChildren(parent), true);

  assert.equal(parent.relayBox.size, 0);
  assert.equal(platform.homeHandlers.has('s112-relay-a'), false);
  assert.equal(platform.homeHandlers.has('s112-relay-b'), false);
  assert.equal(platform.relayDevices.has('s112-relay-a'), false);
  assert.equal(platform.relayDevices.has('s112-relay-b'), false);
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-a'));
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-b'));
});

test('Home state polling also retires children after a complete empty inventory', async t => {
  const { platform, unregistered } = makePlatform(t);
  const { parent } = s112Parent();
  parent.transport = {};
  await platform.setupRelayBox(parent, parent.info);
  platform.homeDevices.set(parent.id, parent);
  assert.equal(parent.relayBox.size, 2);

  parent.getChildren = async () => Object.assign([], { complete: true });
  await platform.pollHomeStates();

  assert.equal(parent.relayBox.size, 0);
  assert.equal(platform.homeHandlers.has('s112-relay-a'), false);
  assert.equal(platform.homeHandlers.has('s112-relay-b'), false);
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-a'));
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-b'));
});

test('relay parent loop publishes child state before sampling each relay energy channel', async t => {
  const { platform } = makePlatform(t);
  const { parent } = s112Parent();
  parent.transport = {};
  await platform.setupHomeAccessory(parent, parent.info);
  const order = [];
  const child = platform.homeHandlers.get('s112-relay-a');
  const update = child.update.bind(child);
  child.update = info => { order.push('state'); return update(info); };
  const relay = platform.relayDevices.get('s112-relay-a');
  const getEnergy = relay.getEnergy.bind(relay);
  relay.getEnergy = async () => { order.push('energy'); return getEnergy(); };
  platform.writeDashboardSnapshot = () => order.push('dashboard');
  platform.requestMatterSync = async () => order.push('matter');

  await platform.pollScheduledDevice(parent);

  assert.ok(order.indexOf('state') >= 0);
  assert.ok(order.indexOf('energy') > order.indexOf('state'),
    "the relay's latest On/Off state must be applied before its energy endpoint is queried");
  assert.ok(order.includes('dashboard'));
  assert.ok(order.includes('matter'));
  assert.equal(relay.reading.watts, 12);
});

test('relay energy polling groups channels by parent so neither channel starves', async t => {
  const { platform } = makePlatform(t);
  const parent = { id: 'one-parent' };
  const counts = new Map();
  for (const id of ['relay-one', 'relay-two']) {
    platform.relayDevices.set(id, {
      id, kind: 'switch', parent, energyCapable: true, powerCapable: true,
      getEnergy: async () => {
        counts.set(id, (counts.get(id) || 0) + 1);
        return { watts: 5, todayWh: 1, monthWh: 2 };
      },
    });
  }
  await platform.pollRelayTelemetry();
  assert.equal(counts.get('relay-one'), 1);
  assert.equal(counts.get('relay-two'), 1);
});

test('S112 relays can publish independent Matter power and cumulative energy endpoints', async t => {
  const { platform, api, registered } = makePlatform(t);
  const { parent } = s112Parent();
  platform.config.matterEnergyMode = 'individual';
  platform.config.publishEnergy = true;
  platform.devicePreferences = normalizeDevicePreferences([{ id: 's112-relay-a', keepHomeKit: true }]);
  api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, accessories) => registered.push(...accessories),
    updateAccessoryState: async () => {},
    unregisterPlatformAccessories: async () => {},
  };
  platform.matterEnabled = () => true;
  await platform.setupRelayBox(parent, parent.info);
  await platform.pollRelayTelemetry();
  const wanted = new Set();
  await platform.syncMatterDeviceAccessories(wanted);
  const outlets = registered.filter(a => a.deviceType === 'OnOffOutlet');
  assert.equal(outlets.length, 2);
  assert.notEqual(outlets[0].UUID, outlets[1].UUID);
  assert.ok(outlets.every(a => a.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy > 0));
  assert.ok(outlets.every(a => a.context.parentId === 's112-parent'));
  assert.equal(platform.homeHandlers.has('s112-relay-a'), true, 'explicit keepHomeKit retains the HomeKit switch beside Matter');
  assert.equal(platform.homeHandlers.has('s112-relay-b'), false, 'default behaviour removes the duplicate HomeKit switch');
});

test('S112 switches change to one calibrated WindowCovering only after the new mode is seen twice', async t => {
  const { platform, registered, unregistered, hap } = makePlatform(t);
  const { parent, children, calls } = s112Parent();
  await platform.setupRelayBox(parent, parent.info);
  assert.deepEqual([...parent.relayBox.keys()], ['s112-relay-a', 's112-relay-b']);

  const motor = {
    device_id: 's112-motor', nickname: 'Curtain', category: 'plug.relaymodel.sub-motor',
    position: 3, current_pos: 0, target_pos: 0, motor_status: 'pause', full_action_time: 20000,
  };
  const motorChildren = [...children.map(c => ({ ...c })), motor];
  parent.info.device_mode = 'motor';
  await platform.setupRelayBox(parent, parent.info, Object.assign(motorChildren, { complete: true }));
  assert.deepEqual([...parent.relayBox.keys()], ['s112-relay-a', 's112-relay-b'], 'one unexpected inventory must not remove switches');
  await platform.setupRelayBox(parent, parent.info, Object.assign(motorChildren, { complete: true }));

  assert.deepEqual([...parent.relayBox.keys()], ['s112-motor']);
  assert.equal(platform.homeHandlers.has('s112-relay-a'), false);
  assert.equal(platform.homeHandlers.has('s112-relay-b'), false);
  const blind = platform.homeHandlers.get('s112-motor');
  assert.ok(blind);
  await blind.svc.getCharacteristic(hap.Characteristic.TargetPosition).set(70);
  assert.ok(calls.some(c => c.id === 's112-motor' && c.requests[0].params.motor_target_pos === 70));
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-a'));
  assert.ok(unregistered.some(a => a.UUID === 'uuid:s112-relay-b'));
  assert.ok(registered.some(a => a.UUID === 'uuid:s112-motor'));
});


test('S112 roller mode supports uncalibrated end stops, hold-to-stop and calibrated positions', async t => {
  const { platform, hap } = makePlatform(t);
  const { parent, calls } = s112Parent();
  parent.info.device_mode = 'motor';
  const motor = {
    device_id: 's112-blind', nickname: 'Blind', category: 'plug.relaymodel.sub-motor',
    position: 1, current_pos: 0, target_pos: 0, motor_status: 'pause',
    full_action_time: 0, max_action_time: 30, motor_stuck: 0,
  };
  await platform.setupRelayBox(parent, parent.info, Object.assign([motor], { complete: true }));
  const blind = platform.homeHandlers.get(motor.device_id);
  assert.ok(blind);

  const target = blind.svc.getCharacteristic(hap.Characteristic.TargetPosition);
  await target.set(70);
  assert.ok(calls.some(c => c.id === motor.device_id && c.requests[0].params.motor_status === 'open'),
    'without calibration, an intermediate target must map to a full end stop');
  assert.equal(blind.state.target, 100);

  await blind.svc.getCharacteristic(hap.Characteristic.HoldPosition).set(true);
  assert.ok(calls.some(c => c.id === motor.device_id && c.requests[0].params.motor_status === 'pause'),
    'HoldPosition must send the Tapo pause command');
  assert.equal(blind.state.position, 50, 'an uncalibrated stop between ends is represented as an unknown midpoint');
  assert.equal(blind.positionState(), hap.Characteristic.PositionState.STOPPED);

  blind.update({ ...motor, full_action_time: 20000, motor_status: 'open', current_pos: 20, target_pos: 70, motor_stuck: 1 });
  assert.equal(blind.state.position, 20);
  assert.equal(blind.state.target, 70);
  assert.equal(blind.positionState(), hap.Characteristic.PositionState.INCREASING);
  assert.equal(blind.state.stuck, true);

  blind.update({ ...motor, full_action_time: 20000, motor_status: 'pause', current_pos: 70, target_pos: 70, motor_stuck: 0 });
  assert.equal(blind.state.position, 70);
  assert.equal(blind.state.target, 70);
  assert.equal(blind.positionState(), hap.Characteristic.PositionState.STOPPED);
  assert.equal(blind.state.stuck, false);
});

test('S110E garage mode requires a live T110 sensor and never double-presses the opener', async t => {
  const { platform, registered, hap } = makePlatform(t);
  platform.devicePreferences = normalizeDevicePreferences([{ id: 's110e', garageSensorId: 't110-contact' }]);
  const sensor = { reachable: true, state: { contact: 0 } };
  platform.homeHandlers.set('t110-contact', sensor);
  let presses = 0;
  const device = {
    id: 's110e', name: 'Garage opener', model: 'S110E', mac: 'AA:BB:CC:DD:EE:FF',
    kind: 'switch', rec: { id: 's110e', model: 'S110E', mac: 'AA:BB:CC:DD:EE:FF' },
    getChildren: async () => Object.assign([], { complete: true }),
    setInfo: async params => { presses++; assert.deepEqual(params, { device_on: true }); return {}; },
  };
  const info = { device_id: 's110e', device_on: false, is_pulse_mode: 1, fw_ver: '1.0.0' };
  await platform.setupHomeAccessory(device, info);
  const garage = platform.garages.get('t110-contact');
  assert.ok(garage);
  assert.equal(registered.some(a => a.UUID === 'uuid:s110e:garage'), true);
  assert.equal(registered.some(a => a.UUID === 'uuid:s110e'), false);

  const target = hap.Characteristic.TargetDoorState;
  await garage.svc.getCharacteristic(target).set(target.OPEN);
  assert.equal(presses, 1);
  assert.equal(garage.now(), hap.Characteristic.CurrentDoorState.OPENING);

  sensor.state.contact = 1;
  garage.sensorChanged();
  assert.equal(garage.now(), hap.Characteristic.CurrentDoorState.OPEN);
  await garage.move(target.OPEN);
  assert.equal(presses, 1, 'already-open doors must not receive another pulse');

  sensor.reachable = false;
  await assert.rejects(garage.move(target.CLOSED));
  assert.equal(presses, 1, 'an unavailable contact sensor must block movement');
  sensor.reachable = true;
  await garage.move(target.CLOSED);
  assert.equal(presses, 2);
  sensor.state.contact = 0;
  garage.sensorChanged();
  assert.equal(garage.now(), hap.Characteristic.CurrentDoorState.CLOSED);
  garage.stop();
});

test('H100 contact sensor clears stale state when a complete child record omits its reading', async t => {
  const { platform, api, hap } = makePlatform(t);
  let garageUpdates = 0;
  const accessory = new api.platformAccessory('Door contact', 'uuid:t110-contact', hap.Categories.SENSOR);
  const handler = new ContactAccessory(platform, accessory, { id: 'h100' }, {
    device_id: 't110-contact', open: true, battery_level: 80,
  });
  platform.garages.set('t110-contact', { sensorChanged: () => { garageUpdates++; } });
  handler.updateChild({ device_id: 't110-contact', open: true, battery_level: 80 });
  const characteristic = handler.svc.getCharacteristic(hap.Characteristic.ContactSensorState);
  assert.equal(characteristic.get(), 1);

  handler.updateChild({ device_id: 't110-contact', status: 'online' });
  assert.throws(() => characteristic.get(), error => error.status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(handler.state.batteryPercent, undefined);
  assert.equal(garageUpdates, 2, 'the linked garage door must also become unknown');

  handler.onEvent({ type: 'state', state: { open: false } });
  assert.equal(characteristic.get(), 0);
  assert.equal(garageUpdates, 3);
});


test('an unplugged metered relay clears stale live watts but preserves its cumulative counter', async t => {
  const { platform, api, registered } = makePlatform(t);
  const parent = { id: 'relay-parent' };
  let online = true;
  const relay = {
    id: 'relay-offline', name: 'Metered relay', kind: 'switch', parent,
    energyCapable: true, powerCapable: true,
    getEnergy: async () => {
      if (!online) throw new Error('device unavailable');
      return { watts: 18.5, todayWh: 120, monthWh: 900 };
    },
  };
  platform.relayDevices.set(relay.id, relay);
  const updates = [];
  api.matter = {
    deviceTypes: { OnOffOutlet: 'OnOffOutlet' },
    registerPlatformAccessories: async (_plugin, _platform, accessories) => registered.push(...accessories),
    updateAccessoryState: async (uuid, cluster, value) => updates.push({ uuid, cluster, value }),
    unregisterPlatformAccessories: async () => {},
  };
  platform.matterEnabled = () => true;
  platform.config.matterEnergyMode = 'account';
  platform.config.publishEnergy = true;

  await platform.pollRelayTelemetry();
  const counter = platform.store.counters.get(relay.id);
  assert.ok(counter?.started);
  assert.equal(relay.reading.watts, 18.5);
  await platform.syncMatterDeviceAccessories(new Set());
  assert.equal(registered.length, 1);
  assert.equal(registered[0].clusters.electricalPowerMeasurement.activePower, 18500);

  online = false;
  platform.relayTelemetryAt.delete(relay.id);
  await platform.pollRelayTelemetry();
  assert.equal(relay.reading, null);
  assert.equal(platform.store.counters.get(relay.id), counter, 'the cumulative counter object is retained');
  assert.equal(counter.started, true);
  await platform.syncMatterDeviceAccessories(new Set());
  assert.ok(updates.some(update =>
    update.uuid === registered[0].UUID &&
    update.cluster === 'electricalPowerMeasurement' &&
    update.value.activePower === null
  ), 'Matter live power is cleared instead of retaining the last watts');
});


test('S112 child with a missing state is No Response until a fresh state arrives', async t => {
  const { platform, hap } = makePlatform(t);
  const { parent, children } = s112Parent();
  await platform.setupRelayBox(parent, parent.info);
  const relayId = 's112-relay-a';
  const handler = platform.homeHandlers.get(relayId);
  const on = handler.svc.getCharacteristic(hap.Characteristic.On);
  assert.equal(on.get(), false);

  const missing = children.map(child => ({ ...child }));
  delete missing[0].device_on;
  await platform.setupRelayBox(parent, parent.info, Object.assign(missing, { complete: true }));
  assert.equal(handler.reachable, false);
  assert.throws(() => on.get(), error => error.status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

  await platform.setupRelayBox(parent, parent.info, Object.assign(children.map(child => ({ ...child })), { complete: true }));
  assert.equal(handler.reachable, true);
  assert.equal(on.get(), false);
});



test('repeated H100 child refreshes update existing sensor handlers without relay references', async t => {
  const { platform, api, hap } = makePlatform(t);
  const hub = {
    id: 'h100-existing-child', name: 'H100', model: 'H100', childHandlers: [],
    triggerLogs: async () => [],
  };
  const child = {
    device_id: 't110-existing', model: 'T110', category: 'sensor.contact', status: 'online',
    open: true, battery_percentage: 85,
  };
  const accessory = new api.platformAccessory('Door contact', 'uuid:t110-existing', hap.Categories.SENSOR);
  const handler = new ContactAccessory(platform, accessory, hub, child);
  platform.homeHandlers.set(child.device_id, handler);

  await platform.setupHub(hub, [child]);
  const characteristic = handler.svc.getCharacteristic(hap.Characteristic.ContactSensorState);
  assert.equal(characteristic.get(), 1, 'existing H100 sensor remains readable after refresh');

  const missing = { ...child };
  delete missing.open;
  await platform.setupHub(hub, [missing]);
  assert.throws(() => characteristic.get(),
    error => error.status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    'missing sensor readings must become No Response, not retain an old value');

  await platform.setupHub(hub, [{ ...child, open: false }]);
  assert.equal(characteristic.get(), 0, 'a fresh reading restores the existing sensor');

  await platform.setupHub(hub, [{ ...child, status: 'offline' }]);
  assert.throws(() => characteristic.get(),
    error => error.status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    'an explicitly offline H100 child must report No Response');
});

test('missing or offline S112 state never overwrites the last Matter OnOff value', async t => {
  const { platform, api } = makePlatform(t);
  const { parent, children } = s112Parent();
  await platform.setupRelayBox(parent, parent.info);
  const relay = parent.relayBox.get('s112-relay-a');
  const uuid = platform.matterOutletUuid(relay);
  const updates = [];
  api.matter = { updateAccessoryState: async (...args) => updates.push(args) };
  platform.matterRegistered.add(uuid);
  platform.deviceMatterValues.set(uuid, { on: true });
  platform.homeDevices.set(parent.id, parent);

  const missing = children.map(child => ({ ...child }));
  delete missing[0].device_on;
  parent.getChildren = async () => Object.assign(missing, { complete: true });
  await platform.pollHomeStates();
  assert.equal(platform.homeHandlers.get(relay.id).reachable, false);
  assert.equal(updates.length, 0, 'missing state must not be published as off');

  const offline = children.map(child => ({ ...child, status: 'offline' }));
  parent.getChildren = async () => Object.assign(offline, { complete: true });
  await platform.pollHomeStates();
  assert.equal(updates.length, 0, 'offline child state must not overwrite Matter state');
});


test('S112 relay accessories become unreachable when the parent hub cannot be queried', async t => {
  const { platform } = makePlatform(t);
  const { parent } = s112Parent();
  await platform.setupRelayBox(parent, parent.info);
  platform.homeDevices.set(parent.id, parent);
  for (const id of parent.relayBox.keys()) {
    assert.equal(platform.homeHandlers.get(id).reachable, true);
  }

  parent.getChildren = async () => { throw new Error('parent device unavailable'); };
  await platform.pollHomeStates();

  assert.equal(parent.lastChildrenError, 'parent device unavailable');
  for (const id of parent.relayBox.keys()) {
    assert.equal(platform.homeHandlers.get(id).reachable, false,
      'a failed parent refresh must not leave the last relay state looking live');
  }
});


test('H100 child accessories become unreachable when hub polling fails and recover on the next successful read', async t => {
  const { platform, api, hap } = makePlatform(t);
  const hub = {
    id: 'h100-parent', name: 'H100', model: 'H100',
    getInfo: async () => ({ nickname: 'H100' }),
    getChildren: async () => Object.assign([{
      device_id: 't110-child', model: 'T110', category: 'sensor.contact',
      status: 'online', open: true, battery_percentage: 90,
    }], { complete: true }),
  };
  platform.hubs.set(hub.id, hub);
  await platform.readHubChildren(hub);
  const handler = platform.homeHandlers.get('t110-child');
  assert.ok(handler);
  assert.equal(handler.reachable, true);
  // Isolate the per-device inventory loop from the independent trigger-log watcher.
  platform.hubWatchers.get(hub.id)?.stop();

  hub.getInfo = async () => { throw new Error('hub unavailable'); };
  await platform.deviceScheduler.run(hub);
  assert.equal(hub.lastChildrenError, 'hub unavailable');
  assert.equal(handler.reachable, true, 'one transient H100 failure must not mark child accessories away');
  await platform.deviceScheduler.run(hub);
  assert.equal(handler.reachable, false, 'two consecutive failed H100 polls invalidate child reachability');

  hub.getInfo = async () => ({ nickname: 'H100' });
  await platform.deviceScheduler.run(hub);
  assert.equal(hub.lastChildrenError, null);
  assert.equal(handler.reachable, true, 'the next complete successful read restores child reachability');
  assert.equal(handler.svc.getCharacteristic(hap.Characteristic.ContactSensorState).get(), 1);
  platform.deviceScheduler.stop();
});



test('H100 child removal keeps its HomeKit identity and re-pairing resumes event watching', async t => {
  const { platform, registered, unregistered } = makePlatform(t);
  const child = {
    device_id: 't110-repaired', model: 'T110', category: 'sensor.contact',
    status: 'online', open: true, battery_percentage: 90,
  };
  let inventory = [child];
  const hub = {
    id: 'h100-repair', name: 'H100', model: 'H100',
    getInfo: async () => ({ nickname: 'H100' }),
    getChildren: async () => Object.assign(inventory.map(item => ({ ...item })), { complete: true }),
    triggerLogs: async () => [],
  };
  platform.hubs.set(hub.id, hub);
  await platform.readHubChildren(hub);
  const handler = platform.homeHandlers.get(child.device_id);
  assert.ok(handler);
  const accessory = registered.find(item => item.context.deviceId === child.device_id);
  assert.ok(accessory);
  platform.hubWatchers.get(hub.id)?.stop();

  inventory = [];
  await platform.readHubChildren(hub);
  assert.equal(platform.homeHandlers.get(child.device_id), handler,
    'a complete inventory without the child must retain the accessory handler');
  assert.equal(handler.reachable, false);
  assert.ok(!platform.hubWatchers.get(hub.id)?.children.has(child.device_id),
    'the removed child must not remain in an active trigger-log watcher');
  assert.equal(unregistered.some(item => item.context.deviceId === child.device_id), false,
    'removing a child from the hub must not unregister its HomeKit identity');

  inventory = [child];
  await platform.readHubChildren(hub);
  assert.equal(platform.homeHandlers.get(child.device_id), handler,
    're-pairing the same child id must reuse its original handler');
  assert.equal(handler.reachable, true);
  assert.equal(platform.hubWatchers.get(hub.id)?.children.has(child.device_id), true,
    're-pairing must resume trigger-log polling');
});

test('S112 relay switch reports No Response when a full child reading omits device_on', async t => {
  const { platform, hap } = makePlatform(t);
  const { parent } = s112Parent();
  await platform.setupHomeAccessory(parent, parent.info);
  const handler = platform.homeHandlers.get('s112-relay-a');
  const on = handler.svc.getCharacteristic(hap.Characteristic.On);
  assert.equal(on.get(), false);
  handler.update({ device_id: 's112-relay-a', nickname: 'missing state' });
  assert.throws(() => on.get(), error => error.status === -70402);
});


test('S112 relay failed command preserves its last confirmed HomeKit state', async t => {
  const { platform, hap } = makePlatform(t);
  const { parent } = s112Parent();
  await platform.setupHomeAccessory(parent, parent.info);
  const handler = platform.homeHandlers.get('s112-relay-a');
  assert.equal(handler.state.on, false);
  parent.childCall = async (_id, requests) => {
    if (requests[0].method === 'set_device_info') throw new Error('relay offline');
    return [];
  };
  await assert.rejects(handler.svc.getCharacteristic(hap.Characteristic.On).set(true), error => error.status === -70402);
  assert.equal(handler.state.on, false);
});

test('S112 blind becomes unreachable when the hub reports an unknown motor status', async t => {
  const { platform, hap } = makePlatform(t);
  const { parent } = s112Parent();
  parent.info.device_mode = 'motor';
  const motor = {
    device_id: 's112-motor', nickname: 'Curtain', category: 'plug.relaymodel.sub-motor',
    position: 1, current_pos: 12, target_pos: 12, motor_status: 'pause',
    full_action_time: 20000, motor_stuck: 0,
  };
  parent.getChildren = async () => Object.assign([{ ...motor }], { complete: true });
  await platform.setupRelayBox(parent, parent.info);
  const blind = platform.homeHandlers.get(motor.device_id);
  assert.ok(blind);
  assert.equal(blind.reachable, true);

  parent.getChildren = async () => Object.assign([{ ...motor, motor_status: 'unknown' }], { complete: true });
  platform.homeDevices.set(parent.id, parent);
  await platform.pollHomeStates();
  assert.equal(blind.reachable, false);
  assert.throws(() => blind.svc.getCharacteristic(hap.Characteristic.CurrentPosition).get(),
    error => error.status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
});
