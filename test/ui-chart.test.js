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
  assert.ok(x.width >= 1000);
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
  assert.ok(x.width >= 1228);
  assert.ok(x.visiblePoints >= 20);
});

test('narrow mobile viewport keeps the full 30-day chart horizontally scrollable', () => {
  const x = getChartLayout('month', 340);
  assert.ok(x.width >= 1228);
  assert.ok(x.visiblePoints < 10);
});

test('short chart content still fills a wider viewport', () => {
  assert.equal(getChartLayout('week', 1200).width, 1200);
});
