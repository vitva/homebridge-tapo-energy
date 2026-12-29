'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { KlapTransport } = require('../lib/transport/klap');

test('control commands jump ahead of queued background reads without interrupting an active request', async () => {
  const transport = new KlapTransport({ host: '127.0.0.1', accounts: [] });
  const started = [];
  let releaseFirst;
  transport._send = async request => {
    started.push(request.method);
    if (request.method === 'active-read') {
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return { error_code: 0, result: { method: request.method } };
  };

  const first = transport.send({ method: 'active-read' });
  await new Promise(resolve => setImmediate(resolve));
  const background = transport.send({ method: 'background-read' });
  const control = transport.send({ method: 'set_device_info' }, { priority: 'control' });

  assert.deepEqual(started, ['active-read']);
  releaseFirst();
  await Promise.all([first, control, background]);

  assert.deepEqual(started, ['active-read', 'set_device_info', 'background-read']);
});

test('same-priority KLAP requests preserve FIFO order', async () => {
  const transport = new KlapTransport({ host: '127.0.0.1', accounts: [] });
  const started = [];
  transport._send = async request => {
    started.push(request.method);
    return { error_code: 0 };
  };
  await Promise.all([
    transport.send({ method: 'read-1' }),
    transport.send({ method: 'read-2' }),
    transport.send({ method: 'read-3' }),
  ]);
  assert.deepEqual(started, ['read-1', 'read-2', 'read-3']);
});


test('continues draining the KLAP queue after one request fails', async () => {
  const transport = new KlapTransport({ host: '127.0.0.1', accounts: [] });
  const started = [];
  transport._send = async request => {
    started.push(request.method);
    if (request.method === 'broken-read') throw new Error('simulated transport failure');
    return { error_code: 0, result: { method: request.method } };
  };

  const failed = transport.send({ method: 'broken-read' });
  const control = transport.send({ method: 'set_device_info' }, { priority: 'control' });
  const background = transport.send({ method: 'next-background-read' });

  await assert.rejects(failed, /simulated transport failure/);
  const [controlResult, backgroundResult] = await Promise.all([control, background]);
  assert.equal(controlResult.result.method, 'set_device_info');
  assert.equal(backgroundResult.result.method, 'next-background-read');
  assert.deepEqual(started, ['broken-read', 'set_device_info', 'next-background-read']);
});

test('preserves FIFO order among control writes while they jump ahead of queued background reads', async () => {
  const transport = new KlapTransport({ host: '127.0.0.1', accounts: [] });
  const started = [];
  let releaseActive;
  transport._send = async request => {
    started.push(request.method);
    if (request.method === 'active-background') {
      await new Promise(resolve => { releaseActive = resolve; });
    }
    return { error_code: 0 };
  };

  const active = transport.send({ method: 'active-background' });
  await new Promise(resolve => setImmediate(resolve));
  const background = transport.send({ method: 'background-2' });
  const control1 = transport.send({ method: 'control-1' }, { priority: 'control' });
  const control2 = transport.send({ method: 'control-2' }, { priority: 'control' });

  assert.deepEqual(started, ['active-background'], 'priority cannot interrupt an in-flight KLAP request');
  releaseActive();
  await Promise.all([active, background, control1, control2]);

  assert.deepEqual(started, ['active-background', 'control-1', 'control-2', 'background-2']);
});
