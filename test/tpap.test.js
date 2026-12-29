'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { prover, passwordScalars } = require('../lib/transport/spake2p');
const { credential } = require('../lib/transport/tpap');
const { sha256Crypt } = require('../lib/transport/sha-crypt');
const { SessionTransport, refused } = require('../lib/transport/session');
const { TapoError, parseAnswer } = require('../lib/transport/klap');
const { TpapTransport } = require('../lib/transport/tpap');
const { AesTransport } = require('../lib/transport/aes');
const { TapoEnergyPlatform } = require('../platform');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RFC = {
  w0: 'bb8e1bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3',
  w1: '7e945f34d78785b8a3ef44d0df5a1a97d6b3b460409a345ca7830387a74b1dba',
  x: 'd1232c8e8693d02368976c174e2088851b8365d0d79a9eee709c6a05a2fad539',
  shareP: '04ef3bd051bf78a2234ec0df197f7828060fe9856503579bb1733009042c15c0c1de127727f418b5966afadfdd95a6e4591d171056b333dab97a79c7193e341727',
  shareV: '04c0f65da0d11927bdf5d560c69e1d7d939a05b0e88291887d679fcadea75810fb5cc1ca7494db39e82ff2f50665255d76173e09986ab46742c798a9a68437b048',
  confirmP: '926cc713504b9b4d76c9162ded04b5493e89109f6d89462cd33adc46fda27527',
  confirmV: '9747bcc4f8fe9f63defee53ac9b07876d907d55047e6ff2def2e7529089d3e68',
  shared: '0c5f8ccd1413423a54f6c1fb26ff01534a87f893779c6e68666d772bfd91f3e7',
};
const hex = value => Buffer.from(value, 'hex');
const account = { email: 'me@example.com', password: 'pw-me' };
const md5 = value => crypto.createHash('md5').update(value).digest('hex').toUpperCase();

test('SPAKE2+ matches RFC 9383 P-256 test vectors', async () => {
  const p = prover({
    w0: BigInt('0x' + RFC.w0), w1: BigInt('0x' + RFC.w1), x: BigInt('0x' + RFC.x),
    deviceShare: hex(RFC.shareV),
    context: Buffer.from('SPAKE2+-P256-SHA256-HKDF-SHA256-HMAC-SHA256 Test Vectors'),
    idProver: Buffer.from('client'), idVerifier: Buffer.from('server'),
  });
  assert.equal(p.share.toString('hex'), RFC.shareP);
  assert.equal(p.confirm.toString('hex'), RFC.confirmP);
  assert.equal(p.expected.toString('hex'), RFC.confirmV);
  assert.equal(p.key.toString('hex'), RFC.shared);
  const scalars = await passwordScalars('x', Buffer.alloc(16), 1);
  assert.throws(() => prover({ ...scalars, deviceShare: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]), context: Buffer.alloc(0) }));
});

test('TPAP derives only the password form explicitly requested by the device', () => {
  const shadow = id => ({ type: 'password_shadow', params: { passwd_id: id } });
  assert.equal(credential(account, undefined, ''), 'me@example.com/pw-me');
  assert.equal(credential(account, shadow(2), ''), '7b338411324a6bc52b6790861a4b32c97fc79f6e');
  assert.equal(credential(account, shadow(3), '34-EA-34-5A-C0-DE'), credential(account, shadow(3), '34:ea:34:5a:c0:de'));
  assert.equal(credential(account, shadow(4), ''), 'pw-me');
  const crypt = (password, prefix) => credential({ password }, { type: 'password_shadow', params: { passwd_id: 5, passwd_prefix: prefix } }, '');
  assert.equal(crypt('Hello world!', '$5$saltstring'), '$5$saltstring$5B8vYYiY.CVt1RlTTf8KbXBH3hsxY/GNooZaBBGWEc5');
  assert.equal(crypt('Hello world!', '$5$rounds=10000$saltstringsaltstring'), '$5$rounds=10000$saltstringsaltst$3xv.VbSHBb41AL9AvLeujZkZRBAwqFMz2.opqey6IcA');
  assert.equal(sha256Crypt('hunter2', '$5$SanLv2iJ5eS/8F85$'), '$5$SanLv2iJ5eS/8F85$bpyBLtYAtKvh8tnNopK6r.tH3KYe39JLToe4minczu6');
  assert.throws(() => crypt('x', '$5$rounds=999999999$abc'), /too many rounds/);
  assert.throws(() => credential(account, shadow(9), ''), error => error.code === 'UNSUPPORTED');
});

