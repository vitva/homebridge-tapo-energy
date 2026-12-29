'use strict';
const { BaseAccessory } = require('./base');

/** A deliberately small on/off adapter for user-selected HomeKit service types. */
class SimpleAccessory extends BaseAccessory {
  constructor(platform, accessory, device, entity) {
    super(platform, accessory, device);
    const { Service, Characteristic } = this.hap;
    this.entity = entity;
    if (entity === 'fan') {
      this.svc = this.service(Service.Fan, accessory.displayName);
      this.svc.getCharacteristic(Characteristic.On)
        .onGet(() => this.readOn())
        .onSet(value => this.setOn(Boolean(value)));
    } else if (entity === 'switch') {
      this.svc = this.service(Service.Switch, accessory.displayName);
      this.svc.getCharacteristic(Characteristic.On)
        .onGet(() => this.readOn())
        .onSet(value => this.setOn(Boolean(value)));
    } else if (entity === 'valve') {
      this.svc = this.service(Service.Valve, accessory.displayName);
      this.svc.getCharacteristic(Characteristic.Active)
        .onGet(() => this.readActive())
        .onSet(value => this.setOn(value === Characteristic.Active.ACTIVE || Boolean(value)));
      this.svc.getCharacteristic(Characteristic.InUse)
        .onGet(() => this.readInUse());
      this.svc.getCharacteristic(Characteristic.ValveType)
        .onGet(() => Characteristic.ValveType.GENERIC_VALVE);
    } else {
      throw new Error(`Unsupported simple HomeKit entity: ${entity}`);
    }
  }

  readOn() {
    if (typeof this.state.on !== 'boolean') throw this.commFailure();
    return this.value(this.state.on);
  }

  readActive() {
    if (typeof this.state.on !== 'boolean') throw this.commFailure();
    return this.value(this.state.on ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE);
  }

  readInUse() {
    if (typeof this.state.on !== 'boolean') throw this.commFailure();
    return this.value(this.state.on ? this.hap.Characteristic.InUse.IN_USE : this.hap.Characteristic.InUse.NOT_IN_USE);
  }

  async setOn(on) {
    try {
      await this.device.setInfo({ device_on: on }, { priority: 'control' });
      this.state.on = on;
      this.svc.updateCharacteristic(this.entity === 'valve' ? this.hap.Characteristic.Active : this.hap.Characteristic.On,
        this.entity === 'valve' ? (on ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE) : on);
      if (this.entity === 'valve') {
        this.svc.updateCharacteristic(this.hap.Characteristic.InUse, on
          ? this.hap.Characteristic.InUse.IN_USE : this.hap.Characteristic.InUse.NOT_IN_USE);
      }
      if (this.device.info) this.device.info.device_on = on;
      this.platform.devicePolled(this.device, 'soon');
    } catch (error) {
      this.log.warn(`[${this.name}] could not switch ${on ? 'on' : 'off'}: ${error.message}`);
      throw this.commFailure();
    }
  }

  update(info) {
    if (typeof info.device_on !== 'boolean') {
      this.state.on = undefined;
      return;
    }
    this.state.on = info.device_on;
    if (this.entity === 'valve') {
      const C = this.hap.Characteristic;
      this.svc.updateCharacteristic(C.Active, this.state.on ? C.Active.ACTIVE : C.Active.INACTIVE);
      this.svc.updateCharacteristic(C.InUse, this.state.on ? C.InUse.IN_USE : C.InUse.NOT_IN_USE);
    } else {
      this.svc.updateCharacteristic(this.hap.Characteristic.On, this.state.on);
    }
  }
}

module.exports = { SimpleAccessory };
