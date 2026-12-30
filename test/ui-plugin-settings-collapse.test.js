'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('dashboard heading is simplified and the lower plugin sections are collapsed by default', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'homebridge-ui', 'public', 'energy.html'), 'utf8');

  assert.ok(html.includes('<h5 class="mb-3">Общий счётчик электроэнергии</h5>'));
  
  const periodLabel = html.indexOf('Потребление за выбранный период');
  const chartViewport = html.indexOf('id="chart-viewport"');
  const chartPosition = html.indexOf('id="chart-position"');
  const chartCaption = html.indexOf('id="chart-caption"');
  const chartDetail = html.indexOf('id="chart-detail"');
  const deviceTable = html.indexOf('<tbody id="devices"></tbody>');
  assert.ok(chartViewport >= 0 && periodLabel > chartViewport && chartPosition > periodLabel &&
    chartCaption > chartPosition,
    'selected-period consumption and latest-data position are displayed below the chart and before its caption');
  assert.ok(chartDetail >= 0 && chartDetail < chartViewport,
    'selected interval card is displayed immediately above the history chart');
  assert.ok(html.includes("new Option(tr('Все устройства'), '')") && !html.includes("new Option('Вся установка', '')"),
    'the device filter uses the label Все устройства for the all-devices option');
  assert.ok(html.includes('6 месяцев — по неделям') && !html.includes('180 дней — по неделям'),
    'the chart caption describes the six-month view as six months');
  assert.ok(html.includes('homebridge.i18nCurrentLang') && html.includes('window.TapoLocale = uiLocale'),
    'the custom UI detects the Homebridge language and sets the locale for formatting');
  assert.ok(html.includes("const deviceRow = document.createElement('tr')") &&
    html.includes('cell(deviceRow, tr(status)') && !html.includes("const tr = document.createElement('tr')"),
    'device table rows do not shadow the locale translation function');
  assert.ok(html.includes("$('period-energy').textContent = kwh(result.energyWh);"),
    'period energy is displayed without the За период prefix');
  assert.ok(!html.includes('history-summary') && !html.includes('записей в архиве') &&
    !html.includes('chart-detail-samples'),
    'archive record count and its helper line are completely removed');
  assert.ok(html.includes('.chart-selection{width:100%;') && html.includes('#chart-detail{min-height:0;') && html.includes('padding:.45rem .75rem;') && html.includes("tr('с')") && html.includes("tr('до')") && html.includes("tr('часов')") && html.includes("minute: '2-digit'") && html.includes('chart-selection-heading') && html.indexOf('id="chart-detail-energy"') < html.indexOf('id="chart-detail-period"') &&
    !html.includes('border-left:4px solid var(--bs-primary)'),
    'selected interval card is wider, more compact vertically, localized, and has no blue left stripe');
  assert.ok(html.includes('#dashboard>.row.g-3.mb-4 .card{background:var(--tapo-selection-bg)'),
    'general energy counters use the selected interval card fill');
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
  const maintenance = html.indexOf('id="reset-accumulation"');
  const settings = html.indexOf('id="settings-form"');
  const detailsEnd = html.indexOf('</details>', detailsStart);

  assert.ok(detailsStart >= 0, 'collapsible plugin settings section exists');
  assert.ok(summary > detailsStart, 'section is labelled Настройки плагина');
  assert.ok(deviceTable > summary && deviceTable < detailsEnd,
    'device table remains in its existing plugin settings section');
  assert.ok(!html.slice(detailsStart, summary).includes(' open'), 'details is collapsed by default');
  assert.ok(maintenance > summary && maintenance < detailsEnd, 'maintenance controls are inside collapsible section');
  assert.ok(settings > summary && settings < detailsEnd, 'plugin configuration is inside collapsible section');
  assert.ok(detailsEnd > settings, 'collapsible section closes after plugin settings');

  assert.ok(html.includes('#device-publication-list td{padding:.35rem .5rem;') &&
    html.includes('#device-publication-list .form-select{min-height:30px;') &&
    html.includes('@media(max-width:520px)'),
    'device publication controls use compact spacing and a phone-sized layout');
  assert.ok(html.includes("leak: [['leak', 'Датчик протечки']]") &&
    html.includes("climate: [['climate', 'Температура и влажность']]") &&
    html.includes("presence: [['presence', 'Датчик присутствия']]"),
    'H100 child sensor families can be selected in the publication UI');

  assert.ok(html.includes("publishAlarmSwitch.checked = pref.publishAlarmSwitch === true") &&
    html.includes("publishAlarmSwitch.disabled = selectedEntity !== 'alarm'") &&
    html.includes("if (controls.publishAlarmSwitch) item.publishAlarmSwitch = controls.publishAlarmSwitch.checked"),
    'the H100 automation switch is independently optional, only enabled for alarm mode, and persisted per hub');

  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.schema.json'), 'utf8'));
  const properties = schema.schema.properties;
  for (const key of ['name', 'email', 'password', 'hosts', 'pollSeconds', 'sweep', 'publishPower',
    'publishEnergy', 'publishElectricalSensorTest', 'companyName', 'meterName', 'accountName']) {
    assert.ok(properties[key].title && /[А-Яа-яЁё]/.test(properties[key].title),
      key + ' setting title is translated into Russian');
    if (properties[key].description) {
      assert.ok(/[А-Яа-яЁё]/.test(properties[key].description),
        key + ' setting description is translated into Russian');
    }
  }
});
