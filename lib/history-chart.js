'use strict';

const RANGE_CONFIG = {
  day: { ms: 24 * 60 * 60 * 1000, bucketMs: 60 * 60 * 1000, bucketCount: 24 },
  week: { ms: 7 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 7 },
  month: { ms: 30 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 30 },
  quarter: { ms: 90 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 90 },
  halfyear: { ms: 180 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 180 },
  year: { ms: 365 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 365 },
};

function zonedParts(date, timeZone) {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).formatToParts(date);
      return Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
    } catch {}
  }
  return {
    year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
    hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(),
  };
}

function getRangeStartAt(now = Date.now(), range = 'day', timeZone = null) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const parts = zonedParts(new Date(now), timeZone);
  const localBoundary = Date.UTC(parts.year, parts.month - 1, parts.day, safeRange === 'day' ? parts.hour : 0);
  let boundary = localBoundary;
  if (timeZone) {
    try {
      const offsetAt = instant => {
        const p = zonedParts(new Date(instant), timeZone);
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
      };
      boundary = localBoundary - offsetAt(now);
      boundary = localBoundary - offsetAt(boundary);
    } catch {}
  } else {
    const local = new Date(now);
    if (safeRange === 'day') local.setMinutes(0, 0, 0);
    else local.setHours(0, 0, 0, 0);
    boundary = local.getTime();
  }
  return boundary - (selected.bucketCount - 1) * selected.bucketMs;
}

function buildHistory(rows, { range = 'day', deviceId = null, now = Date.now(), timeZone = null } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const startAt = getRangeStartAt(now, safeRange, timeZone);
  const buckets = Array.from({ length: selected.bucketCount }, (_, index) => ({
    at: startAt + index * selected.bucketMs, energyWh: 0, sampleCount: 0, deltaCount: 0,
  }));
  const records = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const timestamp = Date.parse(row.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    const id = String(row.device_id || '');
    if (deviceId && id !== deviceId) continue;
    const total = row.lifetime_wh === '' || row.lifetime_wh === null || row.lifetime_wh === undefined
      ? null : Number(row.lifetime_wh);
    records.push({ timestamp, id, total });
  }
  records.sort((a, b) => a.timestamp - b.timestamp);
  const previousTotals = new Map();
  const deviceEnergyWh = {};
  let sampleCount = 0;
  for (const record of records) {
    const { timestamp, id, total } = record;
    if (!Number.isFinite(total)) continue;
    const previous = previousTotals.get(id);
    previousTotals.set(id, total);
    if (timestamp < startAt || timestamp > now) continue;
    const bucketIndex = Math.min(selected.bucketCount - 1, Math.floor((timestamp - startAt) / selected.bucketMs));
    const bucket = buckets[bucketIndex];
    bucket.sampleCount++;
    sampleCount++;
    if (Number.isFinite(previous)) {
      const delta = total - previous;
      if (delta >= 0) {
        bucket.energyWh += delta;
        bucket.deltaCount++;
        deviceEnergyWh[id] = (deviceEnergyWh[id] || 0) + delta;
      }
    }
  }
  const points = buckets.map(bucket => ({
    at: bucket.at, endAt: bucket.at + selected.bucketMs,
    energyWh: bucket.deltaCount ? bucket.energyWh : null,
    sampleCount: bucket.sampleCount, deltaCount: bucket.deltaCount,
  }));
  const energyWh = points.reduce((sum, point) => sum + (point.energyWh || 0), 0);
  return { range: safeRange, deviceId, startAt, endAt: now, timeZone, points, energyWh, deviceEnergyWh, sampleCount, bucketMs: selected.bucketMs };
}

