'use strict';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const RANGE_CONFIG = {
  day: { bucket: 'hour', bucketCount: 24, bucketMs: 60 * 60 * 1000 },
  week: { bucket: 'hour', bucketCount: 168, bucketMs: 60 * 60 * 1000 },
  month: { bucket: 'day', bucketCount: 30, bucketMs: DAY },
  sixty: { bucket: 'day', bucketCount: 60, bucketMs: DAY },
  quarter: { bucket: 'day', bucketCount: 90, bucketMs: DAY },
  halfyear: { bucket: 'week', bucketCount: 26, days: 180 },
  year: { bucket: 'month', bucketCount: 12 },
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

function localInstant(year, month, day, hour = 0, timeZone = null) {
  const local = Date.UTC(year, month - 1, day, hour);
  if (!timeZone) return new Date(year, month - 1, day, hour).getTime();
  const offsetAt = instant => {
    const p = zonedParts(new Date(instant), timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
      Math.floor(instant / 1000) * 1000;
  };
  let result = local - offsetAt(local);
  result = local - offsetAt(result);
  return result;
}

function monthStart(now, monthsBack, timeZone) {
  const p = zonedParts(new Date(now), timeZone);
  const date = new Date(Date.UTC(p.year, p.month - 1 - monthsBack, 1));
  return localInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, timeZone);
}

function buildBuckets(now, range, timeZone) {
  const config = RANGE_CONFIG[range];
  const p = zonedParts(new Date(now), timeZone);
  if (config.bucket === 'month') {
    return Array.from({ length: config.bucketCount }, (_, index) => {
      const date = new Date(Date.UTC(p.year, p.month - 1 - (config.bucketCount - 1) + index, 1));
      const at = localInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, timeZone);
      const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
      const endAt = localInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, 1, 0, timeZone);
      return { at, endAt, energyWh: 0, sampleCount: 0, deltaCount: 0 };
    });
  }
  // Hour-based views are rolling elapsed-time windows. Use UTC hour
  // boundaries so the repeated/missing local hour at DST transitions is
  // represented exactly once per real elapsed hour.
  if (config.bucket === 'hour') {
    const boundary = Math.floor(now / HOUR) * HOUR;
    const startAt = boundary - (config.bucketCount - 1) * HOUR;
    return Array.from({ length: config.bucketCount }, (_, index) => ({
      at: startAt + index * HOUR, endAt: startAt + (index + 1) * HOUR,
      energyWh: 0, sampleCount: 0, deltaCount: 0,
    }));
  }

  // Day/week views follow calendar midnights in the configured time zone.
  // Adding 24h in milliseconds here would shift boundaries after DST changes.
  if (config.bucket === 'week') {
    const startDate = new Date(Date.UTC(p.year, p.month - 1, p.day - (config.days - 1)));
    const firstBucketDays = config.days - (config.bucketCount - 1) * 7;
    return Array.from({ length: config.bucketCount }, (_, index) => {
      const offsetDays = index === 0 ? 0 : firstBucketDays + (index - 1) * 7;
      const durationDays = index === 0 ? firstBucketDays : 7;
      const date = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate() + offsetDays));
      const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + durationDays));
      const at = localInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, timeZone);
      const endAt = localInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, timeZone);
      return { at, endAt, energyWh: 0, sampleCount: 0, deltaCount: 0 };
    });
  }

  const startDate = new Date(Date.UTC(p.year, p.month - 1, p.day - (config.bucketCount - 1)));
  return Array.from({ length: config.bucketCount }, (_, index) => {
    const date = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate() + index));
    const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
    const at = localInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, timeZone);
    const endAt = localInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, timeZone);
    return { at, endAt, energyWh: 0, sampleCount: 0, deltaCount: 0 };
  });
}

function getRangeStartAt(now = Date.now(), range = 'day', timeZone = null) {
  const safe = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  return buildBuckets(now, safe, timeZone)[0].at;
}

function bucketIndexFor(buckets, timestamp) {
  let low = 0, high = buckets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (timestamp < buckets[mid].at) high = mid - 1;
    else if (timestamp >= buckets[mid].endAt) low = mid + 1;
    else return mid;
  }
  return -1;
}

function finishHistory(buckets, options, deviceEnergyWh, sampleCount) {
  const points = buckets.map(bucket => ({
    at: bucket.at, endAt: bucket.endAt,
    energyWh: bucket.deltaCount ? bucket.energyWh : null,
    sampleCount: bucket.sampleCount, deltaCount: bucket.deltaCount,
  }));
  return {
    range: options.range, deviceId: options.deviceId, startAt: buckets[0]?.at,
    endAt: options.now, timeZone: options.timeZone, points,
    energyWh: points.reduce((sum, point) => sum + (point.energyWh || 0), 0),
    deviceEnergyWh, sampleCount,
    bucketMs: buckets.length > 1 ? buckets[1].at - buckets[0].at : null,
  };
}

