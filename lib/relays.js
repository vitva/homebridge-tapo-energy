'use strict';
// Devices with several relays in one box: the S112 module (two switches, or one roller shutter),
// power strips (P300, P304M, P306, P316M…) and wall switches with several buttons. The box itself
// has no on/off; each relay is a "child" with its own id, read with get_child_device_list and
// switched through control_child. Every relay becomes its own accessory.

const { RelayAccessory, BlindAccessory } = require('../accessories/relay-base');
const { PlugAccessory } = require('../accessories/plug');
const { BulbAccessory } = require('../accessories/bulb');
const { FanAccessory } = require('../accessories/fan');
const { sanitize, changes } = require('./relay-log');
const { version } = require('../package.json');

/**
 * Models known to hold several relays; others are recognised by not having an on/off of their own. The S110E
 * has one relay, and is asked too: a device that lists no relays is a normal switch.
 */
const RELAY_MODELS = /^(S112|S110E|P300M?|P304M?|P306|P316M?|P210M?|P400M?|EP40M|TP25|PW25|TPB65|L73\d|TLB43)\b/i;

const METERED = new Set(['plug', 'switch']);

// Only the protocol's explicit "method not supported" response is definitive.
// Other numeric Tapo error codes can be transient (session, busy, rate limit).
function unsupportedEnergyError(err) {
  // Tapo numeric device errors are not proof that an energy service is absent.
  // Only an explicit upstream unsupported sentinel may close the capability probe.
  return err?.code === -1;
}

// A child response is conclusive only when all three requested methods returned
// either success or the explicit unsupported sentinel. Session/busy/rate-limit
// errors and malformed/short response arrays must remain eligible for retry.
function hasInconclusiveEnergyAnswers(answers) {
  return Array.isArray(answers) && (
    answers.length !== 3 ||
    answers.some(answer => !answer || (answer.error_code !== 0 && answer.error_code !== -1))
  );
}

function mayHaveRelays(rec, info) {
  return typeof info.device_on !== 'boolean' || RELAY_MODELS.test(rec.model || info.model || '');
}

/** What a relay becomes in HomeKit: 'blind', 'light', 'fan', 'plug' (socket), 'switch', or null (nothing to control). */
function relayKind(child) {
  const cat = String(child.category || '');
  if (/\.sub-motor$/.test(cat)) {return 'blind';}
  if (typeof child.device_on !== 'boolean') {return null;}
  if (/^light\.sub-bulb|\.sub-(dimmer|bulb)$/.test(cat)) {return 'light';} // both lamps of an L730; KS240
  if (/\.sub-fan$/.test(cat)) {return 'fan';}
  return /powerstrip/.test(cat) ? 'plug' : 'switch';
}

/**
 * The relays that are in use, in the order they sit in the box. An S112 can list its two switches
 * and its motor together; `active_status` says which ones count in the chosen work mode. A relay set
 * to "wireless switch" only reports its wall button, the Tapo app can't switch it either.
 */
function usedRelays(children, info = {}) {
  const hasMotor = children.some((c) => relayKind(c) === 'blind');
  const used = children.filter((c) => {
    if (c.active_status !== undefined && c.active_status !== null) {return c.active_status === 'active';}
    const mode = c.device_mode || info.device_mode;
    if (!hasMotor || !mode) {return true;}
    return (relayKind(c) === 'blind') === (mode === 'motor');
  }).filter((c) => c.sub_device_mode !== 'wireless_switch');
  const pos = (c) => Number(c.position) || 0;
  return used.sort((a, b) => pos(a) - pos(b));
}

/** A name for each relay: the one from the Tapo app, with a number when there is none or it is used twice. */
function relayNames(relays, boxName) {
  const count = new Map();
  for (const r of relays) {count.set(r.nickname, (count.get(r.nickname) || 0) + 1);}
  return new Map(relays.map((r, i) => {
    const own = String(r.nickname || '').trim();
    const name = own && count.get(r.nickname) === 1 ? own
      : relays.length === 1 ? own || boxName : `${own || boxName} ${Number(r.position) || i + 1}`;
    return [r.device_id, name];
  }));
}

/** One relay, with the same methods as a plug so the accessories (HomeKit and Matter) can use it. */
class Relay {
  constructor(box, child, kind) {
    this.parent = box;
    this.id = child.device_id;
    this.kind = kind;
    this.info = { ...child };
    this.rec = { ...box.rec, id: child.device_id, model: child.model || box.rec.model };
    this.energyCapable = undefined;
    this.lastEnergy = 0;
    this.on = undefined; // as last read from the device
  }

