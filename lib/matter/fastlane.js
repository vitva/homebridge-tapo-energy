'use strict';
// "Matter fast lane": the hub sends dial turns over Matter as they happen.
//
// Tapo hubs share their S200 buttons over Matter as Dimmer Switches: a *client* of On/Off and
// Level Control that sends commands to whatever its Binding list names. The local Tapo API only
// shows turns in the trigger log, which the hub fills in bursts 1-3 s late. So:
//   1. one matter.js node (in this plugin) joins the hub as an extra Matter admin (multi-admin,
//      next to Apple Home), using a pairing code from the Tapo app or Apple Home;
//   2. it gives each button a receiver endpoint (an invisible dimmable light) and allows the hub
//      to operate it;
//   3. it writes the hub-side Binding of each button endpoint to its receiver;
//   4. Level Control "step" commands that arrive are turned into dial events (stepSize = degrees).
// Our node is never commissionable itself: it only lives in its own fabric.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { loadMatter } = require('./load');

const normSerial = (s) => String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase();

/** Level Control step/move request → signed degrees (Matter StepMode: 0 = up, 1 = down). */
function stepDegrees(req) {
  const size = Number(req && req.stepSize);
  const mode = Number(req && req.stepMode);
  if (!Number.isFinite(size) || size <= 0 || ![0, 1].includes(mode)) return 0;
  return (mode === 1 ? -1 : 1) * size;
}

const OPERATE = 3;
const CASE = 2;
const LEVEL_CONTROL = 8;

function bindingKey(entry) {
  // Binding entries are fabric-scoped: identical node/endpoint/cluster tuples
  // in different fabrics are distinct destinations and must not deduplicate.
  return `${String(entry.fabricIndex ?? '')}:${String(entry.node)}:${String(entry.endpoint)}:${String(entry.cluster)}`;
}

function missingBindings(current, wanted) {
  const existing = Array.isArray(current) ? current : [];
  return wanted.filter((w) => !existing.some((entry) =>
    bindingKey(entry) === bindingKey(w)));
}

/**
 * Replace obsolete bindings owned by this Fast Lane receiver set while
 * preserving every binding to other nodes/endpoints and unrelated clusters.
 */
function mergeReceiverBindings(current, wanted, ownNodeId, peerFabricIndex, ownedEndpoints) {
  const existing = Array.isArray(current) ? current : [];
  const wantedKeys = new Set(wanted.map(bindingKey));
  const wantedClusters = new Set(wanted.map((entry) => String(entry.cluster)));
  const retained = existing.filter((entry) => {
    const isOwnedReceiver = String(entry.node) === String(ownNodeId)
      && String(entry.fabricIndex) === String(peerFabricIndex)
      && ownedEndpoints.has(String(entry.endpoint))
      && wantedClusters.has(String(entry.cluster));
    return !isOwnedReceiver || wantedKeys.has(bindingKey(entry));
  });
  return [...retained, ...missingBindings(retained, wanted)];
}

/** Remove mappings for buttons no longer exposed by one reconciled hub. */
function pruneHubBindings(bound, hubNodeId, activeSerials, hubPeer) {
  for (const [serial, binding] of bound) {
    const samePeer = !hubPeer || binding.peer === hubPeer || (!binding.peer && binding.hub === hubNodeId);
    if (binding.hub === hubNodeId && samePeer && !activeSerials.has(serial)) bound.delete(serial);
  }
}

