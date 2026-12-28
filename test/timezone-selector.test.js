'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('timezone setting is a complete IANA dropdown with automatic host mode', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../config.schema.json'), 'utf8'));
  const setting = schema.schema.properties.timeZone;
  assert.equal(setting.type, 'string');
  assert.equal(setting.default, '');
  assert.equal(setting.enum[0], '');
  assert.equal(setting.enumNames[0], 'Автоматически · часовой пояс сервера Homebridge');
  assert.ok(setting.enum.length > 400);
  assert.equal(setting.enum.length, new Set(setting.enum).size);
  assert.equal(setting.enum.length, setting.enumNames.length);
  assert.ok(setting.enum.includes('UTC'));
  assert.ok(setting.enum.includes('Europe/Moscow'));
  assert.ok(setting.enum.includes('Europe/Berlin'));
  for (const zone of setting.enum.slice(1)) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: zone }));
  }
});
