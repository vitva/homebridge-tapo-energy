'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `Missing function ${name}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = brace; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unclosed function ${name}`);
}

function fnv1a(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

test('maintenance controls remain present and chart auto-positioning is wired', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'energy.html'), 'utf8');
  assert.match(html, /id="reset-accumulation"/);
  assert.match(html, /id="clear-history"/);
  assert.match(html, /id="keep-data"/);
  assert.match(html, /id="delete-all-data"/);
  assert.match(html, /id="export"/);
  assert.match(html, /Подготовить CSV/);
  assert.match(html, /function resetAccumulation\(\)/);
  assert.match(html, /function clearHistory\(\)/);
  assert.match(html, /function deleteAllData\(\)/);
  assert.match(html, /function keepData\(\)/);
  assert.match(extractFunction(html, 'renderChart'), /TapoChartLayout\.getChartLayout/);
  assert.match(extractFunction(html, 'renderChart'), /updateChartPosition/);
  assert.match(extractFunction(html, 'refreshHistory'), /jumpToLatest/);
  assert.match(html, /id="chart-viewport"/);
  assert.match(html, /scrollLeft/);
  assert.match(extractFunction(html, 'renderChart'), /wasAtLatest/);
  assert.match(extractFunction(html, 'renderChart'), /viewport\.scrollLeft = viewport\.scrollWidth/);
  assert.doesNotMatch(html, /chart-latest|К последним данным/);
});

test('server history endpoint reads the release CSV archive and export uses formatted CSV helper', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  assert.match(server, /path\.join\(this\.directory, 'energy-history\.csv'\)/);
  assert.match(server, /async getHistory\(payload = \{\}\)/);
  assert.match(server, /async exportHistory\(payload = \{\}\)/);
  assert.match(server, /buildCsvExport\(/);
  assert.match(server, /offset: payload\.offset, \s*limit: payload\.limit/);
  assert.match(server, /onRequest\('\/reset-accumulation'/);
  assert.match(server, /onRequest\('\/clear-history'/);
  assert.match(server, /onRequest\('\/delete-all-data'/);
});

test('export UI delegates the actual save to the platform-compatible downloader', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'energy.html'), 'utf8');
  assert.ok(html.includes('<script src="csv-download.js"></script>'));
  assert.ok(html.includes('await window.TapoCsvDownload.createLink('));
  assert.match(extractFunction(html, 'exportCsv'), /while \(!done\)/);
  assert.match(extractFunction(html, 'exportCsv'), /limit: 1500/);
  assert.match(extractFunction(html, 'exportCsv'), /nextOffset/);
  assert.ok(html.includes('id="export-download"'));
  assert.ok(html.includes('prepared.link'));
  assert.ok(html.includes('Нажмите «Скачать CSV-архив»'));
});

test('CSV downloader prepares an iOS data link and waits for a real user tap', async () => {
  const { createLink } = require('../homebridge-ui/public/csv-download');
  const clicks = [];
  const fakeWindow = {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_4 like Mac OS X) AppleWebKit/605.1.15' },
    Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } },
    FileReader: class {
      readAsDataURL(blob) {
        this.result = 'data:' + blob.type + ';base64,' + Buffer.from(blob.parts.join('')).toString('base64');
        queueMicrotask(() => this.onload());
      }
    },
    document: {
      createElement() {
        return {
          click() { clicks.push({ href: this.href, download: this.download }); },
          remove() { this.removed = true; },
        };
      },
    },
  };
  const prepared = await createLink('Дата;Энергия\\n25.12.2026;123', 'tapo-energy-day.csv', fakeWindow);
  assert.equal(clicks.length, 0, 'preparing the archive must not rely on a synthetic click');
  assert.equal(prepared.link.download, 'tapo-energy-day.csv');
  assert.equal(prepared.link.textContent, 'Скачать CSV-архив');
  assert.ok(prepared.link.href.startsWith('data:text/csv;charset=utf-8;base64,'));
  const decoded = Buffer.from(prepared.link.href.split(',')[1], 'base64').toString('utf8');
  assert.equal(decoded.charCodeAt(0), 0xFEFF, 'CSV must start with a real UTF-8 BOM; first code point: ' + decoded.charCodeAt(0));
  prepared.link.click();
  assert.equal(clicks.length, 1, 'the actual anchor is activated by the user');
  assert.equal(clicks[0].download, 'tapo-energy-day.csv');
  prepared.cleanup();
  assert.equal(prepared.link.removed, true);
});

test('CSV downloader prepares a Blob URL on desktop and revokes it on cleanup', async () => {
  const { createLink } = require('../homebridge-ui/public/csv-download');
  const revoked = [];
  const fakeWindow = {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Safari/537.36' },
    Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } },
    document: {
      createElement() { return { remove() { this.removed = true; } }; },
    },
    URL: {
      createObjectURL() { return 'blob:csv-test'; },
      revokeObjectURL(url) { revoked.push(url); },
    },
  };
  const prepared = await createLink('energy', 'tapo-energy-day.csv', fakeWindow);
  assert.equal(prepared.link.href, 'blob:csv-test');
  assert.equal(prepared.link.download, 'tapo-energy-day.csv');
  prepared.cleanup();
  assert.deepEqual(revoked, ['blob:csv-test']);
  assert.equal(prepared.link.removed, true);
});


test('chart caption spacing, axis title removal, and all-devices label are applied', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'energy.html'), 'utf8');
  assert.match(html, /class="small text-muted mt-3" id="chart-caption"/);
  assert.doesNotMatch(html, /axisTitle|Время · часы/);
  assert.match(html, /<option value="">Все устройства<\/option>/);
  assert.doesNotMatch(html, /<option value="">Вся установка<\/option>/);
});
