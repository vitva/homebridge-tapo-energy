'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_UTILITY = Object.freeze({
  id: 'tapo-energy',
  name: 'Tapo Energy',
  shortName: 'Tapo Energy',
});

function createMeterIdentity(directory, config = {}) {
  const file = path.join(directory, 'meter-identity.json');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  let installationId;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved.installationId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.installationId)) {
      installationId = saved.installationId;
    }
  } catch {}

  if (!installationId) {
    installationId = crypto.randomUUID();
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ installationId }), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  const name = String(config.companyName || DEFAULT_UTILITY.name).trim() || DEFAULT_UTILITY.name;
  const utility = {
    ...DEFAULT_UTILITY,
    name,
    shortName: name,
  };
  const displayName = !config.meterName || config.meterName === 'Electricity'
    ? `${utility.name} Meter`
    : String(config.meterName);

  return {
    utility,
    displayName,
    manufacturer: utility.name,
    model: 'Electric account',
    // Installation-scoped serial: stable across restarts/upgrades, distinct
    // between Homebridge installations, and contains no Tapo credentials/MACs.
    serialNumber: `TAPO-${installationId.replace(/-/g, '').slice(0, 12).toUpperCase()}`,
  };
}

module.exports = { DEFAULT_UTILITY, createMeterIdentity };
