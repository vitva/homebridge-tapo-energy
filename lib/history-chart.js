'use strict';

const RANGE_CONFIG = {
  day: { ms: 24 * 60 * 60 * 1000, bucketMs: 60 * 60 * 1000, bucketCount: 24 },
  week: { ms: 7 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 7 },
  month: { ms: 30 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 30 },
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
    year: date.getFullYear(), month: date.getMonth() + 1,
    day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(),
  };
}

function getRangeStartAt(now = Date.now(), range = 'day', timeZone = null) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const date = new Date(now);
  const parts = zonedParts(date, timeZone);
  const localBoundary = Date.UTC(parts.year, parts.month - 1, parts.day, safeRange === 'day' ? parts.hour : 0);
  let boundary = localBoundary;
  if (timeZone) {
    try {
      const offsetAt = instant => {
        const p = zonedParts(new Date(instant), timeZone);
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
      };
      boundary -= offsetAt(now);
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
  const endBucketAt = startAt + (selected.bucketCount - 1) * selected.bucketMs;
  const buckets = Array.from({ length: selected.bucketCount }, (_, index) => ({
    at: startAt + index * selected.bucketMs,
    energyWh: 0,
    sampleCount: 0,
    deltaCount: 0,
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
    const bucketIndex = Math.min(
      selected.bucketCount - 1,
      Math.floor((timestamp - startAt) / selected.bucketMs),
    );
    const bucket = buckets[bucketIndex];
    bucket.sampleCount++;
    sampleCount++;

    // Attribute each cumulative-counter delta to the time bucket containing
    // the newer reading. A first reading without a prior baseline adds no energy.
    if (Number.isFinite(previous)) {
      const delta = total - previous;
      // Counter resets must not create negative consumption or a false spike.
      if (delta >= 0) {
        bucket.energyWh += delta;
        bucket.deltaCount++;
        deviceEnergyWh[id] = (deviceEnergyWh[id] || 0) + delta;
      }
    }
  }

  const points = buckets.map(bucket => ({
    at: bucket.at,
    endAt: bucket.at + selected.bucketMs,
    energyWh: bucket.deltaCount ? bucket.energyWh : null,
    sampleCount: bucket.sampleCount,
    deltaCount: bucket.deltaCount,
  }));
  const energyWh = points.reduce((sum, point) => sum + (point.energyWh || 0), 0);

  return {
    range: safeRange, deviceId, startAt, endAt: now, timeZone,
    points, energyWh, deviceEnergyWh, sampleCount,
    bucketMs: selected.bucketMs,
  };
}

function buildHistoryFromIntervals(intervals, { range = 'day', deviceId = null, now = Date.now(), timeZone = null } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const startAt = getRangeStartAt(now, safeRange, timeZone);
  const buckets = Array.from({ length: selected.bucketCount }, (_, index) => ({
    at: startAt + index * selected.bucketMs,
    energyWh: 0,
    sampleCount: 0,
    deltaCount: 0,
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
    const bucketIndex = Math.min(
      selected.bucketCount - 1,
      Math.floor((timestamp - startAt) / selected.bucketMs),
    );
    const bucket = buckets[bucketIndex];
    bucket.energyWh += energy;
    bucket.sampleCount++;
    bucket.deltaCount++;
    deviceEnergyWh[id] = (deviceEnergyWh[id] || 0) + energy;
  }

  const points = buckets.map(bucket => ({
    at: bucket.at,
    endAt: bucket.at + selected.bucketMs,
    energyWh: bucket.deltaCount ? bucket.energyWh : null,
    sampleCount: bucket.sampleCount,
    deltaCount: bucket.deltaCount,
  }));
  const energyWh = points.reduce((sum, point) => sum + (point.energyWh || 0), 0);
  const sampleCount = points.reduce((sum, point) => sum + point.sampleCount, 0);
  return {
    range: safeRange, deviceId, startAt, endAt: now, timeZone,
    points, energyWh, deviceEnergyWh, sampleCount,
    bucketMs: selected.bucketMs,
  };
}

module.exports = { buildHistory, buildHistoryFromIntervals, getRangeStartAt, RANGE_CONFIG };
