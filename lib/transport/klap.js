'use strict';
// Local Tapo KLAP v1/v2 transport, adapted from pirates-killer/homebridge-tapo-hub (Apache-2.0).
const crypto = require('node:crypto');
const { httpPost } = require('./http');
const sha256 = (...b) => crypto.createHash('sha256').update(Buffer.concat(b)).digest();
const sha1 = b => crypto.createHash('sha1').update(b).digest();
const md5 = b => crypto.createHash('md5').update(b).digest();
function authHash(version, email, password) {
  const u = Buffer.from(String(email)), p = Buffer.from(String(password));
  return version === 2 ? sha256(sha1(u), sha1(p)) : md5(Buffer.concat([md5(u), md5(p)]));
}
function expectedServerHash(version, localSeed, remoteSeed, auth) {
  return version === 2 ? sha256(localSeed, remoteSeed, auth) : sha256(localSeed, auth);
}
class TapoError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
const SESSION_ERRORS = new Set([9999, -1101, -1501, 1002, -40401]);
class KlapTransport {
  constructor({ host, port = 80, accounts, timeoutMs = 5000 }) {
    this.host = host; this.port = port; this.accounts = accounts || [];
    this.timeoutMs = timeoutMs; this.session = null; this.account = null; this.queue = []; this.queueRunning = false; this.queueSequence = 0;
  }
  setHost(host) { if (host && host !== this.host) { this.host = host; this.session = null; } }
  url(path) { return `http://${this.host}:${this.port}/app/${path}`; }
  async handshake() {
    const localSeed = crypto.randomBytes(16);
    const h1 = await httpPost(this.url('handshake1'), localSeed, { timeoutMs: this.timeoutMs });
    if (h1.status !== 200 || h1.body.length < 48) throw new TapoError(`handshake1 failed (HTTP ${h1.status})`, 'HANDSHAKE');
    const cookie = (h1.setCookie || '').split(';')[0];
    const remoteSeed = h1.body.subarray(0, 16), serverHash = h1.body.subarray(16, 48);
    const order = this.account !== null ? [this.account, ...this.accounts.keys()].filter((v, i, a) => a.indexOf(v) === i) : [...this.accounts.keys()];
    let match = null;
    for (const i of order) {
      const account = this.accounts[i]; if (!account) continue;
      for (const version of [2, 1]) {
        const auth = authHash(version, account.email, account.password);
        if (expectedServerHash(version, localSeed, remoteSeed, auth).equals(serverHash)) {
          match = { index: i, version, auth }; break;
        }
      }
      if (match) break;
    }
    if (!match) {
      for (const [email, password] of [['test@tp-link.net', 'test'], ['kasa@tp-link.net', 'kasaSetup']]) {
        for (const version of [2, 1]) {
          const auth = authHash(version, email, password);
          if (expectedServerHash(version, localSeed, remoteSeed, auth).equals(serverHash)) match = { index: -1, version, auth };
        }
      }
    }
    if (!match) throw new TapoError('None of the configured Tapo accounts matches this device. Add the account that owns it.', 'NO_ACCOUNT');
    const { version, auth } = match;
    const payload = version === 2 ? sha256(remoteSeed, localSeed, auth) : sha256(remoteSeed, auth);
    const h2 = await httpPost(this.url('handshake2'), payload, { cookie, timeoutMs: this.timeoutMs });
    if (h2.status !== 200) throw new TapoError(`handshake2 failed (HTTP ${h2.status})`, 'HANDSHAKE');
    const lh = Buffer.concat([localSeed, remoteSeed, auth]), ivFull = sha256(Buffer.from('iv'), lh);
    this.account = match.index;
    this.session = {
      cookie, version, key: sha256(Buffer.from('lsk'), lh).subarray(0, 16),
      iv: ivFull.subarray(0, 12), seq: ivFull.readInt32BE(28),
      sig: sha256(Buffer.from('ldk'), lh).subarray(0, 28), at: Date.now(),
    };
  }
  async authenticate() {
    if (!this.session || Date.now() - this.session.at > 20 * 3600e3) await this.handshake();
    return { authenticated: true, protocol: `KLAP v${this.session.version}`, accountIndex: this.account };
  }
  /**
   * Serialize KLAP requests because each device session has one sequence counter.
   * Control writes jump ahead of queued background reads, but never interrupt
   * an in-flight request or reorder writes of the same priority.
   */
  send(request, options = {}) {
    const priority = options.priority === 'control' ? 0 : 1;
    return new Promise((resolve, reject) => {
      this.queue.push({ request, priority, sequence: this.queueSequence++, resolve, reject });
      this.queue.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
      void this.drainQueue();
    });
  }
  async drainQueue() {
    if (this.queueRunning) return;
    this.queueRunning = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try { job.resolve(await this._send(job.request)); }
        catch (error) { job.reject(error); }
      }
    } finally {
      this.queueRunning = false;
      // A send may have been enqueued between the final empty check and unlock.
      if (this.queue.length) void this.drainQueue();
    }
  }
  async _send(request, retried = false) {
    if (!this.session || Date.now() - this.session.at > 20 * 3600e3) await this.handshake();
    const s = this.session; s.seq = (s.seq + 1) | 0;
    const seqBuf = Buffer.alloc(4); seqBuf.writeInt32BE(s.seq);
    const iv = Buffer.concat([s.iv, seqBuf]);
    const cipher = crypto.createCipheriv('aes-128-cbc', s.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(request)), cipher.final()]);
    const body = Buffer.concat([sha256(s.sig, seqBuf, encrypted), encrypted]);
    let response;
    try { response = await httpPost(this.url(`request?seq=${s.seq}`), body, { cookie: s.cookie, timeoutMs: this.timeoutMs }); }
    catch (err) { this.session = null; throw err; }
    if (response.status !== 200) {
      this.session = null;
      if (!retried) return this._send(request, true);
      throw new TapoError(`Tapo request failed (HTTP ${response.status})`, 'HTTP');
    }
    let json;
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', s.key, iv);
      json = JSON.parse(Buffer.concat([decipher.update(response.body.subarray(32)), decipher.final()]).toString());
    } catch (err) {
      this.session = null;
      if (!retried) return this._send(request, true);
      throw new TapoError(`Could not decrypt Tapo response: ${err.message}`, 'DECRYPT');
    }
    if (json.error_code !== 0 && SESSION_ERRORS.has(json.error_code) && !retried) {
      this.session = null; return this._send(request, true);
    }
    // Return the full KLAP envelope, matching Tapo Hub's transport contract.
    return json;
  }
}
module.exports = { KlapTransport, TapoError, authHash, expectedServerHash };
