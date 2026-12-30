'use strict';

const { BaseAccessory } = require('./base');
const { battery, updateBattery } = require('./sensors');

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const celsius = (value, child) => /^f/i.test(String(child.temp_unit || '')) ? (value - 32) * 5 / 9 : value;
const EVENT_LIST_LAG_MS = 4000;

/** Shared H100 child sensor base. Missing measurements stay unavailable; they are never fabricated as zero. */
class HubSensorAccessory extends BaseAccessory {
  constructor(platform, accessory, hub, child) {
    const sourceHub = hub?.parent || hub;
    super(platform, accessory, sourceHub);
    this.hub = sourceHub;
    this.childId = child.device_id;
    this.fromList = true; // its state comes from the hub inventory; if that list is unavailable, it is No Response
    this.lastChild = { ...child };
    this.changes = [];
    this.changeTimer = null;
    this.logState = null;
    this.logUntil = 0;
    this.batterySvc = battery(this);
  }

  updateChild(child) {
    this.lastChild = { ...child };
    const eventIsNewer = Date.now() < this.logUntil && this.logState;
    const snapshot = eventIsNewer ? { ...child, ...this.logState } : child;
    this.state = {};
    // Battery flags come from the current inventory snapshot; event payloads may omit them.
    updateBattery(this, child);
    this.read(snapshot);
  }

  onEvent(event) {
    if (event.type !== 'state' || !event.state || typeof event.state !== 'object') return;
    // The H100 child inventory can lag behind its event stream. Keep event fields
    // authoritative for a short window so an older list response cannot undo a
    // just-reported contact/leak/presence transition.
    this.changes.push(event.state);
    if (this.changes.length === 1) this.showChange();
  }

