'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { MAINTENANCE_ACTIONS, recoverInterruptedMaintenanceRequests, claimMaintenanceRequest, finishMaintenanceRequest, restoreMaintenanceRequest } = require('./maintenance');

const CSV_HEADER = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a';
const LEGACY_CSV_HEADER = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh';
const LEGACY_CSV_HEADER_NO_VOLTAGE = 'timestamp,device_id,power_w,today_wh,month_wh,lifetime_wh';
const INTERVAL_RETENTION_DAYS = 400; // Covers the full annual chart plus recovery margin.

function getCalendarKeys(date, timeZone = null) {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(date);
      const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
      const monthKey = `${values.year}-${values.month}`;
      return { monthKey, todayKey: `${monthKey}-${values.day}` };
    } catch (error) {
      // Invalid/unsupported timezone falls back to the host's local calendar.
    }
  }
  const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  return { monthKey, todayKey: `${monthKey}-${String(date.getDate()).padStart(2, '0')}` };
}

class EnergyCounter {
  constructor(saved) {
    this.totalWh = Number(saved?.totalWh) || 0;
    this.accountOffsetWh = Number.isFinite(saved?.accountOffsetWh) && saved.accountOffsetWh >= 0 ? saved.accountOffsetWh : 0;
    this.lastToday = Number.isFinite(saved?.lastToday) ? saved.lastToday : null;
    this.lastTodayKey = typeof saved?.lastTodayKey === 'string' ? saved.lastTodayKey : null;
    this.todayHighWatermark = Number.isFinite(saved?.todayHighWatermark) ? saved.todayHighWatermark : this.lastToday;
    this.lastMonth = Number.isFinite(saved?.lastMonth) ? saved.lastMonth : null;
    this.lastCumulativeWh = Number.isFinite(saved?.lastCumulativeWh) && saved.lastCumulativeWh >= 0 ? saved.lastCumulativeWh : null;
    this.lastMonthKey = typeof saved?.lastMonthKey === 'string' ? saved.lastMonthKey : null;
    this.monthHighWatermark = Number.isFinite(saved?.monthHighWatermark) ? saved.monthHighWatermark : this.lastMonth;
    // True when daily readings have been used to bridge a period without
    // monthly readings. Persist it so a monthly counter returning after restart
    // is treated as a baseline, not counted a second time.
    this.dailyFallbackActive = Boolean(saved?.dailyFallbackActive);
    this.dailyFallbackMonthKey = typeof saved?.dailyFallbackMonthKey === 'string' ? saved.dailyFallbackMonthKey : null;
    this.dailyFallbackMonthWh = Number.isFinite(saved?.dailyFallbackMonthWh) ? saved.dailyFallbackMonthWh : 0;
    this.dailyFallbackBaseWh = Number.isFinite(saved?.dailyFallbackBaseWh) ? saved.dailyFallbackBaseWh : 0;
    this.dailyFallbackCanReconcile = Boolean(saved?.dailyFallbackCanReconcile);
    this.started = Boolean(saved?.started);
    // beta.38: distinguish a real historical baseline from the old zero-only baseline.
    // Older counters with a positive total are already accumulated and must remain unchanged.
    this.baselineIncluded = saved?.baselineIncluded === true || this.totalWh > 0;
    this.lastIntervalAt = typeof saved?.lastIntervalAt === 'string' ? saved.lastIntervalAt : null;
    this.lastDeltaWh = 0;
  }

