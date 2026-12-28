'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUtilityAccount } = require('../lib/utility-account');

test('creates a persistent utility and electricity account with local KLAP authentication metadata', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-utility-account-'));
  try {
    const config = { email: 'owner@example.test', password: 'never-persist-this', accountName: 'House' };
    const first = createUtilityAccount(directory, config); const second = createUtilityAccount(directory, config);
    assert.equal(first.utility.id, 'tapo-energy'); assert.equal(first.utility.authenticationType, 'local-klap');
    assert.equal(first.account.id, second.account.id); assert.equal(first.account.number, second.account.number);
    assert.equal(first.account.label, 'House'); assert.equal(first.account.type, 'residential-electricity');
    assert.equal(first.account.authentication.method, 'tapo-local-klap'); assert.equal(first.account.authentication.scope, 'local-network');
    assert.match(first.account.authentication.credentialFingerprint, /^[0-9A-F]{16}$/);
    const saved = fs.readFileSync(path.join(directory, 'utility-account.json'), 'utf8');
    assert.ok(!saved.includes('owner@example.test')); assert.ok(!saved.includes('never-persist-this'));
    assert.equal(first.meterIdentity.serialNumber, first.account.number);
    let called = false; await first.authenticateDevice({ authenticate: async () => { called = true; return { authenticated: true }; } }); assert.equal(called, true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('migrates the beta36 installation identity to the electricity account without changing serial', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-utility-migrate-'));
  try {
    fs.writeFileSync(path.join(directory, 'meter-identity.json'), JSON.stringify({ installationId: '123e4567-e89b-42d3-a456-426614174000' }));
    const result = createUtilityAccount(directory); assert.equal(result.account.id, '123e4567-e89b-42d3-a456-426614174000');
    assert.equal(result.account.number, 'TAPO-123E4567E89B');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
