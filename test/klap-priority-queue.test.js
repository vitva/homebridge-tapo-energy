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
