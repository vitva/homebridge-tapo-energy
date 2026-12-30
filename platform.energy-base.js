'use strict';

const path = require('node:path');
const { TapoHubPlatform, PLUGIN, PLATFORM } = require('./platform.base');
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
 * Energy Edition adapter around the pinned Tapo Hub beta.3 runtime.
 *
 * The upstream platform owns discovery, device identity, transport selection,
 * per-device scheduling/retries, HomeKit accessories, hub lifecycle and relays.
 * This class adds only Energy Edition storage/accounting and its extra controls.
 */
class TapoEnergyRuntime extends TapoHubPlatform {
  constructor(log, config, api) {
    const raw = config || {};
    const accounts = configuredAccounts(raw);
    super(log, { ...raw, accounts }, api);

    // cleanSettings() belongs to Tapo Hub. Keep Energy Edition-only settings
    // alongside the cleaned upstream settings rather than dropping them.
    this.config = { ...this.config, ...raw, accounts };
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
    this.energyWrapped = new WeakSet();
    this.historySaveTimer = null;
  }

  configureMatterAccessory(accessory) {
    super.configureMatterAccessory(accessory);
    if (accessory?.context?.virtualMeter || accessory?.context?.experimental) {
      this.matterRestored.set(accessory.UUID, accessory);
    }
  }

  devicePreference(deviceId) {
    return getDevicePreference(this.devicePreferences, deviceId);
  }

  /** Individual outlet publication is an Energy Edition mode; account mode uses one aggregate meter. */
  wantsMatter(deviceId) {
    if (this.config.matterEnergyMode !== 'individual') return false;
    if (this.config.publishEnergy === false && this.config.publishPower === false) return false;
    const pref = this.devicePreference(deviceId);
    return !pref.hidden && ['auto', 'outlet'].includes(pref.entity);
  }

  upsertDevice(rec) {
    const dev = super.upsertDevice(rec);
    if (dev) {
      if (dev.kind === 'hub') this.hubs.set(dev.id, dev);
      this.attachEnergy(dev);
    }
    return dev;
  }

  async setupDevice(dev, info) {
    this.attachEnergy(dev);
    const result = await super.setupDevice(dev, info);
    if (dev.relays?.relays) {
      for (const relay of dev.relays.relays.values()) this.attachEnergy(relay);
    }
    return result;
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
    dev.getEnergy = async (...args) => {
      const reading = dev.parent?.childCall
        ? await original(...args)
        : (dev.rec?.family === 'kasa' ? await original(...args) : await this.readTapoEnergy(dev, original, args));
      this.recordEnergySample(dev, reading);
      return reading;
    };
  }

  async readTapoEnergy(dev, original, args) {
    // Hub child relays and Kasa endpoints have their own protocol-specific
    // readers. Tapo plugs/switches use the richer local telemetry endpoints.
    if (dev.parent?.childCall || dev.rec?.family === 'kasa') return original(...args);
    const usage = await dev.request('get_energy_usage');
    let emeter = {};
    try {
      emeter = await dev.request('get_emeter_data');
      dev.emeterSupported = true;
    } catch (error) {
      dev.emeterSupported = false;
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
    const voltageRaw = [emeter.voltage_mv, usage.voltage_mv, usage.voltage, usage.current_voltage, dev.info?.voltage].find(finite);
    const currentRaw = [emeter.current_ma, usage.current_ma, usage.current].find(finite);
    const voltage = voltageRaw === undefined ? null
      : finite(emeter.voltage_mv) ? emeter.voltage_mv / 1000
        : finite(usage.voltage_mv) ? usage.voltage_mv / 1000 : voltageRaw;
    const current = currentRaw === undefined ? null
      : finite(emeter.current_ma) ? emeter.current_ma / 1000
        : finite(usage.current_ma) ? usage.current_ma / 1000 : currentRaw;
    return { watts, todayWh, monthWh, voltage, current };
  }

  recordEnergySample(dev, reading) {
    const finite = value => typeof value === 'number' && Number.isFinite(value);
    if (!reading || (!finite(reading.watts) && !finite(reading.todayWh) &&
        !finite(reading.monthWh) && !finite(reading.voltage))) {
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
    };
    if (finite(dev.reading.watts) && dev.reading.watts >= 0) dev.powerCapable = true;
    dev.lastSeen = observedAt.toISOString();
    dev.lastError = null;
    const counter = this.store.counter(dev.id);
    const wasStarted = counter.started;
    const excludeLateBaseline = !wasStarted && this.store.accountInitialized;
    const intervalStart = counter.lastIntervalAt || observedAt.toISOString();
    dev.totalWh = counter.update(dev.reading, observedAt, this.timeZone);
    if (excludeLateBaseline && !wasStarted) this.store.setAccountOffset(dev.id, dev.totalWh);
    this.store.recordInterval(dev.id, intervalStart, observedAt, counter.lastDeltaWh, dev.totalWh);
    counter.lastIntervalAt = observedAt.toISOString();
    this.store.record(dev.id, dev.reading, dev.totalWh);
  }

  async start() {
    await super.start();
    if (!this.stopped && !this.historySaveTimer) {
      this.historySaveTimer = setInterval(() => this.store.save(), 60_000);
    }
  }

  stop() {
    clearInterval(this.historySaveTimer);
    this.historySaveTimer = null;
    for (const handler of this.hubAlarmSwitchHandlers.values()) handler.stop?.();
    for (const handler of this.hubAlarmHandlers.values()) handler.stop?.();
    this.store.save(true);
    super.stop();
  }
}

module.exports = { TapoEnergyRuntime, PLUGIN, PLATFORM, configuredAccounts };
