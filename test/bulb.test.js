'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BulbAccessory } = require('../accessories/bulb');

function fixture() {
  const Characteristic = { On: 'On', Brightness: 'Brightness', Hue: 'Hue', Saturation: 'Saturation', ColorTemperature: 'ColorTemperature' };
  const Service = { Lightbulb: 'Lightbulb' };
  const service = {
    chars: new Map(),
    getCharacteristic(key) {
      if (!this.chars.has(key)) this.chars.set(key, {
        value: undefined,
        onGet(fn) { this.getter = fn; return this; },
        onSet(fn) { this.setter = fn; return this; },
        setProps() { return this; },
      });
      return this.chars.get(key);
    },
    updateCharacteristic(key, value) { this.getCharacteristic(key).value = value; },
    testCharacteristic() { return false; },
    removeCharacteristic() {},
  };
  const hap = { Service, Characteristic, HapStatusError: class extends Error {}, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -1 } };
  const accessory = {
    displayName: 'Lamp',
    getService: () => null,
    addService: () => service,
  };
  let handler;
  const polls = [];
  const platform = {
    api: { hap },
    log: { warn() {}, info() {}, debug() {} },
    devicePolled(_device, when) {
      polls.push(when);
      if (when === 'soon') handler.update({ device_on: false, brightness: 50 });
    },
  };
  let rejectWrite;
  const device = {
    rec: { family: 'tapo' },
    info: {},
    setInfo: () => new Promise((_resolve, reject) => { rejectWrite = reject; }),
  };
  handler = new BulbAccessory(platform, accessory, device, { brightness: 50 });
  handler.update({ device_on: false, brightness: 50 });
  return { handler, polls, rejectWrite: error => rejectWrite(error), service };
}

test('a late failed bulb command schedules a poll that restores the actual lamp state', async () => {
  const f = fixture();
  const write = f.handler.apply({ device_on: true });

  // HomeKit gets a timely optimistic acknowledgement while the device is still working.
  await new Promise(resolve => setTimeout(resolve, 130));
  await write;
  assert.equal(f.handler.state.on, true);

  // The device then rejects the command: the scheduled refresh must replace the optimistic value.
  f.rejectWrite(new Error('device rejected command'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.polls, ['soon']);
  assert.equal(f.handler.state.on, false);
  assert.equal(f.service.getCharacteristic('On').value, false);
});


test('lamp On is unavailable until a real boolean device_on reading exists', () => {
  const f = fixture();
  f.handler.state.on = undefined;
  assert.throws(() => f.service.getCharacteristic('On').getter(), error => error.message === '-1');
  f.handler.update({ brightness: 25 });
  assert.equal(f.handler.state.on, undefined);
  assert.throws(() => f.service.getCharacteristic('On').getter(), error => error.message === '-1');
  f.handler.update({ device_on: true });
  assert.equal(f.service.getCharacteristic('On').getter(), true);
});


test('Adaptive Lighting does not send a white-temperature write while the lamp is turning off', async () => {
  const f = fixture();
  let resolveOff;
  const offWrite = new Promise(resolve => { resolveOff = resolve; });
  f.handler.adaptive = { isAdaptiveLightingActive: () => true };
  f.handler.wantK = 3000;
  f.handler.turningOff(offWrite);

  let temperatureWrites = 0;
  f.handler.device.setInfo = async params => {
    if (params.color_temp !== undefined) temperatureWrites++;
  };
  await f.handler.apply({ color_temp: 3000 });
  assert.equal(temperatureWrites, 0);
  assert.equal(f.handler.goingOff, 1);

  resolveOff();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.handler.goingOff, 0);
  assert.equal(f.handler.writing, 0);
});
