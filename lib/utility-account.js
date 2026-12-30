'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_UTILITY = Object.freeze({
  id: 'tapo-energy',
  name: 'Tapo Energy',
  shortName: 'Tapo Energy',
  authenticationType: 'local-tapo',
  protocol: 'KLAP/TPAP/AES',
  tested: true,
  async login(transport) {
    if (!transport || typeof transport.authenticate !== 'function') {
      throw new Error('The local Tapo transport cannot authenticate this device.');
    }
    return transport.authenticate();
  },
});

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function createUtilityAccount(directory, config = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const accountFile = path.join(directory, 'utility-account.json');
  const legacyIdentity = readJson(path.join(directory, 'meter-identity.json'));
  const saved = readJson(accountFile) || {};

  // Keep the beta36 installation identity so an upgrade does not change the
  // account serial number or create a second Apple Home meter.
  let accountId = UUID_V4.test(saved.accountId || '') ? saved.accountId : null;
  if (!accountId && UUID_V4.test(legacyIdentity?.installationId || '')) {
    accountId = legacyIdentity.installationId;
  }
  if (!accountId) accountId = crypto.randomUUID();

  const meterId = UUID_V4.test(saved.meterId || '') ? saved.meterId : crypto.randomUUID();
  const createdAt = typeof saved.createdAt === 'string' && Number.isFinite(Date.parse(saved.createdAt))
    ? saved.createdAt
    : new Date().toISOString();

  const name = String(config.companyName || DEFAULT_UTILITY.name).trim() || DEFAULT_UTILITY.name;
  const utility = { ...DEFAULT_UTILITY, name, shortName: name };
  const accountNumber = `TAPO-${accountId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const account = {
    id: accountId,
    number: accountNumber,
    label: String(config.accountName || 'Home electricity account').trim() || 'Home electricity account',
    type: 'residential-electricity',
    status: 'active',
    utilityId: utility.id,
    createdAt,
    authentication: {
      method: 'tapo-local',
      protocol: 'KLAP/TPAP/AES',
      scope: 'local-network',
    },
  };
  const meter = {
    id: meterId,
    accountId,
    type: 'electricity-meter',
    status: 'active',
    serialNumber: accountNumber,
    manufacturer: utility.name,
    model: 'Electric account',
  };

  const persisted = { schemaVersion: 2, accountId, meterId, utilityId: utility.id, createdAt };
  if (JSON.stringify(saved) !== JSON.stringify(persisted)) {
    const temporary = `${accountFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, accountFile);
    try { fs.chmodSync(accountFile, 0o600); } catch {}
  }

  const defaultMeterNames = new Set(['Electricity', 'Tapo Energy Meter']);
  const displayName = !config.meterName || defaultMeterNames.has(config.meterName)
    ? `${utility.name} Meter`
    : String(config.meterName);
  const meterIdentity = {
    utility,
    account,
    meter,
    displayName,
    manufacturer: utility.name,
    model: 'Electric account',
    serialNumber: accountNumber,
  };

  return {
    utility,
    account,
    meter,
    meterIdentity,
    authenticateDevice(transport) {
      return utility.login(transport);
    },
  };
}

module.exports = { DEFAULT_UTILITY, createUtilityAccount };
