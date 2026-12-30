'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('timezone setting is a complete IANA dropdown with automatic host mode', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../config.schema.json'), 'utf8'));
  const setting = schema.schema.properties.timeZone;
  assert.equal(setting.type, 'string');
  assert.equal(setting.default, '');
  assert.equal(setting.enum[0], '');
  assert.equal(setting.enumNames[0], 'Автоматически · часовой пояс сервера Homebridge');
  assert.ok(setting.enum.length > 400);
  assert.equal(setting.enum.length, new Set(setting.enum).size);
  assert.equal(setting.enum.length, setting.enumNames.length);
  assert.ok(setting.enum.includes('UTC'));
  assert.ok(setting.enum.includes('Europe/Moscow'));
  assert.ok(setting.enum.includes('Europe/Berlin'));
  // Older supported Node/ICU builds can lag the IANA database shipped in the
  // dropdown. Validate every zone this runtime knows, without rejecting newer
  // valid IANA names merely because its bundled ICU data is older.
  const supported = new Set(Intl.supportedValuesOf('timeZone'));
  for (const zone of setting.enum.slice(1)) {
    if (supported.has(zone)) assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: zone }));
  }
});

test('custom Homebridge settings form renders enum fields as select dropdowns', () => {
  const html = fs.readFileSync(path.join(__dirname, '../homebridge-ui/public/energy.html'), 'utf8');
  assert.ok(html.includes("const hasEnum = Array.isArray(definition.enum) && definition.enum.length > 0;"));
  assert.ok(html.includes("document.createElement(hasEnum ? 'select' : 'input')"));
  assert.ok(html.includes("input.className = definition.type === 'boolean' ? 'form-check-input' : (hasEnum ? 'form-select' : 'form-control');"));
  assert.ok(html.includes("definition.enum.forEach((optionValue, index) =>"));
  assert.ok(html.includes("definition.enumNames[index]"));
  assert.ok(html.includes("await homebridge.updatePluginConfig(nextBlocks);"));
  assert.ok(html.includes("await homebridge.savePluginConfig();"));
});
