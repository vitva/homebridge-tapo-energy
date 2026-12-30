'use strict';
const { BaseAccessory, WriteMerger } = require('./base');

/** One relay of an S112 (or a wall switch with several buttons) → Switch. */
class RelayAccessory extends BaseAccessory {
  constructor(platform, accessory, device) {
    super(platform, accessory, device);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.Switch, accessory.displayName);
    this.svc.getCharacteristic(Characteristic.On)
      .onGet(() => this.readOn())
      .onSet(async (v) => {
        const on = Boolean(v);
        try {
          await this.device.setInfo({ device_on: on });
        } catch (err) {
          this.log.warn(`[${this.name}] could not switch ${on ? 'on' : 'off'}: ${err.message}`);
          throw this.commFailure();
        }
        this.state.on = on;
        this.platform.deviceChanged(this.device, { device_on: on });
        this.platform.devicePolled(this.device, 'soon');
      });
  }

  readOn() {
    if (typeof this.state.on !== 'boolean') throw this.commFailure();
    return this.value(this.state.on);
  }

  update(info) {
    if (typeof info.device_on !== 'boolean') {
      if (info.device_id) this.state.on = undefined;
      return;
    }
    this.state.on = info.device_on;
    this.svc.updateCharacteristic(this.hap.Characteristic.On, this.state.on);
  }
}

const START_MS = 6000; // the device may need a moment before it says it is moving
const percent = (v) => (Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v) : null);

/**
 * An S112 in roller mode → Window Covering. The device counts like HomeKit: 0 = closed, 100 = open.
 * It knows positions only after its calibration (`full_action_time` > 0); before that it can just
 * open, close and stop, so a position is rounded to one of the two ends.
 */
