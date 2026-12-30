'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HUB_DEVICES, HubSwitchAccessory, ValveAccessory } = require('../accessories/hub-devices-base');

function makeHarness() {
  const services = new Map();
  const accessory = {
    displayName: 'H100 child',
    getService(type) { return services.get(type); },
    addService(type) {
      const chars = new Map();
      const svc = {
        getCharacteristic(key) {
          if (!chars.has(key)) chars.set(key, {
            value: undefined, getter: null, setter: null, props: null,
            onGet(fn) { this.getter = fn; return this; },
            onSet(fn) { this.setter = fn; return this; },
            setProps(props) { this.props = props; return this; },
            updateValue(value) { this.value = value; return this; },
          });
          return chars.get(key);
        },
        updateCharacteristic(key, value) { this.getCharacteristic(key).updateValue(value); },
        setCharacteristic(key, value) { this.updateCharacteristic(key, value); },
      };
      services.set(type, svc);
      return svc;
    },
  };
  const Mode = { OFF: 0, HEAT: 1 };
  const Doing = { OFF: 0, HEAT: 1 };
  const Characteristic = {
    On: 'On', StatusLowBattery: 'StatusLowBattery', BatteryLevel: 'BatteryLevel',
    TargetTemperature: 'TargetTemperature', CurrentTemperature: 'CurrentTemperature',
    TargetHeatingCoolingState: Mode, CurrentHeatingCoolingState: Doing,
    TemperatureDisplayUnits: 'TemperatureDisplayUnits', CurrentRelativeHumidity: 'CurrentRelativeHumidity',
  };
  const Service = { Battery: 'Battery', Switch: 'Switch', Thermostat: 'Thermostat' };
  const calls = [];
  const polls = [];
  const device = {
    async setInfo(params) { calls.push(params); },
  };
  const platform = {
    api: { hap: {
      Service, Characteristic,
      HapStatusError: class HapStatusError extends Error { constructor(status) { super(status); this.status = status; } },
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: 'SERVICE_COMMUNICATION_FAILURE' },
    } },
    log: { warn() {}, info() {}, debug() {} },
    devicePolled(dev, when) { polls.push([dev, when]); },
  };
  return { accessory, device, platform, services, Characteristic, Mode, Doing, calls, polls };
}

test('beta.4 hub child registry retains wall-switch and radiator-valve accessory types', () => {
  assert.deepEqual(HUB_DEVICES['hub-switch'], [HubSwitchAccessory, 'SWITCH']);
  assert.deepEqual(HUB_DEVICES.valve, [ValveAccessory, 'THERMOSTAT']);
});

test('H100 child wall switch mirrors inventory state and controls the child relay', async () => {
  const h = makeHarness();
  const child = { device_id: 'wall-switch-1', device_on: true, at_low_battery: false };
  const handler = new HubSwitchAccessory(h.platform, h.accessory, h.device, child);
  handler.updateChild(child);
  const on = h.services.get('Switch').getCharacteristic(h.Characteristic.On);
  assert.equal(on.getter(), true);
  await on.setter(false);
  assert.deepEqual(h.calls, [{ device_on: false }]);
  assert.deepEqual(h.polls, [[h.device, 'soon']]);
  assert.equal(on.getter(), false);
});

test('KE100 valve converts Fahrenheit to HomeKit Celsius and preserves frost-protection control', async () => {
  const h = makeHarness();
  const child = {
    device_id: 'valve-1', temp_unit: 'fahrenheit',
    min_control_temp: 41, max_control_temp: 86,
    current_temp: 68, target_temp: 70, current_humidity: 44,
    frost_protection_on: false, trv_states: ['heating'],
    at_low_battery: false,
  };
  const handler = new ValveAccessory(h.platform, h.accessory, h.device, child);
  handler.updateChild(child);
  const svc = h.services.get('Thermostat');
  const C = h.Characteristic;
  assert.equal(svc.getCharacteristic(C.CurrentTemperature).getter(), 20);
  assert.equal(svc.getCharacteristic(C.TargetTemperature).getter(), 21);
  assert.equal(svc.getCharacteristic(C.TargetHeatingCoolingState).getter(), h.Mode.HEAT);
  assert.equal(svc.getCharacteristic(C.CurrentHeatingCoolingState).getter(), h.Doing.HEAT);
  assert.equal(svc.getCharacteristic(C.TemperatureDisplayUnits).getter(), 1);
  assert.equal(handler.min, 5);
  assert.equal(handler.max, 30);

  await handler.send({ target: 22.5 });
  assert.deepEqual(h.calls[0], { frost_protection_on: false, target_temp: 73 });
  await handler.send({ mode: h.Mode.OFF });
  assert.deepEqual(h.calls[1], { frost_protection_on: true });
  assert.deepEqual(h.polls, [[h.device, 'soon'], [h.device, 'soon']]);

  handler.updateChild({ ...child, frost_protection_on: true, trv_states: ['shutdown'] });
  assert.equal(svc.getCharacteristic(C.TargetHeatingCoolingState).getter(), h.Mode.OFF);
  assert.equal(svc.getCharacteristic(C.CurrentHeatingCoolingState).getter(), h.Doing.OFF);
});
