'use strict';
// Watches H100 child trigger logs. State transitions for contact, leak and presence
// arrive in this stream before the hub's child inventory catches up.
const { EventEmitter } = require('node:events');

const PAGES = [10, 50, 200];
const CATCH_UP_MS = 10_000;
const SENSOR_KINDS = new Set(['contact', 'leak', 'presence']);
const SENSOR_POLL_MS = 800;
const REFUSED_MS = 60_000;

// Event names and payloads follow the H100 trigger-log protocol used by Tapo Hub.
const STATES = {
  open: { state: { open: true } },
  close: { state: { open: false } },
  waterleak: { state: { water_leak_status: 'water_leak' } },
  waterdry: { state: { water_leak_status: 'water_dry' } },
  humanpresence: { state: { human_presence: true } },
  humanabsence: { state: { human_presence: false } },
};

/** Turns a raw H100 log entry into a button, motion, sensor-state or other event. */
function normaliseEntry(e) {
  const name = String(e.event || '').toLowerCase().replace(/[_\s-]/g, '');
  const p = e.params || {};
  if (name === 'singleclick') return { type: 'single' };
  if (name === 'doubleclick') return { type: 'double' };
  if (name === 'rotation') {
    const deg = Number(p.rotate_deg ?? p.rotation_degrees ?? 0);
    return { type: 'rotate', degrees: Number.isFinite(deg) ? deg : 0 };
  }
  if (name === 'motion') return { type: 'motion' };
  if (STATES[name]) return { type: 'state', ...STATES[name] };
  return { type: 'other', name: e.event };
}

function newEntries(logs, cursor) {
  const sorted = [...(logs || [])].filter(l => Number.isFinite(l.id)).sort((a, b) => a.id - b.id);
  const newest = sorted.length ? sorted[sorted.length - 1].id : null;
  if (cursor === null || cursor === undefined) return { events: [], cursor: newest ?? 0 };
  if (newest !== null && newest < cursor) return { events: [], cursor: newest };
  const fresh = sorted.filter(l => l.id > cursor);
  return { events: fresh, cursor: newest !== null ? Math.max(newest, cursor) : cursor };
}

class HubWatcher extends EventEmitter {
  constructor(hub, { intervalMs = 400, hotMs = 4000, hotGapMs = 60, debug = () => {} } = {}) {
    super();
    this.hub = hub;
    this.intervalMs = Math.max(150, intervalMs);
    this.hotMs = hotMs;
    this.hotGapMs = hotGapMs;
    this.lastFull = 0;
    this.children = new Map();
    this.debug = debug;
    this.timer = null;
    this.running = false;
    this.stopped = false;
    this.failures = 0;
  }

  watch(childId, kind) {
    if (!this.children.has(childId)) this.children.set(childId, { cursor: null, kind, hotUntil: 0, at: 0 });
  }

  unwatch(childId) {
    this.children.delete(childId);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const loop = async () => {
      if (!this.running) return;
      const t0 = Date.now();
      const full = t0 - this.lastFull >= this.intervalMs - 20;
      if (full) this.lastFull = t0;
      await this.pollOnce(full ? null : st => st.hotUntil > t0);
      // A stop can happen while triggerLogs is in flight. Do not schedule another timer.
      if (!this.running) return;
      if (this.failures) {
        this.timer = setTimeout(loop, Math.min(10_000, this.intervalMs * 2 ** Math.min(this.failures, 5)));
        return;
      }
      const now = Date.now();
      const hot = [...this.children.values()].some(st => st.hotUntil > now);
      const nextFull = this.lastFull + this.intervalMs - now;
      this.timer = setTimeout(loop, Math.max(hot ? 0 : 50, hot ? Math.min(this.hotGapMs, nextFull) : nextFull));
    };
    loop();
  }

  stop() {
    this.running = false;
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  async entries(id, st) {
    let logs = [];
    for (const size of PAGES) {
      logs = await this.hub.triggerLogs(id, size, { timeoutMs: 3000 });
      if (st.cursor === null || logs.length < size || logs.some(l => l.id <= st.cursor) || Date.now() - st.at > CATCH_UP_MS) break;
    }
    return logs;
  }

  async pollOnce(only) {
    for (const [id, st] of this.children) {
      const now = Date.now();
      if ((only && !only(st)) || st.skipUntil > now || (SENSOR_KINDS.has(st.kind) && now - st.at < SENSOR_POLL_MS)) continue;
      try {
        const logs = await this.entries(id, st);
        // Ignore a response that arrived after stop; it must not publish stale events.
        if (this.stopped) return;
        if (this.children.get(id) !== st) continue;
        const { events, cursor } = newEntries(logs, st.cursor);
        st.cursor = cursor;
        st.at = Date.now();
        if (this.failures >= 3) this.emit('online');
        this.failures = 0;
        if (events.length && st.kind !== 'motion' && !SENSOR_KINDS.has(st.kind)) st.hotUntil = Date.now() + this.hotMs;
        for (const e of events) {
          const ev = { childId: id, id: e.id, timestamp: e.timestamp, raw: e, ...normaliseEntry(e) };
          this.debug(`hub event ${id.slice(-6)} ${ev.type}${ev.degrees ? ` ${ev.degrees}°` : ''} (#${e.id})`);
          this.emit('event', ev);
        }
      } catch (err) {
        // Ignore failures from requests whose child was removed or watcher stopped.
        if (this.stopped) return;
        if (this.children.get(id) !== st) continue;
        if (typeof err.code === 'number') {
          st.skipUntil = Date.now() + REFUSED_MS;
          this.debug(`hub: no log for ${id.slice(-6)} (${err.message})`);
          continue;
        }
        this.failures++;
        if (this.failures === 3) this.emit('offline', err);
        this.emit('error', err);
        // A transient failure belongs to this child request. Continue polling
        // other children so one unreachable sensor cannot starve the whole H100.
        continue;
      }
    }
  }
}

module.exports = { HubWatcher, newEntries, normaliseEntry };
