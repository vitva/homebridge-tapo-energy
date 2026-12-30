'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FastLane, stepDegrees, normSerial, missingBindings, mergeReceiverBindings, pruneHubBindings } = require('../lib/matter/fastlane');
const { pickImport } = require('../lib/matter/load');

test('Matter Level Control step direction converts to signed dial degrees', () => {
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 45 }), 45);
  assert.equal(stepDegrees({ stepMode: 1, stepSize: 90 }), -90);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 0 }), 0);
  assert.equal(stepDegrees(null), 0);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: -45 }), 0);
  assert.equal(stepDegrees({ stepMode: 1, stepSize: Infinity }), 0);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 'not-a-number' }), 0);
  assert.equal(stepDegrees({ stepSize: 45 }), 0, 'a missing step mode is not assumed to mean up');
  assert.equal(stepDegrees({ stepMode: 2, stepSize: 45 }), 0, 'unknown enum values are ignored');
  assert.equal(stepDegrees({ stepMode: -1, stepSize: 45 }), 0, 'negative enum values are ignored');
});

test('Fast Lane serial matching ignores separators and letter case', () => {
  assert.equal(normSerial('aa:bb-cc dd'), 'AABBCCDD');
});

test('Matter loader selects ESM import conditions from nested exports', () => {
  assert.equal(pickImport({ node: { import: './node.mjs', require: './node.cjs' }, default: './fallback.js' }), './node.mjs');
  assert.equal(pickImport({ require: './only.cjs', default: './fallback.js' }), './fallback.js');
  assert.equal(pickImport('./direct.mjs'), './direct.mjs');
  assert.equal(pickImport(null), null);
});

test('Fast Lane validates persisted receiver and pairing-code lists before restoring', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-invalid-state-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(storageDir, 'fastlane.json'), JSON.stringify({
    usedCodes: ['12-34', null, '', '12-34'],
    receivers: ['aa:bb-cc', null, '', 'AABBCC', 42],
    status: { paired: false, hubs: [{ nodeId: 'stale' }] },
  }));

  const lane = new FastLane({ storageDir, log: { debug() {} } });

  assert.deepEqual(lane.saved.usedCodes, ['1234']);
  assert.deepEqual(lane.saved.receivers, ['AABBCC']);
  assert.equal(lane.status.paired, false, 'an explicit unpaired state remains authoritative');
});

test('Fast Lane ignores malformed persisted list fields without crashing startup state loading', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-malformed-state-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(storageDir, 'fastlane.json'), JSON.stringify({
    usedCodes: { unexpected: true },
    receivers: 'not-an-array',
    status: { hubs: [] },
  }));

  const lane = new FastLane({ storageDir, log: { debug() {} } });

  assert.deepEqual(lane.saved.usedCodes, []);
  assert.deepEqual(lane.saved.receivers, []);
  assert.equal(lane.status.paired, false);
});

test('Fast Lane restores stable receiver endpoint IDs before starting its Matter node', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-stable-endpoints-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(storageDir, 'fastlane.json'), JSON.stringify({
    usedCodes: [],
    receivers: ['AABBCC', 'DDEEFF'],
    status: { paired: true, hubs: [] },
  }));

  // Matter.js persists endpoint numbers under the endpoint ID. Reuse this store across
  // two FastLane instances to model a Homebridge restart without changing those IDs.
  const persistedNumbers = new Map([['rx-aabbcc', 17], ['rx-ddeeff', 23]]);
  const run = async () => {
    const lane = new FastLane({ storageDir, log: { debug() {} } });
    const installed = [];
    let nodeStarted = false;
    lane.node = {
      add: async (_type, { id }) => {
        assert.equal(nodeStarted, false, 'receiver endpoints must be restored before node.start()');
        installed.push(id);
        return { id, number: persistedNumbers.get(id) };
      },
      start: async () => { nodeStarted = true; },
    };
    lane.RxDevice = {};
    await lane.restoreReceivers();
    await lane.node.start();
    return { installed, nodeStarted, receivers: lane.receivers };
  };

  const first = await run();
  const second = await run();

  assert.deepEqual(first.installed, ['rx-aabbcc', 'rx-ddeeff']);
  assert.deepEqual(second.installed, first.installed, 'the same endpoint IDs are recreated after restart');
  assert.equal(first.receivers.get('AABBCC').number, 17);
  assert.equal(second.receivers.get('AABBCC').number, 17);
  assert.equal(first.receivers.get('DDEEFF').number, 23);
  assert.equal(second.receivers.get('DDEEFF').number, 23);
  assert.equal(first.nodeStarted, true);
  assert.equal(second.nodeStarted, true);
});

