'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getChartLayout } = require('../homebridge-ui/public/chart-layout');

test('24-hour chart has 24 hourly bars and a horizontally scrollable six-hour viewport', () => {
  const layout = getChartLayout('day', 900);
  assert.equal(layout.bucketCount, 24);
  assert.equal(layout.pointSpacing, 54);
  assert.equal(layout.tickEvery, 1);
  assert.ok(layout.width > 1200);
  assert.ok(layout.visiblePoints >= 14 && layout.visiblePoints <= 16);
});

test('7-day chart has seven daily bars', () => {
  const layout = getChartLayout('week', 900);
  assert.equal(layout.bucketCount, 7);
  assert.equal(layout.tickEvery, 1);
  assert.ok(layout.width >= 900);
});

test('30-day chart has thirty daily bars and remains scrollable', () => {
  const layout = getChartLayout('month', 900);
  assert.equal(layout.bucketCount, 30);
  assert.equal(layout.tickEvery, 2);
  assert.ok(layout.width > 1400);
});

test('narrow mobile viewport keeps the full chart scrollable', () => {
  const layout = getChartLayout('month', 340);
  assert.ok(layout.width > 1400);
  assert.ok(layout.visiblePoints < 10);
});
