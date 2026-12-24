'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const schema = JSON.parse(fs.readFileSync(path.join(root, 'config.schema.json'), 'utf8'));

test('declares Homebridge Matter platform support and supported Node LTS versions', () => {
  assert.ok(pkg.keywords.includes('homebridge-plugin'));
  assert.ok(pkg.keywords.includes('supports-matter'));
  assert.ok(!pkg.keywords.includes('supports-hap'));
  assert.equal(pkg.engines.homebridge, '^2.5.0');
  assert.equal(pkg.engines.node, '^20.18.0 || ^22.12.0 || ^24.0.0 || ^26.0.0');
});

test('ships the Homebridge platform configuration schema', () => {
  assert.equal(schema.pluginType, 'platform');
  assert.ok(pkg.files.includes('config.schema.json'));
  assert.ok(schema.schema.properties.email);
  assert.ok(schema.schema.properties.password);
});

test('ships the live Homebridge statistics dashboard and its server API dependency', () => {
  assert.equal(schema.customUi, true);
  assert.ok(pkg.files.includes('homebridge-ui/'));
  assert.ok(pkg.dependencies['@homebridge/plugin-ui-utils']);
  assert.ok(fs.existsSync(path.join(root, 'homebridge-ui', 'public', 'index.html')));
  assert.ok(fs.existsSync(path.join(root, 'homebridge-ui', 'server.js')));
});

test('custom dashboard server and browser scripts are syntactically valid', () => {
  const server = fs.readFileSync(path.join(root, 'homebridge-ui', 'server.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(server));
  const html = fs.readFileSync(path.join(root, 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const scripts = html.split('<script>').slice(1).map(block => block.split('</script>')[0]);
  assert.ok(scripts.length > 0);
  for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script));
});

test('does not expose simulation or demo-device configuration', () => {
  assert.equal(Object.hasOwn(schema.schema.properties, 'simulationMode'), false);
  assert.equal(Object.hasOwn(schema.schema.properties, 'simulatedDevices'), false);
  assert.equal(Object.hasOwn(schema.schema.properties, 'dataDirectory'), false);
});

test('does not define a host-modifying install lifecycle script', () => {
  for (const script of Object.keys(pkg.scripts || {})) {
    assert.ok(!/^(preinstall|install|postinstall)$/i.test(script), 'unexpected lifecycle script: ' + script);
  }
});
