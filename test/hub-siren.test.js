'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HomeDevice } = require('../lib/home-device');
const { HubAlarmAccessory, HubAlarmSwitchAccessory } = require('../accessories/hub-devices');

function characteristic() {
  return {
    value: undefined, getHandler: null, setHandler: null,
    onGet(fn) { this.getHandler = fn; return this; },
    onSet(fn) { this.setHandler = fn; return this; },
    setProps() { return this; },
    updateValue(value) { this.value = value; return this; },
  };
}

function service() {
  const chars = new Map();
  return {
    chars,
    getCharacteristic(key) {
      if (!chars.has(key)) chars.set(key, characteristic());
      return chars.get(key);
    },
    updateCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); },
  };
}

function makeHarness(mode, { getInfo = async () => ({ in_alarm: false }), soundAlarm = async () => ({}), initialInfo = null } = {}) {
  const services = new Map();
  const updates = [];
  const accessory = {
    displayName: 'H100 Siren',
    context: {},
    getService(type) { return services.get(type); },
    getServiceById(type, subtype) { return services.get(subtype ? `${type}:${subtype}` : type); },
    addService(type, name, subtype) { const svc = service(); services.set(subtype ? `${type}:${subtype}` : type, svc); return svc; },
    removeService(type) { services.delete(type); },
  };
  const platform = {
    api: {
      hap: {
        Service: { Switch: 'Switch', SecuritySystem: 'SecuritySystem', AccessoryInformation: 'AccessoryInformation' },
        HapStatusError: class HapStatusError extends Error {
          constructor(status) { super(status); this.status = status; }
        },
        HAPStatus: { SERVICE_COMMUNICATION_FAILURE: 'SERVICE_COMMUNICATION_FAILURE' },
        Characteristic: {
          On: 'On',
          SecuritySystemCurrentState: { AWAY_ARM: 1, ALARM_TRIGGERED: 4 },
          SecuritySystemTargetState: { DISARM: 3 },
        },
      },
      updatePlatformAccessories(items) { updates.push(items); },
    },
    log: { warn() {}, debug() {}, info() {} },
    devicePolled() {},
  };
  const hub = { getInfo, soundAlarm };
  const handler = new HubAlarmAccessory(platform, accessory, hub, mode, initialInfo);
  return { handler, accessory, services, updates, platform };
}

test('HomeDevice uses H100 play_alarm and stop_alarm commands', async () => {
  const calls = [];
  const hub = new HomeDevice({ id: 'h100-1', model: 'H100' }, {
    send: async (request, options) => { calls.push({ request, options }); return { error_code: 0, result: {} }; },
  });
  await hub.soundAlarm(true);
  await hub.soundAlarm(false);
  assert.deepEqual(calls, [
    { request: { method: 'play_alarm', params: {} }, options: { priority: 'control' } },
    { request: { method: 'stop_alarm' }, options: { priority: 'control' } },
  ]);
});

