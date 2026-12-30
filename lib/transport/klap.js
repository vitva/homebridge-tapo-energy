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

// TP-Link devices compare the e-mail exactly as it was typed at account creation.
// Try common phone-generated capitalisation variants without sending failed logins.
function emailForms(email) {
  const typed = String(email || '').trim(), low = typed.toLowerCase();
  const cap = value => value.charAt(0).toUpperCase() + value.slice(1);
  const [user, domain = ''] = low.split('@');
  return [...new Set([
    typed, low, cap(low), `${cap(user)}@${cap(domain)}`,
    `${cap(user)}@${domain.split('.').map(cap).join('.')}`,
  ])];
}

// Candidate credentials are checked against the KLAP server hash locally.
// No candidate password is sent to the device during this matching process.
function* loginCandidates(accounts, mac) {
  for (const [index, account] of (accounts || []).entries()) {
    if (account) yield { index, email: String(account.email), password: String(account.password) };
  }
  for (const [index, account] of (accounts || []).entries()) {
    if (!account) continue;
    for (const email of emailForms(account.email)) {
      yield { index, email, password: String(account.password) };
      yield { index, email, password: 'kasaSetup' };
      if (mac) {
        const emailHash = md5(Buffer.from(email)).toString('hex');
        yield { index, email, password: md5(Buffer.from(`${emailHash}_${String(mac)}`)).toString('hex') };
      }
    }
  }
  yield { index: -1, email: 'test@tp-link.net', password: 'test' };
  yield { index: -1, email: 'kasa@tp-link.net', password: 'kasaSetup' };
  yield { index: -1, email: '', password: '' };
}
const LOGIN_CHANGED = 'it wants another login than before, which happens when Third-Party Compatibility is switched in the Tapo app';

