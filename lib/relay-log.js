'use strict';
// Privacy-safe diagnostics for multi-relay devices. These lines may be shared in public issues.

const PRIVATE = /(_id|mac|ssid|nickname|ip|region|owner|avatar|location_info|email|password|token|key|lang|time_diff)$|^(latitude|longitude|la|lo|specs)$/i;
const NOISE = new Set(['on_time', 'auto_off_remain_time', 'rssi', 'signal_level', 'current_power', 'local_time', 'today_runtime', 'month_runtime']);

function sanitize(value, depth = 0) {
  if (Array.isArray(value)) return depth > 5 ? '[…]' : value.slice(0, 20).map(item => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 5) return '{…}';
    return Object.fromEntries(Object.entries(value).filter(([key]) => !PRIVATE.test(key))
      .map(([key, item]) => [key, sanitize(item, depth + 1)]));
  }
  if (typeof value === 'string') {
    if (/(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{12,}|@/i.test(value)) return '(hidden)';
    return value.length > 60 ? value.slice(0, 60) + '…' : value;
  }
  return value;
}

function changes(before, after) {
  const a = sanitize(before || {}), b = sanitize(after || {});
  const out = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!NOISE.has(key) && JSON.stringify(a[key]) !== JSON.stringify(b[key])) out[key] = b[key] === undefined ? null : b[key];
  }
  return Object.keys(out).length ? out : null;
}

const isBeta = version => String(version).includes('-');

module.exports = { sanitize, changes, isBeta };
