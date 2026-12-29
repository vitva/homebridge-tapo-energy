'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HomeDevice, kindOf } = require('../lib/home-device');
const { decodeTapoText } = require('../lib/hub-client');

test('maps Tapo models to the same accessory families as Tapo Hub', () => {
  assert.equal(kindOf({ model: 'P110M' }), 'plug');
  assert.equal(kindOf({ model: 'S110E' }), 'switch');
  assert.equal(kindOf({ model: 'S112' }), 'switch');
  assert.equal(kindOf({ model: 'L530' }), 'bulb');
  assert.equal(kindOf({ model: 'H100', type: 'SMART.TAPOHUB' }), 'hub');
  assert.equal(kindOf({ model: 'S200D', category: 'button' }), 'button');
  assert.equal(kindOf({ model: 'T100', category: 'motion' }), 'motion');
});

test('HomeDevice uses the existing local KLAP transport for reads, writes and hub children', async () => {
  const calls = [];
  const options = [];
  const transport = {
    setHost(host) { this.host = host; },
    async send(request, sendOptions) {
      calls.push(request);
      options.push(sendOptions);
      if (request.method === 'get_device_info') return { error_code: 0, result: { nickname: Buffer.from('Lamp').toString('base64') } };
      if (request.method === 'get_child_device_list') return { error_code: 0, result: { sum: 0, child_device_list: [] } };
      if (request.method === 'control_child') return { error_code: 0, result: { responseData: { error_code: 0, result: { logs: [] } } } };
      return { error_code: 0, result: {} };
    },
  };
  const dev = new HomeDevice({ id: 'device-1', ip: '192.0.2.1', model: 'L530', protocol: 'klap' }, transport);
  const info = await dev.getInfo();
  assert.equal(info.nickname, 'Lamp');
  await dev.setInfo({ device_on: true }, { priority: 'control' });
  assert.deepEqual(await dev.getChildren(), []);
  assert.deepEqual(await dev.triggerLogs('child-1'), []);
  dev.update({ id: 'device-1', ip: '192.0.2.2', model: 'L530', protocol: 'klap' });
  assert.equal(transport.host, '192.0.2.2');
  assert.deepEqual(calls.map(call => call.method), ['get_device_info', 'set_device_info', 'get_child_device_list', 'control_child']);
  assert.deepEqual(options[1], { priority: 'control' });
  assert.deepEqual(options[3], { priority: 'control' });
});

test('H100 child nickname decoder preserves non-base64 text and rejects invalid UTF-8', () => {
  assert.equal(decodeTapoText('Living room'), 'Living room');
  assert.equal(decodeTapoText(Buffer.from('Living room').toString('base64')), 'Living room');
  assert.equal(decodeTapoText('/w=='), '/w==');
});
