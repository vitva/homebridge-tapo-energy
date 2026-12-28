'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getChartLayout } = require('../homebridge-ui/public/chart-layout');

test('24-hour chart uses uniform compact hourly bars and hourly labels', () => {
  const x = getChartLayout('day', 900, 50);
  assert.equal(x.bucketCount, 24);
  assert.equal(x.pointSpacing, 20);
  assert.equal(x.barWidth, 17);
  assert.equal(x.labelFontSize, 12);
  assert.equal(x.tickEvery, 1);
  assert.equal(x.left, 64.5); // measured Y-axis lane only; no added value-label gutter
  assert.equal(x.right, 8);
  assert.equal(x.top, 38);
  assert.equal(x.bottom, 84);
  assert.equal(x.bottom, 84);
  assert.ok(x.width >= 540);
  assert.ok(x.visiblePoints >= 20);
});

test('7-day chart uses 168 hourly bars with hourly date labels', () => {
  const x = getChartLayout('week', 900, 50);
  assert.equal(x.bucketCount, 168);
  assert.equal(x.pointSpacing, 20);
  assert.equal(x.barWidth, 17);
  assert.equal(x.tickEvery, 1);
  assert.equal(x.pointSpacing * x.tickEvery, 20);
  assert.ok(x.width > 3400);
  assert.ok(x.visiblePoints >= 20);
});

test('30-day chart uses uniform compact bars and daily labels', () => {
  const x = getChartLayout('month', 900, 50);
  assert.equal(x.bucketCount, 30);
  assert.equal(x.pointSpacing, 20);
  assert.equal(x.barWidth, 17);
  assert.equal(x.labelFontSize, 12);
  assert.equal(x.tickEvery, 1);
  assert.ok(x.width >= 650);
  assert.ok(x.visiblePoints >= 20);
});

test('60- and 90-day charts show daily bars with compact non-overlapping labels', () => {
  for (const [range, count] of [['sixty', 60], ['quarter', 90]]) {
    const x = getChartLayout(range, 900, 50);
    assert.equal(x.bucketCount, count);
    assert.equal(x.pointSpacing, 20);
    assert.equal(x.barWidth, 17);
    assert.equal(x.tickEvery, 1);
    assert.equal(x.labelFontSize, 12);
    assert.equal(x.pointSpacing * x.tickEvery, 20);
  }
});

test('six-month chart keeps compact bars while annual chart fills the viewport', () => {
  const halfyear = getChartLayout('halfyear', 900, 50);
  assert.equal(halfyear.bucketCount, 26);
  assert.equal(halfyear.pointSpacing, 20);
  assert.equal(halfyear.barWidth, 17);
  const year = getChartLayout('year', 900, 50);
  assert.equal(year.bucketCount, 12);
  assert.ok(year.pointSpacing > 20);
  assert.ok(year.barWidth >= 17);
  assert.equal(year.width, 900);
  assert.equal(year.bottom, 84);
  assert.equal(year.labelFontSize, 12);
});

test('narrow mobile viewport keeps the full 30-day chart horizontally scrollable', () => {
  const x = getChartLayout('month', 340, 50);
  assert.ok(x.width >= 660);
  assert.ok(x.visiblePoints < 15);
});

test('short chart content keeps an 8px right margin even in a wide viewport', () => {
  const x = getChartLayout('week', 1200, 50);
  assert.ok(x.width > 3400);
  const lastBarRight = x.left + (x.bucketCount - 1) * x.pointSpacing +
    x.pointSpacing / 2 + x.barWidth / 2;
  assert.equal(x.width - lastBarRight, 8);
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
  assert.equal(scale.pointSpacing, 20);
  assert.equal(scale.barWidth, 17);
});