function buildHistoryFromIntervals(intervals, { range = 'day', deviceId = null, now = Date.now(), timeZone = null } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const startAt = getRangeStartAt(now, safeRange, timeZone);
  const buckets = Array.from({ length: selected.bucketCount }, (_, index) => ({
    at: startAt + index * selected.bucketMs, energyWh: 0, sampleCount: 0, deltaCount: 0,
  }));
  const deviceEnergyWh = {};
  for (const interval of intervals || []) {
    if (!interval || typeof interval !== 'object') continue;
    const id = String(interval.deviceId || '');
    if (deviceId && id !== deviceId) continue;
    const timestamp = Date.parse(interval.end);
    const energy = Number(interval.wh);
    if (!Number.isFinite(timestamp) || timestamp < startAt || timestamp > now ||
        !Number.isFinite(energy) || energy < 0) continue;
    const bucketIndex = Math.min(selected.bucketCount - 1, Math.floor((timestamp - startAt) / selected.bucketMs));
    const bucket = buckets[bucketIndex];
    bucket.energyWh += energy;
    bucket.sampleCount++;
    bucket.deltaCount++;
    deviceEnergyWh[id] = (deviceEnergyWh[id] || 0) + energy;
  }
  const points = buckets.map(bucket => ({
    at: bucket.at, endAt: bucket.at + selected.bucketMs,
    energyWh: bucket.deltaCount ? bucket.energyWh : null,
    sampleCount: bucket.sampleCount, deltaCount: bucket.deltaCount,
  }));
  const energyWh = points.reduce((sum, point) => sum + (point.energyWh || 0), 0);
  const sampleCount = points.reduce((sum, point) => sum + point.sampleCount, 0);
  return { range: safeRange, deviceId, startAt, endAt: now, timeZone, points, energyWh, deviceEnergyWh, sampleCount, bucketMs: selected.bucketMs };
}

// Rebuild historical hourly buckets from the cumulative CSV archive, then let
// the interval journal replace matching device/hour buckets. This keeps pre-ledger
// history visible without double-counting samples recorded by both sources.
function mergeHistorySources(rows, intervals, options = {}) {
  const range = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, options.range) ? options.range : 'day';
  const now = options.now ?? Date.now();
  const startAt = getRangeStartAt(now, range, options.timeZone || null);
  const selected = RANGE_CONFIG[range];
  const byHour = new Map();
  const ordered = [];
  for (const row of rows || []) {
    const timestamp = Date.parse(row?.timestamp);
    const id = String(row?.device_id || '');
    const total = row?.lifetime_wh === '' || row?.lifetime_wh == null ? NaN : Number(row.lifetime_wh);
    if (!id || !Number.isFinite(timestamp) || !Number.isFinite(total)) continue;
    ordered.push({ id, timestamp, total });
  }
  ordered.sort((a, b) => a.timestamp - b.timestamp);
  const previous = new Map();
  for (const item of ordered) {
    const prior = previous.get(item.id);
    previous.set(item.id, item);
    if (!prior || item.timestamp < startAt || item.timestamp > now) continue;
    const delta = item.total - prior.total;
    if (delta < 0) continue;
    const hour = Math.floor(item.timestamp / selected.bucketMs) * selected.bucketMs;
    const key = item.id + '\u0000' + hour;
    const entry = byHour.get(key) || { deviceId: item.id, start: new Date(prior.timestamp).toISOString(), end: new Date(item.timestamp).toISOString(), wh: 0 };
    entry.wh += delta;
    entry.start = new Date(Math.min(Date.parse(entry.start), prior.timestamp)).toISOString();
    entry.end = new Date(Math.max(Date.parse(entry.end), item.timestamp)).toISOString();
    byHour.set(key, entry);
  }
  for (const interval of intervals || []) {
    const id = String(interval?.deviceId || '');
    const timestamp = Date.parse(interval?.end);
    const wh = Number(interval?.wh);
    if (!id || !Number.isFinite(timestamp) || !Number.isFinite(wh) || wh < 0 || timestamp < startAt || timestamp > now) continue;
    const hour = Math.floor(timestamp / selected.bucketMs) * selected.bucketMs;
    byHour.set(id + '\u0000' + hour, { deviceId: id, start: interval.start || interval.end, end: interval.end, wh });
  }
  return buildHistoryFromIntervals([...byHour.values()], options);
}

module.exports = { buildHistory, buildHistoryFromIntervals, mergeHistorySources, getRangeStartAt, RANGE_CONFIG };