function buildHistory(rows, { range = 'day', deviceId = null, now = Date.now(), timeZone = null } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const options = { range: safeRange, deviceId, now, timeZone };
  const buckets = buildBuckets(now, safeRange, timeZone);
  const records = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const timestamp = Date.parse(row.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    const id = String(row.device_id || '');
    if (deviceId && id !== deviceId) continue;
    const total = row.lifetime_wh === '' || row.lifetime_wh === null || row.lifetime_wh === undefined ? null : Number(row.lifetime_wh);
    records.push({ timestamp, id, total });
  }
  records.sort((a, b) => a.timestamp - b.timestamp);
  const previousTotals = new Map(), deviceEnergyWh = {};
  let sampleCount = 0;
  for (const record of records) {
    const previous = previousTotals.get(record.id);
    previousTotals.set(record.id, record.total);
    if (!Number.isFinite(record.total)) continue;
    const index = bucketIndexFor(buckets, record.timestamp);
    if (index < 0) continue;
    const bucket = buckets[index];
    bucket.sampleCount++; sampleCount++;
    if (Number.isFinite(previous)) {
      const delta = record.total - previous;
      if (delta >= 0) {
        bucket.energyWh += delta; bucket.deltaCount++;
        deviceEnergyWh[record.id] = (deviceEnergyWh[record.id] || 0) + delta;
      }
    }
  }
  return finishHistory(buckets, options, deviceEnergyWh, sampleCount);
}

function buildHistoryFromIntervals(intervals, { range = 'day', deviceId = null, now = Date.now(), timeZone = null } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const options = { range: safeRange, deviceId, now, timeZone };
  const buckets = buildBuckets(now, safeRange, timeZone);
  const deviceEnergyWh = {};
  for (const interval of intervals || []) {
    if (!interval || typeof interval !== 'object') continue;
    const id = String(interval.deviceId || '');
    if (deviceId && id !== deviceId) continue;
    const timestamp = Date.parse(interval.end), energy = Number(interval.wh);
    const index = bucketIndexFor(buckets, timestamp);
    if (index < 0 || !Number.isFinite(energy) || energy < 0) continue;
    const bucket = buckets[index];
    bucket.energyWh += energy; bucket.sampleCount++; bucket.deltaCount++;
    deviceEnergyWh[id] = (deviceEnergyWh[id] || 0) + energy;
  }
  const sampleCount = buckets.reduce((sum, bucket) => sum + bucket.sampleCount, 0);
  return finishHistory(buckets, options, deviceEnergyWh, sampleCount);
}