test('Fast Lane writes restart state as a complete atomic snapshot', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-atomic-state-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {} } });
  lane.saved.receivers.push('AABBCC');
  lane.status = { state: 'running', paired: true, hubs: [{ nodeId: '123' }] };

  lane.writeState();

  const state = JSON.parse(fs.readFileSync(lane.stateFile, 'utf8'));
  assert.deepEqual(state.receivers, ['AABBCC']);
  assert.equal(state.status.paired, true);
  assert.deepEqual(state.status.hubs, [{ nodeId: '123' }]);
  assert.equal(fs.existsSync(`${lane.stateFile}.tmp`), false, 'temporary snapshot is renamed away');
});

test('Fast Lane persists paired status from commissioned Matter peers', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-status-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = Object.create(FastLane.prototype);
  lane.storageDir = storageDir;
  lane.stateFile = path.join(storageDir, 'fastlane.json');
  lane.saved = { usedCodes: [], receivers: [], paired: false };
  lane.status = { state: 'pairing', hubs: [], paired: false };
  lane.node = { peers: { commissioned: [{}] } };
  lane.log = { debug() {} };

  lane.setStatus({ state: 'running' });
  assert.equal(lane.status.paired, true);
  assert.equal(JSON.parse(fs.readFileSync(lane.stateFile, 'utf8')).status.paired, true);

  lane.node.peers.commissioned = [];
  lane.setStatus({ state: 'unpaired' });
  assert.equal(lane.status.paired, false);
  assert.equal(JSON.parse(fs.readFileSync(lane.stateFile, 'utf8')).status.paired, false);
});

test('Fast Lane does not infer paired from stale hub summaries when saved state is explicitly unpaired', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-restore-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(storageDir, 'fastlane.json'), JSON.stringify({
    usedCodes: [], receivers: [],
    status: { paired: false, hubs: [{ nodeId: 'old-hub', buttons: [] }] },
  }));
  const lane = new FastLane({ storageDir, log: { debug() {} } });
  assert.equal(lane.status.paired, false);
});


test('Fast Lane removes stale button mappings only for the reconciled hub', () => {
  const bound = new Map([
    ['AABB', { hub: 'hub-1', endpoint: 2 }],
    ['CCDD', { hub: 'hub-1', endpoint: 3 }],
    ['EEFF', { hub: 'hub-2', endpoint: 4 }],
  ]);

  pruneHubBindings(bound, 'hub-1', new Set(['AABB']));

  assert.deepEqual([...bound], [
    ['AABB', { hub: 'hub-1', endpoint: 2 }],
    ['EEFF', { hub: 'hub-2', endpoint: 4 }],
  ]);
});

test('Fast Lane adds only missing Matter bindings and preserves other destinations', () => {
  const existing = [
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 1 },
    { node: 77, endpoint: 9, cluster: 8, fabricIndex: 1 },
  ];
  const wanted = [
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 1 },
    { node: 44, endpoint: 2, cluster: 8, fabricIndex: 1 },
  ];
  assert.deepEqual(missingBindings(existing, wanted), [{ node: 44, endpoint: 2, cluster: 8, fabricIndex: 1 }]);
  assert.deepEqual(existing, [
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 1 },
    { node: 77, endpoint: 9, cluster: 8, fabricIndex: 1 },
  ], 'the existing binding list is not mutated');
});


test('Fast Lane treats identical binding destinations in different fabrics as distinct', () => {
  const foreignFabric = { node: 55, endpoint: 17, cluster: 6, fabricIndex: 2 };
  const wanted = { node: 55, endpoint: 17, cluster: 6, fabricIndex: 1 };

  assert.deepEqual(missingBindings([foreignFabric], [wanted]), [wanted]);
  assert.deepEqual(mergeReceiverBindings(
    [foreignFabric],
    [wanted],
    55,
    1,
    new Set(['17']),
  ), [foreignFabric, wanted]);
});
test('Fast Lane reconciles Binding entries using the fabric index assigned by the hub', () => {
  const current = [
    { node: 55, endpoint: 17, cluster: 6, fabricIndex: 3 },
    { node: 55, endpoint: 18, cluster: 8, fabricIndex: 3 },
    { node: 55, endpoint: 17, cluster: 6, fabricIndex: 2 },
  ];
  const wanted = [
    { node: 55, endpoint: 19, cluster: 6, fabricIndex: 3 },
    { node: 55, endpoint: 19, cluster: 8, fabricIndex: 3 },
  ];

  // The controller's local fabric index is 1, but this hub assigned it index 3.
  assert.deepEqual(mergeReceiverBindings(current, wanted, 55, 3, new Set(['17', '18', '19'])), [
    current[2],
    ...wanted,
  ]);
});

