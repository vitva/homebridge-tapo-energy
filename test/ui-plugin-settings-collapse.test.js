'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('dashboard heading is simplified and the lower plugin sections are collapsed by default', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'index.html'), 'utf8');

  assert.ok(html.includes('<h5 class="mb-3">Общий счётчик электроэнергии</h5>'));
  
  const periodLabel = html.indexOf('Потребление за период');
  const archiveCount = html.indexOf('id="history-summary"');
  const chartViewport = html.indexOf('id="chart-viewport"');
  const chartPosition = html.indexOf('id="chart-position"');
  const chartCaption = html.indexOf('id="chart-caption"');
  const chartDetail = html.indexOf('id="chart-detail"');
  const deviceTable = html.indexOf('<tbody id="devices"></tbody>');
  assert.ok(chartViewport >= 0 && periodLabel > chartViewport && archiveCount > periodLabel &&
    chartPosition > archiveCount && chartCaption > chartPosition,
    'period consumption, archive count and latest-data position are displayed below the chart and before its caption');
  assert.ok(chartDetail > chartCaption && chartDetail < deviceTable,
    'selected interval card is moved above the devices table');
  assert.ok(html.indexOf('for="period"') < chartCaption && html.indexOf('for="device-filter"') < chartCaption,
    'period and device filters are placed above the chart caption');
  assert.ok(html.indexOf('id="export"') > chartCaption,
    'archive download remains in its existing section after the chart card');
  assert.ok(!html.includes('chart-latest') && !html.includes('К последним данным'),
    'the jump-to-latest button is removed');
  assert.ok(!html.includes('>Tapo Energy</h3>'));
  assert.ok(!html.includes('Локальная статистика устройств и общий счётчик электроэнергии'));

  const detailsStart = html.indexOf('<details id="plugin-settings"');
  const summary = html.indexOf('<summary class="h5 mb-0">Настройки плагина</summary>');
  const deviceTable = html.indexOf('<tbody id="devices"></tbody>');
  const maintenance = html.indexOf('id="reset-accumulation"');
  const settings = html.indexOf('id="settings-form"');
  const detailsEnd = html.indexOf('</details>', detailsStart);

  assert.ok(detailsStart >= 0, 'collapsible plugin settings section exists');
  assert.ok(summary > detailsStart, 'section is labelled Настройки плагина');
  assert.ok(!html.slice(detailsStart, summary).includes(' open'), 'details is collapsed by default');
  assert.ok(deviceTable > summary && deviceTable < detailsEnd, 'device table is inside collapsible section');
  assert.ok(maintenance > summary && maintenance < detailsEnd, 'maintenance controls are inside collapsible section');
  assert.ok(settings > summary && settings < detailsEnd, 'plugin configuration is inside collapsible section');
  assert.ok(detailsEnd > settings, 'collapsible section closes after plugin settings');
});
