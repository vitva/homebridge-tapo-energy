'use strict';

const path = require('node:path');
const { METERED } = require('./lib/relays');
const fs = require('node:fs');
const { kindOf } = require('./lib/device');
const { HubAlarmAccessory, HubAlarmSwitchAccessory } = require('./accessories/hub-devices');
const { TapoHubPlatform, PLUGIN, PLATFORM, unsupportedEnergyError } = require('./platform.base');
const { EnergyStore } = require('./lib/energy');
const { resolveTimeZone } = require('./lib/time-zone');
const { createUtilityAccount } = require('./lib/utility-account');
const { normalizeDevicePreferences, getDevicePreference } = require('./lib/device-preferences');

function configuredAccounts(config = {}) {
  const existing = (config.accounts || []).filter(a => a && a.email && a.password);
  if (existing.length) return existing.map(a => ({ email: String(a.email).trim(), password: String(a.password), name: a.name || a.email }));
  const email = String(config.email || '').trim();
  const password = String(config.password || '');
  return email && password ? [{ email, password, name: email }] : [];
}

/**
 * Energy Edition adapter around Tapo Hub 1.0.0-beta.4 development baseline (v1-all-devices @ e022f72471a9).
 *
 * The upstream platform owns discovery, device identity, transport selection,
 * per-device scheduling/retries, HomeKit accessories, hub lifecycle and relays.
 * This class adds only Energy Edition storage/accounting and its extra controls.
 */
class TapoEnergyRuntime extends TapoHubPlatform {
  constructor(log, config, api) {
    const raw = config || {};
    const accounts = configuredAccounts(raw);
    const devices = (raw.devices || []).map(device => ({
      ...device,
      garage: device.garage || device.garageSensorId || undefined,
    }));
    const fastLane = raw.matterFastLane && typeof raw.matterFastLane === 'object'
      ? raw.matterFastLane
      : {
        enabled: raw.matterFastLane === true,
        pairingCode: raw.matterFastLanePairingCode || '',
        port: Number(raw.matterFastLanePort) || 5560,
      };
    super(log, { ...raw, accounts, devices, matterFastLane: fastLane }, api);

    // cleanSettings() belongs to Tapo Hub. Keep Energy Edition-only settings
    // alongside the cleaned upstream settings rather than dropping them.
    // Keep the upstream beta.4 object shape while accepting legacy Energy Edition booleans.
    this.config = { ...this.config, ...raw, accounts, devices, matterFastLane: fastLane };
    this.directory = path.join(api.user.storagePath(), 'tapo-energy');
    this.timeZone = resolveTimeZone(this.config.timeZone);
    this.store = new EnergyStore(this.directory, { timeZone: this.timeZone });
    this.utilityAccount = createUtilityAccount(this.directory, this.config);
    this.meterIdentity = this.utilityAccount.meterIdentity;
    this.devicePreferences = normalizeDevicePreferences(this.config.devices);

    // Keep the upstream MatterPlug cache separate from Energy Edition's
    // account-level ElectricalMeter and optional comparison ElectricalSensor.
    this.matterRestored = new Map();
    this.matterRegistered = new Set();
    this.lastMatterValues = new Map();
    this.deviceMatterValues = new Map();
    this.matterSyncPromise = null;
    this.matterSyncPending = false;

    // Aliases let the tested Energy Edition H100 accessory adapter work with
    // Tapo Hub's handler/watcher maps while the common runtime stays upstream.
    this.homeHandlers = this.handlers;
    this.hubWatchers = this.watchers;
    this.hubs = new Map();
    this.hubAlarmHandlers = new Map();
    this.hubAlarmSwitchHandlers = new Map();
    this.relayDevices = new Map();
    this.homeDevices = this.devices;
    this.hubChildren = new Map();
    this.energyWrapped = new WeakSet();
    this.historySaveTimer = null;
    // The first discovery pass defines the initial meter cohort. A late device
    // must not add its month-to-date baseline to an already established account.
    this.initialEnergyCohort = null;
    // Do not retire restored individual Matter outlets until at least one
    // successful Tapo discovery has populated the runtime device inventory.
    this.deviceDiscoveryReady = false;
    this.refreshEnergyDevices();
  }

  discoveryResult(_first, success) {
    if (!success) return;
    const firstSuccessfulDiscovery = !this.deviceDiscoveryReady;
    this.deviceDiscoveryReady = true;
    const cohort = this.initialEnergyCohort;
    if (cohort) {
      // If the first LAN scan fails, keep admitting devices from later upstream
      // rediscovery passes until one completes successfully.
      cohort.open = false;
      cohort.discoveryComplete = true;
      this.tryFinalizeInitialEnergyCohort();
    }
    if (firstSuccessfulDiscovery) void this.requestMatterSync();
  }

  registerInitialEnergyCandidate(dev) {
    const cohort = this.initialEnergyCohort;
    if (!cohort || !dev || !dev._energyInitialCohort || typeof dev.getEnergy !== 'function') return;
    if (!cohort.candidates.has(dev.id)) {
      const counter = this.store.counter(dev.id);
      cohort.candidates.set(dev.id, {
        resolved: counter.started || dev.energyCapable === false,
      });
    }
    this.tryFinalizeInitialEnergyCohort();
  }

  resolveInitialEnergyCandidate(dev, supported) {
    const candidate = this.initialEnergyCohort?.candidates.get(dev?.id);
    if (!candidate || candidate.resolved) return;
    candidate.resolved = true;
    candidate.supported = Boolean(supported);
    this.tryFinalizeInitialEnergyCohort();
  }

  finishInitialDeviceSetup(dev) {
    const cohort = this.initialEnergyCohort;
    if (!cohort || !dev?._energyInitialCohort) return;
    cohort.setupPending.delete(dev.id);
    if (dev.relays?.relays) {
      // A relay box is an inventory parent, not an energy meter. Its child
      // endpoints are the actual independently metered members of the cohort.
      cohort.candidates.delete(dev.id);
      for (const relay of dev.relays.relays.values()) this.registerInitialEnergyCandidate(relay);
    } else {
      this.registerInitialEnergyCandidate(dev);
    }
    this.tryFinalizeInitialEnergyCohort();
  }

  tryFinalizeInitialEnergyCohort() {
    const cohort = this.initialEnergyCohort;
    if (!cohort || cohort.open || !cohort.discoveryComplete || cohort.setupPending.size) return false;
    if ([...cohort.candidates.values()].some(candidate => !candidate.resolved)) return false;
    this.store.accountInitialized = true;
    this.store.saveAccountState();
    this.store.save();
    this.initialEnergyCohort = null;
    this.log.info('Initial energy device cohort is complete; later-discovered meter baselines will be excluded from the account total.');
    return true;
  }

  configureMatterAccessory(accessory) {
    super.configureMatterAccessory(accessory);
    if (accessory?.context?.virtualMeter || accessory?.context?.experimental ||
        accessory?.context?.source === 'local-tapo-klap') {
      this.matterRestored.set(accessory.UUID, accessory);
    }
  }