test('Fast Lane replaces stale owned receiver bindings but preserves other destinations', () => {
  const current = [
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 1 },
    { node: 44, endpoint: 3, cluster: 8, fabricIndex: 1 },
    { node: 77, endpoint: 9, cluster: 8, fabricIndex: 1 },
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 2 },
    { node: 44, endpoint: 5, cluster: 1, fabricIndex: 1 },
  ];
  const wanted = [
    { node: 44, endpoint: 4, cluster: 6, fabricIndex: 1 },
    { node: 44, endpoint: 4, cluster: 8, fabricIndex: 1 },
  ];

  assert.deepEqual(mergeReceiverBindings(current, wanted, 44, 1, new Set(['2', '3', '4'])), [
    { node: 77, endpoint: 9, cluster: 8, fabricIndex: 1 },
    { node: 44, endpoint: 2, cluster: 6, fabricIndex: 2 },
    { node: 44, endpoint: 5, cluster: 1, fabricIndex: 1 },
    { node: 44, endpoint: 4, cluster: 6, fabricIndex: 1 },
    { node: 44, endpoint: 4, cluster: 8, fabricIndex: 1 },
  ]);
});

test('Fast Lane does not create a Matter node when stopped during module loading', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-stop-load-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  let finishLoad;
  const lane = new FastLane({
    storageDir,
    log: { debug() {}, info() {}, warn() {} },
    loader: () => new Promise(resolve => { finishLoad = resolve; }),
  });
  const starting = lane.start();
  await Promise.resolve();
  await lane.stop();
  finishLoad({});
  await starting;
  assert.equal(lane.node, undefined);
  assert.equal(lane.status.state, 'stopped');
});

test('Fast Lane abandons hub setup when shutdown interrupts hub startup', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-stop-hub-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let finishStart;
  let stateWrites = 0;
  lane.M = {};
  lane.node = {
    state: {},
    setStateOf: async () => { stateWrites++; },
  };
  const hub = {
    lifecycle: { isOnline: false, isSeeded: false },
    start: () => new Promise(resolve => { finishStart = resolve; }),
  };

  const setup = lane.setupHub(hub);
  await Promise.resolve();
  lane.stopping = true;
  finishStart();
  await setup;

  assert.equal(stateWrites, 0, 'shutdown must prevent ACL and binding writes');
  assert.equal(lane.bound.size, 0, 'a hub interrupted during startup must not be marked bound');
  assert.deepEqual(lane.status.hubs, []);
});

test('Fast Lane keeps startup failure visible while closing its Matter node', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-error-stop-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  let closed = 0;
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  lane.node = { close: async () => { closed++; } };
  lane.setStatus({ state: 'error', error: 'hub setup failed' });

  await lane.stop();

  assert.equal(closed, 1, 'the Matter node is still closed after a setup failure');
  assert.equal(lane.status.state, 'error');
  assert.equal(lane.status.error, 'hub setup failed');
});


test('Fast Lane removes hub routes and pairing state when a hub is decommissioned', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-decommission-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let reconnectListener;
  let decommissionListener;
  const changed = {
    on: callback => { reconnectListener = callback; },
    off: callback => { if (reconnectListener === callback) reconnectListener = undefined; },
  };
  const decommissioned = {
    on: callback => { decommissionListener = callback; },
    off: callback => { if (decommissionListener === callback) decommissionListener = undefined; },
  };
  const hub = {
    state: { commissioning: { peerAddress: { nodeId: 123 } } },
    lifecycle: { isConnected: true, isSeeded: true, connectionStateChanged: changed, decommissioned },
  };
  lane.node = { peers: { commissioned: [hub] } };
  lane.bound.set('AABB', { hub: '123', endpoint: 2 });
  lane.status.hubs = [{ nodeId: '123', name: 'H100', buttons: [{ serial: 'AABB' }] }];
  lane.status.state = 'running';
  lane.status.paired = true;

  lane.watchHub(hub);
  lane.node.peers.commissioned = [];
  decommissionListener();

  assert.equal(lane.bound.has('AABB'), false);
  assert.deepEqual(lane.status.hubs, []);
  assert.equal(lane.status.state, 'unpaired');
  assert.equal(lane.status.paired, false);
  assert.equal(reconnectListener, undefined, 'the reconnect listener is detached');
  assert.equal(decommissionListener, undefined, 'the decommission listener is detached');
});

