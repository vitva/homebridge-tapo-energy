'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { TapoEnergyPlatform } = require('../platform');

function makePlatform() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-discovery-'));
  const events = new EventEmitter();
  const api = { user: { storagePath: () => directory }, on: events.on.bind(events) };
  const log = { error(){}, warn(){}, info(){}, debug(){} };
  const platform = new TapoEnergyPlatform(log, { email: 'test@example.invalid', password: 'test' }, api);
  platform.ensureDeviceLoops = () => {};
  platform.readDevice = async (dev, options = {}) => {
    if (options.stateOnly) return true;
    dev.reading = { watts: 25, voltage: 230, current: 0.1, todayWh: 5, monthWh: 20 };
    dev.counter = platform.store.counter(dev.id);
    dev.totalWh = dev.counter.update(dev.reading);
    platform.store.record(dev.id, dev.reading, dev.totalWh);
    return true;
  };
  platform.syncMatter = async () => {};
  return { platform, directory };
}

const device = (ip, id = 'device-001') => ({
  id, ip, mac: 'AA:BB:CC:DD:EE:FF', model: 'P110', type: 'SMART.TAPOPLUG',
  protocol: 'klap', port: 80, nickname: 'Test plug',
});

test('newly discovered KLAP devices enter the shared registry and persistent device list', async t => {
  const { platform, directory } = makePlatform();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  platform.discover = async () => [device('192.168.1.20')];

  await platform.poll();
  await platform.pollScheduledEnergyDevice(platform.devices.get('device-001'));
  await platform.poll();

  assert.equal(platform.devices.size, 1);
  assert.equal(platform.store.accountInitialized, true, 'the first successful energy sample closes the initial account-baseline window');
  assert.equal(platform.devices.get('device-001').ip, '192.168.1.20');
  const saved = JSON.parse(fs.readFileSync(platform.deviceCacheFile, 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'device-001');
});

test('rediscovery updates a device IP without creating a duplicate; temporary absence does not erase its counter', async t => {
  const { platform, directory } = makePlatform();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let discovered = [device('192.168.1.20')];
  const discoveryCalls = [];
  platform.discover = async options => {
    discoveryCalls.push(options);
    return discovered;
  };

  await platform.poll();
  const original = platform.devices.get('device-001');
  await platform.pollScheduledEnergyDevice(original);
  await platform.poll();
  let hostUpdate;
  original.transport.setHost = host => { hostUpdate = host; };

  discovered = [];
  platform.lastDiscoveryAt = 0; // force a discovery round; normal telemetry cycles do not rescan the LAN
  await platform.poll();
  assert.equal(platform.devices.size, 1);
  assert.equal(platform.store.counter('device-001').totalWh, 20);

  discovered = [device('192.168.1.35')];
  platform.lastDiscoveryAt = 0;
  await platform.poll();
  assert.equal(platform.devices.size, 1);
  assert.equal(platform.devices.get('device-001'), original);
  assert.equal(platform.devices.get('device-001').ip, '192.168.1.35');
  assert.equal(hostUpdate, '192.168.1.35');
  assert.equal(platform.store.counter('device-001').totalWh, 20);
  assert.ok(discoveryCalls[1].hosts.includes('192.168.1.20'));
});

test('incomplete H100 child inventory preserves the last complete snapshot', async t => {
  const { platform, directory } = makePlatform();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const previous = {
    id: 'contact-1', hubId: 'hub-100', hubName: 'Hall hub',
    model: 'Tapo contact sensor', kind: 'contact', name: 'Front door', online: true,
  };
  platform.hubChildren.set(previous.id, previous);
  let setupCalls = 0;
  platform.setupHub = async () => { setupCalls++; };
  const hub = {
    id: 'hub-100', model: 'H100', name: 'Hall hub', info: {},
    getInfo: async () => ({ nickname: 'Hall hub' }),
    getChildren: async () => Object.assign([{
      device_id: 'partial-child', nickname: 'Partial response', status: 'online',
    }], { complete: false }),
  };

  const result = await platform.readHubChildren(hub);

  assert.equal(result, false);
  assert.equal(platform.hubChildren.has('contact-1'), true);
  assert.equal(platform.hubChildren.has('partial-child'), false);
  assert.equal(platform.hubChildren.get('contact-1'), previous);
  assert.equal(setupCalls, 0, 'an incomplete page must not reconcile HomeKit accessories');
  assert.equal(hub.lastChildrenError, 'incomplete child inventory');
});

test('excludes Tapo hubs from discovery, cached devices and polling', async t => {
  const { platform, directory } = makePlatform();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const hub = {
    id: 'hub-100', ip: '192.168.1.10', mac: 'AA:BB:CC:DD:EE:10',
    model: 'H100', type: 'SMART.TAPOHUB', protocol: 'klap', port: 80,
  };
  fs.mkdirSync(path.dirname(platform.deviceCacheFile), { recursive: true });
  fs.writeFileSync(platform.deviceCacheFile, JSON.stringify([hub]));
  platform.loadDeviceCache();
  assert.equal(platform.devices.size, 0, 'a previously cached hub must not be restored');

  const plug = device('192.168.1.20');
  platform.discover = async () => [hub, plug];
  const polled = [];
  platform.ensureDeviceLoops = () => {};
  platform.readDevice = async (dev, options = {}) => {
    if (options.stateOnly) return true;
    polled.push(dev.id);
    dev.reading = { watts: 25, voltage: 230, current: 0.1, todayWh: 5, monthWh: 20 };
    dev.counter = platform.store.counter(dev.id);
    dev.totalWh = dev.counter.update(dev.reading);
    platform.store.record(dev.id, dev.reading, dev.totalWh);
    return true;
  };

  await platform.poll();
  await platform.pollScheduledEnergyDevice(platform.devices.get('device-001'));

  assert.deepEqual(polled, ['device-001']);
  assert.deepEqual([...platform.devices.keys()], ['device-001']);
  const saved = JSON.parse(fs.readFileSync(platform.deviceCacheFile, 'utf8'));
  assert.deepEqual(saved.map(item => item.id), ['device-001']);
});