class BlindAccessory extends BaseAccessory {
  constructor(platform, accessory, device) {
    super(platform, accessory, device);
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.WindowCovering, accessory.displayName);
    // Keep the last confirmed position in context for diagnostics, but never treat it as a live reading after restart.
    this.lastKnownPosition = percent(accessory.context.position);
    this.state.position = undefined;
    this.state.target = undefined;
    this.state.calibrated = undefined;
    this.state.stuck = undefined;
    this.moving = undefined;
    this.merger = new WriteMerger((p) => this.send(p.command), 300);
    this.svc.getCharacteristic(Characteristic.CurrentPosition).onGet(() => this.readPosition());
    this.svc.getCharacteristic(Characteristic.PositionState).onGet(() => this.value(this.positionState()));
    this.svc.getCharacteristic(Characteristic.TargetPosition)
      .onGet(() => this.readTarget())
      .onSet((v) => this.command(Number(v)));
    this.svc.getCharacteristic(Characteristic.HoldPosition).onSet((v) => (v ? this.command('pause') : undefined));
    this.svc.getCharacteristic(Characteristic.ObstructionDetected).onGet(() => {
      if (typeof this.state.stuck !== 'boolean') throw this.commFailure();
      return this.value(this.state.stuck);
    });
  }

  readPosition() {
    if (typeof this.state.position !== 'number') throw this.commFailure();
    return this.value(this.state.position);
  }

  readTarget() {
    if (typeof this.state.target !== 'number') throw this.commFailure();
    return this.value(this.state.target);
  }

  positionState() {
    const { PositionState } = this.hap.Characteristic;
    if (typeof this.moving !== 'boolean') throw this.commFailure();
    if (!this.moving) return PositionState.STOPPED;
    if (typeof this.state.up !== 'boolean') throw this.commFailure();
    return this.state.up ? PositionState.INCREASING : PositionState.DECREASING;
  }

  /** The last command wins: a slider sends several values, and "stop" cancels a waiting one. */
  command(command) {
    if (command !== 'pause' && (!Number.isFinite(command) || command < 0 || command > 100)) {
      return Promise.reject(this.commFailure());
    }
    return this.merger.push({ command });
  }

  async send(command) {
    if (typeof this.state.calibrated !== 'boolean' || typeof this.moving !== 'boolean') {
      throw this.commFailure();
    }
    if (command !== 'pause' && this.state.calibrated && typeof this.state.position !== 'number') {
      throw this.commFailure();
    }
    if (command === 'pause' && !this.moving) return;
    let params, target = null;
    if (command === 'pause') {
      params = { motor_status: 'pause' };
    } else {
      target = this.state.calibrated ? Math.round(command) : command >= 50 ? 100 : 0;
      params = target === 100 ? { motor_status: 'open' } : target === 0 ? { motor_status: 'close' } : { motor_target_pos: target };
    }
    try {
      await this.device.setInfo(params);
    } catch (err) {
      this.log.warn(`[${this.name}] could not ${command === 'pause' ? 'stop' : `move to ${target} %`}: ${err.message}`);
      throw this.commFailure();
    }
    if (target === null) {
      if (!this.state.calibrated && this.moving) {
        this.state.position = 50;
        this.end = undefined;
      }
      this.asked = null;
      this.moving = false;
      this.state.target = this.state.position;
    } else {
      if (!this.state.calibrated && !this.saidCalibrate) {
        this.saidCalibrate = true;
        this.log.info(`${this.name}: not calibrated, so it can only open and close completely. For positions, calibrate it in the Tapo app (device → Settings → Position Calibration).`);
      }
      this.asked = { target, at: Date.now() };
      this.state.target = target;
      this.state.up = target > (this.state.position ?? 0) || target === 100;
      this.moving = target !== this.state.position || !this.state.calibrated;
      this.since = Date.now();
    }
    this.publish();
    this.platform.devicePolled(this.device, 'soon');
  }

  update(info) {
    // Relay inventory records are complete snapshots. Partial command/event objects are ignored.
    if (!info?.device_id) return;
    const s = this.state;
    const fullTime = Number(info.full_action_time);
    s.calibrated = info.full_action_time !== undefined && info.full_action_time !== null &&
      info.full_action_time !== '' && Number.isFinite(fullTime) && fullTime >= 0 ? fullTime > 0 : undefined;
    const stuck = info.motor_stuck;
    s.stuck = typeof stuck === 'boolean' ? stuck
      : stuck === 0 || stuck === 1 ? Boolean(stuck) : undefined;
    const status = ['open', 'close', 'stop', 'pause'].includes(info.motor_status) ? info.motor_status : undefined;
    const now = Date.now();

    if (status !== this.status) {
      this.status = status;
      this.since = now;
    }
    if (!status) {
      this.state.position = undefined;
      this.state.target = undefined;
      this.state.up = undefined;
      this.moving = undefined;
      this.end = undefined;
      this.asked = null;
      this.publish();
      return;
    }

    const running = status === 'open' || status === 'close';
    const reached = percent(info.current_pos);
    const heading = percent(info.target_pos);
    if (s.calibrated === true) {
      s.position = reached === null ? undefined : reached;
      this.moving = running && !(heading !== null && reached !== null && heading === reached);
      if (this.moving) {
        s.up = status === 'open';
        s.target = heading !== null ? heading : (s.up ? 100 : 0);
        this.asked = null;
      } else {
        s.up = undefined;
        s.target = typeof s.position === 'number' ? s.position : undefined;
        this.asked = null;
      }
    } else if (s.calibrated === false) {
      const longest = (Number(info.max_action_time) > 0 ? Number(info.max_action_time) + 5 : 180) * 1000;
      this.moving = running && now - this.since < longest;
      if (running) this.end = status === 'open' ? 100 : 0;
      if (!this.moving && this.end !== undefined) {
        s.position = this.end;
        this.end = undefined;
      }
      if (this.moving) {
        s.up = status === 'open';
        s.target = s.up ? 100 : 0;
        this.asked = null;
      } else if (this.asked && now - this.asked.at < START_MS && this.asked.target !== s.position) {
        this.moving = true;
        s.up = this.asked.target > (s.position ?? 0);
        s.target = this.asked.target;
      } else {
        this.asked = null;
        s.up = undefined;
        s.target = typeof s.position === 'number' ? s.position : undefined;
      }
    } else {
      this.moving = running;
      this.state.position = undefined;
      this.state.target = running ? (status === 'open' ? 100 : 0) : undefined;
      this.state.up = running ? status === 'open' : undefined;
    }
    this.publish();
  }

  publish() {
    const { Characteristic } = this.hap;
    const s = this.state;
    if (typeof s.position === 'number') this.svc.updateCharacteristic(Characteristic.CurrentPosition, s.position);
    if (typeof s.target === 'number') this.svc.updateCharacteristic(Characteristic.TargetPosition, s.target);
    if (typeof this.moving === 'boolean' && (!this.moving || typeof s.up === 'boolean')) {
      this.svc.updateCharacteristic(Characteristic.PositionState, this.positionState());
    }
    if (typeof s.stuck === 'boolean') this.svc.updateCharacteristic(Characteristic.ObstructionDetected, s.stuck);
    if (!this.moving && typeof s.position === 'number' && this.accessory.context.position !== s.position) {
      this.accessory.context.position = s.position;
      this.lastKnownPosition = s.position;
      this.platform.api.updatePlatformAccessories?.([this.accessory]);
    }
  }
}
module.exports = { RelayAccessory, BlindAccessory };