test('Fast Lane removes only the decommissioned hub subject from its ACL', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-acl-cleanup-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = Object.create(FastLane.prototype);
  lane.stopping = false;
  lane.aclWrite = Promise.resolve();
  lane.M = { AccessControlServer: {} };
  const keep = { privilege: 3, authMode: 2, subjects: [303], targets: null, fabricIndex: 1 };
  const remove = { privilege: 3, authMode: 2, subjects: [101], targets: null, fabricIndex: 1 };
  const otherFabric = { privilege: 3, authMode: 2, subjects: [101], targets: null, fabricIndex: 2 };
  lane.node = {
    state: { accessControl: { acl: [keep, remove, otherFabric] } },
    setStateOf: async (_behavior, patch) => { lane.node.state.accessControl.acl = patch.acl; },
  };

  await lane.removeHubAcl(1, 101);

  assert.deepEqual(lane.node.state.accessControl.acl, [keep, otherFabric]);
});

test('Fast Lane serializes ACL updates so concurrent hubs retain each other', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-acl-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = Object.create(FastLane.prototype);
  lane.stopping = false;
  lane.aclWrite = Promise.resolve();
  lane.M = { AccessControlServer: {} };
  lane.node = {
    state: { accessControl: { acl: [] } },
    setStateOf: async (_behavior, patch) => {
      await new Promise(resolve => setImmediate(resolve));
      lane.node.state.accessControl.acl = patch.acl;
    },
  };

  await Promise.all([
    lane.ensureHubAcl(1, 101),
    lane.ensureHubAcl(1, 202),
  ]);

  const subjects = lane.node.state.accessControl.acl.flatMap(entry => entry.subjects || []).map(String);
  assert.deepEqual(subjects.sort(), ['101', '202']);
});

test('Fast Lane waits for in-flight receiver endpoint creation before closing its Matter node', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-stop-receiver-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let finishAdd;
  let closed = false;
  lane.node = {
    add: () => new Promise(resolve => { finishAdd = resolve; }),
    close: async () => { closed = true; },
  };
  lane.RxDevice = {};
  const creating = lane.receiver('AABBCC');
  await new Promise(resolve => setImmediate(resolve));
  const stopping = lane.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, 'Matter node must remain open while endpoint creation is pending');
  finishAdd({ number: 12 });
  await creating;
  await stopping;
  assert.equal(closed, true, 'Matter node closes after endpoint creation settles');
  assert.equal(lane.receivers.get('AABBCC').number, 12);
});

test('Fast Lane creates one receiver endpoint for concurrent requests of the same button', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-receiver-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = Object.create(FastLane.prototype);
  lane.receivers = new Map();
  lane.receiverSetup = new Map();
  lane.saved = { receivers: [] };
  lane.RxDevice = {};
  lane.writeState = () => {};
  let adds = 0;
  let finishAdd;
  const endpoint = { number: 2 };
  lane.node = {
    add: async () => {
      adds++;
      await new Promise(resolve => { finishAdd = resolve; });
      return endpoint;
    },
  };

  const first = lane.receiver('AABBCC');
  const second = lane.receiver('AABBCC');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adds, 1, 'concurrent requests share one Matter endpoint creation');
  finishAdd();

  assert.strictEqual(await first, endpoint);
  assert.strictEqual(await second, endpoint);
  assert.deepEqual(lane.saved.receivers, ['AABBCC']);
});