  get ip() {
    return this.parent.ip;
  }

  get accountIndex() {
    return this.parent.accountIndex;
  }

  setInfo(params) {
    return this.parent.childCall(this.id, [{ method: 'set_device_info', params }]).then(() => ({}));
  }

  /** Watts and Wh. Models differ in which of the three they answer; the most precise one wins. */
  async getEnergy() {
    // Clear the previous response before a new attempt. A failed request must
    // not inherit stale per-method success information from an earlier poll.
    this.energyAnswers = null;
    const r = await this.parent.childCall(this.id, [{ method: 'get_energy_usage' }, { method: 'get_current_power' }, { method: 'get_emeter_data' }], { partial: true });
    const [usage, power, meter] = r.map((x) => (x.error_code === 0 ? x.result || {} : {}));
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const mw = num(meter.power_mw) ?? num(usage.current_power);
    const cumulativeWh = num(meter.total_wh) ?? (num(usage.total_energy_mwh) !== null
      ? usage.total_energy_mwh / 1000 : num(usage.total_energy_wh));
    const out = {
      watts: mw !== null ? mw / 1000 : num(power.current_power),
      todayWh: num(usage.today_energy_mwh) !== null ? usage.today_energy_mwh / 1000 : num(usage.today_energy),
      monthWh: num(usage.month_energy_mwh) !== null ? usage.month_energy_mwh / 1000 : num(usage.month_energy),
    };
    if (cumulativeWh !== null) out.cumulativeWh = cumulativeWh;
    const voltageMv = num(meter.voltage_mv) ?? num(usage.voltage_mv);
    const currentMa = num(meter.current_ma) ?? num(usage.current_ma);
    const voltage = voltageMv !== null ? voltageMv / 1000 : num(usage.voltage);
    const current = currentMa !== null ? currentMa / 1000 : num(usage.current);
    if (voltage !== null) out.voltage = voltage;
    if (current !== null) out.current = current;
    this.energyAnswers = r;
    return out;
  }
}

class RelayBox {
  constructor(platform, dev) {
    this.platform = platform;
    this.dev = dev;
    this.log = platform.log;
    this.relays = new Map(); // child id -> Relay
    this.layout = null; // which relays are in use, as text
    this.pending = null; // a different layout, seen once
    this.cleaned = false;
    this.logOn = platform.relayLog;
    this.seen = new Map(); // child id -> last reading, for the relay log
    platform.relayBoxes = (platform.relayBoxes || 0) + 1;
    this.tag = `${dev.rec.model} #${platform.relayBoxes}`; // for the relay log: which one, without its name
    if (this.logOn) {dev.trace = (t) => this.trace(t);}
  }

  get name() {
    return this.platform.label(this.dev);
  }

  note(text) {
    if (this.logOn) {this.log.info(`[relay log] ${this.tag} ${text}`);}
  }

  number(id) {
    const child = this.seen.get(id) || this.relays.get(id)?.info;
    return child ? `relay ${Number(child.position) || '?'}` : 'relay ?';
  }

  trace({ childId, requests, form, error, answer }) {
    const what = requests.map((r) => r.method + (r.params ? ` ${JSON.stringify(sanitize(r.params))}` : '')).join(' + ');
    // readings repeat every few seconds: only the first one and errors are worth a line
    const key = `${childId}|${requests[0].method}|${form}|${error ? error.message : 'ok'}`;
    const reading = requests.every((r) => r.method.startsWith('get_'));
    this.traced = this.traced || new Set();
    if (reading && this.traced.has(key)) {return;}
    this.traced.add(key);
    this.note(`${this.number(childId)}: ${what} (${form}) → ${error ? `error ${error.code}: ${sanitize(error.message)}` : `ok${reading ? ` ${JSON.stringify(sanitize(answer))}` : ''}`}`);
  }

  /** First reading. False when this turns out to be a normal device after all. */
  async setup(info) {
    if (this.logOn && !this.introduced) {
      this.introduced = true;
      this.note(`(plugin ${version}): these lines help us support this device; they hold no names, addresses or ids.`);
      this.note(`device: ${JSON.stringify(sanitize(info))}`);
      const parts = await this.dev.request('component_nego').catch((err) => ({ error: err.message }));
      this.note(`features: ${(parts.component_list || []).map((c) => `${c.id} ${c.ver_code}`).join(', ') || sanitize(parts.error || 'none')}`);
    }
    let children;
    try {
      children = await this.dev.getChildren();
    } catch (err) {
      if (this.listError !== err.message) {
        this.listError = err.message;
        this.note(`could not list its relays: ${sanitize(err.message)} (${err.code})`);
      }
      // Only an explicit unsupported-method response identifies a normal
      // plug. Other numeric device errors can be transient and must be retried.
      if (unsupportedEnergyError(err) && typeof info.device_on === 'boolean') {return false;}
      throw err;
    }
    if (children.complete === false) {
      throw new Error('the device returned an incomplete relay inventory');
    }
    if (!children.length && typeof info.device_on === 'boolean') {return false;}
    await this.apply(children);
    return true;
  }

