'use strict';

// Adapted from pirates-killer/homebridge-tapo-hub v1.0.0-beta.3 (Apache-2.0).
// A relay is a child endpoint of a multi-relay device, not a second KLAP session.

const RELAY_MODELS = /^(S112|S110E|P300M?|P304M?|P306|P316M?|P210M?|P400M?|EP40M|TP25|PW25|TPB65|L73\d|TLB43)\b/i;
const METERED = new Set(['plug', 'switch']);

function mayHaveRelays(rec = {}, info = {}) {
  return typeof info.device_on !== 'boolean' || RELAY_MODELS.test(rec.model || info.model || '');
}

function relayKind(child = {}) {
  const cat = String(child.category || '');
  if (/\.sub-motor$/.test(cat)) return 'blind';
  // Preserve the child's accessory identity when a hub inventory record
  // temporarily omits device_on. The HomeKit handler can then report No
  // Response without mistaking a missing reading for a removed relay.
  if (typeof child.device_on !== 'boolean') {
    if (/powerstrip/.test(cat)) return 'plug';
    if (/\.sub-(plug|switch)$/.test(cat)) return 'switch';
    return null;
  }
  if (/^light\.sub-bulb|\.sub-(dimmer|bulb)$/.test(cat)) return 'light';
  if (/\.sub-fan$/.test(cat)) return 'fan';
  return /powerstrip/.test(cat) ? 'plug' : 'switch';
}

function usedRelays(children = [], info = {}) {
  const hasMotor = children.some(c => relayKind(c) === 'blind');
  return children.filter(c => {
    if (c.active_status !== undefined && c.active_status !== null) return c.active_status === 'active';
    const mode = c.device_mode || info.device_mode;
    if (!hasMotor || !mode) return true;
    return (relayKind(c) === 'blind') === (mode === 'motor');
  }).filter(c => c.sub_device_mode !== 'wireless_switch')
    .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0));
}

function relayNames(relays, boxName) {
  const count = new Map();
  for (const r of relays) count.set(r.nickname, (count.get(r.nickname) || 0) + 1);
  return new Map(relays.map((r, i) => {
    const own = String(r.nickname || '').trim();
    const name = own && count.get(r.nickname) === 1 ? own
      : relays.length === 1 ? own || boxName : `${own || boxName} ${Number(r.position) || i + 1}`;
    return [r.device_id, name];
  }));
}

class Relay {
  constructor(parent, child, kind) {
    this.parent = parent;
    this.id = child.device_id;
    this.kind = kind;
    this.info = { ...child };
    this.rec = { ...parent.rec, id: child.device_id, model: child.model || parent.rec.model };
    this.energyCapable = undefined;
    this.lastEnergy = 0;
    this.on = typeof child.device_on === 'boolean' ? child.device_on : undefined;
  }

  get ip() { return this.parent.ip; }
  get accountIndex() { return this.parent.transport?.account; }

  async setInfo(params) {
    const answer = await this.parent.childCall(this.id, [{ method: 'set_device_info', params }]);
    return answer[0]?.result || {};
  }

  async getEnergy() {
    const answers = await this.parent.childCall(this.id, [
      { method: 'get_energy_usage' },
      { method: 'get_current_power' },
      { method: 'get_emeter_data' },
    ], { partial: true });
    const byMethod = new Map(answers.map(a => [a.method, a.error_code === 0 ? a.result || {} : {}]));
    const usage = byMethod.get('get_energy_usage') || {};
    const power = byMethod.get('get_current_power') || {};
    const meter = byMethod.get('get_emeter_data') || {};
    const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
    const mw = num(meter.power_mw) ?? num(usage.current_power);
    const todayWh = num(usage.today_energy_mwh) !== null ? usage.today_energy_mwh / 1000 : num(usage.today_energy);
    const monthWh = num(usage.month_energy_mwh) !== null ? usage.month_energy_mwh / 1000 : num(usage.month_energy);
    return {
      watts: mw !== null ? mw / 1000 : num(power.current_power),
      todayWh,
      monthWh,
    };
  }
}

module.exports = { Relay, relayKind, usedRelays, relayNames, mayHaveRelays, METERED };