  devicePreference(deviceId) {
    return getDevicePreference(this.devicePreferences, deviceId);
  }

  /**
   * Energy collection is capability-driven, not accessory/model-driven. Probe
   * every supported endpoint once through Tapo Hub's existing poller; after a
   * definitive "not supported" result it is skipped. Hidden endpoints use the
   * same path but never need a HomeKit or individual Matter accessory.
   */
  collectEnergy(dev) {
    return Boolean(dev && typeof dev.getEnergy === 'function' && dev.energyCapable !== false);
  }

  collectHiddenEnergy(dev) {
    if (!dev) return false;
    const hidden = this.devicePreference(dev.id).hidden ||
      (dev.parent && this.devicePreference(dev.parent.id).hidden);
    return Boolean(hidden && this.collectEnergy(dev));
  }

  /** Individual outlet publication is an Energy Edition mode; account mode uses one aggregate meter. */
  wantsMatter(deviceId) {
    const dev = this.devices.get(deviceId);
    if (dev?.rec?.family === 'kasa') return super.wantsMatter(deviceId);
    if (this.config.matterEnergyMode !== 'individual') return false;
    if (this.config.publishEnergy === false && this.config.publishPower === false) return false;
    const pref = this.devicePreference(deviceId);
    return !pref.hidden && ['auto', 'outlet'].includes(pref.entity);
  }

  upsertDevice(rec) {
    const dev = super.upsertDevice(rec);
    if (dev) {
      this.attachEnergy(dev);
      if (this.initialEnergyCohort?.open && dev.supported) {
        dev._energyInitialCohort = true;
        this.initialEnergyCohort.setupPending.add(dev.id);
      }
    }
    // The upstream runtime may retire a duplicate Kasa identity while inserting
    // its replacement. Rebuild the child registry from the live parent devices
    // so relays belonging to a retired parent cannot remain in energy totals or
    // Matter publication after that identity transition.
    this.refreshEnergyDevices();
    return dev;
  }

  async setupDevice(dev, info) {
    this.attachEnergy(dev);
    const result = await super.setupDevice(dev, info);
    dev._energySetupReady = true;
    if (dev.relays?.relays) this.installRelayEnergyAdapter(dev);
    this.finishInitialDeviceSetup(dev);
    this.refreshEnergyDevices();
    void this.requestMatterSync();
    return result;
  }

  /**
   * Keep the Energy Edition relay registry in sync with Tapo Hub's live RelayBox.
   * RelayBox owns layout changes; the adapter observes its apply boundary so
   * newly-created relays are wrapped and removed relays cannot remain in totals.
   */
  installRelayEnergyAdapter(dev) {
    const box = dev?.relays;
    if (!box?.relays) return;
    const sync = () => {
      const current = box.relays;
      const previous = dev._energyRelayIds || new Set();
      for (const id of previous) {
        if (!current.has(id) && this.relayDevices.get(id)?.parent === dev) {
          this.relayDevices.delete(id);
          // A child removed before its first usable sample can no longer
          // contribute to the initial account. Do not leave startup waiting
          // forever for an endpoint that the parent inventory retired.
          this.initialEnergyCohort?.candidates.delete(id);
        }
      }
      for (const [id, relay] of current) {
        this.attachEnergy(relay);
        relay._energySetupReady = true;
        if (dev._energyInitialCohort) relay._energyInitialCohort = true;
        this.relayDevices.set(id, relay);
        this.registerInitialEnergyCandidate(relay);
      }
      dev._energyRelayIds = new Set(current.keys());
      this.tryFinalizeInitialEnergyCohort();
    };

    if (!box._energyEditionApplyWrapped) {
      const apply = box.apply.bind(box);
      box.apply = async (...args) => {
        const result = await apply(...args);
        sync();
        this.refreshEnergyDevices();
        void this.requestMatterSync();
        return result;
      };
      box._energyEditionApplyWrapped = true;
    }
    sync();
  }

  /**
   * Wrap the upstream device/relay energy read at its boundary. Tapo Hub keeps
   * ownership of when a read happens; Energy Edition only enriches and stores
   * the returned sample. This avoids a second scheduler or parallel poll loop.
   */
  attachEnergy(dev) {
    if (!dev || typeof dev.getEnergy !== 'function' || this.energyWrapped.has(dev)) return;
    const original = dev.getEnergy.bind(dev);
    this.energyWrapped.add(dev);
    dev.model = dev.model || dev.rec?.model;
    dev.mac = dev.mac || dev.rec?.mac || dev.parent?.rec?.mac;
    if (dev.parent?.childCall) {
      dev.isRelay = true;
      dev.parentId = dev.parent.id;
    }
    dev.getEnergy = async (...args) => {
      try {
        const reading = dev.parent?.childCall
          ? await original(...args)
          : (dev.rec?.family === 'kasa' ? await original(...args) : await this.readTapoEnergy(dev, original, args));
        this.recordEnergySample(dev, reading);
        // The account cohort needs a usable energy baseline, not merely a
        // live-power value. Power-only telemetry must not be mistaken for an
        // initialized cumulative counter.
        const hasAccountEnergy = [reading?.todayWh, reading?.monthWh, reading?.cumulativeWh]
          .some(value => Number.isFinite(value) && value >= 0);
        if (hasAccountEnergy) this.resolveInitialEnergyCandidate(dev, true);
        else {
          const hasPartialMethodErrors = Array.isArray(dev.energyAnswers) &&
            dev.energyAnswers.some(answer => answer?.error_code !== 0);
          if ((!reading || ![reading.watts, reading.voltage, reading.current].some(Number.isFinite)) &&
              !hasPartialMethodErrors) {
            // A truly empty, fully successful response is a definitive no-meter
            // result. Mixed child-method failures are inconclusive; keep the
            // startup cohort pending for the next upstream poll.
            this.resolveInitialEnergyCandidate(dev, false);
          }
        }
        return reading;
      } catch (error) {
        if (unsupportedEnergyError(error)) this.resolveInitialEnergyCandidate(dev, false);
        throw error;
      }
    };
  }

