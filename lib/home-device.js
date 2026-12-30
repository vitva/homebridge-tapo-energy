'use strict';
const { getChildDevices, controlChild } = require('./hub-client');

function decode(value) {
  if (typeof value !== 'string' || !value) return value || '';
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const printable = !Array.from(decoded).some(char => {
      const code = char.charCodeAt(0);
      return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127;
    });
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
  update(rec) { Object.assign(this.rec, rec); Object.assign(this, rec); this.kind = kindOf(this.rec); this.transport.setHost(rec.ip, rec.port || this.transport.port); if ('tls' in this.transport && typeof rec.https === 'boolean') this.transport.tls = rec.https; }
  async request(method, params, options = {}) {
    const response = await this.transport.send(params === undefined ? { method } : { method, params }, options);
    if (!response || response.error_code !== 0) {
      const error = new Error(`${method}: device error ${response?.error_code ?? 'empty response'}`);
      if (typeof response?.error_code === 'number') error.code = response.error_code;
      throw error;
    }
    return response.result || {};
  }
  async getInfo() {
    const info = await this.request('get_device_info');
    info.nickname = decode(info.nickname);
    this.info = info;
    return info;
  }
  setInfo(params, options = {}) { return this.request('set_device_info', params, options); }
  /** Start or stop the built-in H100 siren. */
  // Siren control must overtake queued telemetry/background reads on the per-device transport.
  soundAlarm(on) { return on ? this.request('play_alarm', {}, { priority: 'control' }) : this.request('stop_alarm', undefined, { priority: 'control' }); }
  getChildren() { return getChildDevices(this.transport); }
  async childRequest(childId, method, params, options = { priority: 'control' }) {
    return controlChild(this.transport, childId, method, params, options);
  }
  /**
   * Read or write one relay using the envelope used by the Tapo app.
   * Some firmware accepts multipleRequest, others only individual control_child calls.
   * Learn the working form separately for reads and writes; never retry a network failure
   * as a protocol fallback.
   */
  async childCall(childId, requests, { partial = false } = {}) {
    if (!Array.isArray(requests) || !requests.length) return [];
    const use = requests.every(r => String(r.method).startsWith('get_')) ? 'read' : 'write';
    this.childForms = this.childForms || {};
    const forms = this.childForms[use] === 'single' ? ['single', 'multiple'] : ['multiple', 'single'];
    let first = null;
    for (const form of forms) {
      try {
        let answers;
        if (form === 'multiple') {
          const result = await this.request('control_child', {
            device_id: childId,
            requestData: { method: 'multipleRequest', params: { requests } },
          }, { priority: use === 'write' ? 'control' : 'background' });
          const nested = result.responseData || {};
          if (nested.error_code !== undefined && nested.error_code !== 0) {
            const error = new Error(`control_child: device error ${nested.error_code}`);
            if (typeof nested.error_code === 'number') error.code = nested.error_code;
            throw error;
          }
          const list = nested.result?.responses;
          if (!Array.isArray(list)) {
            const error = new Error('control_child: unexpected multipleRequest answer');
            error.code = -1;
            throw error;
          }
          answers = requests.map((q, i) => {
            const a = list.find(x => x.method === q.method) || list[i] || {};
            return { method: q.method, error_code: a.error_code ?? (a.method ? 0 : -1), result: a.result };
          });
        } else {
          answers = [];
          for (const q of requests) {
            try {
              const result = await this.childRequest(childId, q.method, q.params,
                { priority: use === 'write' ? 'control' : 'background' });
              answers.push({ method: q.method, error_code: 0, result });
            } catch (error) {
              if (typeof error.code !== 'number') throw error;
              answers.push({ method: q.method, error_code: error.code });
            }
          }
        }
        const bad = answers.filter(a => a.error_code !== 0);
        if (bad.length && (!partial || bad.length === answers.length)) {
          const error = new Error(`${bad[0].method}: device error ${bad[0].error_code}`);
          if (typeof bad[0].error_code === 'number') error.code = bad[0].error_code;
          throw error;
        }
        this.childForms[use] = form;
        if (this.trace) this.trace({ childId, requests, form, answer: answers });
        return answers;
      } catch (error) {
        if (this.trace) this.trace({ childId, requests, form, error });
        if (typeof error.code !== 'number') throw error;
        first = first || error;
      }
    }
    throw first || new Error('child request failed');
  }
  async triggerLogs(childId, pageSize = 5) {
    const result = await this.childRequest(childId, 'get_trigger_logs', { page_size: pageSize, start_id: 0 });
    return result.logs || [];
  }
}

function createHomeDevice(rec, transport) { return new HomeDevice(rec, transport); }

module.exports = { HomeDevice, createHomeDevice, kindOf, decode };
