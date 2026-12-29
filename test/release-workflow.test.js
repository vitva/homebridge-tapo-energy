'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('beta publishing workflow is pinned to the package version and merge target branch', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-beta.yml'), 'utf8');

  assert.equal(pkg.version, '0.1.10-beta.89');
  assert.ok(workflow.includes(`p.version !== '${pkg.version}'`));
  assert.ok(workflow.includes(`VERSION="${pkg.version}"`));
  assert.ok(workflow.includes('beta/ui-maintenance-controls-beta83'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/ui-maintenance-controls-beta83'"));
  assert.ok(workflow.includes('beta/plugin-settings-collapse-beta84'));
  assert.ok(workflow.includes('beta/chart-caption-spacing-axis-title-device-label-beta86'));
  assert.ok(workflow.includes('beta/dashboard-layout-selected-interval-beta87'));
  assert.ok(workflow.includes('beta/russian-settings-label-cleanup-beta89'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/russian-settings-label-cleanup-beta89'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/chart-caption-spacing-axis-title-device-label-beta86'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/dashboard-layout-selected-interval-beta87'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/plugin-settings-collapse-beta84'"));
});
