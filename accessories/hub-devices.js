'use strict';

const { BaseAccessory } = require('./base');
const { battery, updateBattery } = require('./sensors');

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const celsius = (value, child) => /^f/i.test(String(child.temp_unit || '')) ? (value - 32) * 5 / 9 : value;

/** Shared H100 child sensor base. Missing measurements stay unavailable; they are never fabricated as zero. */
class HubSensorAccessory extends BaseAccessory {
  constructor(platform, accessory, hub, child) {
    super(platform, accessory, hub);
    this.childId = child.device_id;
    this.lastChild = { ...child };
    this.batterySvc = battery(this);
  }

  updateChild(child) {
    this.lastChild = { ...child };
    this.state = {};
    updateBattery(this, child);
    this.read(child);
  }

  onEvent(event) {
    if (event.type !== 'state') return;
    this.lastChild = { ...this.lastChild, ...(event.state || {}) };
    this.state = {};
    updateBattery(this, this.lastChild);
    this.read(this.lastChild);
  }

  show(service, characteristic, key) {
    service.getCharacteristic(characteristic).onGet(() => {
      if (this.state[key] === undefined) throw this.commFailure();
      return this.value(this.state[key]);
    });
  }

  set(service, characteristic, key, value) {
    this.state[key] = value;
    service.updateCharacteristic(characteristic, value);
  }
}

/** T110 contact sensor. */
class ContactAccessory extends HubSensorAccessory {
  constructor(platform, accessory, hub, child) {
    super(platform, accessory, hub, child);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.ContactSensor, accessory.displayName);
    this.show(this.svc, Characteristic.ContactSensorState, 'contact');
    this.read(child);
  }

  read(child) {
    if (typeof child.open === 'boolean') {
      this.set(this.svc, this.hap.Characteristic.ContactSensorState, 'contact', child.open ? 1 : 0);
    }
    this.platform.garages?.get(this.childId)?.sensorChanged();
  }
}

/** T300 leak sensor. Water presence takes precedence over a muted alarm state. */
class LeakAccessory extends HubSensorAccessory {
  constructor(platform, accessory, hub, child) {
    super(platform, accessory, hub, child);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.LeakSensor, accessory.displayName);
    this.show(this.svc, Characteristic.LeakDetected, 'leak');
    this.read(child);
  }

  read(child) {
    const status = String(child.water_leak_status || '').toLowerCase();
    if (status || typeof child.in_alarm === 'boolean') {
      const leaking = status === 'water_leak' || (!status && child.in_alarm);
      this.set(this.svc, this.hap.Characteristic.LeakDetected, 'leak', leaking ? 1 : 0);
    }
  }
}

/** T310/T315: one HomeKit accessory with temperature, humidity and battery services. */
class ClimateAccessory extends HubSensorAccessory {
  constructor(platform, accessory, hub, child) {
    super(platform, accessory, hub, child);
    const { Service, Characteristic } = this.hap;
    this.temp = this.service(Service.TemperatureSensor, `${accessory.displayName} Temperature`, 'temperature');
    this.temp.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -50, maxValue: 100 });
    this.humidity = this.service(Service.HumiditySensor, `${accessory.displayName} Humidity`, 'humidity');
    this.show(this.temp, Characteristic.CurrentTemperature, 'temperature');
    this.show(this.humidity, Characteristic.CurrentRelativeHumidity, 'humidity');
    this.read(child);
  }

  read(child) {
    const { Characteristic } = this.hap;
    if (finite(child.current_temp)) {
      this.set(this.temp, Characteristic.CurrentTemperature, 'temperature',
        clamp(Math.round(celsius(child.current_temp, child) * 10) / 10, -50, 100));
    }
    if (finite(child.current_humidity)) {
      this.set(this.humidity, Characteristic.CurrentRelativeHumidity, 'humidity',
        clamp(child.current_humidity, 0, 100));
    }
  }
}

/** Presence sensor, optionally exposing illuminance when the child reports it. */
class PresenceAccessory extends HubSensorAccessory {
  constructor(platform, accessory, hub, child) {
    super(platform, accessory, hub, child);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.OccupancySensor, accessory.displayName);
    this.show(this.svc, Characteristic.OccupancyDetected, 'occupied');
    if (finite(child.illuminance)) {
      this.light = this.service(Service.LightSensor, `${accessory.displayName} Light`, 'illuminance');
      this.show(this.light, Characteristic.CurrentAmbientLightLevel, 'illuminance');
    }
    this.read(child);
  }

  read(child) {
    const { Characteristic } = this.hap;
    if (typeof child.human_presence === 'boolean') {
      this.set(this.svc, Characteristic.OccupancyDetected, 'occupied', child.human_presence ? 1 : 0);
    }
    if (this.light && finite(child.illuminance)) {
      this.set(this.light, Characteristic.CurrentAmbientLightLevel, 'illuminance', clamp(child.illuminance, 0.0001, 100000));
    }
  }
}

module.exports = { ContactAccessory, LeakAccessory, ClimateAccessory, PresenceAccessory };
