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

test('release chart functions are byte-for-byte unchanged while maintenance controls are restored', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="reset-accumulation"/);
  assert.match(html, /id="clear-history"/);
  assert.match(html, /id="keep-data"/);
  assert.match(html, /id="delete-all-data"/);
  assert.match(html, /id="export"/);
  assert.match(html, /Экспорт накоплений CSV/);
  assert.match(html, /function resetAccumulation\(\)/);
  assert.match(html, /function clearHistory\(\)/);
  assert.match(html, /function deleteAllData\(\)/);
  assert.match(html, /function keepData\(\)/);
  assert.equal(fnv1a(extractFunction(html, 'renderChart')), '6b139b25');
  assert.equal(fnv1a(extractFunction(html, 'refreshHistory')), '9f8d5341');
  assert.doesNotMatch(html, /chart-viewport|scrollLeft|overflow-x:auto/);
});

test('server history endpoint reads the release CSV archive and export uses formatted CSV helper', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'server.js'), 'utf8');
  assert.match(server, /path\.join\(this\.directory, 'energy-history\.csv'\)/);
  assert.match(server, /async getHistory\(payload = \{\}\)/);
  assert.match(server, /async exportHistory\(payload = \{\}\)/);
  assert.match(server, /buildCsvExport\(/);
  assert.match(server, /onRequest\('\/reset-accumulation'/);
  assert.match(server, /onRequest\('\/clear-history'/);
  assert.match(server, /onRequest\('\/delete-all-data'/);
});

test('export UI adds UTF-8 BOM and downloads a named CSV file', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /new Blob\(\['\\uFEFF', result\.csv\]/);
  assert.match(html, /link\.download = result\.filename/);
  assert.match(html, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 60000\)/);
});
