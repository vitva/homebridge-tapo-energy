'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { AesTransport } = require('../lib/transport/aes');
const { HomeDevice } = require('../lib/home-device');
const { refused } = require('../lib/transport/session');
const { AesLogin } = require('./sim/tpap-login');

const EMAIL = 'me@example.com';
const PASSWORD = 'pw-me';
const MAC = '34-EA-34-5A-C0-DE';
const owner = email => crypto.createHash('md5').update(email).digest('hex').toUpperCase();

async function makeAesDevice(t, version = 1, password = PASSWORD) {
  const login = new AesLogin({ email: EMAIL, password: PASSWORD, version });
  const state = { device_on: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { res.writeHead(400); res.end(); return; }
      const token = new URL(req.url, 'http://localhost').searchParams.get('token');
      const answer = login.answer(body, req.headers.cookie, token, request => {
        if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'AES simulated plug', device_on: state.device_on } };
        if (request.method === 'set_device_info') {
          Object.assign(state, request.params || {});
          return { error_code: 0, result: {} };
        }
        return { error_code: -1 };
      });
      if (answer.cookie) res.setHeader('Set-Cookie', answer.cookie);
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.json));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const transport = new AesTransport({
    host: '127.0.0.1', port: server.address().port, accounts: [{ email: EMAIL, password }],
    mac: MAC, owner: owner(EMAIL), loginVersion: version,
  });
  const device = new HomeDevice({
    id: 'aes-sim', ip: '127.0.0.1', port: transport.port, model: 'P110',
    mac: MAC, owner: owner(EMAIL), protocol: 'aes', loginVersion: version,
  }, transport);
  return { login, state, transport, device };
}

for (const version of [1, 2]) {
  test('AES securePassthrough login version ' + version + ' reads, switches and renews the session', async t => {
    const { login, state, transport, device } = await makeAesDevice(t, version);
    const info = await device.getInfo();
    assert.equal(info.nickname, 'AES simulated plug');
    assert.equal(transport.account, 0);
    await device.setInfo({ device_on: true });
    assert.equal(state.device_on, true);
    login.sessions.clear();
    assert.equal((await device.getInfo()).device_on, true);
    assert.equal(login.logins, 2);
    assert.equal(login.failed, 0);
  });
}

test('AES wrong password is refused once and never retried during the lockout window', async t => {
  refused.clear();
  const { login, transport } = await makeAesDevice(t, 1, 'wrong-password');
  await assert.rejects(transport.send({ method: 'get_device_info' }), error => error.code === 'WRONG_LOGIN');
  const second = new AesTransport({
    host: transport.host, port: transport.port, accounts: [{ email: EMAIL, password: 'wrong-password' }],
    mac: MAC, owner: owner(EMAIL), loginVersion: 1,
  });
  await assert.rejects(second.send({ method: 'get_device_info' }), error => error.code === 'WRONG_LOGIN');
  assert.equal(login.failed, 1);
});
