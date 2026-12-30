'use strict';

function decodeTapoText(value) {
  if (typeof value !== 'string' || !value) return value || '';
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    return /^[A-Za-z0-9+/=]+$/.test(value) && !decoded.includes('\ufffd') ? decoded : value;
  } catch {
    return value;
  }
}

async function request(transport, method, params, options = {}) {
  const response = await transport.send(params === undefined ? { method } : { method, params }, options);
  if (!response || response.error_code !== 0) {
    const error = new Error(`${method}: device error ${response?.error_code ?? 'empty response'}`);
    if (typeof response?.error_code === 'number') error.code = response.error_code;
    throw error;
  }
  return response.result || {};
}

/** Read all H100 child records; the API is paginated and returns child status separately. */
async function getChildDevices(transport, { maxPages = 10 } = {}) {
  const children = [];
  let startIndex = 0;
  for (let page = 0; page < maxPages; page++) {
    const result = await request(transport, 'get_child_device_list', { start_index: startIndex });
    const batch = Array.isArray(result.child_device_list) ? result.child_device_list : [];
    for (const child of batch) {
      if (!child || typeof child.device_id !== 'string' || !child.device_id) continue;
      children.push({
        ...child,
        nickname: decodeTapoText(child.nickname),
        online: child.status !== 'offline',
      });
    }
    startIndex += batch.length;
    const total = Number(result.sum);
    children.complete = Number.isFinite(total) ? startIndex >= total : !batch.length;
    if (!batch.length || children.complete) break;
  }
  if (children.complete !== true) children.complete = false;
  return children;
}

/** Send a command to a child through its parent hub, checking both response envelopes. */
async function controlChild(transport, childId, method, params, options = { priority: 'control' }) {
  if (typeof childId !== 'string' || !childId) throw new TypeError('childId is required');
  const result = await request(transport, 'control_child', {
    device_id: childId,
    requestData: params === undefined ? { method } : { method, params },
  }, options);
  const nested = result.responseData || {};
  if (nested.error_code !== undefined && nested.error_code !== 0) {
    const error = new Error(`${method} (child): device error ${nested.error_code}`);
    if (typeof nested.error_code === 'number') error.code = nested.error_code;
    throw error;
  }
  return nested.result || {};
}

module.exports = { decodeTapoText, getChildDevices, controlChild };
