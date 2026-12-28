'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_UTILITY = Object.freeze({
  id: 'tapo-energy', name: 'Tapo Energy', shortName: 'Tapo Energy',
  authenticationType: 'local-klap', protocol: 'KLAP', tested: true,
  async login(transport) {
    if (!transport || typeof transport.authenticate !== 'function') throw new Error('The local KLAP transport cannot authenticate this device.');
    return transport.authenticate();
  },
});
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

function createUtilityAccount(directory, config = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const accountFile = path.join(directory, 'utility-account.json');
  const legacyIdentity = readJson(path.join(directory, 'meter-identity.json'));
  const saved = readJson(accountFile) || {};
  let accountId = typeof saved.accountId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.accountId) ? saved.accountId : null;
  // Migrate beta36 installation identity so the Matter serial remains stable.
  if (!accountId && typeof legacyIdentity?.installationId === 'string') accountId = legacyIdentity.installationId;
  if (!accountId) accountId = crypto.randomUUID();
  const name = String(config.companyName || DEFAULT_UTILITY.name).trim() || DEFAULT_UTILITY.name;
  const utility = { ...DEFAULT_UTILITY, name, shortName: name };
  const credentials = Array.isArray(config.accounts) && config.accounts.length ? config.accounts : [{ email: config.email || '' }];
  const emails = credentials.map(item => String(item?.email || '').trim().toLowerCase()).filter(Boolean);
  const credentialFingerprint = emails.length ? crypto.createHash('sha256').update(emails.join('\n')).digest('hex').slice(0, 16).toUpperCase() : null;
  const accountNumber = `TAPO-${accountId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const account = {
    id: accountId, number: accountNumber,
    label: String(config.accountName || 'Home electricity account').trim() || 'Home electricity account',
    type: 'residential-electricity', status: 'active', utilityId: utility.id,
    authentication: { method: 'tapo-local-klap', protocol: 'KLAP', scope: 'local-network', credentialFingerprint },
  };
  const persisted = { schemaVersion: 1, accountId, utilityId: utility.id, createdAt: saved.createdAt || new Date().toISOString() };
  if (JSON.stringify(saved) !== JSON.stringify(persisted)) {
    const temporary = `${accountFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, accountFile);
  }
  const displayName = !config.meterName || config.meterName === 'Electricity' || config.meterName === 'Tapo Energy Meter' ? `${utility.name} Meter` : String(config.meterName);
  const meterIdentity = { utility, account, displayName, manufacturer: utility.name, model: 'Electric account', serialNumber: account.number };
  return { utility, account, meterIdentity, async authenticateDevice(transport) {
    if (!transport || typeof transport.authenticate !== 'function') return null;
    return utility.login(transport);
  } };
}
module.exports = { DEFAULT_UTILITY, createUtilityAccount };
