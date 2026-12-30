'use strict';
const { TapoEnergyRuntime } = require('./platform.energy-base');
module.exports = (api) => api.registerPlatform('homebridge-tapo-energy', 'TapoEnergy', TapoEnergyRuntime);