function parseAnswer(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const fixed = text.replace(/("\w+"\s*:)(?!\s*(?:["{[]|(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\s*[,}\]]))[^,}\]]*/g, '$1null');
    if (fixed === text) throw error;
    return JSON.parse(fixed);
  }
}

class TapoError extends Error {
  constructor(message, code, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}
const SESSION_ERRORS = new Set([9999, -1101, -1501, 1002, -40401]);
const badHttp = error => String(error.code || '').startsWith('HPE_');
const REFUSED = "it refuses the local login. Switch Third-Party Compatibility off in the Tapo app (Me → Third-Party Services): newer firmware then offers the newer login. If that doesn't help, switch it on again and look for a firmware update";
const BUSY_MS = 500;
class KlapTransport {
  constructor({ host, port = 80, accounts, timeoutMs = 5000, mac = '', tls = false }) {
    this.host = host; this.port = port; this.accounts = accounts || []; this.mac = mac; this.tls = Boolean(tls); this.login = null;
    this.timeoutMs = timeoutMs; this.session = null; this.account = null; this.queue = []; this.queueRunning = false; this.queueSequence = 0;
  }
  setHost(host, port = this.port) { if (host && (host !== this.host || port !== this.port)) { this.host = host; this.port = port; this.session = null; } }
  url(path) { return `${this.tls ? 'https' : 'http'}://${this.host}:${this.port}/app/${path}`; }
  async handshake() {
    const localSeed = crypto.randomBytes(16);
    let h1;
    try {
      h1 = await httpPost(this.url('handshake1'), localSeed, { timeoutMs: this.timeoutMs });
    } catch (error) {
      throw badHttp(error) ? new TapoError(REFUSED, 'REFUSED') : error;
    }
    if (h1.status === 403) throw new TapoError(LOGIN_CHANGED, 'LOGIN_CHANGED');
    if (h1.status !== 200) throw new TapoError(`handshake1 failed (HTTP ${h1.status})`, 'HANDSHAKE');
    if (h1.body.length !== 48) throw new TapoError(REFUSED, 'REFUSED');
    const cookie = (h1.setCookie || '').split(';')[0];
    const remoteSeed = h1.body.subarray(0, 16), serverHash = h1.body.subarray(16, 48);
    const findMatch = candidates => {
      for (const candidate of candidates) {
        for (const version of [2, 1]) {
          const auth = authHash(version, candidate.email, candidate.password);
          if (expectedServerHash(version, localSeed, remoteSeed, auth).equals(serverHash)) {
            return { ...candidate, version, auth };
          }
        }
      }
      return null;
    };
    const preferred = this.login ? findMatch([this.login]) : null;
    const match = preferred || findMatch(loginCandidates(this.accounts, this.mac));
    if (!match) throw new TapoError('none of the TP-Link accounts matches this device (add the account that owns it)', 'NO_ACCOUNT');
    const { version, auth } = match;
    const payload = version === 2 ? sha256(remoteSeed, localSeed, auth) : sha256(remoteSeed, auth);
    const h2 = await httpPost(this.url('handshake2'), payload, { cookie, timeoutMs: this.timeoutMs });
    if (h2.status !== 200) throw new TapoError(`handshake2 failed (HTTP ${h2.status})`, 'HANDSHAKE');
    const lh = Buffer.concat([localSeed, remoteSeed, auth]), ivFull = sha256(Buffer.from('iv'), lh);
    this.account = match.index;
    this.login = { index: match.index, email: match.email, password: match.password };
    this.session = {
      cookie, version, key: sha256(Buffer.from('lsk'), lh).subarray(0, 16),
      iv: ivFull.subarray(0, 12), seq: ivFull.readInt32BE(28),
      sig: sha256(Buffer.from('ldk'), lh).subarray(0, 28), at: Date.now(),
    };
  }
  async authenticate() {
    if (!this.session || Date.now() - this.session.at > 20 * 3600e3 || this.session.seq >= 0x7fffffff) await this.handshake();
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
      this.queue.push({ request, options, priority, sequence: this.queueSequence++, resolve, reject });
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
        try { job.resolve(await this._send(job.request, job.options)); }
        catch (error) { job.reject(error); }
      }
    } finally {
      this.queueRunning = false;
      // A send may have been enqueued between the final empty check and unlock.
      if (this.queue.length) void this.drainQueue();
    }
  }
  async _send(request, { timeoutMs = this.timeoutMs } = {}, retried = false) {
    if (!this.session || Date.now() - this.session.at > 20 * 3600e3 || this.session.seq >= 0x7fffffff) await this.handshake();
    const s = this.session; s.seq = (s.seq + 1) | 0;
    const seqBuf = Buffer.alloc(4); seqBuf.writeInt32BE(s.seq);
    const iv = Buffer.concat([s.iv, seqBuf]);
    const cipher = crypto.createCipheriv('aes-128-cbc', s.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(request)), cipher.final()]);
    const body = Buffer.concat([sha256(s.sig, seqBuf, encrypted), encrypted]);
    let response;
    try {
      response = await httpPost(this.url(`request?seq=${s.seq}`), body, { cookie: s.cookie, timeoutMs });
    } catch (error) {
      this.session = null;
      if (!badHttp(error)) throw error;
      if (!retried) return this.again(request, timeoutMs);
      throw new TapoError('it sent a web page instead of an answer', 'NOT_KLAP');
    }
    if (response.status === 200 && (response.body.length < 48 || response.body.length % 16)) {
      this.session = null;
      if (!retried) return this.again(request, timeoutMs);
      throw new TapoError('it sent a web page instead of an answer', 'NOT_KLAP');
    }
    if (response.status !== 200) {
      this.session = null;
      if (!retried) return this._send(request, { timeoutMs }, true);
      throw new TapoError(`request failed (HTTP ${response.status})`, 'HTTP');
    }
    let json;
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', s.key, iv);
      json = parseAnswer(Buffer.concat([decipher.update(response.body.subarray(32)), decipher.final()]).toString());
    } catch (err) {
      this.session = null;
      if (!retried) return this._send(request, { timeoutMs }, true);
      throw new TapoError(`Could not decrypt Tapo response: ${err.message}`, 'DECRYPT');
    }
    if (json.error_code !== 0 && SESSION_ERRORS.has(json.error_code) && !retried) {
      this.session = null; return this._send(request, { timeoutMs }, true);
    }
    // Return the full KLAP envelope, matching Tapo Hub's transport contract.
    return json;
  }
  async again(request, timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, BUSY_MS));
    return this._send(request, { timeoutMs }, true);
  }
}
module.exports = { LOGIN_CHANGED, KlapTransport, TapoError, authHash, expectedServerHash, emailForms, loginCandidates, parseAnswer };