test('Y-axis adapts tightly across every history range, including long periods', () => {
  const { getYAxisScale } = require('../homebridge-ui/public/chart-layout');
  const cases = [
    ['day', 80, 80],
    ['week', 220, 240],
    ['month', 2200, 2400],
    ['sixty', 2200, 2400],
    ['quarter', 2200, 2400],
    ['halfyear', 11000, 12000],
    ['year', 38000, 40000],
  ];
  for (const [range, maxBucketValue, expectedAxisMax] of cases) {
    const axis = getYAxisScale(maxBucketValue);
    assert.equal(axis.max, expectedAxisMax, range + ' axis upper bound');
    assert.equal(axis.ticks.length, 5, range + ' tick count');
    assert.equal(axis.ticks[0], 0, range + ' zero baseline');
    assert.equal(axis.ticks[4], axis.max, range + ' top tick');
    assert.ok(maxBucketValue / axis.max >= 0.9, range + ' should use at least 90% of plot height');
  }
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


test('Y-axis label lane grows only to the measured label width without added edge gutters', () => {
  const narrow = getChartLayout('day', 900, 30);
  const wide = getChartLayout('day', 900, 60);
  assert.equal(narrow.left, 44.5);
  assert.equal(wide.left, 74.5);
  assert.equal(narrow.right, 8);
  assert.equal(wide.right, 8);
  const barInset = (wide.pointSpacing - wide.barWidth) / 2;
  assert.equal(wide.left + barInset - (8 + 60), 8);
});


test('chart axis labels use enlarged consistent fonts and a shared bottom baseline', () => {
  const html = fs.readFileSync(path.join(__dirname, '../homebridge-ui/public/index.html'), 'utf8');
  assert.ok(html.includes('#chart-frame .chart-y-axis-overlay .chart-label{fill:var(--tapo-chart-text);fill-opacity:.94;font-size:10px}'));
  assert.match(html, /measureContext\.font = '10px ' \+ labelFontFamily;/);
  assert.ok(html.includes('#chart-frame .chart-y-axis-overlay{position:absolute;left:0;top:0;z-index:3;display:block;height:300px;pointer-events:none;background:transparent}'));
  assert.ok(html.includes(':root{--tapo-chart-text:#000;--tapo-dashboard-label:#212529;--tapo-muted-text:#5c636a;--tapo-chart-boundary:#d97706;--tapo-chart-month-boundary:#0d6efd;--tapo-chart-accent:#0d6efd;--tapo-energy-value:#000}'));
  assert.ok(!html.includes('--tapo-selection-outline'));
  assert.ok(html.includes('#chart .bar.is-selected{fill:var(--tapo-chart-bar-selected,#198754)}'));
  assert.ok(html.includes('#chart .bar:focus{outline:none}'));
  assert.ok(!html.includes('--tapo-value-outline'));
  assert.ok(!html.includes('--tapo-value-orange'));
  assert.ok(!html.includes('color:var(--tapo-value-orange)'));
  assert.ok(!html.includes('fill:var(--tapo-value-orange)'));
  assert.ok(!html.includes('-webkit-text-stroke'));
  assert.ok(!html.includes('paint-order:stroke'));
  assert.ok(html.includes('body.dark-mode,body[class*="dark-mode"],html.dark-mode,html[class*="dark-mode"],[data-bs-theme="dark"]{--tapo-chart-text:#fff;--tapo-dashboard-label:#fff;--tapo-muted-text:#c1c6cc;--tapo-chart-boundary:#ffb74d;--tapo-chart-month-boundary:#6ea8fe;--tapo-chart-accent:#6ea8fe;--tapo-energy-value:#fff}'));
  assert.ok(html.includes('.container-fluid .text-muted,.container-fluid .form-text{color:var(--tapo-muted-text)!important}'));
  assert.ok(html.includes('#dashboard>.row.g-3.mb-4 .card-body>.text-muted,\n#dashboard>.row.g-3.mb-4 .card-body>.small.text-muted{color:var(--tapo-dashboard-label)!important}'));
  assert.ok(html.includes('#chart .chart-label{fill:var(--tapo-chart-text);fill-opacity:.94;font-size:14px}'));
  assert.ok(html.includes('#chart .axis-label{fill:var(--tapo-chart-text);fill-opacity:.94;font-size:12px!important;font-family:inherit;cursor:pointer;pointer-events:all;outline:none}#chart .axis-label.is-selected,#chart .axis-label.is-selected.is-week-boundary,#chart .axis-label.is-selected.is-month-boundary{fill:var(--tapo-energy-value)!important;font-weight:700}#chart .axis-label:focus{font-weight:700;text-decoration:none}'));
  assert.ok(html.includes("for (const label of svg.querySelectorAll('.axis-label'))"));
  assert.ok(html.includes("label.classList.toggle('is-selected', selected)"));
  assert.ok(!html.includes('text-decoration:underline'));
  assert.ok(html.includes("label.setAttribute('aria-pressed', selected ? 'true' : 'false')"));
  assert.ok(html.includes('#chart-detail-energy{font-size:1.15rem;color:var(--tapo-energy-value)!important;white-space:nowrap}'));
  assert.ok(html.includes('#chart-viewport{width:100%;max-width:100%;min-height:300px;'));
  assert.ok(html.includes('#chart-detail{min-height:6.25rem;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center}'));
  assert.ok(html.includes('const chartTimeZone = result.timeZone || dashboard?.timeZone || undefined;'));
  assert.ok(html.includes('#chart .selected-value{fill:var(--tapo-energy-value);'));
  assert.ok(html.includes('#power,#total,#today,#month,#period-energy,#chart-detail-energy{color:var(--tapo-energy-value)!important}'));
  assert.ok(html.includes('date, result.range, timeZoneOptions, previousDate, new Date(point.endAt)'));
  assert.ok(!html.includes('stroke:var(--tapo-selection-outline)'));
  assert.ok(!html.includes('#chart .bar.is-selected{fill:var(--tapo-chart-bar-selected,#198754);stroke'));
  assert.ok(html.includes("label.classList.toggle('is-selected', selected)"));
  assert.ok(html.includes('#chart .selected-value{fill:var(--tapo-energy-value);font-size:12px;font-weight:700;pointer-events:none}'));
  assert.ok(html.includes('#chart .axis-label.is-week-boundary{fill:var(--tapo-chart-boundary)!important;font-weight:700}\n#chart .axis-label.is-month-boundary{fill:var(--tapo-chart-month-boundary)!important;font-weight:700}'));
  assert.ok(html.includes("const barCenterX = index => left + index * pointSpacing + pointSpacing / 2;"));
  assert.ok(html.includes("const labelX = barCenterX(index);"));
  assert.ok(html.includes("const center = barCenterX(index);"));
  assert.ok(html.includes("const labelY = height - bottom + (result.range === 'year' ? 14 : 20);"));
  assert.ok(html.includes("label.setAttribute('x', '0');"));
  assert.ok(html.includes("label.setAttribute('y', '0');"));
  assert.ok(html.includes("const labelAnchor = result.range === 'year' ? 'end' : 'middle';"));
  assert.ok(html.includes("label.setAttribute('text-anchor', labelAnchor);"));
  assert.ok(html.includes("label.setAttribute('dominant-baseline', 'middle');"));
  assert.ok(html.includes("return Math.max(12, barTop - 12);"));
  assert.ok(html.includes("label.setAttribute('transform', 'translate(' + labelX + ' ' + labelY + ') rotate(-90)');"));
  assert.ok(html.includes("const labelX = barCenterX(index);"));
  assert.ok(html.includes("const labelY = height - bottom + (result.range === 'year' ? 14 : 20);"));
  assert.ok(html.includes("#chart .axis-label.is-selected,#chart .axis-label.is-selected.is-week-boundary,#chart .axis-label.is-selected.is-month-boundary{fill:var(--tapo-energy-value)!important;font-weight:700}"));
  assert.ok(html.includes("label.setAttribute('role', 'button');"));
  assert.ok(html.includes("label.setAttribute('tabindex', '0');"));
  assert.ok(html.includes("label.addEventListener('click', () => describePoint(index));"));
  assert.ok(html.includes("label.addEventListener('keydown', event =>"));
  assert.ok(html.includes("#chart .axis-label{fill:var(--tapo-chart-text);fill-opacity:.94;font-size:12px!important;font-family:inherit;cursor:pointer;pointer-events:all;outline:none}"));
  assert.ok(html.includes("#chart .bar:focus{outline:none}"));
  assert.ok(!html.includes("--tapo-selection-outline"));
  assert.ok(!html.includes("stroke:var(--tapo-selection-outline)"));
  assert.ok(html.includes("for (let index = 0; index < bucketCount; index += tickEvery)"));
  assert.ok(html.includes("label.setAttribute('y', yy - 3);"));
  assert.ok(html.includes("result.range === 'halfyear'"));
  assert.ok(html.includes("label.textContent = window.TapoChartLayout.formatAxisLabel(date, result.range, timeZoneOptions, previousDate, new Date(point.endAt));"));
  assert.ok(html.includes(": new Date(date.getTime() - 60 * 60 * 1000);"));
  assert.ok(html.includes("window.TapoChartLayout.getAxisLabelClass("));
  assert.ok(html.includes("label.classList.add(boundaryClass)"));
  assert.ok(html.includes('#chart .axis-label.is-week-boundary{fill:var(--tapo-chart-boundary)!important;font-weight:700}'));
  assert.ok(html.includes('#chart .axis-label.is-month-boundary{fill:var(--tapo-chart-month-boundary)!important;font-weight:700}'));
  assert.ok(html.includes("viewport.dataset.timeZone = chartTimeZone || '';"));
  assert.ok(html.includes("title.textContent = new Date(point.at).toLocaleString('ru-RU', timeZoneOptions)"));
  assert.ok(html.includes("window.TapoChartLayout.formatAxisLabel(date, result.range, timeZoneOptions, previousDate, new Date(point.endAt))"));
  assert.ok(!html.includes("label.setAttribute('y', height - 31);"));
});


test('year chart labels show abbreviated Russian month names at the shared axis font size', () => {
  const { getChartLayout, formatYearMonthLabel } = require('../homebridge-ui/public/chart-layout');
  const year = getChartLayout('year', 900, 50);
  assert.equal(year.bucketCount, 12);
  assert.equal(year.bottom, 84);
  assert.equal(year.width, 900);
  assert.ok(year.pointSpacing > 20);
  const months = Array.from({ length: 12 }, (_, month) =>
    formatYearMonthLabel(new Date(Date.UTC(2026, month, 15)), { timeZone: 'UTC' }));
  assert.deepEqual(months, [
    'янв.', 'февр.', 'март', 'апр.', 'май', 'июнь',
    'июль', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.',
  ]);
  const html = fs.readFileSync(path.join(__dirname, '../homebridge-ui/public/index.html'), 'utf8');
  assert.ok(html.includes("const barCenterX = index => left + index * pointSpacing + pointSpacing / 2;"));
  assert.ok(html.includes("const labelX = barCenterX(index);"));
  assert.ok(html.includes("const center = barCenterX(index);"));
  assert.ok(html.includes("const labelY = height - bottom + (result.range === 'year' ? 14 : 20);"));
  assert.ok(html.includes("const labelAnchor = result.range === 'year' ? 'end' : 'middle';"));
  assert.ok(html.includes("label.setAttribute('text-anchor', labelAnchor);"));
  assert.ok(html.includes("label.setAttribute('transform', 'translate(' + labelX + ' ' + labelY + ') rotate(-90)');"));
  assert.ok(html.includes("#chart .axis-label.is-selected,#chart .axis-label.is-selected.is-week-boundary,#chart .axis-label.is-selected.is-month-boundary{fill:var(--tapo-energy-value)!important;font-weight:700}"));
  assert.ok(html.includes("label.textContent = window.TapoChartLayout.formatAxisLabel(date, result.range, timeZoneOptions, previousDate, new Date(point.endAt));"));
});