test('Fast Lane coalesces setup by peer identity, not a reusable node ID', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-peer-identity-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let finishFirst;
  let finishSecond;
  let setups = 0;
  lane.setupHubInternal = async hub => {
    setups++;
    await new Promise(resolve => {
      if (hub.label === 'old') finishFirst = resolve;
      else finishSecond = resolve;
    });
  };
  const oldPeer = { label: 'old', state: { commissioning: { peerAddress: { nodeId: 123 } } } };
  const newPeer = { label: 'new', state: { commissioning: { peerAddress: { nodeId: 123 } } } };

  const oldSetup = lane.setupHub(oldPeer);
  const oldAgain = lane.setupHub(oldPeer);
  const newSetup = lane.setupHub(newPeer);
  await Promise.resolve();

  assert.equal(setups, 2, 'a replacement peer with a reused node ID gets its own setup');
  finishFirst();
  finishSecond();
  await Promise.all([oldSetup, oldAgain, newSetup]);
});

test('Fast Lane decommission cleanup does not remove a replacement peer route with a reused node ID', t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-peer-replacement-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let decommissionListener;
  const oldPeer = {};
  const newPeer = {};
  const decommissioned = {
    on: callback => { decommissionListener = callback; },
    off: callback => { if (decommissionListener === callback) decommissionListener = undefined; },
  };
  const oldHub = {
    state: { commissioning: { peerAddress: { nodeId: 123 } } },
    lifecycle: { connectionStateChanged: { on() {}, off() {} }, decommissioned },
  };
  lane.node = { peers: { commissioned: [] } };
  lane.bound.set('AABB', { hub: '123', peer: newPeer, endpoint: 4 });
  lane.watchHub(oldHub);
  decommissionListener();
  assert.equal(lane.bound.get('AABB').peer, newPeer);
});

test('Fast Lane does not restore routes when a hub is decommissioned during setup', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-decommission-race-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let reconnectListener;
  let decommissionListener;
  let finishReceiver;
  let bindingWrites = 0;
  const changed = {
    on: callback => { reconnectListener = callback; },
    off: callback => { if (reconnectListener === callback) reconnectListener = undefined; },
  };
  const decommissioned = {
    on: callback => { decommissionListener = callback; },
    off: callback => { if (decommissionListener === callback) decommissionListener = undefined; },
  };
  const endpoint = {
    number: 7,
    state: {
      descriptor: { clientList: [8] },
      bridgedDeviceBasicInformation: { serialNumber: 'AA:BB', nodeLabel: 'Button' },
      binding: { binding: [] },
    },
    setStateOf: async () => { bindingWrites++; },
  };
  const hub = {
    fabricIndexOnPeer: 3,
    lifecycle: { isOnline: true, isSeeded: true, isConnected: true, connectionStateChanged: changed, decommissioned },
    state: {
      commissioning: { peerAddress: { nodeId: 123, fabricIndex: 1 } },
      basicInformation: { productName: 'H100' },
      descriptor: { partsList: [7] },
    },
    endpoints: { require: () => endpoint },
  };
  lane.M = { BindingClient: {}, types: { EndpointNumber: value => value, ClusterId: value => value } };
  lane.node = {
    peers: { commissioned: [hub] },
    state: {
      operationalCredentials: { fabrics: [{ fabricIndex: 1, nodeId: 55 }] },
      accessControl: { acl: [{ fabricIndex: 1, privilege: 3, subjects: [123] }] },
    },
  };
  lane.receiver = async () => new Promise(resolve => { finishReceiver = () => resolve({ number: 2 }); });
  lane.watchHub(hub);
  const setup = lane.setupHub(hub);
  await new Promise(resolve => setImmediate(resolve));
  lane.node.peers.commissioned = [];
  decommissionListener();
  finishReceiver();
  await setup;

  assert.equal(bindingWrites, 0, 'a removed hub receives no late binding writes');
  assert.equal(lane.bound.size, 0, 'a removed hub cannot regain a local button route');
  assert.deepEqual(lane.status.hubs, []);
  assert.equal(lane.status.paired, false);
  assert.equal(reconnectListener, undefined);
});