  update({ todayWh, monthWh, cumulativeWh }, at = new Date(), timeZone = null) {
    const previousTotalWh = this.totalWh;
    const hadIncludedBaseline = this.baselineIncluded;
    this.lastDeltaWh = 0;
    const validToday = Number.isFinite(todayWh) && todayWh >= 0;
    const validMonth = Number.isFinite(monthWh) && monthWh >= 0;
    const validCumulative = Number.isFinite(cumulativeWh) && cumulativeWh >= 0;
    if (!validToday && !validMonth && !validCumulative) return this.totalWh;

    const date = at instanceof Date ? at : new Date(at);
    const { monthKey, todayKey } = getCalendarKeys(date, timeZone);

    if (validMonth) {
      if (!this.started || !this.baselineIncluded) {
        // Match Evergy: start the account meter with the available month-to-date
        // reading, rather than exposing zero until the next polling interval.
        // For beta.37 installations this also migrates the old zero baseline once.
        this.totalWh = monthWh;
        this.started = true;
        this.baselineIncluded = true;
        this.monthHighWatermark = monthWh;
      } else if (this.dailyFallbackActive) {
        // Reconcile the month-to-date counter against daily energy already
        // added during the gap. Any residual covers usage not seen in daily
        // samples; never count the same consumption twice.
        if (this.dailyFallbackCanReconcile) {
          const monthlyDelta = Math.max(0, monthWh - this.dailyFallbackBaseWh);
          if (monthlyDelta > this.dailyFallbackMonthWh) this.totalWh += monthlyDelta - this.dailyFallbackMonthWh;
        }
        this.monthHighWatermark = monthWh;
      } else if (this.lastMonth !== null) {
        const previousHigh = Number.isFinite(this.monthHighWatermark) ? this.monthHighWatermark : this.lastMonth;
        if (this.lastMonthKey && this.lastMonthKey !== monthKey) {
          this.totalWh += monthWh;
          this.monthHighWatermark = monthWh;
        } else if (monthWh > previousHigh) {
          this.totalWh += monthWh - previousHigh;
          this.monthHighWatermark = monthWh;
        }
      } else {
        // Monthly data became available after daily-only tracking.
        this.monthHighWatermark = monthWh;
      }
      this.lastMonth = monthWh;
      this.lastMonthKey = monthKey;
      this.dailyFallbackActive = false;
      this.dailyFallbackMonthKey = null;
      this.dailyFallbackMonthWh = 0;
      this.dailyFallbackBaseWh = 0;
      this.dailyFallbackCanReconcile = false;
      if (validToday) this.updateDailyBaseline(todayWh, todayKey);
      if (validCumulative) this.lastCumulativeWh = cumulativeWh;
      this.lastDeltaWh = hadIncludedBaseline ? Math.max(0, this.totalWh - previousTotalWh) : 0;
      return this.totalWh;
    }

    // Daily/cumulative counters bridge a period when the monthly field is
    // temporarily unavailable. Track every fallback delta so a returning
    // month-to-date counter can reconcile without counting it twice.
    if (!validMonth && (validToday || validCumulative)) {
      this.beginDailyFallback(monthKey);
    }

    if (validToday) {
      let dailyDelta = 0;
      if (!this.started || !this.baselineIncluded) {
        // Daily-only devices have no month-to-date history; use today's
        // available counter as the closest equivalent baseline.
        this.totalWh = todayWh;
        this.started = true;
        this.baselineIncluded = true;
        this.todayHighWatermark = todayWh;
        dailyDelta = 0;
      } else if (this.lastToday !== null) {
        const previousHigh = Number.isFinite(this.todayHighWatermark) ? this.todayHighWatermark : this.lastToday;
        if (this.lastTodayKey && this.lastTodayKey !== todayKey) {
          dailyDelta = todayWh;
          this.totalWh += dailyDelta;
          this.todayHighWatermark = todayWh;
        } else if (todayWh > previousHigh) {
          dailyDelta = todayWh - previousHigh;
          this.totalWh += dailyDelta;
          this.todayHighWatermark = todayWh;
        }
      }
      this.dailyFallbackMonthWh += dailyDelta;
      this.lastToday = todayWh;
      this.lastTodayKey = todayKey;
    }
    if (!validToday && !validMonth && validCumulative) {
      const previousCumulativeWh = this.lastCumulativeWh;
      if (!this.started || !this.baselineIncluded) {
        this.totalWh = cumulativeWh;
        this.started = true;
        this.baselineIncluded = true;
      } else if (previousCumulativeWh !== null && cumulativeWh > previousCumulativeWh) {
        const cumulativeDelta = cumulativeWh - previousCumulativeWh;
        this.totalWh += cumulativeDelta;
        if (this.dailyFallbackActive) this.dailyFallbackMonthWh += cumulativeDelta;
      }
      this.lastCumulativeWh = cumulativeWh;
    } else if (validCumulative) {
      // When daily/monthly counters are available, remember the matching
      // cumulative baseline so a later fallback cannot count the same energy twice.
      this.lastCumulativeWh = cumulativeWh;
    }
    this.lastDeltaWh = hadIncludedBaseline ? Math.max(0, this.totalWh - previousTotalWh) : 0;
    return this.totalWh;
  }