  async readTapoEnergy(dev, original, args) {
    // Hub child relays and Kasa endpoints have their own protocol-specific
    // readers. Tapo plugs/switches use the richer local telemetry endpoints.
    if (dev.parent?.childCall || dev.rec?.family === 'kasa') return original(...args);
    let usage = {};
    try {
      usage = await dev.request('get_energy_usage');
    } catch (error) {
      // Some energy-capable endpoints expose only the emeter service.
      if (!unsupportedEnergyError(error)) throw error;
    }
    let emeter = {};
    try {
      emeter = await dev.request('get_emeter_data');
      dev.emeterSupported = true;
    } catch (error) {
      dev.emeterSupported = unsupportedEnergyError(error) ? false : undefined;
      const usageHasEnergy = [usage.current_power, usage.today_energy_mwh, usage.today_energy, usage.month_energy_mwh, usage.month_energy].some(finite => typeof finite === 'number' && Number.isFinite(finite));
      if (!usageHasEnergy && !unsupportedEnergyError(error)) throw error;
      if (!dev.emeterUnsupportedLogged) {
        this.log.debug(`${dev.name || dev.rec?.model || dev.id}: get_emeter_data unavailable (${error.message}); continuing with get_energy_usage`);
        dev.emeterUnsupportedLogged = true;
      }
    }
    const finite = value => typeof value === 'number' && Number.isFinite(value);
    const watts = finite(emeter.power_mw) ? emeter.power_mw / 1000
      : finite(usage.current_power) ? usage.current_power / 1000 : null;
    const todayWh = finite(usage.today_energy_mwh) ? usage.today_energy_mwh / 1000
      : finite(usage.today_energy) ? usage.today_energy : null;
    const monthWh = finite(usage.month_energy_mwh) ? usage.month_energy_mwh / 1000
      : finite(usage.month_energy) ? usage.month_energy : null;
    const cumulativeWh = finite(emeter.total_wh) ? emeter.total_wh
      : finite(usage.total_energy_mwh) ? usage.total_energy_mwh / 1000
        : finite(usage.total_energy_wh) ? usage.total_energy_wh : null;
    const voltageRaw = [emeter.voltage_mv, usage.voltage_mv, usage.voltage, usage.current_voltage, dev.info?.voltage].find(finite);
    const currentRaw = [emeter.current_ma, usage.current_ma, usage.current].find(finite);
    const voltage = voltageRaw === undefined ? null
      : finite(emeter.voltage_mv) ? emeter.voltage_mv / 1000
        : finite(usage.voltage_mv) ? usage.voltage_mv / 1000 : voltageRaw;
    const current = currentRaw === undefined ? null
      : finite(emeter.current_ma) ? emeter.current_ma / 1000
        : finite(usage.current_ma) ? usage.current_ma / 1000 : currentRaw;
    return { watts, todayWh, monthWh, ...(finite(cumulativeWh) ? { cumulativeWh } : {}), voltage, current };
  }

  recordEnergySample(dev, reading) {
    const finite = value => typeof value === 'number' && Number.isFinite(value);
    if (!reading || (!finite(reading.watts) && !finite(reading.todayWh) &&
        !finite(reading.monthWh) && !finite(reading.cumulativeWh) && !finite(reading.voltage))) {
      dev.reading = null;
      return;
    }
    const observedAt = new Date();
    dev.reading = {
      watts: finite(reading.watts) ? reading.watts : null,
      voltage: finite(reading.voltage) ? reading.voltage : null,
      current: finite(reading.current) ? reading.current : null,
      todayWh: finite(reading.todayWh) ? reading.todayWh : null,
      monthWh: finite(reading.monthWh) ? reading.monthWh : null,
      cumulativeWh: finite(reading.cumulativeWh) ? reading.cumulativeWh : null,
    };
    if (finite(dev.reading.watts) && dev.reading.watts >= 0) dev.powerCapable = true;
    dev.lastSeen = observedAt.toISOString();
    dev.lastError = null;
    const counter = this.store.counter(dev.id);
    const wasStarted = counter.started;
    const lateDuringInitialCohort = Boolean(this.initialEnergyCohort && !this.initialEnergyCohort.open && !dev._energyInitialCohort);
    const excludeLateBaseline = !wasStarted && (this.store.accountInitialized || lateDuringInitialCohort);
    const intervalStart = counter.lastIntervalAt || observedAt.toISOString();
    dev.totalWh = counter.update(dev.reading, observedAt, this.timeZone);
    if (excludeLateBaseline && !wasStarted) this.store.setAccountOffset(dev.id, dev.totalWh);
    this.store.recordInterval(dev.id, intervalStart, observedAt, counter.lastDeltaWh, dev.totalWh);
    counter.lastIntervalAt = observedAt.toISOString();
    this.store.record(dev.id, dev.reading, dev.totalWh);
    this.refreshEnergyDevices();
    this.writeDashboardSnapshot();
    if (this.stopped) {
      // A read already in flight during Homebridge shutdown can complete after
      // stop()'s final save. Persist that last sample rather than losing it.
      this.store.save(true);
      return;
    }
    if (dev._energySetupReady || dev.parent?._energySetupReady) void this.requestMatterSync();
  }

  async start() {
    // Capture every supported endpoint seen during the initial cache + network
    // discovery pass. The cohort is closed only after discovery has completed;
    // individual devices may finish setup and their first telemetry later.
    if (!this.store.accountInitialized) {
      this.initialEnergyCohort = {
        open: true,
        discoveryComplete: false,
        setupPending: new Set(),
        candidates: new Map(),
      };
    }
    // Publish the persisted account meter immediately on Homebridge launch.
    // Do not wait for a physical device poll: the lifetime counter is already
    // available from EnergyStore and must survive an offline device or empty LAN.
    await this.requestMatterSync();
    await super.start();
    if (!this.stopped && !this.historySaveTimer) {
      this.historySaveTimer = setInterval(() => this.store.save(), 60_000);
    }
  }

  stop() {
    clearInterval(this.historySaveTimer);
    this.historySaveTimer = null;
    // Mark the shared runtime stopped before final persistence and accessory teardown.
    // In-flight upstream polls may still finish; recordEnergySample() persists their
    // final sample synchronously instead of relying on the now-cleared save timer.
    super.stop();
    for (const handler of new Set([...this.garages.values(), ...this.handlers.values()])) handler.stop?.();
    for (const handler of this.hubAlarmSwitchHandlers.values()) handler.stop?.();
    for (const handler of this.hubAlarmHandlers.values()) handler.stop?.();
    this.store.save(true);
  }
  async setupHub(hub) {
    const override = this.overrides.get(hub.id);
    const originalAlarmSetting = override?.alarm;
    if (override) override.alarm = false; // the Energy Edition SecuritySystem replaces upstream's simple Switch
    try {
      await super.setupHub(hub);
    } finally {
      if (override) {
        if (originalAlarmSetting === undefined) delete override.alarm;
        else override.alarm = originalAlarmSetting;
      }
    }
    this.setupHubAlarm(hub, hub.info || {});
    hub.alarm = this.hubAlarmHandlers.get(hub.id) || null;
    if (hub.alarm && !hub.childHandlers.includes(hub.alarm)) hub.childHandlers.push(hub.alarm);
  }

