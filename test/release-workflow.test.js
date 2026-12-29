'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('stable publishing workflow is pinned to the stable package version and main branch', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-local.yml'), 'utf8');

  assert.equal(pkg.name, 'homebridge-tapo-energy');
  assert.equal(pkg.version, '0.1.10');
  assert.doesNotMatch(pkg.version, /-(?:alpha|beta|rc|dev)/i);
  assert.ok(workflow.includes('workflow_dispatch:'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
  assert.ok(workflow.includes('npm publish --access public'));
  assert.ok(workflow.includes('NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}'));
  assert.doesNotMatch(workflow, /npm publish .*--tag beta/);
});