  async poll() {
    // Keep polling the last confirmed relays even when inventory refresh fails.
    // A partial snapshot must not retire children or become a candidate layout;
    // a transport error must not starve energy reads either.
    let inventoryError;
    try {
      await this.apply(await this.dev.getChildren());
    } catch (error) {
      inventoryError = error;
    }
    let energyError;
    try {
      await this.readEnergy();
    } catch (error) {
      energyError = error;
    }
    // Preserve the inventory retry/error path even if an unexpected energy
    // accounting error occurs while servicing the last confirmed relays.
    if (inventoryError) {
      if (energyError) {
        this.log.debug(`${this.name}: relay energy read also failed: ${energyError.message || energyError}`);
      }
      throw inventoryError;
    }
    if (energyError) throw energyError;
  }

  get moving() {
    return [...this.relays.values()].some((r) => this.platform.handlers.get(r.id)?.moving);
  }

  async apply(children) {
    // An incomplete inventory (empty or non-empty) is not a real layout.
    // Ignore it without mutating confirmed state; poll() must still read known relays' energy.
    if (children.complete === false) {return false;}
    // An empty list is authoritative only when the hub completed the inventory
    // and this RelayBox already had a known layout. Require two consecutive
    // complete snapshots before retiring relays; an incomplete/initial empty
    // response must never erase the last known devices or their energy links.
    if (!children.length && (children.complete !== true || this.layout === null)) {
      throw new Error('the device lists no relays');
    }
    for (const c of children) {
      const diff = this.logOn && changes(this.seen.get(c.device_id), c);
      const first = !this.seen.has(c.device_id);
      this.seen.set(c.device_id, c);
      if (diff) {this.note(`${this.number(c.device_id)} ${first ? 'reports' : 'changed'}: ${JSON.stringify(diff)}`);}
    }
    const used = usedRelays(children, this.dev.info || {});
    const layout = JSON.stringify(used.map((c) => [c.device_id, relayKind(c)]));
    if (this.layout === null) {
      await this.build(used, layout);
    } else if (layout !== this.layout) {
      // the work mode was changed in the Tapo app. Wait until it is seen twice: removing an accessory
      // costs its room and automations, so one odd answer must not do that.
      if (layout === this.pending) {
        this.log.info(`${this.name}: the relays are used differently now, changing the accessories.`);
        await this.build(used, layout);
        // Retire cached HomeKit/Matter endpoints as soon as the new layout is
        // confirmed; otherwise removed relays linger until a third inventory poll.
        this.cleanUp();
      } else {
        this.pending = layout;
      }
    } else {
      this.pending = null;
      if (!this.cleaned && children.complete !== false) {this.cleanUp();}
    }
    for (const c of used) {
      const relay = this.relays.get(c.device_id);
      if (!relay || relay.kind !== relayKind(c)) {continue;}
      // switched here or on the wall: its power is worth a look now, not in 30 s
      if (relay.on !== c.device_on) {relay.lastEnergy = 0;}
      relay.on = c.device_on;
      this.platform.explain(relay, c);
      Object.assign(relay.info, c);
      const h = this.platform.handlers.get(c.device_id);
      if (h) {
        h.setReachable(true);
        h.update(c);
      }
      const mp = this.platform.matterPlugs.get(c.device_id);
      if (mp) {
        mp.setReachable(true);
        mp.update(c);
      }
    }
  }