  setupHubAlarm(hub, info = hub.info || {}) {
    if (this.stopped || !this.api.hap?.Categories || !this.api.platformAccessory) return;
    const preference = this.devicePreference(hub.id);
    const mode = preference.entity;
    const shouldPublishSwitch = mode === 'alarm' && preference.publishAlarmSwitch === true;
    let handler = this.hubAlarmHandlers.get(hub.id);
    let switchHandler = this.hubAlarmSwitchHandlers.get(hub.id);
    const switchId = `${hub.id}:siren-switch`;
    const removeAutomationSwitch = () => {
      handler?.setAutomationSwitch(null);
      switchHandler?.stop();
      this.hubAlarmSwitchHandlers.delete(hub.id);
      this.homeHandlers.delete(switchId);
      this.unregisterHomeAccessory(switchId);
      switchHandler = null;
    };
    if (preference.hidden || !['switch', 'alarm'].includes(mode)) {
      removeAutomationSwitch();
      handler?.stop();
      this.hubAlarmHandlers.delete(hub.id);
      this.homeHandlers.delete(hub.id);
      this.unregisterHomeAccessory(hub.id);
      return;
    }
    const Categories = this.api.hap.Categories;
    const Service = this.api.hap.Service;
    if (handler && handler.mode !== mode) {
      removeAutomationSwitch();
      handler.stop();
      this.hubAlarmHandlers.delete(hub.id);
      this.homeHandlers.delete(hub.id);
      handler = null;
    }
    if (!handler) {
      const category = mode === 'alarm' ? (Categories.ALARM_SYSTEM || Categories.SWITCH) : Categories.SWITCH;
      const accessory = this.accessoryFor(hub.id, preference.name || `${hub.name || hub.model || 'Tapo H100'} Siren`, category);
      accessory.category = category;
      if (mode === 'switch') {
        const stale = accessory.getService(Service.SecuritySystem);
        if (stale) accessory.removeService(stale);
      } else {
        const stale = accessory.getService(Service.Switch);
        if (stale) accessory.removeService(stale);
      }
      handler = new HubAlarmAccessory(this, accessory, hub, mode, info);
      handler.setInfo({ model: hub.model, serial: hub.mac, firmware: info.fw_ver });
      this.hubAlarmHandlers.set(hub.id, handler);
      this.homeHandlers.set(hub.id, handler);
    } else {
      handler.update(info);
    }
    handler.setReachable(true);
    if (shouldPublishSwitch) {
      if (switchHandler && switchHandler.alarmHandler !== handler) removeAutomationSwitch();
      if (!switchHandler) {
        // Reuse a cached accessory after Homebridge restarts; unregistering it
        // here would force the user to pair the automation switch again.
        const switchAccessory = this.accessoryFor(switchId, `${hub.name || hub.model || 'Tapo H100'} Siren Switch`, Categories.SWITCH);
        switchAccessory.category = Categories.SWITCH;
        const staleAlarm = switchAccessory.getService(Service.SecuritySystem);
        if (staleAlarm) switchAccessory.removeService(staleAlarm);
        switchHandler = new HubAlarmSwitchAccessory(this, switchAccessory, handler);
        this.hubAlarmSwitchHandlers.set(hub.id, switchHandler);
        this.homeHandlers.set(switchId, switchHandler);
      }
      handler.setAutomationSwitch(switchHandler);
      this.log.info(`${hub.name || hub.model || hub.id}: H100 siren automation switch is published as a separate HomeKit accessory.`);
    } else {
      // Also remove a cached accessory after a restart when no live handler
      // exists yet but the user has disabled the optional publication.
      removeAutomationSwitch();
    }
    this.log.info(`${hub.name || hub.model || hub.id}: H100 siren published in Apple Home as ${mode === 'switch' ? 'switch' : 'security system'}.`);
  }

  async energyStateChanged(dev, info) {
    await this.updateMatterDeviceState(dev, info);
  }

