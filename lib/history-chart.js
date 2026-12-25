'use strict';

const RANGE_CONFIG = {
  day: { ms: 24 * 60 * 60 * 1000, bucketMs: 60 * 60 * 1000, bucketCount: 24 },
  week: { ms: 7 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 7 },
  month: { ms: 30 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000, bucketCount: 30 },
};

function buildHistory(rows, { range = 'day', deviceId = null, now = Date.now() } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const boundary = new Date(now);
  if (safeRange === 'day') boundary.setMinutes(0, 0, 0);
  else boundary.setHours(0, 0, 0, 0);
  const endBucketAt = boundary.getTime();
  const startAt = endBucketAt - (selected.bucketCount - 1) * selected.bucketMs;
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
    range: safeRange, deviceId, startAt, endAt: now,
    points, energyWh, deviceEnergyWh, sampleCount,
    bucketMs: selected.bucketMs,
  };
}

module.exports = { buildHistory, RANGE_CONFIG };
