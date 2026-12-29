'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

function parseCsvLine(line) {
  const values = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) {
      values.push(value);
      value = '';
    } else value += char;
  }
  values.push(value);
  return values;
}

class HistoryArchive {
  constructor({ retentionDays = 400 } = {}) {
    this.retentionMs = retentionDays * 24 * 60 * 60 * 1000;
    this.cache = null;
    this.pending = null;
  }

  async read(file, now = Date.now(), startAt = now - this.retentionMs, deviceId = null) {
    if (this.pending) {
      await this.pending;
      return this.read(file, now, startAt, deviceId);
    }
    const task = this.readInternal(file, now, startAt, deviceId);
    this.pending = task;
    try {
      return await task;
    } finally {
      if (this.pending === task) this.pending = null;
    }
  }

  async readInternal(file, now, startAt, deviceId) {
    let stat;
    try { stat = fs.statSync(file); }
    catch (error) {
      if (error.code === 'ENOENT') { this.cache = null; return { segments: [], baselines: [] }; }
      throw error;
    }

    const cache = this.cache;
    const sameFile = cache && cache.dev === stat.dev && cache.ino === stat.ino;
    if (!sameFile || stat.size < cache.offset ||
        (stat.size === cache.offset && stat.mtimeMs !== cache.mtimeMs)) this.cache = this.createCache(stat);
    const current = this.cache;
    if (stat.size > current.offset) await this.consume(file, stat.size, now, current);
    this.prune(current, now);

    return {
      segments: [...current.segments.values()].filter(segment =>
        Date.parse(segment.end) >= startAt && (!deviceId || segment.deviceId === deviceId)),
      baselines: [...current.baselines.values()],
      indexedBytes: current.offset,
    };
  }

  createCache(stat) {
    return {
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      offset: 0,
      headerRead: false,
      latest: new Map(),
      baselines: new Map(),
      segments: new Map(),
    };
  }

  async consume(file, endOffset, now, cache) {
    if (cache.offset >= endOffset) return;
    const stream = fs.createReadStream(file, {
      encoding: 'utf8',
      start: cache.offset,
      end: endOffset - 1,
    });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let position = cache.offset;
    const retentionStart = now - this.retentionMs;
    try {
      for await (const line of lines) {
        const nextPosition = position + Buffer.byteLength(line, 'utf8') + 1;
        // Do not index an incomplete final append. It will be retried from
        // the same byte position after the writer completes the LF terminator.
        if (nextPosition > endOffset) break;
        position = nextPosition;
        if (!cache.headerRead) {
          cache.headerRead = true;
          continue;
        }
        if (!line) continue;

        const fields = parseCsvLine(line);
        const timestamp = Date.parse(fields[0]);
        const id = String(fields[1] || '');
        const total = fields[6] === '' || fields[6] == null ? NaN : Number(fields[6]);
        if (!id || !Number.isFinite(timestamp) || !Number.isFinite(total)) continue;

        const existingBaseline = cache.baselines.get(id);
        if ((!existingBaseline || timestamp < Date.parse(existingBaseline.timestamp)) &&
            fields[5] !== '' && Number.isFinite(Number(fields[5]))) {
          cache.baselines.set(id, {
            deviceId: id,
            timestamp: fields[0],
            totalWh: total,
            monthWh: Number(fields[5]),
          });
        }

        const prior = cache.latest.get(id);
        if (prior && timestamp < prior.timestamp) continue;
        cache.latest.set(id, { timestamp, total });
        // The first sample inside the retained window establishes the
        // in-window baseline; never attribute the entire older gap to it.
        if (!prior || prior.timestamp < retentionStart || timestamp < retentionStart) continue;

        const delta = total - prior.total;
        if (delta < 0) continue;
        const hour = Math.floor(timestamp / 900000) * 900000;
        const key = id + '\u0000' + hour;
        const entry = cache.segments.get(key) || {
          deviceId: id,
          start: new Date(prior.timestamp).toISOString(),
          end: new Date(timestamp).toISOString(),
          wh: 0,
        };
        entry.wh += delta;
        if (prior.timestamp < Date.parse(entry.start)) entry.start = new Date(prior.timestamp).toISOString();
        if (timestamp > Date.parse(entry.end)) entry.end = new Date(timestamp).toISOString();
        cache.segments.set(key, entry);
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    cache.offset = position;
    cache.mtimeMs = fs.statSync(file).mtimeMs;
  }

  prune(cache, now) {
    const cutoff = now - this.retentionMs;
    for (const [key, hour] of cache.segments) {
      if (Date.parse(hour.end) < cutoff) cache.segments.delete(key);
    }
  }
}

module.exports = { HistoryArchive };