  beginDailyFallback(monthKey) {
    if (!this.dailyFallbackActive) {
      this.dailyFallbackActive = true;
      this.dailyFallbackMonthKey = monthKey;
      this.dailyFallbackMonthWh = 0;
      this.dailyFallbackCanReconcile = this.lastMonth !== null && this.lastMonthKey === monthKey;
      this.dailyFallbackBaseWh = this.dailyFallbackCanReconcile
        ? (Number.isFinite(this.monthHighWatermark) ? this.monthHighWatermark : this.lastMonth)
        : 0;
    } else if (this.dailyFallbackMonthKey !== monthKey) {
      // The monthly counter rolled over while unavailable. Start a new
      // month-to-date bridge; the first observed cumulative delta belongs here.
      this.dailyFallbackMonthKey = monthKey;
      this.dailyFallbackMonthWh = 0;
      this.dailyFallbackBaseWh = 0;
      this.dailyFallbackCanReconcile = true;
    }
  }

  updateDailyBaseline(todayWh, todayKey) {
    this.lastToday = todayWh;
    this.lastTodayKey = todayKey;
    this.todayHighWatermark = todayWh;
  }

  toJSON() {
    return {
      totalWh: this.totalWh,
      accountOffsetWh: this.accountOffsetWh,
      lastToday: this.lastToday,
      lastTodayKey: this.lastTodayKey,
      todayHighWatermark: this.todayHighWatermark,
      lastMonth: this.lastMonth,
      lastCumulativeWh: this.lastCumulativeWh,
      lastMonthKey: this.lastMonthKey,
      monthHighWatermark: this.monthHighWatermark,
      dailyFallbackActive: this.dailyFallbackActive,
      dailyFallbackMonthKey: this.dailyFallbackMonthKey,
      dailyFallbackMonthWh: this.dailyFallbackMonthWh,
      dailyFallbackBaseWh: this.dailyFallbackBaseWh,
      dailyFallbackCanReconcile: this.dailyFallbackCanReconcile,
      started: this.started,
      baselineIncluded: this.baselineIncluded,
      lastIntervalAt: this.lastIntervalAt,
    };
  }
}

