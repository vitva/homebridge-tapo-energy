'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ContactAccessory, LeakAccessory, ClimateAccessory, PresenceAccessory } = require('../accessories/hub-devices');
const { MotionAccessory } = require('../accessories/sensors');
const { normaliseEntry } = require('../lib/hubwatch');

function makeHarness(Type, child, device = {}) {
  const services = new Map();
  const accessory = {
    displayName: 'H100 child',
    getService(type) { return services.get(type); },
    getServiceById(type, subtype) { return services.get(subtype ? `${type}:${subtype}` : type); },
    addService(type, name, subtype) {
      const chars = new Map();
      const svc = {
        chars,
        getCharacteristic(key) {
          if (!chars.has(key)) chars.set(key, {
            value: undefined, getter: null,
            onGet(fn) { this.getter = fn; return this; },
            updateValue(value) { this.value = value; return this; },
            setProps() { return this; },
          });
          return chars.get(key);
        },
        updateCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); },
        setCharacteristic(key, value) { this.updateCharacteristic(key, value); },
      };
      services.set(subtype ? `${type}:${subtype}` : type, svc);
      return svc;
    },
  };
  const names = ['Battery','ContactSensor','LeakSensor','TemperatureSensor','HumiditySensor','OccupancySensor','LightSensor','MotionSensor','AccessoryInformation'];
  const Service = Object.fromEntries(names.map(name => [name, name]));
  const keys = ['StatusLowBattery','BatteryLevel','ContactSensorState','LeakDetected','CurrentTemperature','CurrentRelativeHumidity','OccupancyDetected','CurrentAmbientLightLevel','MotionDetected','Manufacturer','Model','SerialNumber','FirmwareRevision'];
  const Characteristic = Object.fromEntries(keys.map(name => [name, name]));
  const platform = { config: {}, api: { hap: {
    Service, Characteristic,
    HapStatusError: class HapStatusError extends Error { constructor(status) { super(status); this.status = status; } },
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: 'SERVICE_COMMUNICATION_FAILURE' },
  } }, log: { warn() {}, info() {}, debug() {} } };
  const handler = new Type(platform, accessory, device, { device_id: 'child-1', ...child });
  return { handler, services, Characteristic };
}