test('TPAP refuses to guess between accounts and remembers a refused local login', async () => {
  refused.clear();
  class FakeTransport extends SessionTransport {
    constructor(options) { super(options); this.attempts = 0; }
    async open(login) {
      this.attempts++;
      if (login.password === 'wrong') throw new TapoError('it refuses its password', 'WRONG_LOGIN');
      return { until: Date.now() + 60_000 };
    }
    async talk() { return { error_code: 0, result: {} }; }
  }
  const owner = md5(account.email);
  const options = { host: '192.0.2.10', mac: '34:EA:34:5A:C0:DE', owner, accounts: [{ ...account, password: 'wrong' }] };
  const first = new FakeTransport(options);
  await assert.rejects(first.authenticate(), error => error.code === 'WRONG_LOGIN');
  const second = new FakeTransport(options);
  await assert.rejects(second.authenticate(), error => error.code === 'WRONG_LOGIN');
  assert.equal(first.attempts + second.attempts, 1, 'a refusal is cached for this device/account for an hour');

  const multiple = new FakeTransport({ ...options, owner: null, accounts: [account, { email: 'other@example.com', password: 'pw' }] });
  await assert.rejects(multiple.authenticate(), error => error.code === 'NO_ACCOUNT');
  assert.equal(multiple.attempts, 0, 'multiple accounts without an owner must never be guessed');

  const fixed = new FakeTransport({ ...options, accounts: [account] });
  assert.equal((await fixed.authenticate()).authenticated, true);
  assert.equal(fixed.account, 0);
});

test('TPAP JSON parser tolerates non-standard numeric meter values without losing the answer', () => {
  assert.deepEqual(parseAnswer('{"error_code":0,"result":{"energy_mwh":/.0*/,"device_on":true}}'), {
    error_code: 0, result: { energy_mwh: null, device_on: true },
  });
});

test('platform constructs TPAP with the discovered local port, TLS and owner binding', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-tpap-factory-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const handlers = {};
  const api = {
    user: { storagePath: () => directory },
    on: (event, fn) => { handlers[event] = fn; },
  };
  const platform = new TapoEnergyPlatform({ error(){}, warn(){}, info(){}, debug(){} }, {
    email: account.email, password: account.password,
  }, api);
  t.after(() => platform.stop());
  const transport = platform.createTransport({
    protocol: 'tpap', ip: '192.0.2.44', port: 443, https: true,
    mac: '34:EA:34:5A:C0:DE', owner: md5(account.email), pake: [2, 5], userHash: 1,
  });
  assert.ok(transport instanceof TpapTransport);
  assert.equal(transport.host, '192.0.2.44');
  assert.equal(transport.port, 443);
  assert.equal(transport.tls, true);
  assert.equal(transport.owner, md5(account.email));
  assert.deepEqual(transport.accounts, [{ email: account.email, password: account.password }]);
  const aes = platform.createTransport({
    protocol: 'aes', ip: '192.0.2.45', port: 80, mac: '34:EA:34:5A:C0:DE',
    owner: md5(account.email), loginVersion: 2,
  });
  assert.ok(aes instanceof AesTransport);
  assert.equal(aes.loginVersion, 2);
});

test('TPAP refuses out-of-range sequence numbers before CCM nonce truncation', async () => {
  for (const seq of [-1, 0x1_0000_0000, Number.MAX_SAFE_INTEGER + 1]) {
    const transport = new TpapTransport({ host: '127.0.0.1', port: 1, accounts: [] });
    transport.session = {
      until: Date.now() + 60_000,
      seq,
      key: Buffer.alloc(16),
      nonce: Buffer.alloc(12),
      stok: 'test-token',
    };
    await assert.rejects(
      transport.talk({ method: 'get_device_info' }, 100),
      error => error.code === 'EXPIRED',
    );
  }
});

