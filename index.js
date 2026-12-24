'use strict';
const { TapoEnergyPlatform } = require('./platform');
module.exports = (api) => api.registerPlatform('homebridge-tapo-energy', 'TapoEnergy', TapoEnergyPlatform);
