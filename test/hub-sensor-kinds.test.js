'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { kindOf } = require('../lib/home-device');
const { normalizeDevicePreferences } = require('../lib/device-preferences');

test('recognizes the additional H100 child sensor families by category and model', () => {
  assert.equal(kindOf({ model: 'P110' }), 'plug', 'P-series energy plugs must not be mistaken for presence sensors');
  assert.equal(kindOf({ model: 'T110', category: 'subg.contact' }), 'contact');
  assert.equal(kindOf({ model: 'T300', category: 'subg.water-leak' }), 'leak');
  assert.equal(kindOf({ model: 'T315', category: 'subg.temp-hmdt' }), 'climate');
  assert.equal(kindOf({ model: 'TP100', category: 'subg.presence' }), 'presence');
});

test('S200D is recognized as an H100 button accessory', () => {
  assert.equal(kindOf({ model: 'S200D' }), 'button');
});

test('accepts explicit preferences for the expanded sensor accessory types', () => {
  const prefs = normalizeDevicePreferences([
    { id: 'contact-1', entity: 'contact' },
    { id: 'leak-1', entity: 'leak' },
    { id: 'climate-1', entity: 'climate' },
    { id: 'presence-1', entity: 'presence' },
  ]);
  assert.equal(prefs.get('contact-1').entity, 'contact');
  assert.equal(prefs.get('leak-1').entity, 'leak');
  assert.equal(prefs.get('climate-1').entity, 'climate');
  assert.equal(prefs.get('presence-1').entity, 'presence');
});