test('Fast Lane clears a startup error after a hub reconnect is successfully reconciled', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-recover-error-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let listener;
  const hub = {
    state: { commissioning: { peerAddress: { nodeId: 123 } } },
    lifecycle: {
      isConnected: true,
      isSeeded: true,
      connectionStateChanged: {
        on: callback => { listener = callback; },
        off() {},
      },
    },
  };
  lane.node = { peers: { commissioned: [hub] } };
  lane.status.state = 'starting';
  let attempts = 0;
  lane.setupHubInternal = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('initial hub setup failed');
  };

  lane.watchHub(hub);
  await assert.rejects(lane.setupHub(hub), /initial hub setup failed/);
  assert.equal(lane.status.state, 'starting', 'a failed initial setup does not report a running lane');
  lane.status.error = 'initial hub setup failed';

  listener();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(attempts, 2, 'the reconnect retries the failed hub setup');
  assert.equal(lane.status.state, 'running');
  assert.equal(lane.status.error, null);
  assert.equal(lane.isBound('AABBCC'), false, 'no button is reported bound until reconciliation creates a route');
  await lane.stop();
});


test('Fast Lane watches hub reconnects and coalesces concurrent reconciliation', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-reconnect-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  let listener;
  let removed = false;
  let setups = 0;
  let finishSetup;
  const hub = {
    state: { commissioning: { peerAddress: { nodeId: 123 } } },
    lifecycle: {
      isConnected: false,
      isSeeded: false,
      connectionStateChanged: {
        on: callback => { listener = callback; },
        off: callback => { if (listener === callback) removed = true; },
      },
    },
  };
  lane.setupHubInternal = async () => {
    setups++;
    await new Promise(resolve => { finishSetup = resolve; });
  };

  lane.watchHub(hub);
  lane.watchHub(hub);
  assert.equal(typeof listener, 'function', 'one connection listener is attached');

  listener();
  assert.equal(setups, 0, 'offline peers are ignored');
  hub.lifecycle.isConnected = true;
  listener();
  assert.equal(setups, 0, 'unseeded peers are ignored');
  hub.lifecycle.isSeeded = true;
  listener();
  listener();
  await Promise.resolve();
  assert.equal(setups, 1, 'reconnect notifications share one in-flight setup');

  finishSetup();
  await new Promise(resolve => setImmediate(resolve));
  listener();
  await Promise.resolve();
  assert.equal(setups, 2, 'a later reconnect can reconcile the hub again');
  finishSetup();
  await new Promise(resolve => setImmediate(resolve));
  await lane.stop();
  assert.equal(removed, true, 'shutdown detaches the Matter lifecycle observer');
});



test('Fast Lane restores two hubs concurrently without losing ACL entries or button routes', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-multi-hub-reconnect-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  const omitFabric = Symbol('OMIT_FABRIC');
  const bindingWrites = [];
  const hubs = [101, 202].map((nodeId, index) => {
    const serial = index === 0 ? 'AABBCC' : 'DDEEFF';
    const endpoint = {
      number: 7 + index,
      state: {
        descriptor: { clientList: [8] },
        bridgedDeviceBasicInformation: { serialNumber: serial, nodeLabel: `Button ${index + 1}` },
        binding: { binding: [] },
      },
      setStateOf: async (_behavior, patch) => {
        bindingWrites.push(nodeId);
        endpoint.state.binding.binding = patch.binding.map(entry => ({
          ...entry,
          fabricIndex: typeof entry.fabricIndex === 'symbol' ? 3 : entry.fabricIndex,
        }));
      },
    };
    return {
      fabricIndexOnPeer: 3,
      lifecycle: { isOnline: true, isSeeded: true },
      state: {
        commissioning: { peerAddress: { nodeId, fabricIndex: 1 } },
        basicInformation: { productName: `H100 ${index + 1}` },
        descriptor: { partsList: [7 + index] },
      },
      endpoints: { require: () => endpoint },
    };
  });

  lane.M = {
    AccessControlServer: {},
    BindingClient: {},
    types: {
      EndpointNumber: value => value,
      ClusterId: value => value,
      FabricIndex: { OMIT_FABRIC: omitFabric },
    },
  };
  lane.node = {
    peers: { commissioned: hubs },
    state: {
      operationalCredentials: { fabrics: [{ fabricIndex: 1, nodeId: 55 }] },
      accessControl: { acl: [] },
    },
    setStateOf: async (_behavior, patch) => {
      await new Promise(resolve => setImmediate(resolve));
      lane.node.state.accessControl.acl = patch.acl;
    },
  };
  lane.receiver = async serial => ({ number: serial === 'AABBCC' ? 12 : 13 });

  await Promise.all(hubs.map(hub => lane.setupHub(hub)));

  const aclSubjects = lane.node.state.accessControl.acl
    .flatMap(entry => entry.subjects || []).map(String).sort();
  assert.deepEqual(aclSubjects, ['101', '202'], 'both hubs retain their own ACL permission');
  assert.deepEqual(bindingWrites.sort(), [101, 202], 'each hub receives its own button Binding');
  assert.equal(lane.bound.size, 2, 'both button routes are restored');
  assert.equal(lane.status.hubs.length, 2, 'both hubs remain visible in Fast Lane status');
  assert.deepEqual(lane.status.hubs.map(hub => hub.nodeId).sort(), ['101', '202']);
});