test('H100 child sensors return No Response when the hub omits readings', () => {
  const cases = [
    [ContactAccessory, {}, 'ContactSensor', 'ContactSensorState'],
    [LeakAccessory, {}, 'LeakSensor', 'LeakDetected'],
    [ClimateAccessory, {}, 'TemperatureSensor:temperature', 'CurrentTemperature'],
    [ClimateAccessory, {}, 'HumiditySensor:humidity', 'CurrentRelativeHumidity'],
    [PresenceAccessory, {}, 'OccupancySensor', 'OccupancyDetected'],
  ];
  for (const [Type, child, serviceKey, characteristicKey] of cases) {
    const { services, Characteristic } = makeHarness(Type, child);
    const getter = services.get(serviceKey).getCharacteristic(Characteristic[characteristicKey]).getter;
    assert.equal(typeof getter, 'function');
    assert.throws(getter, error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  }
});

test('H100 child sensors invalidate cached readings when a later response omits them', () => {
  const cases = [
    [ContactAccessory, { open: false }, 'ContactSensor', 'ContactSensorState'],
    [LeakAccessory, { in_alarm: false }, 'LeakSensor', 'LeakDetected'],
    [ClimateAccessory, { current_temp: 21.5 }, 'TemperatureSensor:temperature', 'CurrentTemperature'],
    [ClimateAccessory, { current_humidity: 45 }, 'HumiditySensor:humidity', 'CurrentRelativeHumidity'],
    [PresenceAccessory, { human_presence: false }, 'OccupancySensor', 'OccupancyDetected'],
  ];
  for (const [Type, initial, serviceKey, characteristicKey] of cases) {
    const { handler, services, Characteristic } = makeHarness(Type, initial);
    const getter = services.get(serviceKey).getCharacteristic(Characteristic[characteristicKey]).getter;
    assert.doesNotThrow(() => getter());
    handler.updateChild({ device_id: 'child-1' });
    assert.throws(getter, error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  }
});

test('H100 battery characteristics stay unavailable when battery fields are missing', () => {
  const { handler, Characteristic } = makeHarness(ContactAccessory, {});
  const low = handler.batterySvc.getCharacteristic(Characteristic.StatusLowBattery);
  const level = handler.batterySvc.getCharacteristic(Characteristic.BatteryLevel);
  assert.throws(() => low.getter(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  assert.throws(() => level.getter(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');

  handler.updateChild({ device_id: 'child-1', open: false, at_low_battery: false });
  assert.equal(low.getter(), 0);
  assert.equal(level.getter(), 100, 'when only low-battery status exists, HomeKit level remains the documented estimate');

  handler.updateChild({ device_id: 'child-1', open: true });
  assert.throws(() => low.getter(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  assert.throws(() => level.getter(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');

  handler.updateChild({ device_id: 'child-1', open: false, at_low_battery: false, is_low: true, battery_percentage: 23 });
  assert.equal(low.getter(), 1, 'wall switches use is_low instead of at_low_battery');
  assert.equal(level.getter(), 23);
  handler.updateChild({ device_id: 'child-1', open: false, at_low_battery: false, battery_percentage: 140 });
  assert.equal(level.getter(), 100, 'out-of-range percentages are ignored in favour of the low-battery estimate');
});

test('motion child list drives sensors on hubs without event logs only', () => {
  const { handler, services, Characteristic } = makeHarness(MotionAccessory, {});
  const motion = services.get('MotionSensor').getCharacteristic(Characteristic.MotionDetected);
  assert.equal(motion.getter(), false);
  handler.updateChild({ device_id: 'child-1', detected: true, at_low_battery: false });
  assert.equal(motion.getter(), true);
  handler.updateChild({ device_id: 'child-1', detected: false, at_low_battery: false });
  assert.equal(motion.getter(), false);
  handler.stop?.();

  const loggedDevice = { hasLogs: true };
  const logged = makeHarness(MotionAccessory, {}, loggedDevice);
  logged.handler.setMotion(true);
  logged.handler.updateChild({ device_id: 'child-1', detected: false, at_low_battery: false });
  assert.equal(logged.services.get('MotionSensor').getCharacteristic(logged.Characteristic.MotionDetected).getter(), true,
    'a stale child-list value must not erase a newer event-log trigger');
  logged.handler.stop?.();
});


test('motion sensor reports No Response when its hub is unreachable', () => {
  const { handler, services, Characteristic } = makeHarness(MotionAccessory, {});
  const motion = services.get('MotionSensor').getCharacteristic(Characteristic.MotionDetected);
  handler.setReachable(false);
  assert.throws(() => motion.getter(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  handler.setReachable(true);
  assert.equal(motion.getter(), false);
  handler.stop?.();
});

test('H100 child event state wins over a lagging inventory snapshot for four seconds', () => {
  const originalNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const { handler, services, Characteristic } = makeHarness(ContactAccessory, { open: false });
    const contact = services.get('ContactSensor').getCharacteristic(Characteristic.ContactSensorState);
    handler.onEvent(normaliseEntry({ event: 'open' }));
    assert.equal(contact.getter(), 1, 'event is applied immediately');

    handler.updateChild({ device_id: 'child-1', open: false });
    assert.equal(contact.getter(), 1, 'older inventory snapshot cannot undo the event');

    now += 4001;
    handler.updateChild({ device_id: 'child-1', open: false });
    assert.equal(contact.getter(), 0, 'a later inventory snapshot becomes authoritative after the lag window');
  } finally {
    Date.now = originalNow;
  }
});

test('H100 contact event queue preserves open and close transitions received between inventory polls', () => {
  const originalNow = Date.now;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let now = 200000;
  let scheduled = [];
  Date.now = () => now;
  global.setTimeout = (fn, delay) => {
    const timer = { fn, delay, unref() {} };
    scheduled.push(timer);
    return timer;
  };
  global.clearTimeout = timer => {
    if (timer) scheduled = scheduled.filter(item => item !== timer);
  };
  try {
    const { handler, services, Characteristic } = makeHarness(ContactAccessory, { open: false });
    const contact = services.get('ContactSensor').getCharacteristic(Characteristic.ContactSensorState);
    handler.onEvent(normaliseEntry({ event: 'open' }));
    handler.onEvent(normaliseEntry({ event: 'close' }));
    assert.equal(contact.getter(), 1, 'first transition is published immediately');
    assert.equal(handler.changes.length, 2, 'both transitions remain queued');
    const first = scheduled[0];
    assert.equal(first.delay, 1000);
    now += 1000;
    first.fn();
    assert.equal(contact.getter(), 0, 'the second transition is published after the first display window');
    assert.equal(handler.changes.length, 1);
    const second = scheduled[0];
    now += 1000;
    second.fn();
    assert.equal(handler.changes.length, 0);
    assert.equal(handler.logState, null);
  } finally {
    Date.now = originalNow;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('H100 sensor stop clears queued transition timers and pending events', () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let scheduled = [];
  global.setTimeout = (fn, delay) => {
    const timer = { fn, delay, unref() {} };
    scheduled.push(timer);
    return timer;
  };
  global.clearTimeout = timer => {
    if (timer) scheduled = scheduled.filter(item => item !== timer);
  };
  try {
    const { handler } = makeHarness(ContactAccessory, { open: false });
    handler.onEvent(normaliseEntry({ event: 'open' }));
    handler.onEvent(normaliseEntry({ event: 'close' }));
    assert.equal(scheduled.length, 1);
    assert.equal(handler.changes.length, 2);
    handler.stop();
    assert.equal(scheduled.length, 0);
    assert.equal(handler.changes.length, 0);
    assert.equal(handler.logState, null);
    assert.equal(handler.logUntil, 0);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});
