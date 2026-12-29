'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { getRangeStartAt } = require('./history-chart');

const HEADER = [
  'Дата и время', 'Устройство', 'Модель', 'IP-адрес',
  'Мощность, Вт', 'Напряжение, В', 'Ток, А',
  'Энергия за день, Вт·ч', 'Энергия за месяц, Вт·ч', 'Накопленная энергия, Вт·ч',
].join(';');
const dateFormatters = new Map();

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

function csvCell(value) {
  return '"' + String(value ?? '').replace(/"/g, '""') + '"';
}

function numberCell(value) {
  if (value === '' || value === null || value === undefined) return '';
  const number = Number(value);
  return Number.isFinite(number) ? String(number).replace('.', ',') : '';
}

function displayDate(value, timeZone = null) {
  const key = timeZone || '';
  let formatter = dateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('ru-RU', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
      ...(timeZone ? { timeZone } : {}),
    });
    dateFormatters.set(key, formatter);
  }
  return formatter.format(new Date(value));
}

function configuredTimeZone(directory) {
  try {
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'dashboard.json'), 'utf8'));
    return typeof snapshot.timeZone === 'string' && snapshot.timeZone ? snapshot.timeZone : null;
  } catch {
    return null;
  }
}

function deviceDetails(directory) {
  try {
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'dashboard.json'), 'utf8'));
    return new Map((snapshot.devices || []).map(device => {
      const id = String(device.id || '');
      const model = typeof device.model === 'string' ? device.model.trim() : '';
      const candidates = [device.name, device.nickname, device.alias];
      const name = candidates.find(value => typeof value === 'string' && value.trim() &&
        value.trim() !== id && value.trim() !== model && !/^[a-f0-9-]{32,36}$/i.test(value.trim()));
      const shortId = id ? id.slice(-6) : 'без-ID';
      return [id, {
        name: name ? name.trim() : [model || 'Устройство Tapo', shortId].join(' · '),
        model,
        ip: device.ip || '',
      }];
    }));
  } catch {
    return new Map();
  }
}

/*
 * Pagination uses byte positions in the append-only source file, not row
 * numbers. Each page therefore resumes where the previous page stopped
 * instead of reopening the archive and skipping every earlier row.
 *
 * archiveEndOffset freezes the source-file boundary on page one. Appends
 * made while a download is in progress belong to the next export, so one
 * downloaded CSV is internally consistent.
 */
async function exportHistory({
  directory, range = 'day', deviceId = null, now = Date.now(),
  offset = 0, limit = 5000, archiveEndOffset,
}) {
  const safeRange = ['day', 'week', 'month', 'sixty', 'quarter', 'halfyear', 'year'].includes(range) ? range : 'day';
  const file = path.join(directory, 'energy-history.csv');
  const safeOffset = Number.isSafeInteger(Number(offset)) && Number(offset) >= 0 ? Math.floor(Number(offset)) : 0;
  const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.max(1, Math.min(5000, Math.floor(Number(limit)))) : 5000;
  const output = safeOffset === 0 ? ['sep=;', HEADER] : [];
  const devices = deviceDetails(directory);
  const timeZone = configuredTimeZone(directory);
  const start = getRangeStartAt(now, safeRange, timeZone);

  if (!fs.existsSync(file)) {
    return {
      filename: 'tapo-energy-' + safeRange + '.csv',
      csv: output.join('\n') + '\n',
      nextOffset: safeOffset, archiveEndOffset: 0, done: true, exportAt: now,
    };
  }

  const stat = fs.statSync(file);
  const hasArchiveEndOffset = archiveEndOffset !== null && archiveEndOffset !== undefined &&
    Number.isSafeInteger(Number(archiveEndOffset)) && Number(archiveEndOffset) >= 0;
  const endOffset = hasArchiveEndOffset
    ? Math.min(Math.floor(Number(archiveEndOffset)), stat.size)
    : stat.size;
  if (safeOffset > endOffset) {
    throw new Error('CSV export cursor is beyond the captured archive boundary');
  }
  if (safeOffset === endOffset) {
    return {
      filename: 'tapo-energy-' + safeRange + '.csv', csv: '',
      nextOffset: safeOffset, archiveEndOffset: endOffset, done: true, exportAt: now,
    };
  }

  const stream = fs.createReadStream(file, {
    encoding: 'utf8',
    start: safeOffset,
    end: Math.max(safeOffset, endOffset - 1),
  });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let firstLine = safeOffset === 0;
  let bytePosition = safeOffset;
  let pageRows = 0;
  let hasMore = false;

  try {
    for await (const line of lines) {
      const lineStart = bytePosition;
      // The archive writer uses LF line endings. Count UTF-8 bytes, not JS
      // characters; a final line without LF is an incomplete append.
      const nextBytePosition = bytePosition + Buffer.byteLength(line, 'utf8') + 1;
      if (nextBytePosition > endOffset) break;
      bytePosition = nextBytePosition;
      if (firstLine) {
        firstLine = false;
        continue;
      }
      if (!line) continue;

      const fields = parseCsvLine(line);
      const timestamp = Date.parse(fields[0]);
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp > now) continue;
      if (deviceId && fields[1] !== deviceId) continue;

      if (pageRows >= safeLimit) {
        // Resume at this matching row; filtered-out rows before it have
        // already been consumed and will not be rescanned on the next page.
        bytePosition = lineStart;
        hasMore = true;
        break;
      }

      const details = devices.get(fields[1]) || {
        name: 'Устройство Tapo · ' + String(fields[1] || 'без-ID').slice(-6),
        model: '',
        ip: '',
      };
      const values = [
        displayDate(timestamp, timeZone), details.name, details.model, details.ip,
        numberCell(fields[2]), numberCell(fields[3]), numberCell(fields[7]),
        numberCell(fields[4]), numberCell(fields[5]), numberCell(fields[6]),
      ];
      output.push(values.map(csvCell).join(';'));
      pageRows++;
    }
  } finally {
    lines.close();
    stream.destroy();
  }

  const nextOffset = Math.min(bytePosition, endOffset);
  return {
    filename: 'tapo-energy-' + safeRange + '.csv',
    csv: output.length ? output.join('\n') + '\n' : '',
    nextOffset,
    archiveEndOffset: endOffset,
    done: !hasMore,
    exportAt: now,
  };
}

module.exports = { exportHistory };
