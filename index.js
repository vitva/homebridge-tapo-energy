'use strict';
const fs = require('node:fs');
const { TapoEnergyRuntime } = require('./platform.energy-base');
const { PLUGIN, PLATFORM } = require('./platform.base');
const { adoptCachedAccessories } = require('./lib/migrate');

module.exports = (api) => {
  // A child bridge loads the plugin before Homebridge restores its cached
  // accessories. Adopt KasaPython entries only after that platform has been
  // removed from config, preserving their UUIDs and the existing Home layout.
  try {
    const config = JSON.parse(fs.readFileSync(api.user.configPath(), 'utf8'));
    adoptCachedAccessories(api.user.storagePath(), config, message => console.log(`[Tapo Energy] ${message}`));
  } catch {}
  api.registerPlatform(PLUGIN, PLATFORM, TapoEnergyRuntime);
};