test('TPAP uses the last uint32 sequence once, then reauthenticates instead of wrapping', async t => {
  const key = Buffer.alloc(16, 0x31);
  const nonceBase = Buffer.alloc(12, 0x52);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const seq = body.subarray(0, 4);
      const nonce = Buffer.concat([nonceBase.subarray(0, 8), seq]);
      const cipher = crypto.createCipheriv('aes-128-ccm', key, nonce, { authTagLength: 16 });
      const payload = JSON.stringify({ error_code: 0, result: { ok: true } });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.concat([seq, cipher.update(payload), cipher.final(), cipher.getAuthTag()]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  const transport = new TpapTransport({ host: '127.0.0.1', port: server.address().port, accounts: [] });
  transport.session = {
    stok: 'test-token', seq: 0xffffffff, until: Date.now() + 60_000,
    key, nonce: nonceBase,
  };
  assert.deepEqual(await transport.talk({ method: 'get_device_info' }), { error_code: 0, result: { ok: true } });
  assert.equal(transport.session.seq, 0x1_0000_0000);
  await assert.rejects(
    transport.talk({ method: 'get_device_info' }),
    error => error.code === 'EXPIRED',
  );
});

test('TPAP rejects invalid initial sequence values during the SPAKE handshake', async () => {
  for (const startSeq of [-1, 0x1_0000_0000, Number.MAX_SAFE_INTEGER + 1, 1.5]) {
    const transport = new TpapTransport({ host: '127.0.0.1', accounts: [] });
    let userRandom;
    const devRandom = Buffer.alloc(32, 0x27);
    const devSalt = Buffer.alloc(16, 0x41);
    transport.step = async params => {
      if (params.sub_method === 'pake_register') {
        userRandom = Buffer.from(params.user_random, 'base64');
        return {
          cipher_suites: [1], encryption: ['aes_128_ccm'], iterations: 1,
          extra_crypt: {}, dev_salt: devSalt.toString('base64'),
          dev_share: Buffer.from(RFC.shareV, 'hex').toString('base64'),
          dev_random: devRandom.toString('base64'),
        };
      }
      const scalars = await passwordScalars('pw', devSalt, 1);
      const context = crypto.createHash('sha256')
        .update(Buffer.concat([Buffer.from('PAKE V1'), userRandom, devRandom])).digest();
      const p = prover({ ...scalars, deviceShare: Buffer.from(RFC.shareV, 'hex'), context });
      return { dev_confirm: p.expected.toString('base64'), stok: 'token', start_seq: startSeq };
    };
    await assert.rejects(
      transport.prove({ user_hash_type: 1 }, () => 'pw'),
      error => error.code === 'HANDSHAKE',
    );
  }
});

test('TPAP rejects malformed PBKDF2 iteration counts before password derivation', async () => {
  for (const iterations of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 1_000_001, NaN]) {
    const transport = new TpapTransport({ host: '127.0.0.1', accounts: [] });
    transport.step = async params => {
      if (params.sub_method === 'pake_register') {
        return {
          cipher_suites: [1], encryption: ['aes_128_ccm'], iterations,
          extra_crypt: {}, dev_salt: Buffer.alloc(16, 0x41).toString('base64'),
          dev_share: Buffer.from(RFC.shareV, 'hex').toString('base64'),
          dev_random: Buffer.alloc(32, 0x27).toString('base64'),
        };
      }
      throw new Error('pake_share must not be sent for invalid iteration counts');
    };
    await assert.rejects(
      transport.prove({ user_hash_type: 1 }, () => 'pw'),
      error => error.code === 'HANDSHAKE',
    );
  }
});

test('TPAP serializes concurrent requests so a session sequence cannot be used in parallel', async () => {
  const transport = new TpapTransport({ host: '127.0.0.1', accounts: [] });
  transport.session = {};
  const started = [];
  const releases = [];
  let active = 0;
  let maximumActive = 0;
  transport.talk = async request => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(request.id);
    await new Promise(resolve => releases.push(resolve));
    active--;
    return request.id;
  };

  const first = transport.send({ id: 1 });
  const second = transport.send({ id: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1], 'the second request must wait behind the first');
  releases.shift()();
  assert.equal(await first, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  releases.shift()();
  assert.equal(await second, 2);
  assert.equal(maximumActive, 1, 'only one encrypted request may be in flight per session');
});
