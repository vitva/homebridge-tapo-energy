'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const schema = JSON.parse(fs.readFileSync(path.join(root, 'config.schema.json'), 'utf8'));

test('declares Homebridge Matter platform support and supported Node LTS versions', () => {
  assert.ok(pkg.keywords.includes('homebridge-plugin'));
  assert.ok(pkg.keywords.includes('supports-matter'));
  assert.ok(!pkg.keywords.includes('supports-hap'));
  assert.equal(pkg.engines.homebridge, '^1.8.0 || ^2.0.0');
  assert.equal(pkg.engines.node, '^20.18.0 || ^22.12.0 || ^24.0.0 || ^26.0.0');
});

test('ships the Homebridge platform configuration schema', () => {
  assert.equal(schema.pluginType, 'platform');
  assert.ok(pkg.files.includes('config.schema.json'));
  assert.ok(schema.schema.properties.accounts);
  assert.ok(schema.schema.properties.email);
  assert.ok(schema.schema.properties.password);
  assert.equal(typeof schema.schema.properties.matterFastLane.properties.enabled.type, 'string');
});

test('ships the live Homebridge statistics dashboard and its server API dependency', () => {
  assert.equal(schema.customUi, true);
  assert.ok(pkg.files.includes('homebridge-ui/'));
  assert.ok(pkg.dependencies['@homebridge/plugin-ui-utils']);
  assert.ok(fs.existsSync(path.join(root, 'homebridge-ui', 'public', 'index.html')));
  assert.ok(fs.existsSync(path.join(root, 'homebridge-ui', 'server.js')));
});

test('upstream settings UI and Energy Edition dashboard scripts are syntactically valid', () => {
  for (const file of ['server.js', 'server.upstream.mjs']) {
    const checked = spawnSync(process.execPath, ['--check', path.join(root, 'homebridge-ui', file)], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  }
  for (const file of ['app.js']) {
    const source = fs.readFileSync(path.join(root, 'homebridge-ui', 'public', file), 'utf8');
    assert.doesNotThrow(() => new vm.Script(source));
  }
  for (const file of ['index.html', 'energy.html']) {
    const html = fs.readFileSync(path.join(root, 'homebridge-ui', 'public', file), 'utf8');
    const scripts = html.split('<script>').slice(1).map(block => block.split('</script>')[0]);
    for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script));
  }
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
