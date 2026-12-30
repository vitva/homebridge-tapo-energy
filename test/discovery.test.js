'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTapo, isTapoHub } = require('../lib/discovery');

function packet(result) {
  return Buffer.concat([Buffer.alloc(16), Buffer.from(JSON.stringify({ result }))]);
}

test('identifies H100/H200 hubs while retaining them for child discovery', () => {
  const h100 = { device_id: 'hub-100', device_type: 'SMART.TAPOHUB', device_model: 'H100', mgt_encrypt_schm: { encrypt_type: 'KLAP' } };
  const h200 = { device_id: 'hub-200', device_type: 'SMART.TAPOHUB', device_model: 'H200(EU)', mgt_encrypt_schm: { encrypt_type: 'KLAP' } };
  const found100 = parseTapo(packet(h100), '192.168.1.10');
  const found200 = parseTapo(packet(h200), '192.168.1.11');
  assert.equal(found100.id, 'hub-100');
  assert.equal(found200.id, 'hub-200');
  assert.equal(isTapoHub(found100), true);
  assert.equal(isTapoHub(found200), true);
  assert.equal(isTapoHub({ type: 'SMART.TAPOHUB', model: 'unknown' }), true);
  // Some firmware reports a generic type; the model string must still identify the hub.
  assert.equal(isTapoHub({ type: 'SMART.TAPO', model: 'H200(EU)' }), true);
  assert.equal(isTapoHub({ type: 'SMART.TAPO', model: 'H100 (EU)' }), true);
  assert.equal(isTapoHub({ type: 'SMART.TAPO', model: 'P110M' }), false);
});

test('continues to discover supported Tapo energy plugs', () => {
  const plug = {
    device_id: 'plug-110', device_type: 'SMART.TAPOPLUG', device_model: 'P110M', owner: 'A1B2C3D4',
    mgt_encrypt_schm: { encrypt_type: 'KLAP', http_port: 80 },
  };
  const found = parseTapo(packet(plug), '192.168.1.20');
  assert.equal(found.id, 'plug-110');
  assert.equal(found.model, 'P110M');
  assert.equal(found.protocol, 'klap');
  assert.equal(found.owner, 'A1B2C3D4');

});

test('discovers TPAP devices with their local TLS port, PAKE offer and owner hash', () => {
  const plug = {
    device_id: 'plug-tpap', device_type: 'SMART.TAPOPLUG', device_model: 'P110(EU)',
    owner: 'A1B2C3D4', tpap: { port: 443, tls: 1, pake: [2, 5], user_hash_type: 1 },
    mgt_encrypt_schm: { encrypt_type: 'TPAP', http_port: 80, is_support_https: true },
  };
  const found = parseTapo(packet(plug), '192.168.1.21');
  assert.equal(found.protocol, 'tpap');
  assert.equal(found.port, 443);
  assert.equal(found.https, true);
  assert.deepEqual(found.pake, [2, 5]);
  assert.equal(found.userHash, 1);
  assert.equal(found.owner, 'A1B2C3D4');
});

test('discovers legacy AES securePassthrough and preserves its login version', () => {
  const plug = {
    device_id: 'plug-aes', device_type: 'SMART.TAPOPLUG', device_model: 'P110',
    owner: 'A1B2C3D4', mgt_encrypt_schm: { encrypt_type: 'AES', http_port: 80, lv: 2 },
  };
  const found = parseTapo(packet(plug), '192.168.1.22');
  assert.equal(found.protocol, 'aes');
  assert.equal(found.port, 80);
  assert.equal(found.loginVersion, 2);
  assert.equal(found.owner, 'A1B2C3D4');
});
