'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('beta publishing workflow is pinned to the package version and merge target branch', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-beta.yml'), 'utf8');

  assert.equal(pkg.version, '0.1.10-beta.101');
  assert.ok(workflow.includes(`p.version !== '${pkg.version}'`));
  assert.ok(workflow.includes(`VERSION="${pkg.version}"`));
  assert.ok(workflow.includes('dist-tags.beta'));
  assert.ok(workflow.includes('the beta tag points to it'));
  assert.ok(workflow.includes('leaving dist-tags unchanged'));
  assert.ok(!workflow.includes('npm dist-tag add'), 'release workflow must never silently retag an existing version');
  assert.ok(workflow.includes('npm publish --access public --tag beta'));
  assert.ok(!workflow.includes('npm dist-tag add'), 'an existing npm version must never be reported as a new release');
  assert.ok(workflow.includes('beta/ui-maintenance-controls-beta83'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/ui-maintenance-controls-beta83'"));
  assert.ok(workflow.includes('beta/plugin-settings-collapse-beta84'));
  assert.ok(workflow.includes('beta/chart-caption-spacing-axis-title-device-label-beta86'));
  assert.ok(workflow.includes('beta/dashboard-layout-selected-interval-beta87'));
  assert.ok(workflow.includes('beta/selected-interval-above-chart-beta88'));
  assert.ok(workflow.includes('beta/ui-polish-russian-beta91'));
  assert.ok(workflow.includes('beta/ui-selected-interval-card-width-beta92'));
  assert.ok(workflow.includes('beta/selected-interval-card-date-time-beta93'));
  assert.ok(workflow.includes('beta/selected-interval-time-energy-line-beta94'));
  assert.ok(workflow.includes('beta/device-filter-all-devices-label-beta95'));
  assert.ok(workflow.includes('beta/storage-matter-audit-beta98'));
  assert.ok(workflow.includes('beta/account-scoped-matter-identity-beta99'));
  assert.ok(workflow.includes('beta/account-scoped-matter-identity-beta100'));
  assert.ok(workflow.includes('beta/archive-index-export-beta101'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/device-filter-all-devices-label-beta95'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/account-scoped-matter-identity-beta100'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/archive-index-export-beta101'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/selected-interval-time-energy-line-beta94'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/selected-interval-card-date-time-beta93'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/ui-selected-interval-card-width-beta92'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/ui-polish-russian-beta91'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/selected-interval-above-chart-beta88'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/chart-caption-spacing-axis-title-device-label-beta86'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/dashboard-layout-selected-interval-beta87'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/plugin-settings-collapse-beta84'"));
});
