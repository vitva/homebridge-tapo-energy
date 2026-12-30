'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { emailForms, loginCandidates, parseAnswer } = require('../lib/transport/klap');

test('KLAP login candidates include common e-mail capitalisation variants', () => {
  assert.deepEqual(emailForms('vitaliy@example.com'), [
    'vitaliy@example.com',
    'Vitaliy@example.com',
    'Vitaliy@Example.com',
    'Vitaliy@Example.Com',
  ]);
});

test('KLAP checks alternate credentials locally and retains account ownership', () => {
  const candidates = [...loginCandidates([
    { email: 'vitaliy@example.com', password: 'secret' },
  ], 'AA:BB:CC:DD:EE:FF')];
  assert.deepEqual(candidates[0], {
    index: 0, email: 'vitaliy@example.com', password: 'secret',
  });
  assert(candidates.some(x => x.index === 0 && x.email === 'Vitaliy@example.com' && x.password === 'secret'));
  assert(candidates.some(x => x.index === 0 && x.password === 'kasaSetup'));
  assert(candidates.some(x => x.index === -1 && x.email === 'test@tp-link.net'));
});

test('KLAP preserves a valid answer when a reverse-energy meter returns one malformed numeric field', () => {
  const answer = parseAnswer('{"energy_mwh":/.0*./-,"current_power":123,"device_on":true}');
  assert.equal(answer.energy_mwh, null);
  assert.equal(answer.current_power, 123);
  assert.equal(answer.device_on, true);
});
