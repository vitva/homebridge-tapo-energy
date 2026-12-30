'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { cleanSettings } = require('../lib/settings');

test('settings written by the settings page go through unchanged', () => {
  const good = {
    platform: 'TapoHub', name: 'Tapo Hub', accounts: [{ name: 'Me', email: 'me@example.com', password: 'pw' }], devices: [{ id: 'a', hidden: true }], pollSeconds: 3, sweep: false,
    buttons: [{ id: 'b', turnButtons: false, rotate: { mode: 'level', step: 10, targets: [{ type: 'tapo', id: 'l' }] } }, { id: 'c' }], hosts: ['192.0.2.1', { address: '192.0.2.2' }],
    cameraAccounts: [{ username: 'u', password: 'p' }], cameras: [{ mac: '00:00:5E:00:53:01' }], matterFastLane: { enabled: true }, ffmpegPath: '/usr/bin/ffmpeg', powerThreshold: 0.5,
  };
  const copy = JSON.parse(JSON.stringify(good));
  assert.deepEqual(cleanSettings(good), { config: copy, ignored: [] });
  assert.deepEqual(cleanSettings(undefined), { config: {}, ignored: [] });
});

test('settings that can\'t be used are left out and named, the rest stays', () => {
  const { config, ignored } = cleanSettings({
    accounts: 'x', devices: { a: 1 }, buttons: [null, { id: 'b', rotate: 5 }, { id: 'c', rotate: { mode: 'level', targets: [null, { type: 'tapo', id: 'l' }], target: 'x' } }],
    hosts: [null, 7, '', '192.0.2.1'], cameras: 5, cameraAccounts: null, pollSeconds: 'a', buttonPollMs: '500', powerThreshold: null, matterFastLane: 3, ffmpegPath: {}, sweep: false,
  });
  assert.deepEqual(config, { buttons: [{ id: 'b', rotate: undefined }, { id: 'c', rotate: { mode: 'level', targets: [{ type: 'tapo', id: 'l' }], target: undefined } }], hosts: ['192.0.2.1'], buttonPollMs: 500, sweep: false });
  assert.deepEqual(ignored, ['accounts', 'devices', 'buttons (1 of 3)', 'cameras', 'hosts (3 of 4)', 'pollSeconds', 'ffmpegPath', 'matterFastLane', 'buttons[0].rotate', 'buttons[1].rotate.target', 'buttons[1].rotate.targets']);
});


test('device polling settings retain Tapo Hub beta defaults and the runtime uses a three-second base cycle', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { EventEmitter } = require('node:events');
  const { TapoHubPlatform } = require('../platform.base');
  const schema = require('../config.schema.json').schema.properties;
  assert.equal(schema.hosts.type, 'array');
  assert.deepEqual(schema.hosts.items, { type: 'string' });
  assert.equal(schema.sweep.default, true, 'network sweep is enabled by default as in Tapo Hub');
  assert.deepEqual(
    { type: schema.pollSeconds.type, default: schema.pollSeconds.default, minimum: schema.pollSeconds.minimum, maximum: schema.pollSeconds.maximum },
    { type: 'number', default: 3, minimum: 1, maximum: 60 },
  );
  assert.equal(Object.hasOwn(schema, 'matterPollSeconds'), false,
    'an unused Matter-specific interval must not be presented as a working setting');

  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-hub-poll-default-'));
  const events = new EventEmitter();
  const platform = new TapoHubPlatform(
    { debug() {}, info() {}, warn() {}, error() {} },
    { email: 'owner@example.com', password: 'local-pass' },
    { user: { storagePath: () => storage }, on: events.on.bind(events) },
  );
  try {
    assert.equal(platform.pollMs, 3000);
  } finally {
    platform.stop();
    fs.rmSync(storage, { recursive: true, force: true });
  }
});
