'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { discover, isTapoHub } = require('./lib/discovery');
const { KlapTransport } = require('./lib/transport/klap');
const { TpapTransport } = require('./lib/transport/tpap');
const { AesTransport } = require('./lib/transport/aes');
const { EnergyStore } = require('./lib/energy');
const { resolveTimeZone } = require('./lib/time-zone');
const { createUtilityAccount } = require('./lib/utility-account');
const { normalizeDevicePreferences, getDevicePreference } = require('./lib/device-preferences');
const { createHomeDevice, kindOf } = require('./lib/home-device');
const { HubWatcher } = require('./lib/hubwatch');
const { PlugAccessory } = require('./accessories/plug');
const { BulbAccessory } = require('./accessories/bulb');
const { ButtonAccessory, MotionAccessory } = require('./accessories/sensors');
const { ContactAccessory, LeakAccessory, ClimateAccessory, PresenceAccessory, HubAlarmAccessory, HubAlarmSwitchAccessory } = require('./accessories/hub-devices');
const { SimpleAccessory } = require('./accessories/simple');
const { GarageAccessory } = require('./accessories/garage');
const { RelayAccessory, BlindAccessory } = require('./accessories/relay');
const { FanAccessory } = require('./accessories/fan');
const { DeviceScheduler } = require('./lib/device-scheduler');
const { Relay, relayKind, usedRelays, relayNames, mayHaveRelays, METERED } = require('./lib/relay-box');
const { sanitize: sanitizeRelayLog, changes: relayChanges } = require('./lib/relay-log');
const { FastLane, normSerial } = require('./lib/matter/fastlane');
const PLUGIN = 'homebridge-tapo-energy', PLATFORM = 'TapoEnergy';
function relayStateAvailable(kind, child) {
  // A hub may return a child record without the actual state. Treat that as
  // unavailable instead of leaving a previous On/Off or shutter state visible.
  return kind === 'blind'
    ? ['open', 'close', 'stop', 'pause'].includes(child.motor_status)
    : typeof child.device_on === 'boolean';
}
function decodeTapoText(value) {
  if (typeof value !== 'string' || !value) return value || '';
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    return /^[A-Za-z0-9+/=]+$/.test(value) && !decoded.includes('\ufffd') ? decoded : value;
  } catch { return value; }
}

