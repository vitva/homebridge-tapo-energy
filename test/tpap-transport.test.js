'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { TpapTransport } = require('../lib/transport/tpap');
const { HomeDevice } = require('../lib/home-device');
const { refused } = require('../lib/transport/session');
const { TpapLogin } = require('./sim/tpap-login');

const EMAIL = 'me@example.com';
const PASSWORD = 'pw-me';
const MAC = '34-EA-34-5A-C0-DE';
const owner = email => crypto.createHash('md5').update(email).digest('hex').toUpperCase();

async function makeDevice(t, loginOptions = {}, password = PASSWORD) {
  const login = new TpapLogin({ email: EMAIL, password: PASSWORD, mac: MAC, ...loginOptions });
  const state = { device_on: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url === '/' && req.method === 'POST') {
        let answer;
        try { answer = login.answer(JSON.parse(body.toString())); }
        catch (error) { res.writeHead(500); res.end(error.message); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
        return;
      }
      const match = /^\/stok=([^/]+)\/ds$/.exec(req.url);
      if (match) {
        try {
          const answer = login.sealed(match[1], body, request => {
            if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: 'Simulated plug', device_on: state.device_on } };
            if (request.method === 'set_device_info') {
              Object.assign(state, request.params || {});
              return { error_code: 0, result: {} };
            }
            return { error_code: -1 };
          });
          res.writeHead(answer.status, { 'Content-Type': 'application/octet-stream' });
          res.end(answer.body);
        } catch (error) { res.writeHead(500); res.end(error.message); }
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const transport = new TpapTransport({
    host: '127.0.0.1', port: server.address().port, accounts: [{ email: EMAIL, password }],
    mac: MAC, owner: owner(EMAIL), tls: false,
  });
  return { login, state, transport };
}

test('TPAP performs a full local SPAKE2+ login, reads, switches and renews an expired session', async t => {
  const { login, state, transport } = await makeDevice(t);
  const device = new HomeDevice({ id: 'tpap-sim', ip: '127.0.0.1', port: transport.port, model: 'P110', mac: MAC, owner: owner(EMAIL), protocol: 'tpap' }, transport);
  const info = await device.getInfo();
  assert.equal(info.nickname, 'Simulated plug');
  assert.equal(transport.account, 0);
  await device.setInfo({ device_on: true });
  assert.equal(state.device_on, true);
  login.sessions.clear();
  const after = await device.getInfo();
  assert.equal(after.device_on, true);
  assert.equal(login.logins, 2);
  assert.equal(login.failed, 0);
});

test('TPAP refuses a wrong password once and caches the refusal without lockout retries', async t => {
  refused.clear();
  const { login, transport } = await makeDevice(t, {}, 'wrong-password');
  await assert.rejects(transport.send({ method: 'get_device_info' }), error => error.code === 'WRONG_LOGIN');
  const second = new TpapTransport({
    host: '127.0.0.1', port: transport.port, accounts: [{ email: EMAIL, password: 'wrong-password' }],
    mac: MAC, owner: owner(EMAIL), tls: false,
  });
  await assert.rejects(second.send({ method: 'get_device_info' }), error => error.code === 'WRONG_LOGIN');
  assert.equal(login.failed, 1);
});

test('TPAP never guesses between accounts when the device owner is unknown', async t => {
  const { login, transport } = await makeDevice(t);
  transport.owner = null;
  transport.accounts.push({ email: 'other@example.com', password: 'other-password' });
  await assert.rejects(transport.send({ method: 'get_device_info' }), error => error.code === 'NO_ACCOUNT');
  assert.equal(login.logins, 0);
});
