'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = 'homebridge-matter-runtime-verifier';
const PLATFORM = 'MatterRuntimeVerifier';

module.exports = (api) => {
  api.registerPlatform(PLUGIN, PLATFORM, class MatterRuntimeVerifier {
    constructor(log, config) {
      this.log = log;
      this.config = config || {};
      this.busy = false;
      this.attempts = 0;
      this.log.info(`Matter verifier diagnostics: isMatterEnabled=${typeof api.isMatterEnabled === 'function' ? api.isMatterEnabled() : 'missing'}, matterApi=${Boolean(api.matter)}, storagePath=${api.user.storagePath()}`);
      this.timer = setInterval(() => void this.verify(api), 500);
      api.on('shutdown', () => clearInterval(this.timer));
    }

    async verify(api) {
      if (this.busy || !api.isMatterEnabled?.() || !api.matter) return;
      this.busy = true;
      this.attempts += 1;
      if (this.attempts > 60) {
        this.log.error('MATTER_RUNTIME_VERIFICATION_TIMEOUT: aggregate meter was not exposed within 30 seconds');
        clearInterval(this.timer);
        this.busy = false;
        return;
      }
      try {
        const accountFile = path.join(api.user.storagePath(), 'tapo-energy', 'utility-account.json');
        const accountState = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
        if (!accountState.accountId) throw new Error('Persisted electricity account ID is missing');
        const uuid = api.hap.uuid.generate(`homebridge-tapo-energy:${accountState.accountId}:matter:ElectricalMeter`);
        const initialEnergy = await api.matter.getAccessoryState(uuid, 'electricalEnergyMeasurement');
        if (!initialEnergy?.cumulativeEnergyImported) return;

        const initialPower = await api.matter.getAccessoryState(uuid, 'electricalPowerMeasurement');
        if (initialEnergy.cumulativeEnergyImported.energy !== 1234500) {
          throw new Error(`Unexpected initial cumulative energy: ${JSON.stringify(initialEnergy)}`);
        }
        if (initialPower?.activePower !== null) {
          throw new Error(`Expected unavailable initial power to be null: ${JSON.stringify(initialPower)}`);
        }

        // Exercise the real Homebridge Matter state-update path, then read the
        // values back from the running Matter accessory cache.
        await api.matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', {
          cumulativeEnergyImported: { energy: 1235500, endTimestamp: Math.floor(Date.now() / 1000) },
        });
        await api.matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', {
          activePower: 42000,
          voltage: null,
          activeCurrent: null,
        });

        const updatedEnergy = await api.matter.getAccessoryState(uuid, 'electricalEnergyMeasurement');
        const updatedPower = await api.matter.getAccessoryState(uuid, 'electricalPowerMeasurement');
        if (updatedEnergy?.cumulativeEnergyImported?.energy !== 1235500) {
          throw new Error(`Matter energy update did not persist: ${JSON.stringify(updatedEnergy)}`);
        }
        if (updatedPower?.activePower !== 42000 || updatedPower?.voltage !== null || updatedPower?.activeCurrent !== null) {
          throw new Error(`Matter power update did not persist: ${JSON.stringify(updatedPower)}`);
        }

        // Verify that Matter accepts an ElectricalMeter with the mandatory
        // EEM cluster present but without a plugin-supplied cumulative reading.
        // This verifies the mandatory-cluster shape used when publishEnergy is disabled.
        const powerOnlyUuid = api.hap.uuid.generate('homebridge-tapo-energy:runtime:power-only-meter');
        await api.matter.registerPlatformAccessories(PLUGIN, PLATFORM, [{
          UUID: powerOnlyUuid,
          displayName: 'Power-only ElectricalMeter conformance test',
          deviceType: api.matter.deviceTypes.ElectricalMeter,
          manufacturer: 'Tapo Energy CI',
          model: 'Power-only test',
          serialNumber: 'TAPO-CI-POWER-ONLY',
          clusters: {
            electricalEnergyMeasurement: {},
            electricalPowerMeasurement: { activePower: 42000 },
          },
        }]);
        const powerOnlyEnergyState = await api.matter.getAccessoryState(powerOnlyUuid, 'electricalEnergyMeasurement');
        if (powerOnlyEnergyState === undefined || powerOnlyEnergyState === null) {
          throw new Error('ElectricalMeter did not retain its mandatory EEM cluster without cumulative features');
        }

        const result = {
          accessoryUuid: uuid,
          powerOnlyEemClusterPresent: true,
          initialEnergyMWh: initialEnergy.cumulativeEnergyImported.energy,
          updatedEnergyMWh: updatedEnergy.cumulativeEnergyImported.energy,
          updatedPowerMilliwatts: updatedPower.activePower,
          unavailableVoltage: updatedPower.voltage,
          unavailableCurrent: updatedPower.activeCurrent,
        };
        fs.mkdirSync(path.dirname(this.config.resultFile), { recursive: true });
        fs.writeFileSync(this.config.resultFile, JSON.stringify(result, null, 2));
        this.log.info('MATTER_RUNTIME_VERIFICATION_PASS ' + JSON.stringify(result));
        clearInterval(this.timer);
      } catch (error) {
        this.log.error('MATTER_RUNTIME_VERIFICATION_FAIL ' + error.message);
        if (this.config.resultFile) {
          fs.mkdirSync(path.dirname(this.config.resultFile), { recursive: true });
          fs.writeFileSync(this.config.resultFile, JSON.stringify({ error: error.message }, null, 2));
        }
        clearInterval(this.timer);
      } finally {
        this.busy = false;
      }

    }
  });
};