  async updateMatterDeviceState(dev, info) {
    // Existing Matter outlets should receive a fresh On/Off value as soon as
    // get_device_info (or a relay inventory row) is available. Do not infer Off
    // from a missing field, and leave the cache untouched on publication errors
    // so the regular Matter sync can retry it.
    if (!this.matterEnabled() || typeof info?.device_on !== 'boolean') return;
    const preference = this.devicePreference(dev.id);
    if (preference.hidden || !['auto', 'outlet'].includes(preference.entity) || dev.forceHomeKitFallback) return;
    const uuid = this.matterOutletUuid(dev);
    if (!this.matterRegistered.has(uuid)) return;
    const on = info.device_on;
    const previous = this.deviceMatterValues.get(uuid) || {};
    if (previous.on === on) return;
    try {
      await this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: on });
      this.deviceMatterValues.set(uuid, { ...previous, on });
    } catch (error) {
      this.log.debug((dev.name || dev.model || dev.id) + ': immediate Matter state update failed: ' + error.message);
    }
  }

  matterOutletUuid(dev) {
    const publishEnergy = this.config.publishEnergy !== false && this.config.matterEnergyMode === 'individual';
    const mode = publishEnergy ? 'individual-energy' : 'power-only';
    return this.api.hap.uuid.generate(`${PLUGIN}:${dev.id}:matter:OnOffOutlet:${mode}`);
  }

  async setMatterDevicePower(dev, on) {
    await dev.setInfo({ device_on: Boolean(on) });
    if (dev.info) dev.info.device_on = Boolean(on);
    const uuid = this.matterOutletUuid(dev);
    await this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: Boolean(on) });
    const previous = this.deviceMatterValues.get(uuid) || {};
    this.deviceMatterValues.set(uuid, { ...previous, on: Boolean(on) });
    this.log.info(`${dev.name || dev.model || dev.id}: switched ${on ? 'on' : 'off'} through Matter.`);
  }

  async syncMatterDeviceAccessories(wanted) {
    // configureAccessory() restores Matter endpoints before Tapo Hub loads its
    // cached devices and completes discovery. Keep those local device endpoints
    // wanted during that startup window; otherwise the first account-meter sync
    // would mistake an empty in-memory inventory for retired devices.
    if (!this.deviceDiscoveryReady) {
      for (const [uuid, accessory] of this.matterRestored) {
        if (accessory.context?.source === 'local-tapo-klap' &&
            accessory.context?.entity === 'outlet' && accessory.context?.deviceId) wanted.add(uuid);
      }
    }
    // Individual outlet endpoints belong exclusively to individual mode. In
    // account mode the aggregate meter is the sole energy publication surface;
    // returning here lets syncMatter() retire previously registered outlets
    // after discovery has confirmed the current device inventory.
    if (this.config.matterEnergyMode !== 'individual') return;
    const matter = this.api.matter;
    const outletType = matter?.deviceTypes?.OnOffOutlet;
    if (!outletType) return;
    for (const dev of [...this.devices.values(), ...this.relayDevices.values()]) {
      const outletEndpoint = dev.parent?.childCall ? METERED.has(dev.kind) : ['plug', 'switch'].includes(dev.kind);
      if (!outletEndpoint || dev.rec?.family === 'kasa') continue;
      const preference = this.devicePreference(dev.id);
      if (preference.hidden || !['auto', 'outlet'].includes(preference.entity)) continue;
      const uuid = this.matterOutletUuid(dev);
      const existing = this.matterRegistered.has(uuid);
      const restored = this.matterRestored.has(uuid);
      const knownEndpoint = existing || restored;
      // Keep a previously commissioned outlet in the wanted set while the
      // first post-restart telemetry sample is still pending. Otherwise the
      // generic stale-endpoint cleanup would unregister it before powerCapable
      // can be rediscovered by Tapo Hub's normal poll.
      if (knownEndpoint) wanted.add(uuid);
      if (dev.powerCapable !== true) continue;
      wanted.add(uuid);
      const previous = this.deviceMatterValues.get(uuid) || {};
      const hasConfirmedOn = typeof dev.info?.device_on === 'boolean';
      // A new outlet needs a confirmed On/Off value before commissioning.
      // An existing endpoint can still publish fresh power/energy while its
      // latest inventory omits device_on; preserve its last confirmed state.
      if (!hasConfirmedOn && !knownEndpoint) continue;
      const counter = this.store.counters.get(dev.id);
      // Declare cumulative energy at commissioning, as Tapo Hub does.
      // Matter's feature map is derived at registration; adding this attribute
      // only after the first baseline would leave the outlet without energy.
      const totalWh = Number.isFinite(dev.totalWh) ? dev.totalWh : counter?.totalWh;
      const energyMwh = Math.round(Math.max(0, Number.isFinite(totalWh) ? totalWh : 0) * 1000);
      const energy = { cumulativeEnergyImported: { energy: energyMwh } };
      const publishOutletEnergy = this.config.publishEnergy !== false && this.config.matterEnergyMode === 'individual';
      const hasEnergyBaseline = counter?.started === true;
      const on = hasConfirmedOn ? dev.info.device_on : previous.on;
      const power = { activePower: Number.isFinite(dev.reading?.watts) ? Math.round(dev.reading.watts * 1000) : null };
      const clusters = {
        onOff: { onOff: on },
        electricalPowerMeasurement: power,
        ...(publishOutletEnergy ? { electricalEnergyMeasurement: energy } : {}),
      };
      const accessory = {
        UUID: uuid,
        displayName: preference.name || dev.name || dev.model || 'Tapo outlet',
        deviceType: outletType,
        manufacturer: 'TP-Link',
        model: dev.model || 'Tapo plug',
        serialNumber: String(dev.mac || dev.rec?.mac || dev.id).replace(/[^0-9A-Za-z]/g, '').slice(0, 32),
        context: { deviceId: dev.id, ...(dev.parentId ? { parentId: dev.parentId } : {}), source: 'local-tapo-klap', entity: 'outlet' },
        clusters,
        handlers: { onOff: {
          on: async () => this.setMatterDevicePower(dev, true),
          off: async () => this.setMatterDevicePower(dev, false),
        } },
      };
      try {
        // A restored endpoint is already commissioned. If its first post-restart
        // inventory omits device_on, update only its independent telemetry and
        // leave the cached On/Off state untouched. Once On/Off is confirmed, the
        // normal registration path refreshes the endpoint and clears restoration.
        if (!existing && !(restored && (!hasConfirmedOn || (publishOutletEnergy && !hasEnergyBaseline)))) {
          await matter.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
          this.matterRegistered.add(uuid);
          this.matterCached.set(uuid, accessory);
          this.matterRestored.delete(uuid);
          this.log.info(`Registered Tapo device in Apple Home as Matter outlet: ${accessory.displayName}`);
        } else {
          if (hasConfirmedOn && previous.on !== on) await matter.updateAccessoryState(uuid, 'onOff', clusters.onOff);
          if (previous.power !== power.activePower) await matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', power);
          const now = Date.now();
          // Match Tapo Hub: cumulative energy is sent at most once per minute.
          // Keep the latest counter value pending until the next eligible update.
          if (publishOutletEnergy && hasEnergyBaseline && previous.energy !== energyMwh && now - (previous.energySentAt || 0) >= 60_000) {
            await matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', clusters.electricalEnergyMeasurement);
            previous.energy = energyMwh;
            previous.energySentAt = now;
          }
        }
        if (!preference.keepHomeKit) {
          this.unregisterHomeAccessory(dev.info?.device_id || dev.id);
          this.homeHandlers.delete(dev.id);
        }
        const values = { ...previous, on, power: power.activePower };
        if (publishOutletEnergy && (hasEnergyBaseline || !knownEndpoint)) {
          values.energy = knownEndpoint ? (previous.energy ?? energyMwh) : energyMwh;
          values.energySentAt = knownEndpoint ? (previous.energySentAt || 0) : 0;
        }
        this.deviceMatterValues.set(uuid, values);
      } catch (e) {
        this.log.warn(`${dev.name || dev.model || dev.id}: could not publish Matter outlet: ${e.message}`);
        dev.forceHomeKitFallback = true;
        if (dev.isRelay && dev.parent?.relays) {
          try { await dev.parent.relays.apply(await dev.parent.getChildren()); } catch (fallbackError) {
            this.log.warn(`${dev.name || dev.model || dev.id}: HomeKit relay fallback failed: ${fallbackError.message}`);
          }
        } else {
          dev.ready = false;
          try { await this.setupDevice(dev, dev.info || {}); } catch (fallbackError) {
            this.log.warn(`${dev.name || dev.model || dev.id}: HomeKit outlet fallback failed: ${fallbackError.message}`);
          }
        }
      }
    }
  }

  matterEnabled() {
    const enabled = typeof this.api.isMatterEnabled === 'function'
      ? this.api.isMatterEnabled()
      : Boolean(this.api.matter);
    return Boolean(enabled && this.api.matter);
  }

  writeDashboardSnapshot() {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const devices = [...this.devices.values(), ...this.relayDevices.values()].map(dev => ({
        id: dev.id,
        name: dev.name || dev.model || dev.id,
        model: dev.model || null,
        ip: dev.ip || null,
        online: Boolean(dev.reading),
        lastSeen: dev.lastSeen || null,
        lastError: dev.lastError || null,
        powerCapable: dev.powerCapable === true,
        watts: Number.isFinite(dev.reading?.watts) ? dev.reading.watts : null,
        voltage: Number.isFinite(dev.reading?.voltage) ? dev.reading.voltage : null,
        current: Number.isFinite(dev.reading?.current) ? dev.reading.current : null,
        todayWh: Number.isFinite(dev.reading?.todayWh) ? dev.reading.todayWh : null,
        monthWh: Number.isFinite(dev.reading?.monthWh) ? dev.reading.monthWh : null,
        cumulativeWh: Number.isFinite(dev.reading?.cumulativeWh) ? dev.reading.cumulativeWh : null,
        totalWh: Number.isFinite(dev.totalWh) ? dev.totalWh : (this.store.counters.get(dev.id)?.totalWh ?? null),
      }));
      const counters = [...this.store.counters.values()];
      const totalWh = counters.reduce((sum, counter) => sum + (counter.started && Number.isFinite(counter.totalWh)
        ? Math.max(0, counter.totalWh - (Number.isFinite(counter.accountOffsetWh) ? counter.accountOffsetWh : 0)) : 0), 0);
      const powerDevices = devices.filter(dev => dev.powerCapable);
      const powerComplete = powerDevices.length > 0 && powerDevices.every(dev => dev.online && Number.isFinite(dev.watts));
      const energyDevices = devices.filter(dev => this.store.counters.get(dev.id)?.started);
      const todayComplete = energyDevices.length > 0 && energyDevices.every(dev => Number.isFinite(dev.todayWh));
      const monthComplete = energyDevices.length > 0 && energyDevices.every(dev => Number.isFinite(dev.monthWh));
      const todayWh = todayComplete ? energyDevices.reduce((sum, dev) => sum + dev.todayWh, 0) : null;
      const monthWh = monthComplete ? energyDevices.reduce((sum, dev) => sum + dev.monthWh, 0) : null;
      const snapshot = {
        updatedAt: new Date().toISOString(),
        timeZone: this.timeZone,
        devices,
        homeDevices: [...this.homeDevices.values()].filter(dev => !dev.relayBox?.size).map(dev => ({ id: dev.id, name: dev.name || dev.model || dev.id, model: dev.model || null, ip: dev.ip || null, online: Boolean(dev.lastSeen && !dev.lastError), lastError: dev.lastError || null, kind: dev.kind || kindOf(dev.rec || dev) })),
        relayChildren: [...this.relayDevices.values()].map(relay => ({ id: relay.id, name: relay.name || relay.model || relay.id, model: relay.model || null, ip: relay.ip || null, online: Boolean(relay.reading), lastError: relay.lastError || null, kind: relay.kind, powerCapable: relay.powerCapable === true, parentId: relay.parentId, parentName: relay.parent?.name || relay.parent?.model || relay.parentId, isRelayChild: true, watts: Number.isFinite(relay.reading?.watts) ? relay.reading.watts : null })),
        hubs: [...this.hubs.values()].map(hub => ({ id: hub.id, name: hub.name || hub.model, model: hub.model, ip: hub.ip, online: !hub.lastChildrenError, lastError: hub.lastChildrenError || null })),
        hubChildren: [...this.hubChildren.values()],
        totals: {
          deviceCount: devices.length,
          onlineCount: devices.filter(dev => dev.online).length,
          totalWh,
          todayWh,
          monthWh,
          activePowerW: powerComplete ? powerDevices.reduce((sum, dev) => sum + dev.watts, 0) : null,
          powerComplete,
        },
      };
      const target = path.join(this.directory, 'dashboard.json');
      const temporary = `${target}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 });
      fs.renameSync(temporary, target);
    } catch (e) {
      this.log.debug(`Could not save dashboard snapshot: ${e.message}`);
    }
  }

  async requestMatterSync() {
    if (this.matterSyncPromise) {
      this.matterSyncPending = true;
      return this.matterSyncPromise;
    }
    const run = async () => {
      do {
        this.matterSyncPending = false;
        try {
          await this.syncMatter();
        } catch (error) {
          this.log.warn(`Matter publishing: ${error.message}`);
        }
      } while (this.matterSyncPending && !this.stopped);
    };
    this.matterSyncPromise = run().finally(() => {
      this.matterSyncPromise = null;
      if (this.matterSyncPending && !this.stopped) void this.requestMatterSync();
    });
    return this.matterSyncPromise;
  }

  async syncMatter() {
    const matter = this.api.matter;
    if (!matter || !this.matterEnabled()) return;

    const type = matter.deviceTypes?.ElectricalMeter;
    if (!type) {
      this.log.error('This Homebridge Matter API does not expose ElectricalMeter; the virtual energy-company meter cannot be registered.');
      return;
    }

    // One virtual electricity account, following the same Matter model as Evergy.
    // Individual Tapo counters remain separate in EnergyStore; only their totals
    // are combined for the account-level meter shown in Apple Home.
    // Match Evergy: each account owns a stable, account-scoped Matter meter identity.
    const uuid = this.api.hap.uuid.generate(`${PLUGIN}:${this.utilityAccount.account.id}:matter:ElectricalMeter`);
    const matterEnergyMode = this.config.matterEnergyMode === 'individual' ? 'individual' : 'account';
    const publishEnergy = this.config.publishEnergy !== false;
    const publishAccountEnergy = publishEnergy && matterEnergyMode === 'account';
    const meterPublicationMode = publishAccountEnergy ? 'account-energy' : 'power-only';
    const restoredMeter = this.matterRestored.get(uuid);
    const previousMeterMode = this.lastMatterValues.get(uuid)?.publicationMode ||
      restoredMeter?.context?.matterEnergyPublicationMode ||
      (this.config.publishEnergy !== false && matterEnergyMode === 'account' ? 'account-energy' : 'legacy-unknown');
    // Matter feature maps are fixed when an endpoint is commissioned. Recreate
    // the same account endpoint when its cumulative-energy feature is toggled.
    if ((this.matterRegistered.has(uuid) || restoredMeter) && previousMeterMode !== meterPublicationMode) {
      await matter.unregisterPlatformAccessories(PLUGIN, PLATFORM, [restoredMeter || { UUID: uuid }]);
      this.matterRestored.delete(uuid);
      this.matterRegistered.delete(uuid);
      this.lastMatterValues.delete(uuid);
    }
    const counters = [...this.store.counters.values()];
    const hasEnergy = counters.some(counter => counter.started && Number.isFinite(counter.totalWh));
    const totalWh = counters.reduce((sum, counter) =>
      sum + (counter.started && Number.isFinite(counter.totalWh)
        ? Math.max(0, counter.totalWh - (Number.isFinite(counter.accountOffsetWh) ? counter.accountOffsetWh : 0))
        : 0), 0);
    const observationTimes = counters
      .filter(counter => counter.started && Number.isFinite(counter.totalWh))
      .map(counter => Date.parse(counter.lastIntervalAt))
      .filter(Number.isFinite);
    // The aggregate value is only as current as its oldest contributing device.
    const energyEndTimestamp = observationTimes.length
      ? Math.floor(Math.min(...observationTimes) / 1000)
      : Math.floor(Date.now() / 1000);
    const powerDevices = [...this.devices.values(), ...this.relayDevices.values()].filter(dev => dev.powerCapable === true);
    const liveReadings = powerDevices
      .map(dev => dev.reading)
      .filter(reading => reading && Number.isFinite(reading.watts) && reading.watts >= 0);
    // Never publish a deceptively low whole-home total when a known meter is offline.
    const powerComplete = powerDevices.length > 0 && liveReadings.length === powerDevices.length;
    const activePowerW = liveReadings.reduce((sum, reading) => sum + reading.watts, 0);
    const publishPower = this.config.publishPower !== false;
    const canPublishPower = publishPower && powerComplete;
    const canPublishAccountEnergy = publishAccountEnergy && hasEnergy;

    const hasExistingMeter = this.matterRestored.has(uuid) || this.matterRegistered.has(uuid);
    const keepPowerMeter = publishPower && (powerDevices.length > 0 || hasExistingMeter);
    // Like Evergy, never create an energy meter with a null initial cumulative
    // reading. Some Matter controllers do not discover the energy measurement
    // when it is null at commissioning. If a previously registered meter loses
    // its local baseline temporarily, preserve its last energy value instead.
    // Do not commission a new ElectricalMeter before its cumulative-energy
    // attribute exists. Evergy likewise waits for a real account read. A
    // restored meter with no local baseline is retained untouched until data
    // becomes available, rather than being re-registered with a partial shape.
    const shouldPublishMeter = canPublishAccountEnergy || (!publishAccountEnergy && keepPowerMeter) ||
      (this.matterRegistered.has(uuid) && (publishAccountEnergy || publishPower));
    const preserveRestoredMeter = this.matterRestored.has(uuid) && hasExistingMeter &&
      publishAccountEnergy && !canPublishAccountEnergy;
    const wanted = new Set();
    if (preserveRestoredMeter) wanted.add(uuid);
    if (shouldPublishMeter) {
      wanted.add(uuid);
      const energy = {
        cumulativeEnergyImported: {
          energy: Math.round(totalWh * 1000),
          endTimestamp: energyEndTimestamp,
        },
      };
      // Match Evergy's ElectricalMeter feature declaration: only activePower
      // is advertised. Voltage/current are per-circuit values and are not
      // meaningful for this aggregate account meter.
      const power = {
        activePower: canPublishPower ? Math.round(activePowerW * 1000) : null,
      };
      const clusters = {
        // ElectricalMeter requires both measurement clusters. When energy
        // publication is disabled, keep the mandatory EEM cluster present
        // but do not supply a cumulative reading or send energy updates.
        electricalEnergyMeasurement: canPublishAccountEnergy ? energy : {},
        electricalPowerMeasurement: power,
      };

      if (!this.matterRegistered.has(uuid)) {
        const accessory = {
          UUID: uuid,
          displayName: this.meterIdentity.displayName,
          deviceType: type,
          manufacturer: this.meterIdentity.manufacturer,
          model: this.meterIdentity.model,
          serialNumber: this.meterIdentity.serialNumber,
          context: {
            virtualMeter: true,
            source: 'local-tapo-klap',
            utility: { id: this.utilityAccount.utility.id, name: this.utilityAccount.utility.name },
            electricityAccount: {
              id: this.utilityAccount.account.id,
              number: this.utilityAccount.account.number,
              label: this.utilityAccount.account.label,
              type: this.utilityAccount.account.type,
              status: this.utilityAccount.account.status,
              createdAt: this.utilityAccount.account.createdAt,
              authentication: this.utilityAccount.account.authentication,
            },
            matterEnergyPublicationMode: meterPublicationMode,
            electricityMeter: {
              id: this.utilityAccount.meter.id,
              accountId: this.utilityAccount.meter.accountId,
              type: this.utilityAccount.meter.type,
              status: this.utilityAccount.meter.status,
              serialNumber: this.utilityAccount.meter.serialNumber,
            },
          },
          clusters,
        };
        await matter.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        this.matterRegistered.add(uuid);
        this.matterCached.set(uuid, accessory);
        if (this.matterRestored.has(uuid)) {
          this.matterRestored.delete(uuid);
          if (canPublishAccountEnergy) {
            await matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', energy);
            this.lastMatterValues.set(uuid, { energy: energy.cumulativeEnergyImported.energy, endTimestamp: energy.cumulativeEnergyImported.endTimestamp, power: power.activePower, publicationMode: meterPublicationMode });
          } else {
            this.lastMatterValues.set(uuid, { energy: null, power: power.activePower, publicationMode: meterPublicationMode });
          }
          await matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', power);
        } else {
          this.lastMatterValues.set(uuid, {
            energy: canPublishAccountEnergy ? energy.cumulativeEnergyImported.energy : null,
            endTimestamp: canPublishAccountEnergy ? energy.cumulativeEnergyImported.endTimestamp : null,
            power: power.activePower,
            publicationMode: meterPublicationMode,
          });
          this.log.info(`Registered virtual Matter electricity account: ${accessory.displayName}`);
        }
      } else {
        // Avoid emitting duplicate cumulative-energy events when the value is
        // unchanged. Power updates are likewise sent only when their value changes.
        const previous = this.lastMatterValues.get(uuid) || {};
        // Evergy refreshes the full energy measurement on every successful read.
        // Suppress duplicate reports only when BOTH the value and observation
        // timestamp are unchanged. A newer endTimestamp is meaningful even if
        // the cumulative total did not move during this polling interval.
        if (canPublishAccountEnergy && (
          previous.energy !== energy.cumulativeEnergyImported.energy ||
          previous.endTimestamp !== energy.cumulativeEnergyImported.endTimestamp
        )) {
          await matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', energy);
        }
        if (previous.power !== power.activePower) {
          await matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', power);
        }
        this.lastMatterValues.set(uuid, {
          energy: canPublishAccountEnergy ? energy.cumulativeEnergyImported.energy : previous.energy ?? null,
          endTimestamp: canPublishAccountEnergy ? energy.cumulativeEnergyImported.endTimestamp : previous.endTimestamp ?? null,
          power: power.activePower,
          publicationMode: meterPublicationMode,
        });
      }
    }

    // Optional side-by-side experiment: publish the same aggregate readings
    // as an ElectricalSensor with its own stable UUID. This is deliberately
    // separate from the production ElectricalMeter so Apple Home can compare
    // the two Matter device types without changing the existing meter.
    const sensorUuid = this.api.hap.uuid.generate(`${PLUGIN}:electric-account:matter:ElectricalSensor:test:${meterPublicationMode}`);
    const sensorType = matter.deviceTypes?.ElectricalSensor;
    const hasExistingSensor = this.matterRestored.has(sensorUuid) || this.matterRegistered.has(sensorUuid);
    // This comparison accessory is enabled by default for the beta experiment.
    // Explicit false disables it. Keep it registered while either energy or
    // power publication is enabled, even if its first energy baseline is not
    // ready yet; the power cluster can be commissioned independently.
    const sensorTestEnabled = this.config.publishElectricalSensorTest === true;
    const shouldPublishSensor = sensorTestEnabled &&
      ((publishAccountEnergy && hasEnergy) || keepPowerMeter ||
        (hasExistingSensor && (publishAccountEnergy || publishPower)));

    if (sensorTestEnabled && !sensorType) {
      this.log.warn('ElectricalSensor test is enabled, but this Homebridge Matter API does not expose ElectricalSensor.');
    } else if (sensorTestEnabled && !shouldPublishSensor) {
      this.log.info('ElectricalSensor test is enabled, but no energy or power publication is enabled; accessory registration is skipped.');
    } else if (shouldPublishSensor) {
      wanted.add(sensorUuid);
      const energyValue = canPublishAccountEnergy ? Math.round(totalWh * 1000) : null;
      const sensorEnergy = {
        cumulativeEnergyImported: {
          energy: energyValue,
          endTimestamp: energyEndTimestamp,
        },
      };
      const sensorPower = {
        activePower: canPublishPower ? Math.round(activePowerW * 1000) : null,
      };
      const sensorClusters = {
        electricalEnergyMeasurement: canPublishAccountEnergy ? sensorEnergy : {},
        electricalPowerMeasurement: sensorPower,
      };

      if (!this.matterRegistered.has(sensorUuid)) {
        const accessory = {
          UUID: sensorUuid,
          displayName: `${this.config.meterName || 'Electricity'} (ElectricalSensor test)`,
          deviceType: sensorType,
          manufacturer: this.config.companyName || 'Tapo Energy',
          model: 'ElectricalSensor comparison test',
          serialNumber: 'TAPO-ENERGY-SENSOR-TEST',
          context: { virtualMeter: true, experimental: true, source: 'local-tapo-klap', matterEnergyPublicationMode: meterPublicationMode },
          clusters: sensorClusters,
        };
        await matter.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        this.matterRegistered.add(sensorUuid);
        this.matterCached.set(sensorUuid, accessory);
        if (this.matterRestored.has(sensorUuid)) {
          this.matterRestored.delete(sensorUuid);
          if (canPublishAccountEnergy) {
            await matter.updateAccessoryState(sensorUuid, 'electricalEnergyMeasurement', sensorEnergy);
          }
          await matter.updateAccessoryState(sensorUuid, 'electricalPowerMeasurement', sensorPower);
        } else {
          this.log.info(`Registered experimental Matter ElectricalSensor comparison accessory: ${accessory.displayName}; energy baseline: ${canPublishAccountEnergy ? 'available' : 'waiting'}, power: ${canPublishPower ? 'available' : 'waiting'}`);
        }
      } else {
        if (canPublishAccountEnergy) {
          await matter.updateAccessoryState(sensorUuid, 'electricalEnergyMeasurement', sensorEnergy);
        }
        await matter.updateAccessoryState(sensorUuid, 'electricalPowerMeasurement', sensorPower);
      }
    }

    // Individual Tapo outlets are separate Matter accessories. Their state and
    // publication preferences never alter the account-level ElectricalMeter.
    await this.syncMatterDeviceAccessories(wanted);

    // Remove legacy per-device Matter meters from earlier versions. Their
    // individual readings and historical counters remain stored locally.
    for (const [restoredUuid, accessory] of this.matterRestored) {
      if (!wanted.has(restoredUuid)) {
        await matter.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        this.matterRestored.delete(restoredUuid);
        this.matterCached.delete(restoredUuid);
      }
    }
    for (const registeredUuid of [...this.matterRegistered]) {
      if (!wanted.has(registeredUuid)) {
        await matter.unregisterPlatformAccessories(PLUGIN, PLATFORM, [{ UUID: registeredUuid }]);
        this.matterRegistered.delete(registeredUuid);
        this.matterCached.delete(registeredUuid);
      }
    }
  }
  refreshEnergyDevices() {
    this.relayDevices.clear();
    this.hubs.clear();
    this.hubChildren.clear();
    for (const parent of this.devices.values()) {
      parent.model = parent.model || parent.rec?.model;
      parent.mac = parent.mac || parent.rec?.mac;
      if (parent.kind === 'hub') {
        this.hubs.set(parent.id, parent);
        for (const handler of parent.childHandlers || []) {
          const child = handler.lastChild || handler.child || null;
          if (!handler.childId || !child) continue;
          this.hubChildren.set(handler.childId, {
            ...child,
            id: handler.childId,
            hubId: parent.id,
            hubName: parent.name || parent.model || 'Tapo hub',
            name: child.nickname || child.model || handler.childId,
            model: child.model || 'Tapo child device',
            online: handler.reachable !== false && child.status !== 'offline' && !parent.away && !parent.refused,
          });
        }
      }
      for (const relay of parent.relays?.relays?.values?.() || []) {
        relay.parentId = parent.id;
        relay.isRelay = true;
        relay.model = relay.model || relay.rec?.model || parent.rec?.model;
        relay.mac = relay.mac || parent.rec?.mac;
        relay.name = relay.info?.nickname || parent.info?.nickname || relay.model || relay.id;
        this.attachEnergy(relay);
        this.relayDevices.set(relay.id, relay);
      }
    }
  }

  unregisterHomeAccessory(deviceId) {
    this.unregister(this.uuid(deviceId), 'is now in Apple Home through Matter: removed its HomeKit copy');
  }

  dropMatter(match) {
    const affected = new Set([...this.matterCached].filter(([, accessory]) => match(accessory.context || {})).map(([uuid]) => uuid));
    super.dropMatter(match);
    for (const uuid of affected) {
      this.matterRestored.delete(uuid);
      this.matterRegistered.delete(uuid);
      this.lastMatterValues.delete(uuid);
      this.deviceMatterValues.delete(uuid);
    }
    if (affected.size) void this.requestMatterSync();
  }

  removeStaleMatter() {
    if (!this.matterOn()) return;
    for (const [uuid, accessory] of this.matterCached) {
      if (accessory.context?.source === 'local-tapo-klap' ||
          accessory.context?.virtualMeter || accessory.context?.experimental) continue;
      const id = accessory.context?.deviceId;
      if (id && this.wantsMatter(id)) continue;
      this.matterCached.delete(uuid);
      Promise.resolve(this.api.matter.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]))
        .then(() => this.log.info(`Removed "${accessory.displayName}" from Matter.`))
        .catch(error => this.log.debug(`Matter unregister: ${error.message || error}`));
    }
  }

  async setupMatterPlug(dev, info, options) {
    // Keep Tapo outlets on the Energy Edition feature map; Kasa stays on the
    // upstream MatterPlug implementation and its native Kasa energy reader.
    if (dev.rec?.family === 'kasa') return super.setupMatterPlug(dev, info, options);
    return false;
  }

  async poll(dev) {
    await super.poll(dev);
    if (this.stopped) return;
    if (dev.info && !dev.away && !dev.refused) {
      dev.name = dev.info.nickname || dev.model || dev.id;
      dev.lastSeen = new Date().toISOString();
      dev.lastError = null;
      await this.updateMatterDeviceState(dev, dev.info);
    } else if (dev.away || dev.refused) {
      dev.lastError = dev.lastError || (dev.refused ? 'local login needs attention' : 'device unavailable');
    }
    for (const relay of dev.relays?.relays?.values?.() || []) {
      await this.updateMatterDeviceState(relay, relay.info);
    }
    this.refreshEnergyDevices();
    this.writeDashboardSnapshot();
  }

}

module.exports = { TapoEnergyRuntime, PLUGIN, PLATFORM, configuredAccounts };