class EnergyStore {
  constructor(directory, options = {}) {
    this.directory = directory;
    this.timeZone = typeof options.timeZone === 'string' && options.timeZone.trim() ? options.timeZone.trim() : null;
    this.file = path.join(directory, 'energy.json');
    this.accountStateFile = path.join(directory, 'energy-account-state.json');
    this.csvFile = path.join(directory, 'energy-history.csv');
    this.counters = new Map();
    this.accountOffsets = new Map();
    this.rows = [];
    this.intervals = [];
    this.dirty = false;
    this.csvHeaderWritten = false;
    this.csvReady = true;
    this.csvRetryAfter = 0;
    this.accountInitialized = false;
    this.historyBaselineSuppressed = false;
    try {
      const accountState = JSON.parse(fs.readFileSync(this.accountStateFile, 'utf8'));
      this.accountInitialized = accountState.accountInitialized === true;
      for (const [id, value] of Object.entries(accountState.offsets || {})) {
        if (Number.isFinite(value) && value >= 0) this.accountOffsets.set(id, value);
      }
    } catch {}
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.accountInitialized = this.accountInitialized || data.accountInitialized === true;
      this.historyBaselineSuppressed = data.historyBaselineSuppressed === true;
      this.rows = Array.isArray(data.rows) ? data.rows : [];
      this.intervals = Array.isArray(data.intervals) ? data.intervals : [];
      const latestRows = new Map();
      for (const row of this.rows) {
        if (!row?.id || typeof row.at !== 'string') continue;
        const previous = latestRows.get(row.id);
        if (!previous || Date.parse(row.at) > Date.parse(previous)) latestRows.set(row.id, row.at);
      }
      for (const [id, state] of Object.entries(data.devices || {})) {
        const counter = new EnergyCounter(state);
        if (this.accountOffsets.has(id)) counter.accountOffsetWh = this.accountOffsets.get(id);
        else if (counter.accountOffsetWh > 0) this.accountOffsets.set(id, counter.accountOffsetWh);
        // Migrate old persisted counters to a real observation boundary using
        // their latest CSV/JSON sample, falling back to the store save time.
        if (!counter.lastIntervalAt) counter.lastIntervalAt = latestRows.get(id) || data.savedAt || null;
        this.counters.set(id, counter);
      }
      // Older beta.38 state files predate this flag. Existing counters mean
      // the account baseline is already established; late devices must not
      // inject their historical month-to-date usage into the account total.
      if (!this.accountInitialized && [...this.counters.values()].some(counter => counter.started)) {
        this.accountInitialized = true;
      }
    } catch {}
    // Keep an O(1) lookup for the current device-hour bucket. The ledger now
    // spans 400 days, so a linear Array.find() on every poll would grow costly.
    this.intervalIndex = new Map();
    for (const item of this.intervals) {
      const timestamp = Date.parse(item?.end);
      const id = String(item?.deviceId || '');
      if (!id || !Number.isFinite(timestamp)) continue;
      const key = `${id}\u0000${Math.floor(timestamp / 3600000) * 3600000}`;
      item.key = key;
      this.intervalIndex.set(key, item);
    }
    this.initializeCsv();
    this.recoverCountersFromCsv();
    try { recoverInterruptedMaintenanceRequests(this.directory); } catch {}
  }

  // Inspect/migrate the archive once at startup, never read the growing CSV
  // during every telemetry sample.
  initializeCsv() {
    this.csvReady = true;
    this.csvHeaderWritten = false;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      let size = 0;
      try { size = fs.statSync(this.csvFile).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (size === 0) return;

      const fd = fs.openSync(this.csvFile, 'r');
      let firstLine;
      try {
        const buffer = Buffer.alloc(Math.max(CSV_HEADER.length, LEGACY_CSV_HEADER.length) + 2);
        const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
        firstLine = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/, 1)[0];
      } finally {
        fs.closeSync(fd);
      }

      if (firstLine === LEGACY_CSV_HEADER || firstLine === LEGACY_CSV_HEADER_NO_VOLTAGE) {
        this.migrateLegacyCsv(firstLine);
      } else if (firstLine !== CSV_HEADER) {
        throw new Error('Unrecognized energy-history.csv header; CSV writes are paused to avoid corrupting the archive.');
      }
      this.csvHeaderWritten = true;
      this.recoverCsvTail();
    } catch (e) {
      this.csvReady = false;
      console.warn('[Tapo Energy] CSV archive initialization failed; CSV writes are paused:', e.message);
      // The JSON state/history remains available even if the CSV archive cannot
      // be prepared. Do not append rows with a mismatched column count.
    }
  }

  parseCsvLine(line) {
    const fields = [];
    let value = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quoted) {
        if (char === '"' && line[i + 1] === '"') {
          value += '"';
          i++;
        } else if (char === '"') {
          quoted = false;
        } else {
          value += char;
        }
      } else if (char === ',') {
        fields.push(value);
        value = '';
      } else if (char === '"' && value === '') {
        quoted = true;
      } else {
        value += char;
      }
    }
    if (quoted) throw new Error('Malformed quoted CSV record.');
    fields.push(value);
    return fields;
  }

  serializeCsvRow(fields) {
    return fields.map(value => `"${String(value ?? '').replace(/"/g, '""')}"`).join(',');
  }

  migrateLegacyCsv(legacyHeader) {
    const contents = fs.readFileSync(this.csvFile, 'utf8');
    const lines = contents.split(/\r?\n/);
    const backupPath = `${this.csvFile}.bak`;
    try {
      fs.copyFileSync(this.csvFile, backupPath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const migrated = [CSV_HEADER];
    const hasTrailingNewline = /[\r\n]$/.test(contents);
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      try {
        const fields = this.parseCsvLine(lines[i]);
        if (legacyHeader === LEGACY_CSV_HEADER_NO_VOLTAGE) {
          if (fields.length === 6) fields.splice(3, 0, '');
          else if (fields.length !== 7 && fields.length !== 8) throw new Error(`Unexpected legacy CSV column count: ${fields.length}`);
        } else if (fields.length === 7) {
          fields.push('');
        } else if (fields.length !== 8) {
          throw new Error(`Unexpected legacy CSV column count: ${fields.length}`);
        }
        while (fields.length < 8) fields.push('');
        if (fields.length !== 8) throw new Error(`Unexpected CSV column count: ${fields.length}`);
        migrated.push(this.serializeCsvRow(fields));
      } catch (error) {
        // Only discard a malformed final fragment when the file has no line
        // terminator. All complete preceding legacy rows remain in the backup
        // and are migrated; recoverCsvTail() then restores the fragment from JSON.
        if (i === lines.length - 1 && !hasTrailingNewline) break;
        throw error;
      }
    }

    const migrationPath = `${this.csvFile}.tmp`;
    fs.writeFileSync(migrationPath, `${migrated.join('\n')}\n`, { mode: 0o600 });
    fs.renameSync(migrationPath, this.csvFile);
  }

  recoverCsvTail() {
    let contents = fs.readFileSync(this.csvFile, 'utf8');
    if (contents && !contents.endsWith('\n')) {
      const lines = contents.split(/\r?\n/);
      const trailing = lines[lines.length - 1];
      let trailingRecordIsValid = false;
      try {
        trailingRecordIsValid = this.parseCsvLine(trailing).length === 8;
      } catch {}
      if (trailingRecordIsValid) {
        fs.appendFileSync(this.csvFile, '\n');
        contents += '\n';
      } else {
        // A failed append can leave only the final CSV record truncated.
        // Preserve every complete preceding record and let JSON recovery restore it.
        const lastNewline = contents.lastIndexOf('\n');
        contents = lastNewline >= 0 ? contents.slice(0, lastNewline + 1) : '';
        fs.writeFileSync(this.csvFile, contents, { mode: 0o600 });
      }
    }
    const lines = contents.split(/\r?\n/);
    const seen = new Set();
    const latestByDeviceHour = new Map();
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const fields = this.parseCsvLine(lines[i]);
      if (fields.length !== 8) throw new Error(`Unexpected CSV column count during recovery: ${fields.length}`);
      const id = String(fields[1] || '');
      const timestamp = Date.parse(fields[0]);
      seen.add(`${fields[0]}\u0000${fields[1]}`);
      if (id && Number.isFinite(timestamp)) {
        const hourKey = `${id}\u0000${Math.floor(timestamp / 3600000) * 3600000}`;
        latestByDeviceHour.set(hourKey, Math.max(latestByDeviceHour.get(hourKey) || 0, timestamp));
      }
    }

    const recovered = [];
    for (const row of this.rows) {
      const timestamp = Date.parse(row.at);
      if (!Number.isFinite(timestamp)) continue;
      const key = `${row.at}\u0000${row.id}`;
      if (seen.has(key)) continue;
      const fields = [row.at, row.id, row.watts ?? '', row.voltage ?? '', row.todayWh ?? '', row.monthWh ?? '', row.totalWh ?? '', row.current ?? ''];
      recovered.push(this.serializeCsvRow(fields));
      seen.add(key);
    }
    // If CSV writes were unavailable for whole hours, reconstruct one cumulative
    // checkpoint per missing/partially missing device-hour from the interval
    // ledger. This makes the JSON ledger a durable recovery source for the full
    // annual chart window without duplicating normally archived samples.
    const recoveredIntervals = [];
    for (const interval of this.intervals) {
      const id = String(interval?.deviceId || '');
      const timestamp = Date.parse(interval?.end);
      const cumulativeWh = Number(interval?.cumulativeWh);
      if (!id || !Number.isFinite(timestamp) || !Number.isFinite(cumulativeWh) || cumulativeWh < 0) continue;
      const rowKey = `${interval.end}\u0000${id}`;
      if (seen.has(rowKey)) continue;
      const hourKey = `${id}\u0000${Math.floor(timestamp / 3600000) * 3600000}`;
      const latest = latestByDeviceHour.get(hourKey);
      // A checkpoint is only needed when the CSV's latest sample in this hour
      // is more than ten minutes behind the interval ledger.
      if (Number.isFinite(latest) && timestamp - latest <= 10 * 60 * 1000) continue;
      const fields = [interval.end, id, '', '', '', '', cumulativeWh, ''];
      recoveredIntervals.push(this.serializeCsvRow(fields));
      seen.add(rowKey);
      latestByDeviceHour.set(hourKey, timestamp);
    }
    const payload = [...recovered, ...recoveredIntervals];
    if (payload.length) fs.appendFileSync(this.csvFile, `${payload.join('\n')}\n`, { mode: 0o600 });
  }

  recoverCountersFromCsv() {
    if (!this.csvReady || !fs.existsSync(this.csvFile)) return;
    try {
      const lines = fs.readFileSync(this.csvFile, 'utf8').split(/\r?\n/);
      const latest = new Map();
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i]) continue;
        const fields = this.parseCsvLine(lines[i]);
        if (fields.length !== 8 || !fields[1]) continue;
        const at = Date.parse(fields[0]);
        const totalWh = fields[6] === '' ? NaN : Number(fields[6]);
        if (!Number.isFinite(at) || !Number.isFinite(totalWh) || totalWh < 0) continue;
        const previous = latest.get(fields[1]);
        if (!previous || at >= previous.at) latest.set(fields[1], { at, fields, totalWh });
      }

      let recovered = 0;
      for (const [id, item] of latest) {
        const date = new Date(item.at);
        const { monthKey, todayKey } = getCalendarKeys(date, this.timeZone);
        const today = item.fields[4] === '' ? null : Number(item.fields[4]);
        const month = item.fields[5] === '' ? null : Number(item.fields[5]);
        const existing = this.counters.get(id);
        if (existing) {
          if (item.totalWh > existing.totalWh) {
            existing.totalWh = item.totalWh;
            existing.started = true;
            existing.baselineIncluded = true;
            recovered++;
          }
          const previousAt = Date.parse(existing.lastIntervalAt || '');
          if (!Number.isFinite(previousAt) || item.at > previousAt) {
            existing.lastIntervalAt = new Date(item.at).toISOString();
            if (Number.isFinite(today)) {
              existing.lastToday = today;
              existing.todayHighWatermark = today;
              existing.lastTodayKey = todayKey;
            }
            if (Number.isFinite(month)) {
              existing.lastMonth = month;
              existing.monthHighWatermark = month;
              existing.lastMonthKey = monthKey;
            }
            recovered++;
          }
          continue;
        }

        const recoveredCounter = new EnergyCounter({
          totalWh: item.totalWh, accountOffsetWh: this.accountOffsets.get(id) || 0,
          started: true, baselineIncluded: true,
          lastIntervalAt: new Date(item.at).toISOString(),
          lastToday: Number.isFinite(today) ? today : null,
          todayHighWatermark: Number.isFinite(today) ? today : null,
          lastTodayKey: Number.isFinite(today) ? todayKey : null,
          lastMonth: Number.isFinite(month) ? month : null,
          monthHighWatermark: Number.isFinite(month) ? month : null,
          lastMonthKey: Number.isFinite(month) ? monthKey : null,
        });
        this.counters.set(id, recoveredCounter);
        recovered++;
      }
      if (recovered) {
        this.accountInitialized = true;
        this.dirty = true;
        this.save(true);
        console.warn('[Tapo Energy] Reconciled cumulative device counters from the CSV archive.');
      }
    } catch (error) {
      console.warn('[Tapo Energy] Could not recover cumulative counters from CSV:', error.message);
    }
  }

  resetAccumulation() {
    this.intervals = [];
    this.intervalIndex.clear();
    for (const counter of this.counters.values()) {
      // Matter cumulative energy must never decrease. Reset the local interval
      // ledger, but preserve each device's monotonic cumulative counter.
      counter.lastIntervalAt = null;
      if (counter.dailyFallbackActive) {
        const previousBase = Number.isFinite(counter.dailyFallbackBaseWh) ? counter.dailyFallbackBaseWh : 0;
        const previousFallback = Number.isFinite(counter.dailyFallbackMonthWh) ? counter.dailyFallbackMonthWh : 0;
        counter.dailyFallbackBaseWh = previousBase + previousFallback;
        counter.dailyFallbackMonthWh = 0;
      } else {
        counter.dailyFallbackMonthWh = 0;
        counter.dailyFallbackBaseWh = 0;
        counter.dailyFallbackCanReconcile = false;
      }
    }
    this.dirty = true;
    this.save(true);
  }

  clearHistory() {
    this.historyBaselineSuppressed = true;
    this.rows = [];
    this.intervals = [];
    this.intervalIndex.clear();
    for (const counter of this.counters.values()) counter.lastIntervalAt = null;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.csvFile}.tmp`;
    fs.writeFileSync(temporary, `${CSV_HEADER}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.csvFile);
    this.csvHeaderWritten = true;
    this.csvReady = true;
    this.dirty = true;
    this.save(true);
  }

  clearAllData() {
    this.historyBaselineSuppressed = true;
    // Preserve cumulative counters: the registered Matter ElectricalMeter has
    // a stable identity and cannot legally move its cumulative value backwards.
    this.rows = [];
    this.intervals = [];
    this.intervalIndex.clear();
    for (const counter of this.counters.values()) counter.lastIntervalAt = null;
    for (const name of ['energy-history.csv', 'dashboard.json', 'devices.json', 'maintenance-last-result.json']) {
      try { fs.unlinkSync(path.join(this.directory, name)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    this.csvHeaderWritten = false;
    this.csvReady = true;
    this.dirty = true;
    this.save(true);
  }

  consumeMaintenanceRequests() {
    const actions = [
      ['resetAccumulation', () => this.resetAccumulation()],
      ['clearHistory', () => this.clearHistory()],
      ['deleteAllData', () => this.clearAllData()],
    ];
    for (const [id, action] of actions) {
      const processingFile = claimMaintenanceRequest(this.directory, id);
      if (!processingFile) continue;
      let requestedAt = NaN;
      try {
        const request = JSON.parse(fs.readFileSync(processingFile, 'utf8'));
        requestedAt = Date.parse(request.requestedAt);
      } catch {}
      const age = Date.now() - requestedAt;
      if (!Number.isFinite(requestedAt) || age < 0 || age > 30 * 60 * 1000) {
        fs.unlinkSync(processingFile);
        continue;
      }
      try {
        action();
        finishMaintenanceRequest(this.directory, id, processingFile);
      } catch (error) {
        restoreMaintenanceRequest(this.directory, id, processingFile);
        throw error;
      }
    }
  }

  counter(id) {
    this.consumeMaintenanceRequests();
    if (!this.counters.has(id)) {
      const counter = new EnergyCounter(null);
      if (this.accountOffsets.has(id)) counter.accountOffsetWh = this.accountOffsets.get(id);
      this.counters.set(id, counter);
    }
    this.dirty = true;
    return this.counters.get(id);
  }

  setAccountOffset(id, value) {
    const offset = Number(value);
    if (!Number.isFinite(offset) || offset < 0) return;
    this.accountOffsets.set(String(id), offset);
    const counter = this.counters.get(String(id));
    if (counter) counter.accountOffsetWh = offset;
    this.saveAccountState();
    this.dirty = true;
  }

  saveAccountState() {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const temporary = this.accountStateFile + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({
        accountInitialized: this.accountInitialized,
        offsets: Object.fromEntries(this.accountOffsets),
      }), { mode: 0o600 });
      fs.renameSync(temporary, this.accountStateFile);
    } catch (error) {
      console.warn('[Tapo Energy] Could not persist aggregate account state:', error.message);
    }
  }

  recordInterval(id, startAt, endAt, deltaWh, cumulativeWh) {
    const start = startAt instanceof Date ? startAt.toISOString() : new Date(startAt).toISOString();
    const end = endAt instanceof Date ? endAt.toISOString() : new Date(endAt).toISOString();
    const endMs = Date.parse(end);
    if (!Number.isFinite(endMs)) return;
    const hourStartMs = Math.floor(endMs / 3600000) * 3600000;
    const hourKey = String(id) + '\u0000' + String(hourStartMs);
    let bucket = this.intervalIndex.get(hourKey);
    if (!bucket) {
      bucket = { key: hourKey, deviceId: id, start, end, wh: 0, cumulativeWh: Number.isFinite(cumulativeWh) ? cumulativeWh : 0 };
      this.intervals.push(bucket);
      this.intervalIndex.set(hourKey, bucket);
    }
    if (Date.parse(start) < Date.parse(bucket.start)) bucket.start = start;
    if (endMs > Date.parse(bucket.end)) bucket.end = end;
    if (Number.isFinite(deltaWh) && deltaWh > 0) bucket.wh += deltaWh;
    if (Number.isFinite(cumulativeWh)) bucket.cumulativeWh = cumulativeWh;
    const cutoff = endMs - INTERVAL_RETENTION_DAYS * 24 * 3600000;
    if (this.intervals.length) {
      const retained = this.intervals.filter(item => Date.parse(item.end) >= cutoff);
      if (retained.length !== this.intervals.length) {
        this.intervals = retained;
        this.intervalIndex = new Map(retained.map(item => [item.key, item]));
      }
    }
    this.dirty = true;
  }
  writeCsvRow(row) {
    const now = Date.now();
    if (!this.csvReady && now < this.csvRetryAfter) return;
    try {
      if (!this.csvReady) {
        let hadArchive = false;
        try { hadArchive = fs.statSync(this.csvFile).size > 0; } catch (error) { if (error.code !== 'ENOENT') throw error; }
        this.initializeCsv();
        if (!this.csvReady) {
          this.csvRetryAfter = now + 60000;
          return;
        }
        // Existing archives are reconciled against the JSON ring by initializeCsv().
        // Return to avoid appending the just-recovered sample a second time.
        if (hadArchive) return;
      }
      const fields = [row.at, row.id, row.watts ?? '', row.voltage ?? '', row.todayWh ?? '', row.monthWh ?? '', row.totalWh, row.current ?? ''];
      const line = fields.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',') + '\n';
      const payload = this.csvHeaderWritten ? line : `${CSV_HEADER}\n${line}`;
      fs.appendFileSync(this.csvFile, payload, { mode: 0o600 });
      this.csvHeaderWritten = true;
      this.csvReady = true;
      this.csvRetryAfter = 0;
    } catch (error) {
      this.csvReady = false;
      this.csvRetryAfter = now + 60000;
      console.warn('[Tapo Energy] CSV archive write failed; will retry automatically:', error.message);
    }
  }

  record(id, reading, totalWh) {
    const row = { at: new Date().toISOString(), id, watts: reading.watts ?? null, voltage: reading.voltage ?? null, current: reading.current ?? null, todayWh: reading.todayWh ?? null, monthWh: reading.monthWh ?? null, totalWh };
    this.rows.push(row);
    if (this.rows.length > 5000) this.rows.splice(0, this.rows.length - 5000);
    this.writeCsvRow(row);
    this.dirty = true;
  }

  save(force = false) {
    if (!this.dirty && !force) return;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        savedAt: new Date().toISOString(),
        accountInitialized: this.accountInitialized,
        historyBaselineSuppressed: this.historyBaselineSuppressed,
        devices: Object.fromEntries(this.counters),
        rows: this.rows,
        intervals: this.intervals,
      }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.saveAccountState();
      this.dirty = false;
    } catch (error) {
      console.warn('[Tapo Energy] Could not persist energy state:', error.message);
    }
  }
}

module.exports = { EnergyCounter, EnergyStore };