// Keep independent devices moving in parallel without flooding a small Homebridge host.
async function mapWithConcurrency(items, limit, worker) {
  const list = Array.from(items || []);
  if (!list.length) return;
  let next = 0;
  const count = Math.min(list.length, Math.max(1, Number(limit) || 1));
  await Promise.all(Array.from({ length: count }, async () => {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      await worker(list[index], index);
    }
  }));
}
class TapoEnergyPlatform {
  constructor(log, config, api) {
    this.log = log; this.config = config || {}; this.api = api;
    this.devices = new Map(); this.homeDevices = new Map(); this.relayDevices = new Map(); this.hubs = new Map(); this.hubChildren = new Map(); this.matterRestored = new Map(); this.matterRegistered = new Set();
    this.cachedAccessories = new Map(); this.homeHandlers = new Map(); this.hubWatchers = new Map(); this.hubAlarmHandlers = new Map(); this.hubAlarmSwitchHandlers = new Map(); this.garages = new Map();
    this.fastLane = null; this.fastLaneHandlers = new Map();
    this.lastMatterValues = new Map();
    this.deviceMatterValues = new Map();
    this.devicePreferences = normalizeDevicePreferences(this.config.devices);
    this.relayLog = this.config.relayLog !== false;
    this.relayTraced = new Set();
    this.stopped = false; this.busy = false; this.homeStateBusy = false; this.matterPowerBusy = false;
    this.deviceReadBusy = new Set();
    this.pollConcurrency = 3;
    // Device state and energy are refreshed on the 10-second cycle; network discovery is deliberately slower.
    this.discoveryIntervalMs = 120000;
    this.lastDiscoveryAt = 0;
    // Match Tapo Hub's default telemetry cadence: Matter outlets every 10 s,
    // other devices every 30 s. The scheduler ticks at the faster interval and
    // each device is sampled only when its own deadline is due.
    this.matterPollIntervalMs = Math.max(10, Number(this.config.matterPollSeconds) || 10) * 1000;
    this.nonMatterPollIntervalMs = Math.max(10, Number(this.config.pollSeconds) || 30) * 1000;
    this.pollIntervalMs = Math.min(this.matterPollIntervalMs, this.nonMatterPollIntervalMs);
    this.deviceTelemetryAt = new Map();
    this.relayTelemetryAt = new Map();
    // One independent polling loop per metered device, matching Tapo Hub beta.3.
    this.deviceScheduler = new DeviceScheduler({
      poll: dev => this.pollScheduledDevice(dev),
      intervalFor: dev => dev.hasStates === true ? 1500 : (dev.hasStates === false ? 60000 : 3000),
      retryFor: (dev, failures) => {
        if (['NO_ACCOUNT', 'WRONG_LOGIN', 'BRIDGE_FULL'].includes(dev.lastErrorCode)) return 10 * 60 * 1000;
        if (dev.lastErrorCode === 'LOGIN_CHANGED') return 5000;
        return Math.min(30000, 3000 * (2 ** Math.min(failures, 4)));
      },
      onError: (error, dev, failures) => {
        if (dev.lastErrorCode === 'LOGIN_CHANGED' || dev.lastErrorCode === 'REFUSED' || failures >= 2) this.lastDiscoveryAt = 0;
        if (failures >= 2) this.markDeviceAway(dev, error);
        else this.log.debug((dev.name || dev.model || dev.id) + ': first poll failure: ' + error.message);
      },
      isStopped: () => this.stopped,
    });
    // Kept injectable so discovery lifecycle can be tested without LAN hardware.
    this.discover = discover;
    this.directory = path.join(api.user.storagePath(), 'tapo-energy');
    this.deviceCacheFile = path.join(this.directory, 'devices.json');
    // Resolve once on the Homebridge host so counters, dashboard and chart labels
    // always use the same calendar, regardless of the browser's own timezone.
    this.timeZone = resolveTimeZone(this.config.timeZone);
    this.store = new EnergyStore(this.directory, { timeZone: this.timeZone });
    this.utilityAccount = createUtilityAccount(this.directory, this.config);
    this.meterIdentity = this.utilityAccount.meterIdentity;
    const legacyAccounts = (this.config.accounts || []).filter(a => a && a.email && a.password);
    const email = String(this.config.email || '').trim();
    const password = String(this.config.password || '');
    this.accounts = legacyAccounts.length ? legacyAccounts.map(a => ({ email: String(a.email).trim(), password: String(a.password) })) : (email && password ? [{ email, password }] : []);
    this.hosts = Array.isArray(this.config.hosts) ? this.config.hosts : String(this.config.hosts || '').split(/[\s,;]+/).filter(Boolean);
    if (!this.accounts.length) this.log.error('Configure the Tapo account email and password. Credentials are used only for local device authentication (KLAP, TPAP or AES); no Tapo cloud login is performed.');
    api.on('didFinishLaunching', () => this.start().catch(e => this.log.error(`Startup failed: ${e.message}`)));
    api.on('shutdown', () => this.stop());
  }
  createTransport(rec) {
    const options = { host: rec.ip, port: rec.port, accounts: this.accounts, mac: rec.mac, owner: rec.owner };
    if (rec.protocol === 'tpap') {
      return new TpapTransport({ ...options, tls: rec.https, pake: rec.pake, userHash: rec.userHash });
    }
    if (rec.protocol === 'aes') return new AesTransport({ ...options, loginVersion: rec.loginVersion });
    return new KlapTransport(options);
  }
  configureAccessory(accessory) { this.cachedAccessories.set(accessory.UUID, accessory); }
  configureMatterAccessory(accessory) { this.matterRestored.set(accessory.UUID, accessory); }
  devicePreference(deviceId) { return getDevicePreference(this.devicePreferences, deviceId); }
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
    if (dev.isRelay) {
      await dev.setInfo({ device_on: Boolean(on) });
    } else {
      const response = await dev.transport.send({ method: 'set_device_info', params: { device_on: Boolean(on) } }, { priority: 'control' });
      if (!response || response.error_code !== 0) {
        const error = new Error(`set_device_info: device error ${response?.error_code ?? 'empty response'}`);
        if (typeof response?.error_code === 'number') error.code = response.error_code;
        throw error;
      }
    }
    if (dev.info) dev.info.device_on = Boolean(on);
    const uuid = this.matterOutletUuid(dev);
    await this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: Boolean(on) });
    const previous = this.deviceMatterValues.get(uuid) || {};
    this.deviceMatterValues.set(uuid, { ...previous, on: Boolean(on) });
    this.log.info(`${dev.name || dev.model || dev.id}: switched ${on ? 'on' : 'off'} through Matter.`);
  }
  async syncMatterDeviceAccessories(wanted) {
    const matter = this.api.matter;
    const outletType = matter?.deviceTypes?.OnOffOutlet;
    if (!outletType) return;
    for (const dev of [...this.devices.values(), ...this.relayDevices.values()]) {
      if (dev.powerCapable !== true) continue;
      const preference = this.devicePreference(dev.id);
      if (preference.hidden || !['auto', 'outlet'].includes(preference.entity)) continue;
      const uuid = this.matterOutletUuid(dev);
      wanted.add(uuid);
      const counter = this.store.counters.get(dev.id);
      // Declare cumulative energy at commissioning, as Tapo Hub does.
      // Matter's feature map is derived at registration; adding this attribute
      // only after the first baseline would leave the outlet without energy.
      const totalWh = Number.isFinite(dev.totalWh) ? dev.totalWh : counter?.totalWh;
      const energyMwh = Math.round(Math.max(0, Number.isFinite(totalWh) ? totalWh : 0) * 1000);
      const energy = { cumulativeEnergyImported: { energy: energyMwh } };
      const publishOutletEnergy = this.config.publishEnergy !== false && this.config.matterEnergyMode === 'individual';
      const on = Boolean(dev.info?.device_on);
      const power = { activePower: Number.isFinite(dev.reading?.watts) ? Math.round(dev.reading.watts * 1000) : null };
      const clusters = {
        onOff: { onOff: on },
        electricalPowerMeasurement: power,
        ...(publishOutletEnergy ? { electricalEnergyMeasurement: energy } : {}),
      };
      const existing = this.matterRegistered.has(uuid);
      const accessory = {
        UUID: uuid,
        displayName: preference.name || dev.name || dev.model || 'Tapo outlet',
        deviceType: outletType,
        manufacturer: 'TP-Link',
        model: dev.model || 'Tapo plug',
        serialNumber: String(dev.mac || dev.id).replace(/[^0-9A-Za-z]/g, '').slice(0, 32),
        context: { deviceId: dev.id, ...(dev.parentId ? { parentId: dev.parentId } : {}), source: 'local-tapo-klap', entity: 'outlet' },
        clusters,
        handlers: { onOff: {
          on: async () => this.setMatterDevicePower(dev, true),
          off: async () => this.setMatterDevicePower(dev, false),
        } },
      };
      try {
        if (!existing) {
          await matter.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
          this.matterRegistered.add(uuid);
          this.matterRestored.delete(uuid);
          this.log.info(`Registered Tapo device in Apple Home as Matter outlet: ${accessory.displayName}`);
        } else {
          const previous = this.deviceMatterValues.get(uuid) || {};
          if (previous.on !== on) await matter.updateAccessoryState(uuid, 'onOff', clusters.onOff);
          if (previous.power !== power.activePower) await matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', power);
          const now = Date.now();
          // Match Tapo Hub: cumulative energy is sent at most once per minute.
          // Keep the latest counter value pending until the next eligible update.
          if (publishOutletEnergy && previous.energy !== energyMwh && now - (previous.energySentAt || 0) >= 60_000) {
            await matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', clusters.electricalEnergyMeasurement);
            previous.energy = energyMwh;
            previous.energySentAt = now;
          }
        }
        if (!preference.keepHomeKit) {
          this.unregisterHomeAccessory(dev.info?.device_id || dev.id);
          this.homeHandlers.delete(dev.id);
        }
        const previous = this.deviceMatterValues.get(uuid) || {};
        const values = { on, power: power.activePower };
        if (publishOutletEnergy) {
          values.energy = existing ? (previous.energy ?? energyMwh) : energyMwh;
          values.energySentAt = existing ? (previous.energySentAt || 0) : 0;
        }
        this.deviceMatterValues.set(uuid, values);
      } catch (e) {
        this.log.warn(`${dev.name || dev.model || dev.id}: could not publish Matter outlet: ${e.message}`);
        dev.forceHomeKitFallback = true;
        if (dev.isRelay && dev.parent) {
          try { await this.setupRelayBox(dev.parent, dev.parent.info, dev.parent.relayChildren); } catch (fallbackError) {
            this.log.warn(`${dev.name || dev.model || dev.id}: HomeKit relay fallback failed: ${fallbackError.message}`);
          }
        } else {
          dev.homeReady = false;
          try { await this.setupHomeAccessory(dev, dev.info || {}); } catch (fallbackError) {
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
  stop() {
    this.stopped = true;
    for (const handler of new Set([...this.garages.values(), ...this.homeHandlers.values()])) handler.stop?.();
    clearInterval(this.pollTimer);
    clearInterval(this.matterPowerTimer);
    this.deviceScheduler.stop();
    clearInterval(this.saveTimer);
    for (const watcher of this.hubWatchers.values()) watcher.stop();
    for (const handler of this.hubAlarmSwitchHandlers.values()) handler.stop();
    this.hubAlarmSwitchHandlers.clear();
    for (const handler of this.hubAlarmHandlers.values()) handler.stop();
    this.hubAlarmHandlers.clear();
    if (this.fastLane) void this.fastLane.stop();
    this.store.save(true);
  }
  async start() {
    if (!this.accounts.length) return;
    if (!this.matterEnabled()) this.log.warn('Matter is not enabled for this bridge. Tapo readings will still be collected and saved.');
    this.loadDeviceCache();
    this.removeHiddenHomeAccessories();
    await this.poll();
    // Shutdown can arrive while the initial network poll is in flight. Do not
    // resurrect timers or start the optional Matter node after Homebridge stops.
    if (this.stopped) return;
    // Discovery, relay telemetry and aggregate Matter publication use the shared
    // maintenance tick. Device state/energy reads run in independent per-device loops.
    this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalMs);
    this.saveTimer = setInterval(() => this.store.save(), 60000);
    // The optional Fast Lane is a separate Matter node/fabric. It is never required
    // for normal HomeKit, KLAP, or energy operation.
    if (this.config.matterFastLane === true && this.matterEnabled()) {
      this.fastLane = new FastLane({
        storageDir: path.join(this.directory, 'matter-fastlane'),
        port: Math.max(1024, Math.min(65535, Number(this.config.matterFastLanePort) || 5560)),
        pairingCode: this.config.matterFastLanePairingCode || '',
        log: this.log,
      });
      this.fastLane.on('event', ev => {
        const target = this.fastLaneHandlers.get(normSerial(ev.serial));
        if (!target) return;
        target.onEvent(ev.type === 'toggle' ? { type: 'single' } : ev);
      });
      this.fastLane.start().catch(error => {
        // Keep the failure visible in the settings status, then release the
        // auxiliary Matter node and its pairing-request timer.
        this.fastLane?.setStatus({ state: 'error', error: error.message });
        void this.fastLane?.stop();
        this.log.warn(`Matter Fast Lane is unavailable; normal H100 event polling remains active: ${error.message}`);
      });
    } else if (this.config.matterFastLane === true) {
      this.log.warn('Matter Fast Lane is enabled in settings, but this Homebridge bridge has no Matter API; normal H100 event polling remains active.');
    }
  }
  loadDeviceCache() {
    try {
      const records = JSON.parse(fs.readFileSync(this.deviceCacheFile, 'utf8'));
      for (const rec of records) {
        if (!rec || !rec.id || !rec.ip || !['klap', 'tpap', 'aes'].includes(rec.protocol) || isTapoHub(rec) || this.homeDevices.has(rec.id)) continue;
        const dev = createHomeDevice(rec, this.createTransport(rec));
        this.homeDevices.set(rec.id, dev);
        if (dev.kind === 'plug' || dev.kind === 'unknown') this.devices.set(rec.id, dev);
      }
    } catch {}
  }
  saveDeviceCache() {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const records = [...this.homeDevices.values()].map(({ transport, rec, ...device }) => ({ ...rec, name: device.name }));
      fs.writeFileSync(`${this.deviceCacheFile}.tmp`, JSON.stringify(records), { mode: 0o600 });
      fs.renameSync(`${this.deviceCacheFile}.tmp`, this.deviceCacheFile);
    } catch (e) { this.log.debug(`Could not save device cache: ${e.message}`); }
  }
  writeDashboardSnapshot() {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const devices = [...this.devices.values(), ...[...this.relayDevices.values()].filter(relay => METERED.has(relay.kind))].map(dev => ({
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
        relayChildren: [...this.relayDevices.values()].filter(relay => METERED.has(relay.kind)).map(relay => ({ id: relay.id, name: relay.name || relay.model || relay.id, model: relay.model || null, ip: relay.ip || null, online: Boolean(relay.reading), lastError: relay.lastError || null, kind: relay.kind, powerCapable: relay.powerCapable === true, parentId: relay.parentId, parentName: relay.parent?.name || relay.parent?.model || relay.parentId, isRelayChild: true, watts: Number.isFinite(relay.reading?.watts) ? relay.reading.watts : null })),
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
  async readHubChildren(hub) {
    try {
      if (this.stopped) return;
      if (hub.transport && typeof hub.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(hub.transport);
      if (this.stopped) return;
      const hubInfo = typeof hub.getInfo === 'function' ? await hub.getInfo() : {};
      if (this.stopped) return;
      hub.name = hubInfo.nickname || hub.name || hub.model || 'Tapo hub';
      this.setupHubAlarm(hub, hubInfo);
      const children = await hub.getChildren();
      if (this.stopped) return;
      if (children.complete === false) {
        hub.lastChildrenError = 'incomplete child inventory';
        this.log.debug(`${hub.name || hub.model || hub.id}: incomplete child inventory; keeping last complete snapshot.`);
        return false;
      }
      hub.children = children;
      const currentChildIds = new Set(children.map(child => child.device_id));
      for (const [childId, cached] of this.hubChildren) {
        if (cached.hubId === hub.id && !currentChildIds.has(childId)) this.hubChildren.delete(childId);
      }
      for (const child of children) {
        this.hubChildren.set(child.device_id, {
          ...child, id: child.device_id, hubId: hub.id,
          hubName: hub.name || hub.model || 'Tapo hub',
          model: child.model || 'Tapo child device',
          kind: kindOf({ model: child.model, category: child.category, type: child.type }),
          name: child.nickname || child.model || 'Tapo child device',
          online: child.status !== 'offline',
        });
      }
      if (this.api.hap?.Categories && this.api.platformAccessory) {
        await this.setupHub(hub, children);
      } else {
        for (const child of children) {
          const handler = this.homeHandlers.get(child.device_id);
          if (handler) { handler.setReachable(child.status !== 'offline'); handler.updateChild(child); }
        }
      }
      hub.childrenCheckedAt = Date.now();
      hub.lastChildrenError = null;
      hub.lastErrorCode = null;
      return true;
    } catch (error) {
      if (this.stopped) return;
      hub.lastChildrenError = error.message;
      hub.lastErrorCode = error.code || null;
      return false;
    }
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
  uuid(deviceId) { return this.api.hap.uuid.generate(String(deviceId)); }
  accessoryFor(deviceId, name, category, parentId) {
    const uuid = this.uuid(deviceId);
    let accessory = this.cachedAccessories.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid, category);
      accessory.context.deviceId = deviceId;
      if (parentId) accessory.context.parentId = parentId;
      this.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
      this.cachedAccessories.set(uuid, accessory);
      this.log.info(`Added "${name}" to Apple Home.`);
    }
    return accessory;
  }
  removeHiddenHomeAccessories() {
    for (const [deviceId, preference] of this.devicePreferences) {
      if (preference.hidden) this.unregisterHomeAccessory(deviceId);
    }
  }
  unregisterHomeAccessory(deviceId) {
    const uuid = this.uuid(deviceId);
    const accessory = this.cachedAccessories.get(uuid);
    if (!accessory) return;
    this.cachedAccessories.delete(uuid);
    this.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
    this.log.info(`Removed hidden "${accessory.displayName}" from Apple Home.`);
  }
  async setupHomeAccessory(dev, info) {
    if (!this.api.hap?.Categories || !this.api.platformAccessory || !this.api.registerPlatformAccessories) return;
    const pref = this.devicePreference(dev.id);
    const hkId = info.device_id || dev.id;
    if (pref.hidden) {
      for (const [id] of (dev.relayBox || new Map())) {
        this.homeHandlers.delete(id);
        this.relayDevices.delete(id);
        this.unregisterHomeAccessory(id);
      }
      dev.relayBox?.clear();
      this.homeHandlers.delete(dev.id);
      if (dev.garageSensorId) this.garages.delete(dev.garageSensorId);
      if (dev.garageAccessoryId) {
        this.homeHandlers.delete(dev.garageAccessoryId);
        this.unregisterHomeAccessory(dev.garageAccessoryId);
        dev.garageHandler?.stop?.();
      }
      dev.garageHandler = null;
      this.unregisterHomeAccessory(hkId);
      dev.homeReady = true;
      return;
    }
    const detected = dev.kind || kindOf(dev.rec || dev);
    const name = pref.name || dev.name || dev.model || 'Tapo device';
    const wantsGarage = Boolean(pref.garageSensorId && detected === 'switch' && Number(info.is_pulse_mode) === 1);
    const hadRelayBox = Boolean(dev.relayBox);
    if (!wantsGarage && (mayHaveRelays(dev.rec || dev, info) || dev.relayBox)) {
      const handled = await this.setupRelayBox(dev, info);
      if (handled) { dev.homeReady = true; return; }
      if (hadRelayBox) dev.homeReady = false;
    }
    const garageId = hkId + ':garage';
    if (wantsGarage) {
      if (dev.relayBox?.size) {
        for (const id of dev.relayBox.keys()) {
          this.homeHandlers.delete(id);
          this.relayDevices.delete(id);
          this.relayTelemetryAt.delete(id);
          this.unregisterHomeAccessory(id);
        }
        dev.relayBox.clear();
        dev.relayLayout = null;
      }
      if (!dev.garageHandler || dev.garageSensorId !== pref.garageSensorId) {
        if (dev.garageSensorId) this.garages.delete(dev.garageSensorId);
        if (dev.garageAccessoryId) this.unregisterHomeAccessory(dev.garageAccessoryId);
        this.homeHandlers.delete(dev.id);
        const accessory = this.accessoryFor(garageId, name, this.api.hap.Categories.GARAGE_DOOR_OPENER, dev.id);
        const handler = new GarageAccessory(this, accessory, dev, pref.garageSensorId);
        handler.setInfo({ model: dev.model, serial: dev.mac, firmware: info.fw_ver });
        this.garages.set(pref.garageSensorId, handler);
        this.homeHandlers.set(dev.id, handler);
        this.homeHandlers.set(garageId, handler);
        dev.garageHandler = handler;
        dev.garageSensorId = pref.garageSensorId;
        dev.garageAccessoryId = garageId;
        this.unregisterHomeAccessory(hkId);
        this.log.info(name + ' (' + dev.model + '): S110E garage-door mode, sensor ' + pref.garageSensorId + '.');
      }
      dev.homeReady = true;
      return;
    }
    if (pref.garageSensorId && detected === 'switch' && Number(info.is_pulse_mode) !== 1) {
      if (!dev.garageModeWarned) this.log.warn(name + ': garage-door mode needs an S110E in pulse mode (Tapo app → device settings).');
      dev.garageModeWarned = true;
    } else dev.garageModeWarned = false;
    if (dev.garageHandler) {
      this.garages.delete(dev.garageSensorId);
      this.homeHandlers.delete(dev.id);
      this.homeHandlers.delete(dev.garageAccessoryId);
      this.unregisterHomeAccessory(dev.garageAccessoryId);
      dev.garageHandler.stop?.();
      dev.garageHandler = null;
      dev.garageSensorId = null;
      dev.garageAccessoryId = null;
      dev.homeReady = false;
    } else {
      this.unregisterHomeAccessory(garageId);
    }
    if (dev.homeReady) return;
    const entity = pref.entity || 'auto';
    const kind = entity === 'auto' ? detected : entity;
    if (detected === 'plug' && dev.powerCapable === true && this.matterEnabled() && !dev.forceHomeKitFallback && ['auto', 'outlet'].includes(entity)) {
      dev.homeReady = true;
      return;
    }
    if (!['plug', 'bulb', 'lightbulb', 'outlet', 'switch', 'fan', 'valve'].includes(kind)) {
      dev.homeReady = true;
      this.log.debug(`${name} (${dev.model || detected}) has no HomeKit adapter for selected entity "${entity}".`);
      return;
    }
    const Categories = this.api.hap.Categories;
    let handler = null;
    if (kind === 'hub') {
      await this.setupHub(dev, await dev.getChildren());
      return;
    }
    if (kind === 'plug' || kind === 'outlet') {
      handler = new PlugAccessory(this, this.accessoryFor(hkId, name, Categories.OUTLET), dev);
    } else if (kind === 'switch' || kind === 'fan' || kind === 'valve') {
      const category = kind === 'fan' ? Categories.FAN : (kind === 'valve' ? Categories.SPRINKLER : Categories.SWITCH);
      handler = new SimpleAccessory(this, this.accessoryFor(hkId, name, category), dev, kind);
    } else if (kind === 'bulb' || kind === 'lightbulb') {
      handler = new BulbAccessory(this, this.accessoryFor(hkId, name, Categories.LIGHTBULB), dev, info);
    } else {
      this.log.debug(`${name} (${dev.model || detected}) has no HomeKit adapter for selected entity "${entity}".`);
      return;
    }
    handler.setInfo({ model: dev.model, serial: dev.mac, firmware: info.fw_ver });
    handler.update(info);
    this.homeHandlers.set(dev.id, handler);
    dev.homeReady = true;
    this.log.info(`${name}: published in Apple Home as ${kind}.`);
  }
  traceRelayInventory(parent, children) {
    if (!this.relayLog) return;
    parent.relaySeen = parent.relaySeen || new Map();
    for (const child of children) {
      const previous = parent.relaySeen.get(child.device_id);
      const diff = relayChanges(previous, child);
      const first = !parent.relaySeen.has(child.device_id);
      parent.relaySeen.set(child.device_id, child);
      if (diff) {
        const position = Number(child.position) || '?';
        this.log.info('[relay log] ' + parent.model + ' relay ' + position + ' ' +
          (first ? 'reports: ' : 'changed: ') + JSON.stringify(diff));
      }
    }
  }
  traceRelayRequest(parent, trace) {
    if (!this.relayLog) return;
    const child = parent.relaySeen?.get(trace.childId) || parent.relayBox?.get(trace.childId)?.info;
    const label = child ? 'relay ' + (Number(child.position) || '?') : 'relay ?';
    const requests = trace.requests || [];
    const what = requests.map(r => r.method + (r.params ? ' ' + JSON.stringify(sanitizeRelayLog(r.params)) : '')).join(' + ');
    const reading = requests.every(r => String(r.method).startsWith('get_'));
    const key = [trace.childId, requests[0]?.method, trace.form, trace.error ? trace.error.message : 'ok'].join('|');
    if (reading && this.relayTraced.has(key)) return;
    this.relayTraced.add(key);
    const result = trace.error
      ? 'error ' + trace.error.code + ': ' + JSON.stringify(sanitizeRelayLog(trace.error.message))
      : 'ok' + (reading ? ' ' + JSON.stringify(sanitizeRelayLog(trace.answer)) : '');
    this.log.info('[relay log] ' + parent.model + ' ' + label + ': ' + what + ' (' + trace.form + ') → ' + result);
  }
  async setupRelayBox(parent, info, suppliedChildren) {
    if (!this.api.hap?.Categories || !this.api.platformAccessory || !this.api.registerPlatformAccessories) return false;
    if (parent.relaySetupBusy) return Boolean(parent.relayBox);
    parent.relaySetupBusy = true;
    try {
      const now = Date.now();
      let children = suppliedChildren;
      if (!children && (!parent.relayCheckedAt || now - parent.relayCheckedAt >= 60000 || !parent.relayBox)) {
        children = await parent.getChildren();
        parent.relayCheckedAt = now;
      }
      if (!children) return Boolean(parent.relayBox);
      if (children.complete === false) {
        this.log.debug((parent.name || parent.model || parent.id) + ': relay list incomplete; keeping last complete layout.');
        return Boolean(parent.relayBox);
      }
      if (!children.length) {
        if (parent.relayBox) {
          for (const id of parent.relayBox.keys()) {
            this.homeHandlers.delete(id);
            this.relayDevices.delete(id);
            this.relayTelemetryAt.delete(id);
            this.unregisterHomeAccessory(id);
          }
          parent.relayBox.clear();
          parent.relayLayout = null;
          parent.pendingRelayLayout = null;
        }
        return false;
      }
      if (this.relayLog) {
        if (!parent.relayLogIntroduced) {
          parent.relayLogIntroduced = true;
          parent.trace = trace => this.traceRelayRequest(parent, trace);
          this.log.info('[relay log] ' + parent.model + ': privacy-safe relay diagnostics enabled; no names, ids or addresses are included.');
          this.log.info('[relay log] device: ' + JSON.stringify(sanitizeRelayLog(info || parent.info || {})));
        }
        this.traceRelayInventory(parent, children);
      }
      const used = usedRelays(children, info || parent.info || {});
      if (!used.length) return false;
      const layout = JSON.stringify(used.map(c => [c.device_id, relayKind(c)]));
      if (!parent.relayBox) parent.relayBox = new Map();
      if (parent.relayLayout && layout !== parent.relayLayout) {
        if (parent.pendingRelayLayout !== layout) {
          parent.pendingRelayLayout = layout;
          return true;
        }
        this.log.info((parent.name || parent.model || parent.id) + ': relay work mode changed; rebuilding Home accessories.');
      }
      if (parent.relayLayout === layout && parent.relayBox.size) {
        for (const child of used) {
          const relay = parent.relayBox.get(child.device_id);
          if (!relay || relay.kind !== relayKind(child)) continue;
          relay.info = { ...relay.info, ...child };
          relay.on = child.device_on;
          const handler = this.homeHandlers.get(child.device_id);
          if (handler) { handler.setReachable(child.status !== 'offline' && relayStateAvailable(relay.kind, child)); handler.update(child); }
          if (child.status !== 'offline') await this.updateMatterDeviceState(relay, child);
        }
        return true;
      }
      const names = relayNames(used, parent.name || parent.model || 'Tapo relay');
      const next = new Map();
      const Categories = this.api.hap.Categories;
      for (const child of used) {
        const kind = relayKind(child);
        if (!kind) continue;
        const pref = this.devicePreference(child.device_id);
        if (pref.hidden) {
          this.homeHandlers.delete(child.device_id);
          this.relayDevices.delete(child.device_id);
          this.unregisterHomeAccessory(child.device_id);
          continue;
        }
        let relay = parent.relayBox.get(child.device_id);
        if (!relay || relay.kind !== kind) relay = new Relay(parent, child, kind);
        relay.isRelay = true;
        relay.parentId = parent.id;
        relay.mac = (parent.mac || parent.id) + '-' + (Number(child.position) || next.size + 1);
        relay.name = pref.name || names.get(child.device_id);
        relay.model = child.model || parent.model;
        relay.fw_ver = child.fw_ver || info?.fw_ver;
        relay.info = { ...relay.info, ...child };
        relay.on = typeof child.device_on === 'boolean' ? child.device_on : relay.on;
        relay.rec = { ...parent.rec, id: child.device_id, model: child.model || parent.model };
        next.set(child.device_id, relay);
        this.relayDevices.set(child.device_id, relay);
        if (METERED.has(kind) && !relay.energyProbeDone) {
          try {
            const energy = await relay.getEnergy();
            relay.energyCapable = energy.watts !== null || energy.todayWh !== null;
            relay.powerCapable = relay.energyCapable;
          } catch (error) {
            if (typeof error.code === 'number') relay.energyCapable = false;
            else this.log.debug(relay.name + ': relay meter probe: ' + error.message);
          }
          relay.energyProbeDone = true;
        }
        const matterWanted = relay.powerCapable === true && this.matterEnabled() &&
          ['auto', 'outlet'].includes(pref.entity);
        if (matterWanted && !pref.keepHomeKit && this.matterRegistered.has(this.matterOutletUuid(relay))) {
          this.unregisterHomeAccessory(child.device_id);
          this.homeHandlers.delete(child.device_id);
          continue;
        }
        const category = {
          blind: Categories.WINDOW_COVERING, plug: Categories.OUTLET, switch: Categories.SWITCH,
          light: Categories.LIGHTBULB, fan: Categories.FAN,
        }[kind] || Categories.SWITCH;
        const accessory = this.accessoryFor(child.device_id, relay.name, category, parent.id);
        accessory.category = category;
        const Service = this.api.hap.Service;
        const service = { blind: 'WindowCovering', plug: 'Outlet', switch: 'Switch', light: 'Lightbulb', fan: 'Fanv2' }[kind];
        for (const other of ['WindowCovering', 'Outlet', 'Switch', 'Lightbulb', 'Fanv2']) {
          if (other !== service && Service[other]) {
            const stale = accessory.getService(Service[other]);
            if (stale) accessory.removeService(stale);
          }
        }
        let handler;
        if (kind === 'blind') handler = new BlindAccessory(this, accessory, relay);
        else if (kind === 'plug') handler = new PlugAccessory(this, accessory, relay);
        else if (kind === 'light') handler = new BulbAccessory(this, accessory, relay, child);
        else if (kind === 'fan') handler = new FanAccessory(this, accessory, relay);
        else handler = new RelayAccessory(this, accessory, relay);
        handler.setInfo({ model: relay.model, serial: relay.mac, firmware: relay.fw_ver });
        handler.update(child);
        this.homeHandlers.set(child.device_id, handler);
        if (child.status !== 'offline') await this.updateMatterDeviceState(relay, child);
      }
      for (const [id] of parent.relayBox) {
        if (next.has(id)) continue;
        this.homeHandlers.delete(id);
        this.relayDevices.delete(id);
        this.relayTelemetryAt.delete(id);
        this.unregisterHomeAccessory(id);
      }
      parent.relayBox = next;
      parent.relayLayout = layout;
      if (parent.kind !== 'bulb') {
        this.homeHandlers.delete(parent.id);
        this.unregisterHomeAccessory(parent.info?.device_id || parent.id);
      }
      parent.pendingRelayLayout = null;
      parent.relayChildren = children;
      parent.childHandlers = [...next.keys()].map(id => this.homeHandlers.get(id)).filter(Boolean);
      const kinds = [...next.values()].map(r => ({ blind: 'roller shutter', plug: 'socket', switch: 'switch', light: 'light', fan: 'fan' })[r.kind]);
      this.log.info((parent.name || parent.model || parent.id) + ' (' + parent.model + '): ' +
        (kinds.length ? kinds.join(' + ') : 'no active relay') + ' in Apple Home.');
      return true;
    } catch (error) {
      this.log.debug((parent.name || parent.model || parent.id) + ': relay setup/read failed: ' + error.message);
      if (parent.relayBox) return true;
      if (typeof error.code === 'number' && typeof info?.device_on === 'boolean') return false;
      throw error;
    } finally {
      parent.relaySetupBusy = false;
    }
  }
  async pollRelayTelemetry(onlyParent = null) {
    const groups = new Map();
    for (const relay of this.relayDevices.values()) {
      if (onlyParent && relay.parent !== onlyParent) continue;
      if (!METERED.has(relay.kind) || relay.energyCapable === false) continue;
      const preference = this.devicePreference(relay.id);
      if (preference.hidden) continue;
      const matterWanted = relay.powerCapable === true && this.matterEnabled() &&
        ['auto', 'outlet'].includes(preference.entity) && !relay.forceHomeKitFallback;
      const interval = matterWanted ? this.matterPollIntervalMs : this.nonMatterPollIntervalMs;
      if (Date.now() - (this.relayTelemetryAt.get(relay.id) || 0) < interval) continue;
      const list = groups.get(relay.parent) || [];
      list.push(relay);
      groups.set(relay.parent, list);
    }
    await mapWithConcurrency([...groups.entries()], this.pollConcurrency, async ([parent, relays]) => {
      await this.withDeviceRead(parent, async () => {
        let sampled = false;
        for (const relay of relays) {
          try {
            const reading = await relay.getEnergy();
            if (reading.watts === null && reading.todayWh === null && reading.monthWh === null) {
              // A successful but empty response is not a live power sample.
              // Never leave the previous watts visible in Matter or the dashboard.
              relay.reading = null;
              continue;
            }
            relay.energyCapable = true;
            relay.powerCapable = reading.watts !== null || reading.todayWh !== null;
            relay.reading = reading;
            const counter = this.store.counter(relay.id);
            const wasStarted = counter.started;
            const excludeLateBaseline = !wasStarted && this.store.accountInitialized;
            const observedAt = new Date();
            const intervalStart = counter.lastIntervalAt || observedAt.toISOString();
            relay.totalWh = counter.update(reading, observedAt, this.timeZone);
            relay.lastSeen = observedAt.toISOString();
            relay.lastError = null;
            if (excludeLateBaseline && !wasStarted) this.store.setAccountOffset(relay.id, relay.totalWh);
            this.store.recordInterval(relay.id, intervalStart, observedAt, counter.lastDeltaWh, relay.totalWh);
            counter.lastIntervalAt = observedAt.toISOString();
            this.store.record(relay.id, reading, relay.totalWh);
            const handler = this.homeHandlers.get(relay.id);
            if (handler?.updateEnergy) handler.updateEnergy(reading);
          } catch (error) {
            // Match Tapo Hub beta.3: an unplugged relay must not keep reporting
            // the watts from its last successful sample. Persistent energy
            // counters are deliberately untouched.
            relay.reading = null;
            relay.lastError = error.message;
            this.log.debug((relay.name || relay.id) + ': relay energy read failed: ' + error.message);
          } finally {
            sampled = true;
            this.relayTelemetryAt.set(relay.id, Date.now());
          }
        }
        if (sampled) {
          this.writeDashboardSnapshot();
          await this.requestMatterSync();
        }
      });
    });
  }
  async setupHub(hub, children) {
    if (this.stopped) return;
    const watcher = this.hubWatchers.get(hub.id) || new HubWatcher(hub, {
      intervalMs: Math.max(150, Number(this.config.buttonPollMs) || 400),
      debug: m => this.log.debug(m),
    });
    hub.childHandlers = hub.childHandlers || [];
    const present = new Set(children.map(child => child.device_id));
    // Tapo Hub refreshes hubs with list-backed sensor states every 1.5 s;
    // button-only hubs can keep the slower 60 s inventory cadence.
    hub.hasStates = children.some(child => {
      const kind = kindOf({ model: child.model, category: child.category, type: child.type });
      return ['contact', 'leak', 'climate', 'presence', 'motion'].includes(kind);
    });
    // Tapo Hub keeps child accessories registered when a child is temporarily
    // removed from the hub. Mark them unreachable and stop only their event stream;
    // if the same child is paired again, reuse its HomeKit identity and handler.
    for (const handler of hub.childHandlers || []) {
      if (handler.childId && !present.has(handler.childId)) handler.setReachable(false);
    }
    for (const childId of [...watcher.children.keys()]) {
      if (present.has(childId) || children.complete === false) continue;
      watcher.unwatch(childId);
      this.homeHandlers.get(childId)?.setReachable(false);
    }
    const Categories = this.api.hap.Categories;
    for (const child of children) {
      const pref = this.devicePreference(child.device_id);
      if (pref.hidden) {
        watcher.unwatch(child.device_id);
        for (const [serial, handler] of this.fastLaneHandlers) {
          if (handler.childId === child.device_id) this.fastLaneHandlers.delete(serial);
        }
        this.homeHandlers.get(child.device_id)?.stop?.();
        this.homeHandlers.delete(child.device_id);
        this.unregisterHomeAccessory(child.device_id);
        continue;
      }
      const detected = kindOf({ model: child.model, category: child.category, type: child.type });
      const kind = pref.entity === 'auto' ? detected : pref.entity;
      if (child.mac && kind === 'button') {
        this.fastLaneHandlers.set(normSerial(child.mac), { childId: child.device_id, onEvent: ev => {
          const active = this.homeHandlers.get(child.device_id);
          if (active) active.onEvent(ev);
        } });
      }
      const existing = this.homeHandlers.get(child.device_id);
      if (existing) {
        // Re-pairing a child with the same id reuses its accessory and resumes
        // trigger-log delivery without replaying the old cursor.
        if (['button', 'motion', 'contact', 'leak', 'presence'].includes(kind)) watcher.watch(child.device_id, kind);
        // H100 child readings are refreshed from the inventory; missing values
        // are invalidated by the adapter, while offline status marks it unreachable.
        existing.setReachable(child.status !== 'offline');
        existing.updateChild(child);
        continue;
      }
      const name = pref.name || child.nickname || child.model || 'Tapo child';
      let handler = null;
      if (kind === 'button') {
        handler = new ButtonAccessory(this, this.accessoryFor(child.device_id, name, Categories.PROGRAMMABLE_SWITCH), hub, child, {
          turnButtons: true,
          nameFor: c => this.devicePreference(c.device_id).name || c.nickname || c.model,
        });
      } else if (kind === 'motion') {
        handler = new MotionAccessory(this, this.accessoryFor(child.device_id, name, Categories.SENSOR), hub, child);
      } else if (kind === 'contact') {
        handler = new ContactAccessory(this, this.accessoryFor(child.device_id, name, Categories.SENSOR), hub, child);
      } else if (kind === 'leak') {
        handler = new LeakAccessory(this, this.accessoryFor(child.device_id, name, Categories.SENSOR), hub, child);
      } else if (kind === 'climate' || kind === 'temperature' || kind === 'humidity') {
        handler = new ClimateAccessory(this, this.accessoryFor(child.device_id, name, Categories.SENSOR), hub, child);
      } else if (kind === 'presence') {
        handler = new PresenceAccessory(this, this.accessoryFor(child.device_id, name, Categories.SENSOR), hub, child);
      } else {
        this.log.debug(`${name} (${child.model}) on H100: no HomeKit adapter for ${kind}.`);
        continue;
      }
      handler.setInfo({ model: child.model, serial: child.mac, firmware: child.fw_ver });
      handler.updateChild(child);
      this.homeHandlers.set(child.device_id, handler);
      hub.childHandlers.push(handler);
      if (['button', 'motion', 'contact', 'leak', 'presence'].includes(kind)) watcher.watch(child.device_id, kind);
    }
    hub.childHandlers = [...new Set([
      ...(hub.childHandlers || []).filter(handler => !this.devicePreference(handler.childId).hidden),
      ...children.map(child => this.homeHandlers.get(child.device_id)).filter(Boolean),
    ])];
    hub.homeReady = true;
    if (watcher.children.size) {
      if (!this.hubWatchers.has(hub.id)) {
        watcher.on('event', ev => {
          const handler = this.homeHandlers.get(ev.childId);
          if (handler) handler.onEvent(ev);
        });
        watcher.on('error', () => {});
        watcher.on('offline', err => this.log.warn(`Hub ${hub.name || hub.model}: child events paused: ${err.message}; retrying.`));
        this.hubWatchers.set(hub.id, watcher);
      }
      watcher.start();
      this.log.info(`Hub ${hub.name || hub.model}: watching ${watcher.children.size} button(s)/sensor(s).`);
    } else {
      watcher.stop();
      this.hubWatchers.delete(hub.id);
    }
  }
  async poll() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      // Remove hubs loaded from an older cache before building the probe list.
      // They do not expose energy telemetry and must never be KLAP-polled.
      for (const [id, dev] of this.devices) {
        if (isTapoHub(dev)) {
          this.devices.delete(id);
          this.log.info(`Ignoring Tapo hub ${dev.model || dev.type || id}: it does not provide energy measurements.`);
        }
      }
      let found = [];
      const now = Date.now();
      if (!this.lastDiscoveryAt || now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        const known = [...this.homeDevices.values(), ...this.hubs.values()].map(d => d.ip);
        found = await this.discover({ timeoutMs: 2500, hosts: [...new Set([...this.hosts, ...known])], sweep: this.config.sweep === true });
        this.lastDiscoveryAt = now;
      }
      for (const rec of found) {
        if (!['klap', 'tpap', 'aes'].includes(rec.protocol)) continue;
        if (isTapoHub(rec)) {
          let hub = this.hubs.get(rec.id);
          if (!hub) {
            hub = createHomeDevice({ ...rec, name: rec.nickname || rec.model }, this.createTransport(rec));
            this.hubs.set(rec.id, hub);
          } else {
            if (hub.rec?.protocol !== rec.protocol) hub.transport = this.createTransport(rec);
            hub.update(rec);
          }
          continue;
        }
        let dev = this.homeDevices.get(rec.id);
        if (!dev) {
          dev = createHomeDevice(rec, this.createTransport(rec));
          this.homeDevices.set(rec.id, dev);
        } else {
          if (dev.rec?.protocol !== rec.protocol) dev.transport = this.createTransport(rec);
          dev.update(rec);
        }
        if (dev.kind === 'plug' || dev.kind === 'unknown') this.devices.set(rec.id, dev);
        else this.devices.delete(rec.id);
      }
      // Every discovered device now owns its own polling loop, as in Tapo Hub
      // beta.3. Hubs, ordinary accessories and metered plugs no longer wait in
      // a shared global state/energy queue.
      this.ensureDeviceLoops();
      if (!this.store.accountInitialized && [...this.store.counters.values()].some(counter => counter.started)) {
        this.store.accountInitialized = true;
        this.store.dirty = true;
      }
      this.saveDeviceCache();
      // Persist readings before Matter publication. A bridge/API error must not
      // prevent the local cumulative counters from reaching disk.
      this.store.save();
      this.writeDashboardSnapshot();
      await this.requestMatterSync();
    } catch (e) { this.log.warn(`Tapo polling: ${e.message}`); }
    finally { this.busy = false; }
  }
  async readHomeDevice(dev) {
    try {
      if (typeof dev.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(dev.transport);
      const info = await dev.getInfo();
      dev.name = info.nickname || dev.model || 'Tapo device';
      dev.lastSeen = new Date().toISOString();
      dev.lastError = null;
      dev.lastErrorCode = null;
      await this.setupHomeAccessory(dev, info);
      const handler = this.homeHandlers.get(dev.id);
      if (handler) { handler.setReachable(true); handler.update(info); }
      await this.updateMatterDeviceState(dev, info);
      return true;
    } catch (e) {
      if (e.code === 'LOGIN_CHANGED' || e.code === 'REFUSED') this.lastDiscoveryAt = 0;
      dev.lastError = e.message;
      dev.lastErrorCode = e.code || null;
      return false;
    }
  }
  deviceChanged(dev, partial) {
    if (dev.info) Object.assign(dev.info, partial);
    if (dev.isRelay) {
      dev.on = partial.device_on ?? dev.on;
      const uuid = this.matterOutletUuid(dev);
      if (this.matterRegistered.has(uuid)) {
        void this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: Boolean(dev.on) })
          .catch(error => this.log.debug((dev.name || dev.id) + ': Matter relay state update: ' + error.message));
      }
    }
  }
  devicePolled(dev, when) {
    if (when !== 'soon' || this.stopped) return;
    // A write to a relay schedules its parent box; all other writes schedule
    // the device itself, just like Tapo Hub beta.3's devicePolled().
    this.deviceScheduler.schedule(dev.parent || dev, 1200);
  }
  ensureDeviceLoops() {
    // Match Tapo Hub's discovery gate: don't poll unsupported cameras and
    // accessories that have no adapter. Unknown plug candidates stay eligible
    // because the local energy endpoint may still identify them.
    const eligible = [...this.homeDevices.values(), ...this.hubs.values()].filter(dev =>
      this.hubs.has(dev.id) || this.devices.has(dev.id) ||
      ['switch', 'bulb'].includes(dev.kind) || Boolean(dev.relayBox?.size),
    );
    const active = new Set(eligible.map(dev => dev.id));
    for (const id of [...this.deviceScheduler.timers.keys(), ...this.deviceScheduler.running]) {
      if (!active.has(id)) this.deviceScheduler.cancel(id);
    }
    for (const dev of eligible) {
      if (!this.deviceScheduler.timers.has(dev.id) && !this.deviceScheduler.running.has(dev.id)) {
        this.deviceScheduler.schedule(dev, 0);
      }
    }
  }
  async pollRelayChildren(dev) {
    try {
      if (typeof dev.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(dev.transport);
      const children = await dev.getChildren();
      dev.lastChildrenError = null;
      if (children.complete !== false) {
        this.traceRelayInventory(dev, children);
        const used = usedRelays(children, dev.info || {});
        const liveLayout = JSON.stringify(used.map(c => [c.device_id, relayKind(c)]));
        // A complete empty inventory is authoritative too: it removes stale child endpoints.
        // Incomplete inventories are filtered above and must never tear down the last known layout.
        if (liveLayout !== dev.relayLayout) await this.setupRelayBox(dev, dev.info || {}, children);
        for (const child of used) {
          const relay = dev.relayBox.get(child.device_id);
          if (!relay) continue;
          relay.info = { ...relay.info, ...child };
          relay.on = child.device_on;
          const childHandler = this.homeHandlers.get(child.device_id);
          if (childHandler) {
            childHandler.setReachable(child.status !== 'offline' && relayStateAvailable(relay.kind, child));
            childHandler.update(child);
          }
          if (child.status !== 'offline') await this.updateMatterDeviceState(relay, child);
        }
      }
      return true;
    } catch (error) {
      dev.lastChildrenError = error.message;
      this.log.debug(`${dev.name || dev.model || dev.id}: relay state refresh failed: ${error.message}`);
      return false;
    }
  }
  async pollScheduledDevice(dev) {
    if (this.stopped) return false;
    if (dev.relayBox?.size) {
      let stateOk = false;
      const acquired = await this.withDeviceRead(dev, async () => {
        stateOk = await this.pollRelayChildren(dev) !== false;
      });
      if (acquired && stateOk) await this.pollRelayTelemetry(dev);
      const success = acquired && stateOk;
      this.noteDeviceRecovery(dev, success);
      return success;
    }
    if (this.devices.has(dev.id)) {
      const ok = await this.pollScheduledEnergyDevice(dev);
      this.noteDeviceRecovery(dev, ok);
      return ok;
    }
    let ok = false;
    const acquired = await this.withDeviceRead(dev, async () => {
      if (this.hubs.has(dev.id)) {
        ok = await this.readHubChildren(dev) !== false;
      } else if (dev.relayBox?.size) {
        ok = await this.pollRelayChildren(dev) !== false;
      } else {
        ok = await this.readHomeDevice(dev) !== false;
      }
    });
    const success = acquired && ok;
    this.noteDeviceRecovery(dev, success);
    return success;
  }
  async pollScheduledEnergyDevice(dev) {
    if (this.stopped || !this.devices.has(dev.id)) return false;
    let stateOk = false;
    const acquired = await this.withDeviceRead(dev, async () => {
      // Ported Tapo Hub beta.3 sequence: read the live device state first,
      // publish HomeKit/Matter On-Off, then sample energy only when due.
      stateOk = await this.readDevice(dev, { stateOnly: true }) !== false;
      if (!stateOk || dev.relayBox?.size) return;
      const preference = this.devicePreference(dev.id);
      const uuid = dev.powerCapable === true ? this.matterOutletUuid(dev) : null;
      const matterOutlet = Boolean(uuid && this.matterEnabled() && !preference.hidden &&
        ['auto', 'outlet'].includes(preference.entity) && !dev.forceHomeKitFallback &&
        (this.matterRegistered.has(uuid) || this.matterRestored.has(uuid)));
      const interval = matterOutlet ? this.matterPollIntervalMs : this.nonMatterPollIntervalMs;
      const last = this.deviceTelemetryAt.get(dev.id) || 0;
      if (Date.now() - last >= interval) {
        const energyOk = await this.readDevice(dev, { energyOnly: true });
        if (energyOk !== false) this.deviceTelemetryAt.set(dev.id, Date.now());
        // Matter and the dashboard follow the sample immediately, not at the
        // next global maintenance tick. The sync is coalesced across devices.
        this.writeDashboardSnapshot();
        await this.requestMatterSync();
      }
    });
    return acquired && stateOk;
  }
  markDeviceAway(dev, error) {
    if (dev.away) return;
    dev.away = true;
    const message = error?.message || dev.lastError || dev.lastChildrenError || 'no response';
    if (this.hubs.has(dev.id)) {
      this.homeHandlers.get(dev.id)?.setReachable(false);
      for (const handler of dev.childHandlers || []) handler.setReachable(false);
    } else if (dev.relayBox?.size) {
      for (const childId of dev.relayBox.keys()) this.homeHandlers.get(childId)?.setReachable(false);
    } else {
      this.homeHandlers.get(dev.id)?.setReachable(false);
    }
    this.log.warn(`${dev.name || dev.model || dev.id} is not answering (${message}); retrying.`);
  }
  noteDeviceRecovery(dev, success) {
    if (!success || !dev.away) return;
    dev.away = false;
    this.log.info(`${dev.name || dev.model || dev.id} is reachable again.`);
  }
  async withDeviceRead(dev, worker) {
    const key = dev.id || dev.mac || dev.ip;
    if (!key || this.deviceReadBusy.has(key)) return false;
    this.deviceReadBusy.add(key);
    try {
      await worker();
      return true;
    } finally {
      this.deviceReadBusy.delete(key);
    }
  }
  /** Refresh Home app on/off state separately from the slower energy sampling loop. */
  async pollHomeStates() {
    if (this.homeStateBusy || this.stopped) return;
    this.homeStateBusy = true;
    try {
      await mapWithConcurrency([...this.homeDevices.values()].filter(dev => !this.devices.has(dev.id)), this.pollConcurrency, dev =>
        this.withDeviceRead(dev, async () => {
          const handler = this.homeHandlers.get(dev.id);
          const preference = this.devicePreference(dev.id);
          const matterUuid = dev.powerCapable === true && !preference.hidden &&
            ['auto', 'outlet'].includes(preference.entity) && this.matterEnabled()
            ? this.matterOutletUuid(dev) : null;
          if (!handler && !(matterUuid && this.matterRegistered.has(matterUuid)) && !dev.relayBox?.size) return;
          try {
            if (dev.relayBox?.size) {
              const children = await dev.getChildren();
              dev.lastChildrenError = null;
              if (children.complete !== false) {
                this.traceRelayInventory(dev, children);
                const liveLayout = JSON.stringify(usedRelays(children, dev.info || {}).map(c => [c.device_id, relayKind(c)]));
                // Complete empty inventories must retire stale child endpoints in this polling path too.
                if (liveLayout !== dev.relayLayout) {
                  await this.setupRelayBox(dev, dev.info || {}, children);
                }
                for (const child of usedRelays(children, dev.info || {})) {
                  const relay = dev.relayBox.get(child.device_id);
                  if (!relay) continue;
                  relay.info = { ...relay.info, ...child };
                  relay.on = child.device_on;
                  const childHandler = this.homeHandlers.get(child.device_id);
                  if (childHandler) { childHandler.setReachable(child.status !== 'offline' && relayStateAvailable(relay.kind, child)); childHandler.update(child); }
                  const childUuid = this.matterOutletUuid(relay);
                  if (this.matterRegistered.has(childUuid) &&
                      child.status !== 'offline' && typeof child.device_on === 'boolean') {
                    const previous = this.deviceMatterValues.get(childUuid) || {};
                    if (previous.on !== child.device_on) {
                      await this.api.matter.updateAccessoryState(childUuid, 'onOff', { onOff: child.device_on });
                      this.deviceMatterValues.set(childUuid, { ...previous, on: child.device_on });
                    }
                  }
                }
              }
              return;
            }
            if (typeof dev.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(dev.transport);
            const info = await dev.getInfo();
            dev.info = info;
            dev.name = info.nickname || dev.model || dev.id;
            dev.lastSeen = new Date().toISOString();
            if (handler) {
              handler.setReachable(true);
              handler.update(info);
            } else if (matterUuid) {
              const on = Boolean(info.device_on);
              const previous = this.deviceMatterValues.get(matterUuid) || {};
              if (previous.on !== on) {
                await this.api.matter.updateAccessoryState(matterUuid, 'onOff', { onOff: on });
                this.deviceMatterValues.set(matterUuid, { ...previous, on });
              }
            }
          } catch (error) {
            if (handler) handler.setReachable(false);
            if (dev.relayBox?.size) {
              dev.lastChildrenError = error.message;
              for (const childId of dev.relayBox.keys()) {
                this.homeHandlers.get(childId)?.setReachable(false);
              }
            }
            this.log.debug(`${dev.name || dev.model || dev.id}: HomeKit state refresh failed: ${error.message}`);
          }
        }),
      );
    } finally {
      this.homeStateBusy = false;
    }
  }
  /** Refresh only live Matter watts; never touches cumulative counters or archive rows. */
  async pollMatterPower() {
    if (this.matterPowerBusy || this.stopped || !this.matterEnabled()) return;
    this.matterPowerBusy = true;
    try {
      const candidates = [...this.devices.values()].filter(dev => {
        if (dev.powerCapable !== true) return false;
        const preference = this.devicePreference(dev.id);
        return !preference.hidden && ['auto', 'outlet'].includes(preference.entity) &&
          this.matterRegistered.has(this.matterOutletUuid(dev));
      });
      await mapWithConcurrency(candidates, this.pollConcurrency, dev =>
        this.withDeviceRead(dev, async () => {
          const uuid = this.matterOutletUuid(dev);
          try {
            if (typeof dev.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(dev.transport);
            const method = dev.emeterSupported === false ? 'get_energy_usage' : 'get_emeter_data';
            let response = await dev.transport.send({ method });
            if (!response || response.error_code !== 0) {
              throw new Error(`${method}: device error ${response?.error_code ?? 'empty response'}`);
            }
            let result = response.result || {};
            let powerMw = method === 'get_emeter_data' ? result.power_mw : result.current_power;
            if (!Number.isFinite(powerMw) && method === 'get_emeter_data') {
              dev.emeterSupported = false;
              response = await dev.transport.send({ method: 'get_energy_usage' });
              if (!response || response.error_code !== 0) {
                throw new Error(`get_energy_usage: device error ${response?.error_code ?? 'empty response'}`);
              }
              result = response.result || {};
              powerMw = result.current_power;
            }
            const clearLivePower = async () => {
              dev.reading = null;
              const previous = this.deviceMatterValues.get(uuid) || {};
              if (previous.power !== null && previous.power !== undefined) {
                try {
                  await this.api.matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', { activePower: null });
                  this.deviceMatterValues.set(uuid, { ...previous, power: null });
                } catch (publishError) {
                  this.log.debug(`${dev.name || dev.model || dev.id}: could not clear Matter power: ${publishError.message}`);
                }
              }
            };
            if (!Number.isFinite(powerMw) || powerMw < 0) {
              await clearLivePower();
              return;
            }
            if (method === 'get_emeter_data') dev.emeterSupported = true;
            const watts = powerMw / 1000;
            dev.reading = { ...(dev.reading || {}), watts };
            const activePower = Math.round(powerMw);
            const previous = this.deviceMatterValues.get(uuid) || {};
            if (previous.power !== activePower) {
              await this.api.matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', { activePower });
              this.deviceMatterValues.set(uuid, { ...previous, power: activePower });
            }
          } catch (error) {
            dev.reading = null;
            const previous = this.deviceMatterValues.get(uuid) || {};
            if (previous.power !== null && previous.power !== undefined) {
              try {
                await this.api.matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', { activePower: null });
                this.deviceMatterValues.set(uuid, { ...previous, power: null });
              } catch (publishError) {
                this.log.debug(`${dev.name || dev.model || dev.id}: could not clear Matter power: ${publishError.message}`);
              }
            }
            this.log.debug(`${dev.name || dev.model || dev.id}: Matter power refresh failed: ${error.message}`);
          }
        }),
      );
      this.writeDashboardSnapshot();
    } finally {
      this.matterPowerBusy = false;
    }
  }
  async readDevice(dev, { stateOnly = false, energyOnly = false } = {}) {
    try {
      const request = async (method) => {
        const response = await dev.transport.send({ method });
        if (!response || response.error_code !== 0) {
          const code = response?.error_code ?? 'empty response';
          throw new Error(`${method}: device error ${code}`);
        }
        return response.result || {};
      };
      // Authenticate the local Tapo account against this device explicitly before reading it.
      // KLAP credentials remain in Homebridge config; the account registry stores generated IDs only.
      if (typeof dev.transport.authenticate === 'function') await this.utilityAccount.authenticateDevice(dev.transport);
      let info = dev.info || null;
      if (!energyOnly) {
        info = await request('get_device_info');
        info.nickname = require('./lib/home-device').decode(info.nickname);
        dev.info = info;
        dev.name = info.nickname || dev.model || 'Tapo device';
        dev.lastSeen = new Date().toISOString();
        dev.lastError = null;
        dev.lastErrorCode = null;
        dev.kind = kindOf(dev.rec || dev);

        // Publish this device's fresh state before any energy endpoint.
        await this.setupHomeAccessory(dev, info);
        const stateHandler = this.homeHandlers.get(dev.id);
        if (stateHandler) {
          stateHandler.setReachable(true);
          stateHandler.update(info);
        }
        await this.updateMatterDeviceState(dev, info);
      } else if (!info) {
        throw new Error('Cannot read energy before the device state has been initialized.');
      }
      if (stateOnly) return true;

      if (!['plug', 'unknown'].includes(dev.kind)) {
        dev.lastSeen = new Date().toISOString(); dev.lastError = null; dev.reading = null;
        return;
      }
      let energy;
      try { energy = await request('get_energy_usage'); }
      catch (energyError) {
        dev.lastSeen = new Date().toISOString(); dev.lastError = null; dev.reading = null;
        this.log.debug(`${dev.name}: energy endpoint unavailable; retaining its regular HomeKit accessory: ${energyError.message}`);
        return true;
      }
      // Optional live electrical telemetry. A device that does not implement
      // get_emeter_data must continue to work with its existing energy data.
      let emeter = {};
      try {
        emeter = await request('get_emeter_data');
        dev.emeterSupported = true;
        dev.emeterUnsupportedLogged = false;
      } catch (e) {
        dev.emeterSupported = false;
        if (!dev.emeterUnsupportedLogged) {
          this.log.debug(`${dev.name || dev.model || dev.id} [${dev.ip}]: get_emeter_data unavailable (${e.message}); continuing with get_energy_usage`);
          dev.emeterUnsupportedLogged = true;
        }
      }
      // Prefer the live electrical-meter endpoint. get_energy_usage may report
      // a stale/rounded zero while get_emeter_data already has the live load.
      const watts = Number.isFinite(emeter.power_mw) ? emeter.power_mw / 1000
        : (Number.isFinite(energy.current_power) ? energy.current_power / 1000 : null);
      const todayWh = Number.isFinite(energy.today_energy_mwh) ? energy.today_energy_mwh / 1000 : (Number.isFinite(energy.today_energy) ? energy.today_energy : null);
      const monthWh = Number.isFinite(energy.month_energy_mwh) ? energy.month_energy_mwh / 1000 : (Number.isFinite(energy.month_energy) ? energy.month_energy : null);
      const voltageRaw = [emeter.voltage_mv, energy.voltage_mv, energy.voltage, energy.current_voltage, info.voltage]
        .find(v => typeof v === 'number' && Number.isFinite(v));
      const currentRaw = [emeter.current_ma, energy.current_ma, energy.current]
        .find(v => typeof v === 'number' && Number.isFinite(v));
      if (!dev.energyPayloadLogged) {
        this.log.info(`${dev.name || dev.model || dev.id} [${dev.ip}] — raw get_energy_usage: ${JSON.stringify(energy)}`);
        this.log.info(`${dev.name || dev.model || dev.id} [${dev.ip}] — raw get_emeter_data: ${JSON.stringify(emeter)}`);
        this.log.info(`${dev.name || dev.model || dev.id} [${dev.ip}] — device-info keys: ${Object.keys(info).join(', ')}`);
        dev.energyPayloadLogged = true;
      }
      const voltage = voltageRaw === undefined ? null : (
        Number.isFinite(emeter.voltage_mv) ? emeter.voltage_mv / 1000
          : (Number.isFinite(energy.voltage_mv) ? energy.voltage_mv / 1000 : voltageRaw)
      );
      const current = currentRaw === undefined ? null : (
        Number.isFinite(emeter.current_ma) ? emeter.current_ma / 1000
          : (Number.isFinite(energy.current_ma) ? energy.current_ma / 1000 : currentRaw)
      );
      dev.info = info; dev.name = decodeTapoText(info.nickname) || dev.model || 'Tapo energy meter';
      dev.lastSeen = new Date().toISOString();
      dev.lastError = null;
      if (watts === null && todayWh === null && monthWh === null && voltage === null) {
        dev.reading = null;
        this.log.warn(`${dev.name} (${dev.ip}): KLAP connected, but get_energy_usage returned no recognized numeric telemetry fields. Keys: ${Object.keys(energy).join(', ') || '(empty)'}`);
        return true;
      }
      if (Number.isFinite(watts) && watts >= 0) dev.powerCapable = true;
      const handler = this.homeHandlers.get(dev.id);
      if (handler?.updateEnergy) handler.updateEnergy({ watts });
      dev.reading = { watts, voltage, current, todayWh, monthWh };
      dev.counter = this.store.counter(dev.id);
      const wasStarted = dev.counter.started;
      const excludeLateBaseline = !wasStarted && this.store.accountInitialized;
      const observedAt = new Date();
      const intervalStart = dev.counter.lastIntervalAt || observedAt.toISOString();
      dev.totalWh = dev.counter.update(dev.reading, observedAt, this.timeZone);
      if (excludeLateBaseline && !wasStarted) this.store.setAccountOffset(dev.id, dev.totalWh);
      this.store.recordInterval(dev.id, intervalStart, observedAt, dev.counter.lastDeltaWh, dev.totalWh);
      dev.counter.lastIntervalAt = observedAt.toISOString();
      this.store.record(dev.id, dev.reading, dev.totalWh);
      this.log.info(`${dev.name} [${dev.ip}] — ${watts === null ? 'power: n/a' : `power: ${watts.toFixed(1)} W`}; ${voltage === null ? 'voltage: n/a' : `voltage: ${voltage.toFixed(1)} V`}; ${current === null ? 'current: n/a' : `current: ${current.toFixed(3)} A`}; ${todayWh === null ? 'today: n/a' : `today: ${todayWh} Wh`}; ${monthWh === null ? 'month: n/a' : `month: ${monthWh} Wh`}; total: ${dev.totalWh.toFixed(1)} Wh`);
      return true;
    } catch (e) {
      dev.lastError = e.message;
      dev.lastErrorCode = e.code || null;
      if (e.code === 'LOGIN_CHANGED' || e.code === 'REFUSED') this.lastDiscoveryAt = 0;
      if (dev.info && !dev.homeReady && !dev.powerCapable) {
        try { await this.setupHomeAccessory(dev, dev.info); } catch (setupError) { this.log.debug(`${dev.name}: HomeKit setup: ${setupError.message}`); }
      }
      // Reachability is marked unavailable after two consecutive failed device polls.
      // Do not keep reporting an old live-power sample as if the device were online.
      // Its persisted cumulative energy counter remains available to the account meter.
      dev.reading = null;
      return false;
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
      }
    }
    for (const registeredUuid of [...this.matterRegistered]) {
      if (!wanted.has(registeredUuid)) {
        await matter.unregisterPlatformAccessories(PLUGIN, PLATFORM, [{ UUID: registeredUuid }]);
        this.matterRegistered.delete(registeredUuid);
      }
    }
  }
}
module.exports = { TapoEnergyPlatform };
