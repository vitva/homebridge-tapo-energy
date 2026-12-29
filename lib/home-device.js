'use strict';
const { getChildDevices, controlChild } = require('./hub-client');

function decode(value) {
  if (typeof value !== 'string' || !value) return value || '';
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const printable = !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(decoded);
    return /^[A-Za-z0-9+/=]+$/.test(value) && !decoded.includes(String.fromCharCode(0xfffd)) && printable ? decoded : value;
  } catch { return value; }
}

function kindOf(rec = {}) {
  const type = String(rec.type || '').toUpperCase();
  const model = String(rec.model || '').toUpperCase();
  const category = String(rec.category || '').toLowerCase();
  if (type.includes('HUB') || /^H\d{3}/.test(model)) return 'hub';
  if (type.includes('CAMERA')) return 'camera';
  if (category.includes('button') || /^S200/.test(model)) return 'button';
  if (category.includes('motion') || /^T100/.test(model)) return 'motion';
  if (category.includes('contact') || /^T110/.test(model)) return 'contact';
  if (category.includes('water-leak') || category.includes('water_leak') || /^T300/.test(model)) return 'leak';
  if (category.includes('temp-hmdt') || /^T31[05]/.test(model)) return 'climate';
  if (category.includes('presence')) return 'presence';
  if (type.includes('BULB') || /^L\d/.test(model)) return 'bulb';
  if (type.includes('PLUG') || /^P\d/.test(model)) return 'plug';
  if (type.includes('SWITCH') || /^S5|^S1/.test(model)) return 'switch';
  return 'unknown';
}

class HomeDevice {
  constructor(rec, transport) {
    this.rec = { ...rec };
    Object.assign(this, rec);
    this.id = rec.id;
    this.kind = kindOf(rec);
    this.transport = transport;
    this.info = null;
    this.ready = false;
    this.children = [];
  }
  update(rec) { Object.assign(this.rec, rec); Object.assign(this, rec); this.kind = kindOf(this.rec); this.transport.setHost(rec.ip); }
  async request(method, params, options = {}) {
    const response = await this.transport.send(params === undefined ? { method } : { method, params }, options);
    if (!response || response.error_code !== 0) throw new Error(`${method}: device error ${response?.error_code ?? 'empty response'}`);
    return response.result || {};
  }
  async getInfo() {
    const info = await this.request('get_device_info');
    info.nickname = decode(info.nickname);
    this.info = info;
    return info;
  }
  setInfo(params, options = {}) { return this.request('set_device_info', params, options); }
  getChildren() { return getChildDevices(this.transport); }
  async childRequest(childId, method, params, options = { priority: 'control' }) { return controlChild(this.transport, childId, method, params, options); }
  async triggerLogs(childId, pageSize = 5) {
    const result = await this.childRequest(childId, 'get_trigger_logs', { page_size: pageSize, start_id: 0 });
    return result.logs || [];
  }
}

function createHomeDevice(rec, transport) { return new HomeDevice(rec, transport); }

module.exports = { HomeDevice, createHomeDevice, kindOf, decode };
