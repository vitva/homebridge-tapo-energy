'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('beta publishing workflow is pinned to the package version and merge target branch', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-beta.yml'), 'utf8');

  assert.equal(pkg.version, '0.1.10-beta.71-orange-counters-month-markers-chunked-csv');
  assert.ok(workflow.includes(`p.version !== '${pkg.version}'`));
  assert.ok(workflow.includes(`VERSION="${pkg.version}"`));
  assert.ok(workflow.includes('beta/chart-label-alignment-csv-beta63'));
  assert.ok(workflow.includes("github.ref == 'refs/heads/beta/chart-label-alignment-csv-beta63'"));
});
