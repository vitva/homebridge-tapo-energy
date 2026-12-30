'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TapoEnergyRuntime } = require('../platform.energy-base');

function makeRuntime() {
  const events = new EventEmitter();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-energy-upstream-adapter-'));
  const api = {
    user: { storagePath: () => storage },
    on: events.on.bind(events),
    hap: { uuid: { generate: value => `uuid:${value}` } },
    matter: null,
  };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return new TapoEnergyRuntime(log, { email: 'owner@example.com', password: 'local-pass' }, api);
}

test('upstream device energy read is enriched and recorded by Energy Edition without a second poller', async () => {
  const runtime = makeRuntime();
  const dev = {
    id: 'p110-energy-adapter',
    kind: 'plug',
    rec: { id: 'p110-energy-adapter', model: 'P110M', family: 'tapo' },
    request: async method => {
      if (method === 'get_energy_usage') return {
        current_power: 12000,
        today_energy_mwh: 125000,
        month_energy_mwh: 850000,
      };
      if (method === 'get_emeter_data') return {
        power_mw: 12345,
        voltage_mv: 230400,
        current_ma: 540,
      };
      throw new Error(`unexpected method ${method}`);
    },
    getEnergy: async () => ({ watts: 12, todayWh: 125, monthWh: 850 }),
  };

  runtime.attachEnergy(dev);
  const reading = await dev.getEnergy();

  assert.deepEqual(reading, {
    watts: 12.345,
    todayWh: 125,
    monthWh: 850,
    voltage: 230.4,
    current: 0.54,
  });
  assert.equal(dev.reading.watts, 12.345);
  assert.equal(dev.reading.voltage, 230.4);
  assert.equal(runtime.store.counter(dev.id).started, true);
  assert.equal(runtime.store.counters.has(dev.id), true);
  runtime.stop();
});

test('upstream RelayBox child energy reads feed the same Energy Edition counter', async () => {
  const runtime = makeRuntime();
  const relay = {
    id: 's112-relay-energy-adapter',
    kind: 'plug',
    parentId: 's112-parent',
    parent: { id: 's112-parent', childCall: async () => [] },
    rec: { id: 's112-relay-energy-adapter', model: 'S112' },
    getEnergy: async () => ({ watts: 8.5, todayWh: 50, monthWh: 400 }),
  };

  runtime.attachEnergy(relay);
  const reading = await relay.getEnergy();

  assert.deepEqual(reading, { watts: 8.5, todayWh: 50, monthWh: 400 });
  assert.equal(runtime.store.counter(relay.id).started, true);
  assert.equal(relay.isRelay, true);
  assert.equal(relay.parentId, 's112-parent');
  runtime.stop();
});