test('Fast Lane configures a hub using local ACL and peer-assigned Binding fabric indexes', async t => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-fastlane-successful-setup-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const lane = new FastLane({ storageDir, log: { debug() {}, info() {}, warn() {} } });
  const omitFabric = Symbol('OMIT_FABRIC');
  const foreignBinding = { node: 777, endpoint: 4, cluster: 6, fabricIndex: 2 };
  let bindingWrite;
  let bindingWrites = 0;
  let receiverCreates = 0;
  const receiverCache = new Map();
  const endpoint = {
    number: 7,
    state: {
      descriptor: { clientList: [8] },
      bridgedDeviceBasicInformation: { serialNumber: 'AA:BB-CC', nodeLabel: 'Living room button' },
      binding: { binding: [foreignBinding] },
    },
    setStateOf: async (_behavior, patch) => {
      bindingWrites++;
      bindingWrite = patch.binding;
      // Matter's OMIT_FABRIC marker is assigned the peer's fabric index by the server.
      endpoint.state.binding.binding = patch.binding.map(entry => ({
        ...entry,
        fabricIndex: typeof entry.fabricIndex === 'symbol' ? 3 : entry.fabricIndex,
      }));
    },
  };
  const hub = {
    fabricIndexOnPeer: 3,
    lifecycle: { isOnline: true, isSeeded: true },
    state: {
      commissioning: { peerAddress: { nodeId: 123, fabricIndex: 1 } },
      basicInformation: { productName: 'H100' },
      descriptor: { partsList: [7] },
    },
    endpoints: { require: number => {
      assert.equal(number, 7);
      return endpoint;
    } },
  };
  lane.M = {
    AccessControlServer: {},
    BindingClient: {},
    types: {
      EndpointNumber: value => value,
      ClusterId: value => value,
      FabricIndex: { OMIT_FABRIC: omitFabric },
    },
  };
  lane.node = {
    peers: { commissioned: [hub] },
    state: {
      operationalCredentials: { fabrics: [{ fabricIndex: 1, nodeId: 55 }] },
      accessControl: { acl: [] },
    },
    setStateOf: async (_behavior, patch) => { lane.node.state.accessControl.acl = patch.acl; },
  };
  lane.receiver = async serial => {
    assert.equal(serial, 'AABBCC');
    if (!receiverCache.has(serial)) {
      receiverCreates++;
      receiverCache.set(serial, { number: 12 });
    }
    return receiverCache.get(serial);
  };

  await lane.setupHub(hub);
  await lane.setupHub(hub);
  assert.equal(bindingWrites, 1, 'reconciling an already configured hub does not rewrite identical bindings');
  assert.equal(receiverCreates, 1, 'reconciling the same button reuses its receiver endpoint');

  assert.deepEqual(lane.node.state.accessControl.acl, [{
    privilege: 3, authMode: 2, subjects: [123], targets: null, fabricIndex: 1,
  }], 'ACL uses the controller-side fabric index');
  assert.equal(bindingWrite.length, 3);
  assert.deepEqual(bindingWrite[0], foreignBinding, 'another controller binding keeps its original fabric index');
  assert.deepEqual(bindingWrite.slice(1).map(entry => ({
    node: entry.node,
    endpoint: entry.endpoint,
    cluster: entry.cluster,
    fabricIndex: entry.fabricIndex,
  })), [
    { node: 55, endpoint: 12, cluster: 6, fabricIndex: omitFabric },
    { node: 55, endpoint: 12, cluster: 8, fabricIndex: omitFabric },
  ], 'Matter assigns the hub-side fabric index when writing the Binding list');
  assert.equal(lane.bound.has('AABBCC'), true);
  assert.deepEqual(lane.status.hubs, [{
    nodeId: '123',
    name: 'H100',
    buttons: [{ serial: 'AABBCC', name: 'Living room button', endpoint: 7 }],
  }]);
});
