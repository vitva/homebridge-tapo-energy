'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTapo, isTapoHub } = require('../lib/discovery');

function packet(result) {
  return Buffer.concat([Buffer.alloc(16), Buffer.from(JSON.stringify({ result }))]);
}

test('rejects H100/H200 hubs and Tapo hub device types during discovery', () => {
  const h100 = { device_id: 'hub-100', device_type: 'SMART.TAPOHUB', device_model: 'H100', mgt_encrypt_schm: { encrypt_type: 'KLAP' } };
  const h200 = { device_id: 'hub-200', device_type: 'SMART.TAPOHUB', device_model: 'H200(EU)', mgt_encrypt_schm: { encrypt_type: 'KLAP' } };
  assert.equal(parseTapo(packet(h100), '192.168.1.10'), null);
  assert.equal(parseTapo(packet(h200), '192.168.1.11'), null);
  assert.equal(isTapoHub({ type: 'SMART.TAPOHUB', model: 'unknown' }), true);
});

test('continues to discover supported Tapo energy plugs', () => {
  const plug = {
    device_id: 'plug-110', device_type: 'SMART.TAPOPLUG', device_model: 'P110M',
    mgt_encrypt_schm: { encrypt_type: 'KLAP', http_port: 80 },
  };
  const found = parseTapo(packet(plug), '192.168.1.20');
  assert.equal(found.id, 'plug-110');
  assert.equal(found.model, 'P110M');
  assert.equal(found.protocol, 'klap');
});
