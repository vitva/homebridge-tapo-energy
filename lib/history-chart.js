'use strict';

const RANGE_CONFIG = {
  day: { ms: 86400000, bucketMs: 5 * 60000 },
  week: { ms: 7 * 86400000, bucketMs: 30 * 60000 },
  month: { ms: 30 * 86400000, bucketMs: 2 * 3600000 },
};

function buildHistory(rows, { range = 'day', deviceId = null, now = Date.now() } = {}) {
  const safeRange = Object.prototype.hasOwnProperty.call(RANGE_CONFIG, range) ? range : 'day';
  const selected = RANGE_CONFIG[safeRange];
  const startAt = Math.floor((now - selected.ms) / selected.bucketMs) * selected.bucketMs;
  const records = [];

  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const timestamp = Date.parse(row.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    const id = String(row.device_id || '');
    if (deviceId && id !== deviceId) continue;
    records.push({
      timestamp, id,
      total: row.lifetime_wh === '' ? null : Number(row.lifetime_wh),
      watts: row.power_w === '' ? null : Number(row.power_w),
    });
  }
  records.sort((a, b) => a.timestamp - b.timestamp);

  const previousTotals = new Map();
  const baselines = new Map();
  const endTotals = new Map();
  const latestPower = new Map();
  const points = [];
  let currentBucket = null;
  let samples = 0;

  const flushBucket = () => {
    if (currentBucket === null) return;
    const values = [...latestPower.values()];
    points.push({ at: currentBucket, watts: values.length ? values.reduce((sum, value) => sum + value, 0) : null });
  };

  for (const record of records) {
    const { timestamp, id, total, watts } = record;
    if (timestamp < startAt) {
      if (Number.isFinite(total)) previousTotals.set(id, total);
      if (Number.isFinite(watts)) latestPower.set(id, watts);
      continue;
    }
    const bucket = Math.floor(timestamp / selected.bucketMs) * selected.bucketMs;
    if (currentBucket !== null && bucket !== currentBucket) flushBucket();
    currentBucket = bucket;
    if (Number.isFinite(watts)) latestPower.set(id, watts);
    if (Number.isFinite(total)) {
      if (!baselines.has(id)) baselines.set(id, previousTotals.has(id) ? previousTotals.get(id) : total);
      endTotals.set(id, total);
    }
    samples++;
  }
  flushBucket();

  const deviceEnergyWh = {};
  for (const [id, end] of endTotals) {
    const base = baselines.get(id);
    deviceEnergyWh[id] = Math.max(0, end - (Number.isFinite(base) ? base : end));
  }

  return {
    range: safeRange, deviceId, startAt, endAt: now, points: points.slice(-600),
    energyWh: Object.values(deviceEnergyWh).reduce((sum, value) => sum + value, 0),
    deviceEnergyWh, sampleCount: samples, bucketMs: selected.bucketMs,
  };
}

module.exports = { buildHistory, RANGE_CONFIG };