  /** Accessories for the relays in use. Ones that already exist keep their place in Home. */
  async build(used, layout) {
    const p = this.platform;
    const names = relayNames(used, this.name);
    // first everything that asks the device, so a network problem can't leave this half done
    const made = new Map();
    const parentHidden = Boolean(p.overrides.get(this.dev.id)?.hidden);
    for (const c of used) {
      const kind = relayKind(c);
      const old = this.relays.get(c.device_id);
      const hidden = parentHidden || Boolean(p.overrides.get(c.device_id)?.hidden);
      if (!kind) {
        // A child can expose energy before its first complete On/Off state.
        // Keep an energy-only relay endpoint in the inventory so the normal
        // RelayBox poller can discover its capabilities without publishing
        // a HomeKit or Matter accessory with an invented state.
        made.set(c.device_id, old && old.kind === null ? old : new Relay(this.dev, c, null));
        continue;
      }
      if (old && old.kind === kind) {
        // A hidden energy-only relay may not have been probed at construction.
        // When it becomes visible, make the normal Matter capability check now.
        if (!hidden && METERED.has(kind) && p.wantsMatter(c.device_id) && old.energyCapable === undefined) {
          await this.hasEnergy(old);
        }
        continue;
      }
      const relay = new Relay(this.dev, c, kind);
      if (hidden && !p.collectHiddenEnergy?.(relay)) {continue;}
      made.set(c.device_id, relay);
      // Hidden energy-only relays must not be rejected by a one-shot capability probe:
      // let the normal poll retry transient failures and account the first successful sample.
      if (METERED.has(kind) && p.wantsMatter(relay.id) && !hidden) {await this.hasEnergy(relay);}
    }
    const next = new Map();
    this.dev.childHandlers = [];
    for (const c of used) {
      const kind = relayKind(c);
      const o = p.overrides.get(c.device_id) || {};
      const hidden = parentHidden || Boolean(o.hidden);
      const name = o.name || names.get(c.device_id);
      if (!kind) {
        const relay = made.get(c.device_id) || this.relays.get(c.device_id);
        if (relay && p.collectEnergy?.(relay)) next.set(c.device_id, relay);
        p.handlers.delete(c.device_id);
        p.unregister(p.uuid(c.device_id));
        p.dropMatter?.((ctx) => ctx.deviceId === c.device_id);
        if (!hidden) this.log.debug(`${name} (${c.category || c.model}): no confirmed On/Off state; retaining an energy-only child probe.`);
        continue;
      }
      const old = this.relays.get(c.device_id);
      if (hidden) {
        const relay = old && old.kind === kind ? old : made.get(c.device_id);
        if (relay && p.collectHiddenEnergy?.(relay)) next.set(c.device_id, relay);
        p.handlers.delete(c.device_id);
        p.unregister(p.uuid(c.device_id));
        p.dropMatter?.((ctx) => ctx.deviceId === c.device_id);
        continue;
      }
      if (old && old.kind === kind &&
          (p.handlers.has(c.device_id) || p.matterPlugs.has(c.device_id))) {
        next.set(c.device_id, old);
        const h = p.handlers.get(c.device_id);
        if (h) {this.dev.childHandlers.push(h);}
        continue;
      }
      // A relay can remain alive for energy accounting while hidden. If it
      // becomes visible again, reuse that same object and its persistent
      // EnergyCounter, but rebuild the HomeKit/Matter publication it lacked.
      const relay = made.get(c.device_id) || old;
      next.set(c.device_id, relay);
      const serial = `${this.dev.rec.mac || this.dev.id}-${Number(c.position) || next.size}`;
      if (METERED.has(kind) && p.wantsMatter(relay.id) && relay.energyCapable) {
        const ok = await p.setupMatterPlug(relay, c, { name, hkId: relay.id, serial });
        if (ok && !o.keepHomeKit) {
          p.handlers.delete(relay.id);
          p.unregister(p.uuid(relay.id), 'is now in Apple Home through Matter: removed its HomeKit copy');
          continue;
        }
      }
      const { Categories } = p.api.hap;
      const [Type, category, service] = {
        blind: [BlindAccessory, Categories.WINDOW_COVERING, 'WindowCovering'],
        plug: [PlugAccessory, Categories.OUTLET, 'Outlet'],
        switch: [RelayAccessory, Categories.SWITCH, 'Switch'],
        light: [BulbAccessory, Categories.LIGHTBULB, 'Lightbulb'],
        fan: [FanAccessory, Categories.FAN, 'Fanv2'],
      }[kind];
      const accessory = p.accessoryFor(relay.id, name, category, this.dev.id);
      accessory.category = category;
      const { Service } = p.api.hap;
      // the same relay in another work mode: only one of these at a time
      for (const other of ['WindowCovering', 'Outlet', 'Switch', 'Lightbulb', 'Fanv2']) {
        const s = other !== service && accessory.getService(Service[other]);
        if (s) {accessory.removeService(s);}
      }
      const h = new Type(p, accessory, relay, c);
      h.setInfo({ model: relay.rec.model, serial, firmware: c.fw_ver });
      p.handlers.set(relay.id, h);
      this.dev.childHandlers.push(h);
    }
    for (const id of this.relays.keys()) {if (!next.has(id)) {p.handlers.delete(id);}}
    this.relays = next;
    this.layout = layout;
    this.pending = null;
    this.cleaned = false;
    const visible = [...next.values()].filter((r) => p.handlers.has(r.id) || p.matterPlugs.has(r.id));
    const hiddenCount = next.size - visible.length;
    const kinds = visible.map((r) => ({ blind: 'roller shutter', plug: 'socket', switch: 'switch', light: 'light', fan: 'fan' })[r.kind]);
    this.log.info(`${this.name} (${this.dev.rec.model}): ${kinds.length ? kinds.join(' + ') : 'no relay to show'} in Apple Home${hiddenCount ? `; ${hiddenCount} hidden metered relay(s) remain in energy accounting` : ''}.`);
  }

