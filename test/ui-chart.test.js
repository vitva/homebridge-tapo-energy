'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getChartLayout } = require('../homebridge-ui/public/chart-layout');

test('24-hour chart uses narrow hourly bars with readable hourly labels', () => {
  const x = getChartLayout('day', 900);
  assert.equal(x.bucketCount, 24);
  assert.equal(x.pointSpacing, 38);
  assert.equal(x.barWidth, 17);
  assert.equal(x.labelFontSize, 10);
  assert.equal(x.tickEvery, 1);
  assert.equal(x.left, 104); // reserved width for Y-axis labels
  assert.equal(x.right, 8);
  assert.equal(x.top, 8);
  assert.equal(x.bottom, 8);
  assert.ok(x.width >= 1014);
  assert.ok(x.visiblePoints >= 20);
});

test('7-day chart groups daily bars closer while keeping each date label', () => {
  const x = getChartLayout('week', 900);
  assert.equal(x.bucketCount, 7);
  assert.equal(x.pointSpacing, 38);
  assert.equal(x.barWidth, 17);
  assert.equal(x.tickEvery, 1);
  assert.equal(x.width, 900);
  assert.ok(x.visiblePoints >= 20);
});

test('30-day chart uses narrow bars and compact readable date labels', () => {
  const x = getChartLayout('month', 900);
  assert.equal(x.bucketCount, 30);
  assert.equal(x.pointSpacing, 38);
  assert.equal(x.barWidth, 17);
  assert.equal(x.labelFontSize, 10);
  assert.equal(x.tickEvery, 1);
  assert.ok(x.width >= 1242);
  assert.ok(x.visiblePoints >= 20);
});

test('narrow mobile viewport keeps the full 30-day chart horizontally scrollable', () => {
  const x = getChartLayout('month', 340);
  assert.ok(x.width >= 1242);
  assert.ok(x.visiblePoints < 10);
});

test('short chart content still fills a wider viewport', () => {
  assert.equal(getChartLayout('week', 1200).width, 1200);
});


test('Y-axis uses clean equal intervals that cover the largest real bucket value', () => {
  const scale = getChartLayout('week', 900);
  const { getYAxisScale } = require('../homebridge-ui/public/chart-layout');
  const axis = getYAxisScale(1800);
  assert.equal(axis.min, 0);
  assert.equal(axis.step, 500);
  assert.equal(axis.max, 2000);
  assert.deepEqual(axis.ticks, [0, 500, 1000, 1500, 2000]);
  assert.ok(axis.max >= 1800);
  assert.equal(scale.pointSpacing, 38);
  assert.equal(scale.barWidth, 17);
});

test('Y-axis scale remains valid for empty and fractional readings', () => {
  const { getYAxisScale, formatYAxisTick } = require('../homebridge-ui/public/chart-layout');
  const empty = getYAxisScale(0);
  assert.equal(empty.max, 1);
  const fractional = getYAxisScale(0.1);
  assert.equal(fractional.max, 0.1);
  assert.equal(fractional.step, 0.025);
  assert.equal(formatYAxisTick(1000), '1 kWh');
  assert.equal(formatYAxisTick(250), '250 Wh');
});