  showChange() {
    this.logState = this.changes[0];
    this.logUntil = Date.now() + EVENT_LIST_LAG_MS;
    this.lastChild = { ...this.lastChild, ...this.logState };
    this.state = {};
    updateBattery(this, this.lastChild);
    this.read(this.lastChild);
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => {
      this.changes.shift();
      if (this.changes.length) this.showChange();
      else {
        this.logState = null;
        this.logUntil = 0;
      }
    }, 1000);
    this.changeTimer.unref?.();
  }

  stop() {
    clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.changes = [];
    this.logState = null;
    this.logUntil = 0;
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



/** H100 siren: expose either a two-way Switch or a HomeKit SecuritySystem. */
class HubAlarmAccessory extends BaseAccessory {
  constructor(platform, accessory, hub, mode = 'alarm', initialInfo = null) {
    super(platform, accessory, hub);
    this.mode = mode;
    this.stopped = false;
    this.alarmAcknowledged = accessory.context.alarmAcknowledged === true;
    this.staleActiveReads = 0;
    this.stateVersion = 0;
    this.lastAlarmState = undefined;
    this.pollFailures = 0;
    this.automationSwitchHandler = null;
    // Serialize commands from the SecuritySystem and optional Switch so rapid,
    // overlapping writes cannot complete out of order and leave stale state.
    this.sirenCommand = Promise.resolve();
    const { Service, Characteristic } = this.hap;
    if (mode === 'switch') {
      this.svc = this.service(Service.Switch, accessory.displayName);
      this.svc.getCharacteristic(Characteristic.On)
        .onGet(() => {
          if (typeof this.state.on !== 'boolean') throw this.commFailure();
          return this.value(this.state.on);
        })
        .onSet(async value => this.setSiren(Boolean(value)));
    } else {
      this.svc = this.service(Service.SecuritySystem, accessory.displayName);
      this.current = this.svc.getCharacteristic(Characteristic.SecuritySystemCurrentState)
        .onGet(() => this.value(this.securityState()));
      const target = this.svc.getCharacteristic(Characteristic.SecuritySystemTargetState);
      target.updateValue(Characteristic.SecuritySystemTargetState.DISARM);
      target.setProps({ validValues: [Characteristic.SecuritySystemTargetState.DISARM] })
        .onGet(() => this.value(Characteristic.SecuritySystemTargetState.DISARM))
        .onSet(async () => {
          await this.setSiren(false);
          target.updateValue(Characteristic.SecuritySystemTargetState.DISARM);
          await this.pollAlarmState();
        });
      target.updateValue(Characteristic.SecuritySystemTargetState.DISARM);
    }
    // Reuse the fresh getInfo() snapshot supplied by readHubChildren().
    // Only fall back to an immediate network poll when it lacks a valid siren
    // state; this avoids a duplicate request and prevents an older response
    // from racing the initial inventory update.
    const hasInitialAlarmState = typeof initialInfo?.in_alarm === 'boolean';
    if (hasInitialAlarmState) this.update(initialInfo);
    this.pollTimer = setInterval(() => void this.pollAlarmState(), 1000);
    this.pollTimer.unref?.();
    if (!hasInitialAlarmState) void this.pollAlarmState();
  }

  setAutomationSwitch(handler) {
    this.automationSwitchHandler = handler || null;
    this.automationSwitchHandler?.setReachable(this.reachable);
    this.automationSwitchHandler?.update();
  }

  isAlarmOn() {
    if (this.mode === 'switch') return typeof this.state.on === 'boolean' ? this.state.on : undefined;
    return typeof this.state.alarmActive === 'boolean'
      ? Boolean(this.state.alarmActive && !this.alarmAcknowledged) : undefined;
  }

  setReachable(ok) {
    super.setReachable(ok);
    this.automationSwitchHandler?.setReachable(ok);
  }

  setSiren(on) {
    const command = this.sirenCommand.then(() => this.performSiren(on));
    // Keep the queue usable after a failed command without hiding the caller's error.
    this.sirenCommand = command.catch(() => {});
    return command;
  }

  async performSiren(on) {
    if (this.stopped) throw this.commFailure();
    try {
      await this.device.soundAlarm(on);
      if (this.stopped) throw this.commFailure();
    } catch (error) {
      this.log.warn(`[${this.name}] could not ${on ? 'start' : 'stop'} H100 siren: ${error.message}`);
      throw this.commFailure();
    }
    this.stateVersion++;
    this.alarmAcknowledged = !on;
    // Only expect delayed active snapshots when the siren was actually active
    // before the stop command. A redundant Off must not mask a fresh alarm.
    this.staleActiveReads = on || this.state.alarmActive !== true ? 0 : 2;
    this.persistAcknowledgement();
    this.state.alarmActive = on;
    if (!on) this.lastAlarmState = false;
    if (this.mode === 'switch') {
      this.state.on = on;
      this.svc.updateCharacteristic(this.hap.Characteristic.On, on);
    } else {
      this.updateSecurityState(on);
    }
    this.automationSwitchHandler?.update();
    this.platform.devicePolled(this.device, 'soon');
  }

  persistAcknowledgement() {
    this.accessory.context = { ...this.accessory.context, alarmAcknowledged: this.alarmAcknowledged };
    try {
      this.platform.api.updatePlatformAccessories?.([this.accessory]);
    } catch (error) {
      this.log.warn(`[${this.name}] could not persist H100 alarm acknowledgement: ${error.message}`);
    }
  }

  securityState() {
    const { Characteristic } = this.hap;
    if (typeof this.state.alarmActive !== 'boolean') throw this.commFailure();
    return this.state.alarmActive && !this.alarmAcknowledged
      ? Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED
      : Characteristic.SecuritySystemCurrentState.AWAY_ARM;
  }

  updateSecurityState(alarmActive) {
    if (typeof alarmActive === 'boolean') this.state.alarmActive = alarmActive;
    const state = this.securityState();
    this.current.updateValue(state);
    return state;
  }

  update(info) {
    if (this.stopped || typeof info?.in_alarm !== 'boolean') return;
    this.stateVersion++;
    const active = info.in_alarm;
    if (active === false) {
      this.staleActiveReads = 0;
      if (this.alarmAcknowledged) {
        this.alarmAcknowledged = false;
        this.persistAcknowledgement();
      }
    } else if (this.alarmAcknowledged) {
      // A stop command can be followed by one delayed pre-stop H100 snapshot.
      // Ignore that single stale read, but allow a subsequent active reading
      // to represent a genuinely retriggered siren even without an observed clear.
      if (this.staleActiveReads > 0) this.staleActiveReads--;
      else {
        this.alarmAcknowledged = false;
        this.persistAcknowledgement();
      }
    }
    this.state.alarmActive = active;
    if (this.mode === 'switch') {
      const on = active && !this.alarmAcknowledged;
      this.state.on = on;
      this.svc.updateCharacteristic(this.hap.Characteristic.On, on);
    } else {
      this.updateSecurityState(active);
    }
    this.automationSwitchHandler?.update();
    if (this.lastAlarmState !== active) {
      this.log.info(`[${this.name}] H100 siren state: ${active ? 'TRIGGERED' : 'cleared'}${info.in_alarm_source ? ` (source: ${info.in_alarm_source})` : ''}.`);
    }
    this.lastAlarmState = active;
  }

  async pollAlarmState() {
    if (this.stopped) return;
    if (this.pollPromise) return this.pollPromise;
    const requestedStateVersion = this.stateVersion;
    const poll = (async () => {
      try {
        const info = await this.device.getInfo();
        if (this.stopped || this.stateVersion !== requestedStateVersion) return;
        // A successful transport response is not necessarily a usable siren
        // reading. Never keep presenting the previous alarm state as current
        // when the hub omits the in_alarm field.
        if (!info || typeof info.in_alarm !== 'boolean') {
          throw new Error('H100 response is missing boolean in_alarm state');
        }
        this.pollFailures = 0;
        this.setReachable(true);
        this.update(info);
      } catch (error) {
        if (this.stopped) return;
        this.pollFailures++;
        if (this.pollFailures >= 3) this.setReachable(false);
        this.log.debug(`[${this.name}] H100 alarm state poll failed: ${error.message}`);
      }
    })();
    this.pollPromise = poll;
    try { await poll; } finally { if (this.pollPromise === poll) this.pollPromise = null; }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.pollTimer);
    this.automationSwitchHandler?.setReachable(false);
  }
}

class HubAlarmSwitchAccessory extends BaseAccessory {
  constructor(platform, accessory, alarmHandler) {
    super(platform, accessory, alarmHandler.device);
    this.alarmHandler = alarmHandler;
    const { Service, Characteristic } = this.hap;
    this.svc = this.service(Service.Switch, accessory.displayName);
    this.svc.getCharacteristic(Characteristic.On)
      .onGet(() => {
        const on = this.alarmHandler?.isAlarmOn();
        if (typeof on !== 'boolean') throw this.commFailure();
        return this.value(on);
      })
      .onSet(async value => {
        if (!this.alarmHandler) throw this.commFailure();
        await this.alarmHandler.setSiren(Boolean(value));
      });
  }

  update() {
    const on = this.alarmHandler?.isAlarmOn();
    if (typeof on === 'boolean') this.svc.updateCharacteristic(this.hap.Characteristic.On, on);
  }

  stop() {
    const handler = this.alarmHandler;
    this.alarmHandler = null;
    if (handler?.automationSwitchHandler === this) handler.setAutomationSwitch(null);
  }
}

module.exports = { ContactAccessory, LeakAccessory, ClimateAccessory, PresenceAccessory, HubAlarmAccessory, HubAlarmSwitchAccessory };