  /** Whether a relay measures power. Only a clear answer counts: a network problem is thrown. */
  async hasEnergy(relay) {
    try {
      const e = await relay.getEnergy();
      const hasEnergy = [e.watts, e.todayWh, e.monthWh, e.cumulativeWh].some(Number.isFinite);
      const hasElectricalTelemetry = [e.voltage, e.current].some(Number.isFinite);
      const hasPartialErrors = hasInconclusiveEnergyAnswers(relay.energyAnswers);
      if (hasEnergy) relay.energyCapable = true;
      else if (!hasElectricalTelemetry && !hasPartialErrors) relay.energyCapable = false;
    } catch (err) {
      if (!unsupportedEnergyError(err)) {throw err;}
      relay.energyCapable = false;
    }
    return relay.energyCapable;
  }

  /** Power: every 10 s for relays that show it in Apple Home (Matter), every 30 s for a socket's "In Use". */
  async readEnergy() {
    const p = this.platform;
    for (const relay of this.relays.values()) {
      const mp = p.matterPlugs.get(relay.id);
      const h = p.handlers.get(relay.id);
      const collectEnergy = p.collectEnergy?.(relay) === true;
      if (relay.energyCapable === false || !(mp || h?.updateEnergy || collectEnergy)) {continue;}
      if (Date.now() - relay.lastEnergy < (mp ? 9_500 : 29_500)) {continue;}
      relay.lastEnergy = Date.now();
      try {
        const e = await relay.getEnergy();
        const hasEnergy = [e?.watts, e?.todayWh, e?.monthWh, e?.cumulativeWh].some(Number.isFinite);
        if (!hasEnergy) {
          // Voltage/current-only telemetry is incomplete, not proof that the
          // endpoint has no meter. Keep the capability probe pending so a later
          // upstream poll can discover its accumulated energy fields.
          const hasElectricalTelemetry = [e?.voltage, e?.current].some(Number.isFinite);
          // Relay.getEnergy() preserves the individual method answers. A
          // partially successful response is not proof that the relay lacks
          // an energy meter: failed methods may be transient device errors.
          const hasPartialErrors = hasInconclusiveEnergyAnswers(relay.energyAnswers);
          if (relay.energyCapable === undefined && !hasElectricalTelemetry && !hasPartialErrors) {
            relay.energyCapable = false;
          }
          continue;
        }
        relay.energyCapable = true;
        if (h?.updateEnergy) {h.updateEnergy(e);}
        if (mp) {mp.updateEnergy(e);}
      } catch (err) {
        if (relay.energyCapable === undefined && unsupportedEnergyError(err)) {relay.energyCapable = false;}
        this.log.debug(`${this.name}: power reading: ${err.message}`);
      }
    }
  }

  /**
   * Accessories this device no longer needs: the single dead outlet older versions made for the box
   * (or homebridge-kasa-python's), and relays of the other work mode.
   */
  cleanUp() {
    this.cleaned = true;
    const p = this.platform;
    const box = p.uuid(this.dev.info?.device_id || this.dev.id);
    // an L730 worked as one light before: whoever has that one keeps it, next to its two lamps
    if (this.dev.kind !== 'bulb') {p.unregister(box, 'was the whole device: replaced by its relays');}
    for (const [uuid, acc] of [...p.cached]) {
      const id = acc.context.deviceId;
      if (acc.context.parentId !== this.dev.id || p.handlers.has(id)) {continue;}
      p.unregister(uuid, 'is not in use on the device any more: removed from HomeKit');
    }
    p.dropMatter((ctx) => ctx.deviceId === this.dev.id || (ctx.parentId === this.dev.id && !['plug', 'switch'].includes(this.relays.get(ctx.deviceId)?.kind)));
  }
}

module.exports = { RelayBox, Relay, relayKind, usedRelays, relayNames, mayHaveRelays, hasInconclusiveEnergyAnswers, METERED };