function mergeHistorySources(rows, intervals, options = {}) {
  const range = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, options.range) ? options.range : 'day';
  const now = options.now ?? Date.now();
  const startAt = getRangeStartAt(now, range, options.timeZone || null);
  const selected = RANGE_CONFIG[range];
  const byHour = new Map(), ordered = [];
  // A pre-indexed CSV archive supplies the same device-hour fallback as raw
  // CSV rows. The live interval journal below deliberately replaces matching
  // archive hours instead of being added to them.
  for (const archived of options.archiveSegments || []) {
    const id = String(archived?.deviceId || '');
    const timestamp = Date.parse(archived?.end);
    const wh = Number(archived?.wh);
    if (!id || !Number.isFinite(timestamp) || !Number.isFinite(wh) || wh < 0 ||
        timestamp < startAt || timestamp > now) continue;
    const hour = Math.floor(timestamp / HOUR) * HOUR;
    const key = id + '\u0000' + hour;
    const entry = byHour.get(key) || {
      deviceId: id, start: archived.start || archived.end, end: archived.end, wh: 0,
    };
    entry.wh += wh;
    if (Date.parse(archived.start || archived.end) < Date.parse(entry.start)) entry.start = archived.start || archived.end;
    if (timestamp > Date.parse(entry.end)) entry.end = archived.end;
    byHour.set(key, entry);
  }
  for (const row of rows || []) {
    const timestamp = Date.parse(row?.timestamp), id = String(row?.device_id || '');
    const total = row?.lifetime_wh === '' || row?.lifetime_wh == null ? NaN : Number(row.lifetime_wh);
    if (!id || !Number.isFinite(timestamp) || !Number.isFinite(total)) continue;
    ordered.push({ id, timestamp, total });
  }
  ordered.sort((a, b) => a.timestamp - b.timestamp);
  const previous = new Map();
  for (const item of ordered) {
    const prior = previous.get(item.id); previous.set(item.id, item);
    if (!prior || item.timestamp < startAt || item.timestamp > now) continue;
    const delta = item.total - prior.total;
    if (delta < 0) continue;
    const hour = Math.floor(item.timestamp / (60 * 60 * 1000)) * 60 * 60 * 1000;
    const key = item.id + '\u0000' + hour;
    const entry = byHour.get(key) || { deviceId: item.id, start: new Date(prior.timestamp).toISOString(), end: new Date(item.timestamp).toISOString(), wh: 0 };
    entry.wh += delta;
    entry.start = new Date(Math.min(Date.parse(entry.start), prior.timestamp)).toISOString();
    entry.end = new Date(Math.max(Date.parse(entry.end), item.timestamp)).toISOString();
    byHour.set(key, entry);
  }
  // The store normally persists one interval bucket per device-hour. Aggregate
  // defensively here as well, so legacy or duplicated journal entries cannot
  // overwrite one another before replacing the CSV-derived hour.
  const intervalHours = new Map();
  for (const interval of intervals || []) {
    const id = String(interval?.deviceId || ''), timestamp = Date.parse(interval?.end), wh = Number(interval?.wh);
    if (!id || !Number.isFinite(timestamp) || !Number.isFinite(wh) || wh < 0 || timestamp < startAt || timestamp > now) continue;
    const hour = Math.floor(timestamp / (60 * 60 * 1000)) * 60 * 60 * 1000;
    const key = id + '\u0000' + hour;
    const entry = intervalHours.get(key) || { deviceId: id, start: interval.start || interval.end, end: interval.end, wh: 0 };
    entry.wh += wh;
    if (Date.parse(interval.start) < Date.parse(entry.start)) entry.start = interval.start;
    if (timestamp > Date.parse(entry.end)) entry.end = interval.end;
    intervalHours.set(key, entry);
  }
  for (const [key, intervalHour] of intervalHours) byHour.set(key, intervalHour);
  // The first Tapo month-to-date reading is the account's initial baseline,
  // not interval growth. Restore it only in the annual chart's matching month.
  // Late-added devices are excluded by their persisted accountOffsetWh.
  if (range === 'year' && Array.isArray(options.baselines)) {
    for (const baseline of options.baselines) {
      const id = String(baseline?.deviceId || '');
      const timestamp = Date.parse(baseline?.timestamp);
      const total = Number(baseline?.totalWh);
      const month = Number(baseline?.monthWh);
      const offset = Number(baseline?.accountOffsetWh || 0);
      if (!id || (options.deviceId && id !== options.deviceId) ||
          !Number.isFinite(timestamp) || timestamp < startAt || timestamp > now ||
          !Number.isFinite(total) || !Number.isFinite(month) || month < 0 ||
          !Number.isFinite(offset) || offset > 0 || Math.abs(total - month) > 1) continue;
      byHour.set(`baseline\\u0000${id}`, {
        deviceId: id, start: baseline.timestamp, end: baseline.timestamp, wh: month,
      });
    }
  }
  const result = buildHistoryFromIntervals([...byHour.values()], { ...options, range, now });
  // In the six-month view, keep the 26 weekly bars strictly interval-based.
  // Add a verified initial month-to-date baseline only to the period total.
  if (range === 'halfyear' && Array.isArray(options.baselines)) {
    let baselineWh = 0;
    for (const baseline of options.baselines) {
      const id = String(baseline?.deviceId || '');
      const timestamp = Date.parse(baseline?.timestamp);
      const total = Number(baseline?.totalWh);
      const month = Number(baseline?.monthWh);
      const offset = Number(baseline?.accountOffsetWh || 0);
      if (!id || (options.deviceId && id !== options.deviceId) ||
          !Number.isFinite(timestamp) || timestamp < startAt || timestamp > now ||
          !Number.isFinite(total) || !Number.isFinite(month) || month < 0 ||
          !Number.isFinite(offset) || offset > 0 || Math.abs(total - month) > 1) continue;
      baselineWh += month;
      result.deviceEnergyWh[id] = (result.deviceEnergyWh[id] || 0) + month;
    }
    result.baselineWh = baselineWh;
    result.energyWh += baselineWh;
  }
  return result;
}

module.exports = { buildHistory, buildHistoryFromIntervals, mergeHistorySources, getRangeStartAt, RANGE_CONFIG };
