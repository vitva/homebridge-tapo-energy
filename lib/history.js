'use strict';

const fs = require('node:fs');
const path = require('node:path');

function rangeConfig(value) {
  if (value === 'week') return { range: 'week', ms: 7 * 86400000, bucketMs: 30 * 60000 };
  if (value === 'month') return { range: 'month', ms: 30 * 86400000, bucketMs: 2 * 3600000 };
  return { range: 'day', ms: 86400000, bucketMs: 5 * 60000 };
}

function buildHistory(rows, payload = {}, now = Date.now()) {
  const selected = rangeConfig(payload.range);
  const start = now - selected.ms;
  const deviceId = typeof payload.deviceId === 'string' && payload.deviceId ? payload.deviceId : null;
  const ordered = (Array.isArray(rows) ? rows : [])
    .map(row => ({ row, timestamp: Date.parse(row?.at) }))
    .filter(item => Number.isFinite(item.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);

  const previousTotals = new Map();
  const baselines = new Map();
  const endTotals = new Map();
  const latestPower = new Map();
  const points = [];
  let currentBucket = null;
  let samples = 0;

  const appendPoint = () => {
    const values = [...latestPower.values()];
    points.push({ at: currentBucket, watts: values.length ? values.reduce((sum, value) => sum + value, 0) : null });
  };

  for (const { row, timestamp } of ordered) {
    const id = row.id;
    if (typeof id !== 'string' || !id || (deviceId && id !== deviceId)) continue;

    const total = row.totalWh === null || row.totalWh === undefined || row.totalWh === ''
      ? null : Number(row.totalWh);
    const watts = row.watts === null || row.watts === undefined || row.watts === ''
      ? null : Number(row.watts);

    if (timestamp < start) {
      if (Number.isFinite(total)) previousTotals.set(id, total);
      if (Number.isFinite(watts) && watts >= 0) latestPower.set(id, watts);
      continue;
    }

    const bucket = Math.floor(timestamp / selected.bucketMs) * selected.bucketMs;
    if (currentBucket !== null && bucket !== currentBucket) appendPoint();
    currentBucket = bucket;
    if (Number.isFinite(watts) && watts >= 0) latestPower.set(id, watts);
    if (Number.isFinite(total)) {
      if (!baselines.has(id)) baselines.set(id, previousTotals.has(id) ? previousTotals.get(id) : total);
      endTotals.set(id, total);
    }
    samples++;
  }
  if (currentBucket !== null) appendPoint();

  const deviceEnergyWh = {};
  for (const [id, end] of endTotals) {
    const base = baselines.get(id);
    deviceEnergyWh[id] = Math.max(0, end - (Number.isFinite(base) ? base : end));
  }

  return {
    range: selected.range,
    deviceId,
    points: points.slice(-600),
    energyWh: Object.values(deviceEnergyWh).reduce((sum, value) => sum + value, 0),
    deviceEnergyWh,
    sampleCount: samples,
    bucketMs: selected.bucketMs,
  };
}

function readHistory(directory, payload = {}, now = Date.now()) {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(path.join(directory, 'energy.json'), 'utf8'));
  } catch {
    saved = null;
  }
  return buildHistory(Array.isArray(saved?.rows) ? saved.rows : [], payload, now);
}

module.exports = { buildHistory, readHistory, rangeConfig };
