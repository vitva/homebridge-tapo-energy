'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BlindAccessory } = require('../accessories/relay');

function makeBlind(context = {}) {
  const Service = { WindowCovering: 'WindowCovering', AccessoryInformation: 'AccessoryInformation' };
  const Characteristic = {
    CurrentPosition: 'CurrentPosition', PositionState: {}, TargetPosition: 'TargetPosition',
    HoldPosition: 'HoldPosition', ObstructionDetected: 'ObstructionDetected',
    Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision',
  };
  Object.assign(Characteristic.PositionState, { DECREASING: 0, INCREASING: 1, STOPPED: 2 });
  const hap = {
    Service, Characteristic,
    HapStatusError: class extends Error { constructor(status) { super(String(status)); this.status = status; } },
    HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  };
  const service = {
    chars: new Map(),
    getCharacteristic(key) {
      if (!this.chars.has(key)) this.chars.set(key, {
        value: undefined,
        onGet(fn) { this.getter = fn; return this; },
        onSet(fn) { this.setter = fn; return this; },
      });
      return this.chars.get(key);
    },
    updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; },
  };
  const accessory = { displayName: 'S112 Blind', context, getService: () => null, addService: () => service };
  const calls = [];
  const device = { setInfo: async params => { calls.push(params); } };
  const platform = {
    api: { hap, updatePlatformAccessories() {} },
    log: { warn() {}, info() {} },
    devicePolled() {},
  };
  const handler = new BlindAccessory(platform, accessory, device);
  const get = name => service.getCharacteristic(Characteristic[name]).getter;
  return { handler, service, accessory, device, calls, hap, get };
}

const failure = error => error.status === -70402;
const calibratedOpen = {
  device_id: 'motor-1', full_action_time: 60, motor_status: 'open',
  current_pos: 35, target_pos: 80, motor_stuck: 0,
};

test('S112 blind does not invent a closed position after startup, even with a saved position', () => {
  const { get } = makeBlind({ position: 72 });
  for (const name of ['CurrentPosition', 'TargetPosition', 'PositionState', 'ObstructionDetected']) {
    assert.throws(() => get(name)(), failure, name + ' must wait for a live reading');
  }
});

test('S112 blind publishes calibrated position, target, direction and obstruction only from valid fields', async () => {
  const { handler, get, hap, calls } = makeBlind();
  handler.update(calibratedOpen);
  assert.equal(get('CurrentPosition')(), 35);
  assert.equal(get('TargetPosition')(), 80);
  assert.equal(get('PositionState')(), hap.Characteristic.PositionState.INCREASING);
  assert.equal(get('ObstructionDetected')(), false);

  handler.update({ ...calibratedOpen, current_pos: undefined });
  assert.throws(() => get('CurrentPosition')(), failure);
  assert.equal(get('TargetPosition')(), 80, 'a valid target remains available independently');
  assert.equal(handler.moving, true);
  await assert.rejects(handler.command(55), failure, 'a calibrated move needs a confirmed current position');
  assert.equal(calls.length, 0, 'no motor command is sent without a confirmed position');

  handler.update({ ...calibratedOpen, motor_stuck: undefined });
  assert.throws(() => get('ObstructionDetected')(), failure);

  handler.update({ device_id: 'motor-1', full_action_time: 60, current_pos: 40, target_pos: 80, motor_stuck: 0 });
  for (const name of ['CurrentPosition', 'TargetPosition', 'PositionState']) {
    assert.throws(() => get(name)(), failure, 'missing motor_status invalidates motion state');
  }
});

test('uncalibrated S112 blind reports an endpoint only after observing the motor finish', () => {
  const { handler, get, hap } = makeBlind();
  handler.update({ device_id: 'motor-1', full_action_time: 0, motor_status: 'open', motor_stuck: 0, max_action_time: 20 });
  assert.throws(() => get('CurrentPosition')(), failure);
  assert.equal(get('TargetPosition')(), 100);
  assert.equal(get('PositionState')(), hap.Characteristic.PositionState.INCREASING);

  handler.update({ device_id: 'motor-1', full_action_time: 0, motor_status: 'stop', motor_stuck: 0, max_action_time: 20 });
  assert.equal(get('CurrentPosition')(), 100);
  assert.equal(get('TargetPosition')(), 100);
  assert.equal(get('PositionState')(), hap.Characteristic.PositionState.STOPPED);
});

test('S112 blind rejects commands before calibration/state is known and preserves state on command failure', async () => {
  const { handler, get, device } = makeBlind();
  await assert.rejects(handler.command(50), failure);
  handler.update(calibratedOpen);
  device.setInfo = async () => { throw new Error('motor offline'); };
  await assert.rejects(handler.command(55), failure);
  assert.equal(get('CurrentPosition')(), 35);
  assert.equal(get('TargetPosition')(), 80);
});
