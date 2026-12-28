'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveTimeZone } = require('../lib/time-zone');

test('uses an explicitly configured IANA timezone', () => {
  assert.equal(resolveTimeZone(' Europe/Moscow '), 'Europe/Moscow');
});

test('falls back to the Homebridge host timezone when unset', () => {
  assert.equal(resolveTimeZone(''), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  assert.equal(resolveTimeZone(undefined), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
});

test('invalid timezone falls back safely to the host timezone', () => {
  assert.equal(resolveTimeZone('Not/A_Real_Zone'), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
});
