'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('beta publishing workflow is pinned to the package version and merge target branch', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-beta.yml'), 'utf8');

  assert.equal(pkg.version, '0.1.10-beta.105');
  assert.ok(workflow.includes(`p.version !== '${pkg.version}'`));
  assert.ok(workflow.includes(`VERSION="${pkg.version}"`));
  assert.ok(workflow.includes('dist-tags.beta'));
  assert.ok(workflow.includes('the beta tag points to it'));
  assert.ok(workflow.includes('leaving dist-tags unchanged'));
  assert.ok(!workflow.includes('npm dist-tag add'), 'release workflow must never silently retag an existing version');
  assert.ok(workflow.includes('npm publish --access public --tag beta'));
  assert.ok(!workflow.includes('npm dist-tag add'), 'an existing npm version must never be reported as a new release');
  assert.ok(workflow.includes('workflow_dispatch'), 'beta publishing remains manually triggerable');
  assert.ok(workflow.includes("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/migration/tapo-hub-beta3-runtime'"), 'publishing is manual-only and restricted to the audited migration branch');
  assert.ok(!workflow.includes("github.ref == 'refs/heads/migration/tapo-hub-beta3-runtime' ||"), 'migration branch must not auto-publish on push');
  assert.ok(!workflow.includes('feature/tapo-homekit-devices'), 'the active development branch must not auto-publish');
});
