'use strict';
const { BaseAccessory } = require('./base');

/** Tapo/Kasa smart plug → Outlet (In Use from the energy meter when the plug has one). */
class PlugAccessory extends BaseAccessory {
  constructor(platform, accessory, device) {
    super(platform, accessory, device);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.Outlet, accessory.displayName);
    this.svc.getCharacteristic(Characteristic.On)
      .onGet(() => this.readOn())
      .onSet(async (v) => {
        try {
          await this.device.setInfo({ device_on: Boolean(v) }, { priority: 'control' });
          this.state.on = Boolean(v);
          if (this.device.info) {this.device.info.device_on = Boolean(v);}
          if (!this.hasEnergy) {this.svc.updateCharacteristic(Characteristic.OutletInUse, Boolean(v));}
          this.platform.devicePolled(this.device, 'soon');
        } catch (err) {
          this.log.warn(`[${this.name}] could not switch ${v ? 'on' : 'off'}: ${err.message}`);
          throw this.commFailure();
        }
      });
    this.svc.getCharacteristic(Characteristic.OutletInUse).onGet(() => this.readInUse());
    this.hasEnergy = false;
  }

  readOn() {
    if (typeof this.state.on !== 'boolean') throw this.commFailure();
    return this.value(this.state.on);
  }

  readInUse() {
    if (typeof this.state.inUse !== 'boolean') throw this.commFailure();
    return this.value(this.state.inUse);
  }

  update(info) {
    const { Characteristic } = this.hap;
    if (typeof info.device_on !== 'boolean') {
      this.state.on = undefined;
      this.state.inUse = undefined;
      return;
    }
    this.state.on = info.device_on;
    this.svc.updateCharacteristic(Characteristic.On, this.state.on);
    if (!this.hasEnergy) {
      this.state.inUse = this.state.on;
      this.svc.updateCharacteristic(Characteristic.OutletInUse, this.state.inUse);
    }
  }

  updateEnergy(e) {
    if (e.watts === null || e.watts === undefined) {return;}
    this.hasEnergy = true;
    this.state.watts = e.watts;
    this.state.inUse = this.state.on && Math.abs(e.watts) >= (this.platform.config.powerThreshold ?? 2);
    this.svc.updateCharacteristic(this.hap.Characteristic.OutletInUse, this.state.inUse);
  }
}

module.exports = { PlugAccessory };
