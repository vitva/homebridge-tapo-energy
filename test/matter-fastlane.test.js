'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { stepDegrees, normSerial } = require('../lib/matter/fastlane');
const { pickImport } = require('../lib/matter/load');

test('Matter Level Control step direction converts to signed dial degrees', () => {
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 45 }), 45);
  assert.equal(stepDegrees({ stepMode: 1, stepSize: 90 }), -90);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 0 }), 0);
  assert.equal(stepDegrees(null), 0);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: -45 }), 0);
  assert.equal(stepDegrees({ stepMode: 1, stepSize: Infinity }), 0);
  assert.equal(stepDegrees({ stepMode: 0, stepSize: 'not-a-number' }), 0);
});

test('Fast Lane serial matching ignores separators and letter case', () => {
  assert.equal(normSerial('aa:bb-cc dd'), 'AABBCCDD');
});

test('Matter loader selects ESM import conditions from nested exports', () => {
  assert.equal(pickImport({ node: { import: './node.mjs', require: './node.cjs' }, default: './fallback.js' }), './node.mjs');
  assert.equal(pickImport({ require: './only.cjs', default: './fallback.js' }), './fallback.js');
  assert.equal(pickImport('./direct.mjs'), './direct.mjs');
  assert.equal(pickImport(null), null);
});