test('H100 Switch mirrors external siren state and controls it in both directions', async () => {
  const calls = [];
  const { handler, services } = makeHarness('switch', {
    soundAlarm: async on => { calls.push(on); return {}; },
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    const on = services.get('Switch').getCharacteristic('On');
    handler.update({ in_alarm: true });
    assert.equal(on.value, true);
    await on.setHandler(true);
    assert.deepEqual(calls, [true]);
    assert.equal(on.value, true);
    await on.setHandler(false);
    assert.deepEqual(calls, [true, false]);
    assert.equal(on.value, false);
    handler.update({ in_alarm: true }); // stale telemetry must not undo the local stop
    assert.equal(on.value, false);
    handler.update({ in_alarm: false }); // confirmed clear releases the acknowledgement
    handler.update({ in_alarm: true }); // the next alarm is visible again
    assert.equal(on.value, true);
  } finally {
    handler.stop();
  }
});

test('H100 Switch polls the hub and mirrors externally triggered and cleared siren state', async () => {
  let inAlarm = false;
  const { handler, services } = makeHarness('switch', {
    getInfo: async () => ({ in_alarm: inAlarm }),
  });
  try {
    await handler.pollAlarmState();
    const on = services.get('Switch').getCharacteristic('On');
    assert.equal(on.value, false);

    inAlarm = true; // siren was triggered outside HomeKit, e.g. by the H100 itself
    await handler.pollAlarmState();
    assert.equal(on.value, true);

    inAlarm = false; // siren was stopped outside HomeKit
    await handler.pollAlarmState();
    assert.equal(on.value, false);
  } finally {
    handler.stop();
  }
});

test('H100 SecuritySystem reports ALARM_TRIGGERED and DISARM stops siren with persistent acknowledgement', async () => {
  const calls = [];
  const { handler, accessory, services, updates } = makeHarness('alarm', {
    getInfo: async () => ({ in_alarm: true }),
    soundAlarm: async on => { calls.push(on); return {}; },
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    const svc = services.get('SecuritySystem');
    const currentState = [...svc.chars.values()][0];
    const targetState = [...svc.chars.values()][1];
    assert.equal(currentState.value, 4);
    await targetState.setHandler(3);
    assert.deepEqual(calls, [false]);
    assert.equal(accessory.context.alarmAcknowledged, true);
    assert.equal(currentState.value, 1);
    assert.ok(updates.length >= 1);
    handler.update({ in_alarm: true }); // stale H100 state cannot re-trigger after acknowledgement
    assert.equal(currentState.value, 1);
    handler.update({ in_alarm: false }); // explicit clear releases acknowledgement
    assert.equal(accessory.context.alarmAcknowledged, false);
    handler.update({ in_alarm: true });
    assert.equal(currentState.value, 4);
  } finally {
    handler.stop();
  }
});


test('H100 SecuritySystem and separate automation Switch accessory share one siren state', async () => {
  const calls = [];
  const { handler, accessory, platform } = makeHarness('alarm', {
    getInfo: async () => ({ in_alarm: false }),
    soundAlarm: async on => { calls.push(on); return {}; },
  });
  const switchServices = new Map();
  const switchAccessory = {
    displayName: 'H100 Siren Switch', context: {},
    getService(type) { return switchServices.get(type); },
    addService(type) { const svc = service(); switchServices.set(type, svc); return svc; },
    removeService(type) { switchServices.delete(type); },
  };
  const automationSwitch = new HubAlarmSwitchAccessory(platform, switchAccessory, handler);
  handler.setAutomationSwitch(automationSwitch);
  try {
    await handler.pollAlarmState();
    const alarm = accessory.getService('SecuritySystem');
    const on = switchServices.get('Switch').getCharacteristic('On');
    assert.ok(alarm);
    handler.update({ in_alarm: true });
    assert.equal(on.value, true);
    assert.equal([...alarm.chars.values()][0].value, 4);
    await on.setHandler(false);
    assert.deepEqual(calls, [false]);
    assert.equal(on.value, false);
    assert.equal([...alarm.chars.values()][0].value, 1);
  } finally {
    automationSwitch.stop();
    handler.stop();
  }
});

test('H100 siren reports unavailable after repeated read failures and recovers independently', async () => {
  let failures = 3;
  const { handler } = makeHarness('switch', {
    getInfo: async () => {
      if (failures > 0) { failures--; throw new Error('hub offline'); }
      return { in_alarm: false };
    },
  });
  try {
    await new Promise(resolve => setImmediate(resolve)); // initial poll
    await handler.pollAlarmState();
    await handler.pollAlarmState();
    assert.equal(handler.reachable, false);
    await handler.pollAlarmState();
    assert.equal(handler.reachable, true);
  } finally {
    handler.stop();
  }
});
test('H100 siren treats a response without in_alarm as unavailable and recovers', async () => {
  let response = { in_alarm: true };
  const { handler, services } = makeHarness('switch', {
    getInfo: async () => response,
  });
  try {
    await handler.pollAlarmState();
    const on = services.get('Switch').getCharacteristic('On');
    assert.equal(on.value, true);

    response = { nickname: 'H100' }; // transport succeeded, but no usable siren state
    await handler.pollAlarmState();
    await handler.pollAlarmState();
    assert.equal(handler.reachable, true, 'one or two incomplete reads should be tolerated');

    await handler.pollAlarmState();
    assert.equal(handler.reachable, false);
    assert.throws(() => on.getHandler(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');

    response = { in_alarm: false };
    await handler.pollAlarmState();
    assert.equal(handler.reachable, true);
    assert.equal(on.value, false);
  } finally {
    handler.stop();
  }
});

test('retired H100 siren handler ignores a late in-flight poll response', async () => {
  let resolveInfo;
  const { handler, services } = makeHarness('switch', {
    getInfo: () => new Promise(resolve => { resolveInfo = resolve; }),
  });
  const on = services.get('Switch').getCharacteristic('On');
  const pending = handler.pollPromise;
  handler.stop();
  resolveInfo({ in_alarm: true });
  await pending;
  assert.equal(on.value, undefined);
  assert.equal(handler.lastAlarmState, undefined);
  assert.equal(handler.reachable, true);
  await handler.pollAlarmState();
  assert.equal(handler.lastAlarmState, undefined);
});

test('H100 siren and automation switch do not invent an off state before the first reading', async () => {
  const never = () => new Promise(() => {});
  const sw = makeHarness('switch', { getInfo: never });
  const on = sw.services.get('Switch').getCharacteristic('On');
  assert.throws(() => on.getHandler(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');

  const alarm = makeHarness('alarm', { getInfo: never });
  const current = [...alarm.services.get('SecuritySystem').chars.values()][0];
  assert.throws(() => current.getHandler(), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');

  const switchServices = new Map();
  const switchAccessory = {
    displayName: 'H100 Siren Switch', context: {},
    getService(type) { return switchServices.get(type); },
    addService(type) { const svc = service(); switchServices.set(type, svc); return svc; },
    removeService(type) { switchServices.delete(type); },
  };
  const automation = new HubAlarmSwitchAccessory(alarm.platform, switchAccessory, alarm.handler);
  alarm.handler.setAutomationSwitch(automation);
  assert.throws(() => switchServices.get('Switch').getCharacteristic('On').getHandler(),
    error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  automation.stop();
  sw.handler.stop();
  alarm.handler.stop();
});


test('H100 siren recognizes a retrigger after one delayed pre-stop snapshot', async () => {
  const { handler, services } = makeHarness('switch', {
    soundAlarm: async () => ({}),
  });
  try {
    await handler.pollAlarmState();
    const on = services.get('Switch').getCharacteristic('On');
    handler.update({ in_alarm: true });
    assert.equal(on.value, true);

    await handler.setSiren(false);
    assert.equal(on.value, false);
    handler.update({ in_alarm: true }); // delayed pre-stop snapshot from the command's immediate poll
    assert.equal(on.value, false);
    handler.update({ in_alarm: true }); // another stale inventory read is still suppressed
    assert.equal(on.value, false);
    handler.update({ in_alarm: true }); // the siren has since been triggered again
    assert.equal(on.value, true);
    assert.equal(handler.alarmAcknowledged, false);
  } finally {
    handler.stop();
  }
});



test('redundant H100 siren Off does not suppress a new alarm', async () => {
  const { handler, services } = makeHarness('switch', {
    soundAlarm: async () => ({}),
  });
  try {
    await handler.pollAlarmState();
    const on = services.get('Switch').getCharacteristic('On');
    assert.equal(on.value, false);
    await handler.setSiren(false);
    assert.equal(on.value, false);
    handler.update({ in_alarm: true });
    assert.equal(on.value, true, 'a new alarm after an already-off stop must be visible immediately');
    assert.equal(handler.alarmAcknowledged, false);
  } finally {
    handler.stop();
  }
});

test('stopped H100 automation switch rejects writes as No Response', async () => {
  const { handler, platform } = makeHarness('alarm', { getInfo: async () => ({ in_alarm: false }) });
  const switchServices = new Map();
  const switchAccessory = {
    displayName: 'H100 Siren Switch', context: {},
    getService(type) { return switchServices.get(type); },
    addService(type) { const svc = service(); switchServices.set(type, svc); return svc; },
    removeService(type) { switchServices.delete(type); },
  };
  const automation = new HubAlarmSwitchAccessory(platform, switchAccessory, handler);
  const on = switchServices.get('Switch').getCharacteristic('On');
  automation.stop();
  await assert.rejects(on.setHandler(true), error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  assert.equal(handler.automationSwitchHandler, null);
  handler.stop();
});


test('stopped H100 alarm handler rejects a pending new siren command', async () => {
  let resolveCommand;
  const { handler } = makeHarness('alarm', {
    soundAlarm: () => new Promise(resolve => { resolveCommand = resolve; }),
  });
  const initialAlarmState = handler.state.alarmActive;
  const pending = handler.setSiren(true);
  await new Promise(resolve => setImmediate(resolve));
  handler.stop();
  const stateAfterStop = handler.state.alarmActive;
  resolveCommand({});
  await assert.rejects(pending, error => error.status === 'SERVICE_COMMUNICATION_FAILURE');
  assert.equal(handler.state.alarmActive, stateAfterStop);
});


test('H100 siren serializes overlapping on/off commands in request order', async () => {
  const calls = [];
  const pending = [];
  const { handler, services } = makeHarness('switch', {
    soundAlarm: on => {
      calls.push(on);
      return new Promise(resolve => pending.push(resolve));
    },
  });
  try {
    await handler.pollAlarmState();
    const on = services.get('Switch').getCharacteristic('On');
    const turnOn = on.setHandler(true);
    const turnOff = on.setHandler(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [true], 'the second command waits for the first');

    pending[0]({});
    await turnOn;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [true, false]);

    pending[1]({});
    await turnOff;
    assert.equal(on.value, false);
    assert.equal(handler.state.alarmActive, false);
  } finally {
    handler.stop();
  }
});

test('stopped H100 alarm handler ignores late direct state updates', async () => {
  const { handler, services } = makeHarness('switch');
  await handler.pollAlarmState();
  const on = services.get('Switch').getCharacteristic('On');
  assert.equal(on.value, false);
  handler.stop();
  handler.update({ in_alarm: true });
  assert.equal(on.value, false);
  assert.equal(handler.state.alarmActive, false);
  assert.equal(handler.lastAlarmState, false);
});

test('H100 siren ignores a poll response older than a direct hub inventory update', async () => {
  let resolveInfo;
  const { handler, services } = makeHarness('switch', {
    getInfo: () => new Promise(resolve => { resolveInfo = resolve; }),
  });
  const pending = handler.pollPromise;
  const on = services.get('Switch').getCharacteristic('On');
  handler.update({ in_alarm: true });
  assert.equal(on.value, true);
  resolveInfo({ in_alarm: false });
  await pending;
  assert.equal(on.value, true, 'the older poll must not overwrite the newer inventory state');
  assert.equal(handler.lastAlarmState, true);
  handler.stop();
});


test('H100 siren uses the initial hub info snapshot without a duplicate getInfo request', () => {
  let reads = 0;
  const { handler, services } = makeHarness('switch', {
    getInfo: async () => { reads++; return { in_alarm: false }; },
    initialInfo: { in_alarm: true },
  });
  try {
    assert.equal(services.get('Switch').getCharacteristic('On').value, true);
    assert.equal(reads, 0, 'a valid getInfo snapshot from the hub inventory is already authoritative');
  } finally {
    handler.stop();
  }
});
