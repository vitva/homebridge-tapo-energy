'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = 'homebridge-matter-runtime-verifier';
const PLATFORM = 'MatterRuntimeVerifier';
const METER_UUID_SEED = 'homebridge-tapo-energy:electric-account:matter:ElectricalMeter';
const SENSOR_UUID_SEED = 'homebridge-tapo-energy:electric-account:matter:ElectricalSensor:test';

module.exports = (api) => {
  api.registerPlatform(PLUGIN, PLATFORM, class MatterRuntimeVerifier {
    constructor(log, config) {
      this.log = log;
      this.config = config || {};
      this.busy = false;
      this.attempts = 0;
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
        const uuid = api.hap.uuid.generate(METER_UUID_SEED);
        const initialEnergy = await api.matter.getAccessoryState(uuid, 'electricalEnergyMeasurement');
        if (!initialEnergy?.cumulativeEnergyImported) return;

        const initialPower = await api.matter.getAccessoryState(uuid, 'electricalPowerMeasurement');
        const sensorUuid = api.hap.uuid.generate(SENSOR_UUID_SEED);
        const initialSensorEnergy = await api.matter.getAccessoryState(sensorUuid, 'electricalEnergyMeasurement');
        const initialSensorPower = await api.matter.getAccessoryState(sensorUuid, 'electricalPowerMeasurement');
        if (initialEnergy.cumulativeEnergyImported.energy !== 1234500) {
          throw new Error(`Unexpected initial cumulative energy: ${JSON.stringify(initialEnergy)}`);
        }
        if (initialPower?.activePower !== null) {
          throw new Error(`Expected unavailable initial power to be null: ${JSON.stringify(initialPower)}`);
        }
        if (initialSensorEnergy?.cumulativeEnergyImported?.energy !== 1234500) {
          throw new Error(`Unexpected ElectricalSensor initial energy: ${JSON.stringify(initialSensorEnergy)}`);
        }
        if (initialSensorPower?.activePower !== null) {
          throw new Error(`Expected ElectricalSensor initial power to be null: ${JSON.stringify(initialSensorPower)}`);
        }

        // Exercise the real Homebridge Matter state-update path on both device
        // types, then read the values back from the running Matter cache.
        const updateEnergy = { cumulativeEnergyImported: { energy: 1235500, endTimestamp: Math.floor(Date.now() / 1000) } };
        const updatePower = { activePower: 42000, voltage: null, activeCurrent: null };
        for (const accessoryUuid of [uuid, sensorUuid]) {
          await api.matter.updateAccessoryState(accessoryUuid, 'electricalEnergyMeasurement', updateEnergy);
          await api.matter.updateAccessoryState(accessoryUuid, 'electricalPowerMeasurement', updatePower);
        }

        const updatedEnergy = await api.matter.getAccessoryState(uuid, 'electricalEnergyMeasurement');
        const updatedPower = await api.matter.getAccessoryState(uuid, 'electricalPowerMeasurement');
        const updatedSensorEnergy = await api.matter.getAccessoryState(sensorUuid, 'electricalEnergyMeasurement');
        const updatedSensorPower = await api.matter.getAccessoryState(sensorUuid, 'electricalPowerMeasurement');
        if (updatedEnergy?.cumulativeEnergyImported?.energy !== 1235500 ||
            updatedSensorEnergy?.cumulativeEnergyImported?.energy !== 1235500) {
          throw new Error(`Matter energy update did not persist on both types: meter=${JSON.stringify(updatedEnergy)}, sensor=${JSON.stringify(updatedSensorEnergy)}`);
        }
        if (updatedPower?.activePower !== 42000 || updatedPower?.voltage !== null || updatedPower?.activeCurrent !== null ||
            updatedSensorPower?.activePower !== 42000 || updatedSensorPower?.voltage !== null || updatedSensorPower?.activeCurrent !== null) {
          throw new Error(`Matter power update did not persist on both types: meter=${JSON.stringify(updatedPower)}, sensor=${JSON.stringify(updatedSensorPower)}`);
        }

        const result = {
          accessoryUuid: uuid,
          sensorAccessoryUuid: sensorUuid,
          initialEnergyMWh: initialEnergy.cumulativeEnergyImported.energy,
          updatedEnergyMWh: updatedEnergy.cumulativeEnergyImported.energy,
          updatedPowerMilliwatts: updatedPower.activePower,
          sensorInitialEnergyMWh: initialSensorEnergy.cumulativeEnergyImported.energy,
          sensorUpdatedEnergyMWh: updatedSensorEnergy.cumulativeEnergyImported.energy,
          sensorUpdatedPowerMilliwatts: updatedSensorPower.activePower,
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