class FastLane extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.storageDir where matter.js keeps the fabric (survives restarts)
   * @param {number} [o.port] UDP port of our node
   * @param {string} [o.pairingCode] 11-digit code of a hub in pairing mode (used once)
   * @param {object} o.log homebridge logger (info/warn/debug)
   * @param {boolean} [o.quietMatterLog] set matter.js's own log level to warnings
   */
  constructor({ storageDir, port = 5560, pairingCode, log, quietMatterLog = true, loader = loadMatter }) {
    super();
    this.storageDir = storageDir;
    this.port = port;
    this.pairingCode = pairingCode ? String(pairingCode).replace(/[^0-9]/g, '') : '';
    this.log = log;
    this.quietMatterLog = quietMatterLog;
    this.loader = loader;
    this.stopping = false;
    this.closePromise = null;
    this.stateFile = path.join(storageDir, 'fastlane.json');
    this.requestFile = path.join(storageDir, 'pair-request.json'); // written by the settings page
    this.saved = this.readState();
    this.receivers = new Map(); // serial -> endpoint
    this.receiverSetup = new Map(); // serial -> in-flight endpoint creation
    this.bound = new Map(); // serial -> { hub nodeId, endpoint number }
    this.hubSetup = new WeakMap(); // peer object -> in-flight setup promise
    this.aclWrite = Promise.resolve(); // serialize shared Access Control List updates across hubs
    this.watchedHubs = new Map(); // peer -> lifecycle observable/listener for cleanup
    this.decommissionedHubs = new WeakSet(); // prevent in-flight setup from reviving removed peers
    this.status = { state: 'stopped', hubs: [], error: null, matter: null, paired: this.saved.paired }; // paired: also while the hub is away
  }

  readState() {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const usedCodes = Array.isArray(s.usedCodes)
        ? [...new Set(s.usedCodes.filter((code) => typeof code === 'string').map((code) => code.replace(/[^0-9]/g, '')).filter(Boolean))]
        : [];
      const receivers = Array.isArray(s.receivers)
        ? [...new Set(s.receivers.filter((serial) => typeof serial === 'string').map(normSerial).filter(Boolean))]
        : [];
      return {
        usedCodes,
        receivers,
        // A persisted false is authoritative; old hub summaries can be stale.
        paired: typeof s.status?.paired === 'boolean' ? s.status.paired : Boolean(s.status?.hubs?.length),
      };
    } catch {
      return { usedCodes: [], receivers: [], paired: false };
    }
  }

  writeState() {
    const tempFile = `${this.stateFile}.tmp`;
    try {
      fs.mkdirSync(this.storageDir, { recursive: true });
      const data = JSON.stringify({ ...this.saved, status: this.status, savedAt: new Date().toISOString() }, null, 2);
      // Keep the last valid snapshot if Homebridge is interrupted during a state update.
      fs.writeFileSync(tempFile, data, { mode: 0o600 });
      fs.renameSync(tempFile, this.stateFile);
    } catch (err) {
      try { fs.rmSync(tempFile, { force: true }); } catch {}
      this.log.debug(`fast lane: could not save state: ${err.message}`);
    }
  }

  setStatus(patch) {
    Object.assign(this.status, patch);
    // Keep the persisted pairing flag in sync with the Matter fabric. The hub
    // can be temporarily offline while its commissioning record still exists.
    if (this.node && ['running', 'unpaired'].includes(patch.state)) {
      this.status.paired = this.node.peers.commissioned.length > 0;
    }
    this.writeState();
  }

  async start() {
    if (this.stopping) return;
    this.setStatus({ state: 'starting', error: null });
    const M = this.M = await this.loader();
    // Homebridge may shut down while the optional Matter package is loading.
    if (this.stopping) return;
    this.status.matter = M.version;
    if (this.quietMatterLog) {
      try {
        M.Logger.defaultLogLevel = M.LogLevel.WARN;
      } catch {}
    }
    const env = new M.Environment('tapo-hub-fastlane', M.Environment.default);
    env.vars.set('storage.path', this.storageDir);

    const lane = this;
    const Req = M.DimmableLightRequirements;
    class RxOnOff extends Req.OnOffServer {
      // the S200 sends Toggle for a press (toggle() calls on()/off() itself, so only hook this)
      toggle() {
        lane.command(this.endpoint, 'toggle');
        return super.toggle();
      }
    }
    // Only the command counts: there is no light here, so no level to change (matter.js would answer the hub
    // with an error, "CurrentLevel is null").
    class RxLevel extends Req.LevelControlServer {
      step(r) {
        lane.command(this.endpoint, 'step', r);
      }
      stepWithOnOff(r) {
        lane.command(this.endpoint, 'step', r);
      }
      move(r) {
        lane.command(this.endpoint, 'move', r);
      }
      moveWithOnOff(r) {
        lane.command(this.endpoint, 'move', r);
      }
    }
    this.RxDevice = M.DimmableLightDevice.with(RxOnOff, RxLevel);

    this.node = await M.ServerNode.create({
      environment: env,
      id: 'fastlane',
      network: { port: this.port },
      commissioning: { enabled: false },
      controller: { adminFabricLabel: 'Homebridge Tapo Hub' },
      productDescription: { name: 'Tapo Hub fast lane', deviceType: M.DimmableLightDevice.deviceType },
      basicInformation: {
        vendorName: 'homebridge-tapo-hub', vendorId: 0xfff1, productName: 'Tapo Hub fast lane', productId: 0x8001,
        nodeLabel: 'Tapo Hub fast lane', serialNumber: 'tapo-hub-fastlane',
        hardwareVersion: 1, softwareVersion: 1,
      },
    });
    if (this.stopping) { await this.closeNode(); return; }
    // Reinstall known endpoint IDs before the node starts so matter.js can reclaim their persisted numbers.
    await this.restoreReceivers();
    if (this.stopping) { await this.closeNode(); return; }
    if (this.stopping) { await this.closeNode(); return; }
    await this.node.start();
    if (this.stopping) { await this.closeNode(); return; }

    if (this.pairingCode && !this.saved.usedCodes.includes(this.pairingCode)) {
      await this.commission(this.pairingCode);
    }
    if (this.stopping) { await this.closeNode(); return; }
    this.watchRequests();
    const hubs = this.node.peers.commissioned;
    if (!hubs.length) {
      this.setStatus({ state: 'unpaired' });
      this.log.info('Matter fast lane: not paired with a hub yet. Put the hub in pairing mode and press "Pair now" in the plugin settings.');
      return;
    }
    for (const hub of hubs) {
      if (this.stopping) { await this.closeNode(); return; }
      this.watchHub(hub);
      await this.setupHub(hub);
    }
    if (!this.stopping) this.setStatus({ state: 'running' });
  }

  /** "Pair now" on the settings page drops a request file; pair while running, no restart. */
  watchRequests() {
    this.requestTimer = setInterval(() => this.checkRequest().catch((err) => this.log.debug(`fast lane request: ${err.message}`)), 2000);
    if (this.requestTimer.unref) {this.requestTimer.unref();}
  }

  async checkRequest() {
    if (this.stopping || this.pairing || !fs.existsSync(this.requestFile)) {return;}
    let req;
    try {
      req = JSON.parse(fs.readFileSync(this.requestFile, 'utf8'));
    } finally {
      fs.rmSync(this.requestFile, { force: true });
    }
    const code = String(req.code || '').replace(/[^0-9]/g, '');
    if (!code) {return;}
    this.pairing = true;
    this.setStatus({ state: 'pairing', error: null });
    try {
      const before = new Set(this.node.peers.commissioned.map((h) => String(h.state.commissioning.peerAddress.nodeId)));
      await this.commission(code);
      if (this.stopping) return;
      for (const hub of this.node.peers.commissioned) {
        if (this.stopping) return;
        if (!before.has(String(hub.state.commissioning.peerAddress.nodeId))) {
          this.watchHub(hub);
          await this.setupHub(hub);
        }
      }
      if (!this.stopping) this.setStatus({ state: this.node.peers.commissioned.length ? 'running' : 'unpaired' });
    } catch (err) {
      if (!this.stopping) this.setStatus({ state: this.node.peers.commissioned.length ? 'running' : 'unpaired', error: err.message });
    } finally {
      this.pairing = false;
    }
  }

  async commission(code) {
    if (this.stopping) return;
    this.log.info('Matter fast lane: pairing with the hub…');
    try {
      await this.node.peers.commission({ pairingCode: code });
      if (this.stopping) return;
      this.saved.usedCodes.push(code);
      this.writeState();
      this.log.info('Matter fast lane: paired with the hub.');
      this.setStatus({ error: null, pairedAt: new Date().toISOString() });
    } catch (err) {
      if (this.stopping) return;
      this.saved.usedCodes.push(code); // never retry a code: they expire, a new one is needed
      this.setStatus({ error: `pairing failed: ${err.message}` });
      this.log.warn(`Matter fast lane: pairing failed (${err.message}). Pairing codes only work for a few minutes: put the hub in pairing mode again and press "Pair now" with the new code.`);
    }
  }

  /** Restore every previously assigned receiver endpoint before the Matter node goes online. */
  async restoreReceivers() {
    for (const serial of this.saved.receivers) {
      if (this.stopping) return;
      await this.receiver(serial);
    }
  }

  /** Receiver endpoint for one button (created once, kept by id). */
  async receiver(serial) {
    const existing = this.receivers.get(serial);
    if (existing) return existing;
    const pending = this.receiverSetup.get(serial);
    if (pending) return pending;
    const task = (async () => {
      const ep = await this.node.add(this.RxDevice, { id: `rx-${serial.toLowerCase()}` });
      ep.rxSerial = serial;
      this.receivers.set(serial, ep);
      if (!this.saved.receivers.includes(serial)) {
        this.saved.receivers.push(serial);
        this.writeState();
      }
      return ep;
    })().finally(() => {
      if (this.receiverSetup.get(serial) === task) this.receiverSetup.delete(serial);
    });
    this.receiverSetup.set(serial, task);
    return task;
  }

  /**
   * Reconcile a commissioned hub after startup or reconnection. matter.js peers
   * emit connectionStateChanged on reconnect; setup is coalesced per node so a
   * burst of lifecycle notifications cannot race ACL/binding writes.
   */
  async setupHub(hub) {
    if (this.stopping || this.decommissionedHubs.has(hub)) return;
    const nodeId = String(safe(() => hub.state.commissioning.peerAddress.nodeId) || '');
    if (!nodeId) return this.setupHubInternal(hub);
    const pending = this.hubSetup.get(hub);
    if (pending) return pending;
    const task = this.setupHubInternal(hub).then(() => {
      // A reconnect can recover a hub after startup setup failed. Clear the
      // visible error only after reconciliation (ACL + bindings) completed.
      if (!this.stopping && !this.decommissionedHubs.has(hub)) {
        this.setStatus({ state: 'running', error: null });
      }
    }).finally(() => {
      if (this.hubSetup.get(hub) === task) this.hubSetup.delete(hub);
    });
    this.hubSetup.set(hub, task);
    return task;
  }

  /** Attach one reconnect listener for the lifetime of this Matter node. */
  watchHub(hub) {
    if (this.stopping || this.watchedHubs.has(hub)) return;
    const changed = safe(() => hub.lifecycle.connectionStateChanged);
    if (!changed || typeof changed.on !== 'function') return;
    const nodeId = String(safe(() => hub.state.commissioning.peerAddress.nodeId) || '');
    const fabricIndex = safe(() => hub.state.commissioning.peerAddress.fabricIndex);
    const listener = () => {
      if (this.stopping || this.decommissionedHubs.has(hub) || !hub.lifecycle.isConnected || !hub.lifecycle.isSeeded) return;
      this.setupHub(hub).catch((err) => {
        if (!this.stopping) this.log.warn(`Matter fast lane: hub reconnect setup failed (${err.message}).`);
      });
    };
    changed.on(listener);

    // A hub removed from this fabric must no longer appear paired or keep stale button routes.
    const decommissioned = safe(() => hub.lifecycle.decommissioned);
    const onDecommissioned = () => {
      this.decommissionedHubs.add(hub);
      for (const [serial, binding] of this.bound) {
        if (binding.peer === hub || (!binding.peer && binding.hub === nodeId)) this.bound.delete(serial);
      }
      this.status.hubs = this.status.hubs.filter((entry) => entry.nodeId !== nodeId);
      changed.off?.(listener);
      decommissioned?.off?.(onDecommissioned);
      this.watchedHubs.delete(hub);
      const remaining = (safe(() => this.node.peers.commissioned) || []).filter((peer) => peer !== hub);
      this.setStatus({ state: remaining.length ? 'running' : 'unpaired' });
      this.status.paired = remaining.length > 0;
      this.writeState();
      if (Number.isInteger(fabricIndex)) {
        this.removeHubAcl(fabricIndex, nodeId).catch((err) => {
          if (!this.stopping) this.log.warn(`Matter fast lane: could not clean the removed hub ACL (${err.message}).`);
        });
      }
      this.log.info(`Matter fast lane: hub ${nodeId || 'unknown'} was removed from this fabric.`);
    };
    if (decommissioned && typeof decommissioned.on === 'function') {
      decommissioned.on(onDecommissioned);
    }
    this.watchedHubs.set(hub, { changed, listener, decommissioned, onDecommissioned });
  }

  /** Remove only the decommissioned peer's explicit CASE subject from our ACL. */
  removeHubAcl(fabricIndex, nodeId) {
    const run = async () => {
      if (this.stopping) return;
      const acl = this.node.state.accessControl.acl;
      let changed = false;
      const next = [];
      for (const entry of acl) {
        const matches = entry.fabricIndex === fabricIndex
          && entry.authMode === CASE
          && Array.isArray(entry.subjects)
          && entry.subjects.some((subject) => String(subject) === String(nodeId));
        if (!matches) {
          next.push(entry);
          continue;
        }
        const subjects = entry.subjects.filter((subject) => String(subject) !== String(nodeId));
        changed = true;
        if (subjects.length) next.push({ ...entry, subjects });
      }
      if (changed) await this.node.setStateOf(this.M.AccessControlServer, { acl: next });
    };
    const task = this.aclWrite.then(run, run);
    this.aclWrite = task.catch(() => {});
    return task;
  }

  /** Serialize writes to the shared ACL so concurrent hub reconnects cannot overwrite each other. */
  ensureHubAcl(fabricIndex, nodeId) {
    const run = async () => {
      if (this.stopping) return;
      const acl = this.node.state.accessControl.acl;
      const has = acl.some((entry) => entry.fabricIndex === fabricIndex
        && entry.privilege >= OPERATE
        && (entry.subjects || []).some((subject) => String(subject) === String(nodeId)));
      if (!has) {
        await this.node.setStateOf(this.M.AccessControlServer, {
          acl: [...acl, { privilege: OPERATE, authMode: CASE, subjects: [nodeId], targets: null, fabricIndex }],
        });
      }
    };
    const task = this.aclWrite.then(run, run);
    this.aclWrite = task.catch(() => {});
    return task;
  }

  async setupHubInternal(hub) {
    if (this.stopping || this.decommissionedHubs.has(hub)) return;
    const M = this.M;
    if (!hub.lifecycle.isOnline) {await hub.start();}
    if (this.stopping || this.decommissionedHubs.has(hub)) return;
    if (!hub.lifecycle.isSeeded) {
      await withTimeout(new Promise((r) => hub.lifecycle.seeded.once(r)), 60_000, 'hub did not answer over Matter');
    }
    if (this.stopping || this.decommissionedHubs.has(hub)) return;
    const addr = hub.state.commissioning.peerAddress;
    const fabricIndex = addr.fabricIndex;
    const own = this.node.state.operationalCredentials.fabrics.find((f) => f.fabricIndex === fabricIndex);
    if (!own) {throw new Error('own fabric missing');}
    // Binding entries read from the hub carry the fabric index assigned by the hub,
    // which can differ from our controller-side index in peerAddress.
    const peerFabricIndex = hub.fabricIndexOnPeer;
    if (!Number.isInteger(peerFabricIndex) || peerFabricIndex <= 0) {
      throw new Error('hub fabric index for this controller is unavailable');
    }

    // allow the hub to operate our receivers; serialize because the ACL is shared by all peers
    await this.ensureHubAcl(fabricIndex, addr.nodeId);
    if (this.stopping || this.decommissionedHubs.has(hub)) return;

    const info = { nodeId: String(addr.nodeId), name: safe(() => hub.state.basicInformation.productName) || 'hub', buttons: [] };
    const activeSerials = new Set();
    for (const number of safe(() => hub.state.descriptor.partsList) || []) {
      if (this.stopping) return;
      const ep = hub.endpoints.require(number);
      const clientList = safe(() => ep.state.descriptor.clientList) || [];
      const serial = normSerial(safe(() => ep.state.bridgedDeviceBasicInformation.serialNumber));
      if (!clientList.includes(LEVEL_CONTROL) || !serial) {continue;}
      const name = safe(() => ep.state.bridgedDeviceBasicInformation.nodeLabel) || serial;
      const rx = await this.receiver(serial);
      if (this.stopping || this.decommissionedHubs.has(hub)) return;
      const want = [6, LEVEL_CONTROL].map((cluster) => ({ node: own.nodeId, endpoint: rx.number, cluster, fabricIndex: peerFabricIndex }));
      const current = safe(() => ep.state.binding.binding) || [];
      const ownedEndpoints = new Set([...this.receivers.values()].map((receiver) => String(receiver.number)));
      const merged = mergeReceiverBindings(current, want, own.nodeId, peerFabricIndex, ownedEndpoints);
      const changed = merged.length !== current.length
        || merged.some((entry, index) => bindingKey(entry) !== bindingKey(current[index]));
      if (changed) {
        // Replace only stale destinations belonging to our own receiver endpoints.
        // Keep Apple's and every other controller's bindings untouched.
        await ep.setStateOf(M.BindingClient, {
          binding: merged.map((entry) => ({
            ...entry,
            node: entry.node,
            endpoint: M.types.EndpointNumber(entry.endpoint),
            cluster: M.types.ClusterId(entry.cluster),
            // The server assigns this fabric's index to our new entries. Preserve
            // explicit indexes on other fabrics' entries when writing the merged list.
            fabricIndex: String(entry.fabricIndex) === String(peerFabricIndex)
              ? M.types.FabricIndex.OMIT_FABRIC
              : entry.fabricIndex,
          })),
        });
        if (this.stopping || this.decommissionedHubs.has(hub)) return;
        this.log.info(`Matter fast lane: ${name} now sends its turns directly.`);
      }
      this.bound.set(serial, { hub: info.nodeId, peer: hub, endpoint: number, name });
      activeSerials.add(serial);
      info.buttons.push({ serial, name, endpoint: number });
    }
    if (this.stopping || this.decommissionedHubs.has(hub)) return;
    pruneHubBindings(this.bound, info.nodeId, activeSerials, hub);
    this.status.hubs = this.status.hubs.filter((h) => h.nodeId !== info.nodeId).concat(info);
    this.writeState();
    this.log.info(`Matter fast lane: ${info.buttons.length ? info.buttons.map((b) => b.name).join(', ') : 'no dial buttons found'} on ${info.name}.`);
    this.emit('bound', info);
  }

  /** A command arrived at a receiver endpoint. */
  command(endpoint, cmd, req) {
    const serial = endpoint.rxSerial || normSerial(String(endpoint.id).replace(/^rx-/, ''));
    const at = Date.now();
    if (cmd === 'step') {
      const degrees = stepDegrees(req);
      if (degrees) {this.emit('event', { serial, type: 'rotate', degrees, at });}
    } else {
      this.emit('event', { serial, type: cmd, at, req });
    }
  }

  isBound(serial) {
    return this.status.state === 'running' && this.bound.has(normSerial(serial));
  }

  async closeNode() {
    if (!this.node) return;
    if (!this.closePromise) {
      this.closePromise = Promise.resolve().then(() => this.node.close()).catch((err) => {
        this.log.debug(`fast lane: close: ${err.message}`);
      });
    }
    await this.closePromise;
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.requestTimer);
    this.requestTimer = null;
    this.bound.clear();
    for (const { changed, listener, decommissioned, onDecommissioned } of this.watchedHubs.values()) {
      if (typeof changed.off === 'function') changed.off(listener);
      if (typeof decommissioned?.off === 'function') decommissioned.off(onDecommissioned);
    }
    this.watchedHubs.clear();
    if (this.status.state !== 'error') {
      this.status.state = 'stopped';
      this.writeState();
    }
    // Let endpoint additions already submitted to matter.js settle before closing the node.
    // Otherwise a reconnect/setup racing shutdown can add an endpoint to a closing node.
    await Promise.allSettled([...this.receiverSetup.values()]);
    await this.closeNode();
  }
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => {t = setTimeout(() => rej(new Error(msg)), ms);})]).finally(() => clearTimeout(t));
}

module.exports = { FastLane, stepDegrees, normSerial, missingBindings, mergeReceiverBindings, pruneHubBindings };
