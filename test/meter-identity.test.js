'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeterIdentity } = require('../lib/meter-identity');

test('persists a unique installation serial across restarts without storing account data', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-meter-identity-'));
  try {
    const first = createMeterIdentity(directory);
    const second = createMeterIdentity(directory);
    assert.deepEqual(second, first);
    assert.equal(first.utility.id, 'tapo-energy');
    assert.equal(first.utility.name, 'Tapo Energy');
    assert.equal(first.utility.shortName, 'Tapo Energy');
    assert.equal(first.manufacturer, 'Tapo Energy');
    assert.equal(first.model, 'Electric account');
    assert.match(first.serialNumber, /^TAPO-[0-9A-F]{12}$/);
    assert.equal(first.displayName, 'Tapo Energy Meter');
    const saved = JSON.parse(fs.readFileSync(path.join(directory, 'meter-identity.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved), ['installationId']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('different installations get different serials and legacy naming overrides remain supported', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-meter-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-meter-b-'));
  try {
    const first = createMeterIdentity(a, { companyName: 'Example Utility', meterName: 'Main account' });
    const second = createMeterIdentity(b);
    assert.notEqual(first.serialNumber, second.serialNumber);
    assert.equal(first.utility.id, 'tapo-energy');
    assert.equal(first.utility.name, 'Example Utility');
    assert.equal(first.displayName, 'Main account');
    assert.equal(first.manufacturer, 'Example Utility');
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
