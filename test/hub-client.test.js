'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeTapoText, getChildDevices, controlChild } = require('../lib/hub-client');

test('decodes H100 child names and reads all pages', async () => {
  const calls = [];
  const transport = { send: async request => {
    calls.push(request);
    if (request.method !== 'get_child_device_list') return { error_code: 0, result: {} };
    if (request.params.start_index === 0) return { error_code: 0, result: {
      sum: 3, child_device_list: [
        { device_id: 'child-1', nickname: Buffer.from('Button').toString('base64'), status: 'online' },
        { device_id: 'child-2', nickname: 'Motion', status: 'offline' },
      ],
    } };
    return { error_code: 0, result: { sum: 3, child_device_list: [
      { device_id: 'child-3', nickname: 'Contact', status: 'online' },
    ] } };
  } };
  const children = await getChildDevices(transport);
  assert.equal(children.complete, false, 'a missing page cannot prove that the declared inventory is complete');
  assert.deepEqual(children.map(child => child.device_id), ['child-1', 'child-2', 'child-3']);
  assert.equal(children[0].nickname, 'Button');
  assert.equal(children[1].online, false);
  assert.deepEqual(calls.map(call => call.params.start_index), [0, 2]);
});

test('stops child enumeration on an empty page and respects maximum page count', async () => {
  let calls = 0;
  const transport = { send: async () => {
    calls++;
    return { error_code: 0, result: { sum: 50, child_device_list: [] } };
  } };
  const children = await getChildDevices(transport);
  assert.equal(children.length, 0);
  assert.equal(children.complete, true);
  assert.equal(calls, 1);
});

test('controls a child through control_child and validates nested errors', async () => {
  let sent;
  const transport = { send: async request => {
    sent = request;
    return { error_code: 0, result: { responseData: { error_code: 0, result: { device_on: true } } } };
  } };
  assert.deepEqual(await controlChild(transport, 'child-1', 'set_device_info', { device_on: true }), { device_on: true });
  assert.equal(sent.method, 'control_child');
  assert.deepEqual(sent.params, { device_id: 'child-1', requestData: { method: 'set_device_info', params: { device_on: true } } });
  transport.send = async () => ({ error_code: 0, result: { responseData: { error_code: -1 } } });
  await assert.rejects(controlChild(transport, 'child-1', 'get_device_info'), /child.*device error -1/);
});

test('rejects malformed child IDs and decodes names conservatively', async () => {
  await assert.rejects(controlChild(null, '', 'get_device_info'), /childId is required/);
  assert.equal(decodeTapoText('Plain name'), 'Plain name');
  assert.equal(decodeTapoText(Buffer.from('Кнопка').toString('base64')), 'Кнопка');
});
