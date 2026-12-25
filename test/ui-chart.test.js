'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getChartLayout, getPointX } = require('../homebridge-ui/public/chart-layout');

test('24-hour chart uses a roughly six-hour viewport and hourly labels', () => {
  const x = getChartLayout('day', 288, 900);
  assert.equal(x.pointSpacing, 12); assert.equal(x.tickEvery, 12);
  assert.ok(x.visiblePoints >= 65 && x.visiblePoints <= 75); assert.ok(x.width > 3000);
});
test('7-day chart uses a roughly one-day viewport and daily labels', () => {
  const x = getChartLayout('week', 336, 900);
  assert.equal(x.pointSpacing, 18); assert.equal(x.tickEvery, 48);
  assert.ok(x.visiblePoints >= 45 && x.visiblePoints <= 50); assert.ok(x.width > 6000);
});
test('30-day chart uses a roughly six-day viewport and daily labels', () => {
  const x = getChartLayout('month', 360, 900);
  assert.equal(x.pointSpacing, 10); assert.equal(x.tickEvery, 12);
  assert.ok(x.visiblePoints >= 80 && x.visiblePoints <= 85); assert.ok(x.width > 3500);
});
test('narrow mobile viewport keeps chart scrollable rather than shrinking it', () => {
  const x = getChartLayout('day', 288, 340);
  assert.ok(x.width > 3000); assert.ok(x.visiblePoints < 30);
});
test('short history preserves the complete selected-period timeline', () => {
  const fullWeek = getChartLayout('week', 2, 900);
  const populatedWeek = getChartLayout('week', 336, 900);
  assert.equal(fullWeek.width, populatedWeek.width);
  assert.equal(fullWeek.width, 56 + 20 + 336 * 18);
});

test('timestamp spacing preserves missing intervals instead of compressing them', () => {
  const layout = getChartLayout('week', 3, 900);
  const startAt = 1000000;
  const bucketMs = 30 * 60000;
  const first = getPointX(startAt, startAt, bucketMs, layout);
  const next = getPointX(startAt + bucketMs, startAt, bucketMs, layout);
  const afterGap = getPointX(startAt + 4 * bucketMs, startAt, bucketMs, layout);
  assert.equal(next - first, layout.pointSpacing);
  assert.equal(afterGap - next, 3 * layout.pointSpacing);
});
