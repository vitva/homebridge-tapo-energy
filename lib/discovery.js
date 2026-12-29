'use strict';
// Tapo UDP discovery (port 20002), based on pirates-killer/homebridge-tapo-hub (Apache-2.0).
const dgram = require('node:dgram');
const os = require('node:os');
const TAPO_PORT = 20002;
const PROBE = Buffer.from('020000010000000000000000463cb5d3', 'hex');
function interfaces() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) {
    if (i.family !== 'IPv4' || i.internal) continue;
    const ip = i.address.split('.').map(Number), mask = i.netmask.split('.').map(Number);
    out.push({ address: i.address, broadcast: ip.map((b,k) => (b & mask[k]) | (~mask[k] & 255)).join('.') });
  }
  return out;
}
function isTapoHub(device) {
  const type = String(device?.type || device?.device_type || '').toUpperCase();
  const model = String(device?.model || device?.device_model || '')
    .toUpperCase().replace(/\s+/g, '').replace(/\(.*\)$/, '');
  // H100/H200 are hubs, not energy meters. Also reject any device explicitly
  // identified by Tapo as a hub, even if its model string is unfamiliar.
  return type.includes('HUB') || /^(?:TAPO)?H(?:100|200)$/.test(model);
}
function parseTapo(msg, ip) {
  let json; try { json = JSON.parse(msg.subarray(16).toString()); } catch { return null; }
  const r = json && (json.result || json); if (!r || !r.device_id) return null;
  const s = r.mgt_encrypt_schm || {};
  const tpap = r.tpap && typeof r.tpap === 'object' ? r.tpap : null;
  const protocol = s.encrypt_type === 'KLAP' ? 'klap'
    : (s.encrypt_type === 'TPAP' || tpap) ? 'tpap'
      : String(s.encrypt_type || 'unknown').toLowerCase();
  const secure = tpap ? Number(tpap.tls) > 0 : Boolean(s.is_support_https);
  const device = {
    id: r.device_id, ip: r.ip || ip, mac: String(r.mac || '').toUpperCase(), owner: String(r.owner || '').toUpperCase(),
    type: r.device_type || '', model: String(r.device_model || '').replace(/\(.*\)$/, ''),
    protocol, port: Number(tpap?.port) || s.http_port || (protocol === 'tpap' && secure ? 443 : 80),
    https: secure, loginVersion: Number(s.lv) || 1, nickname: r.nickname || '',
    ...(tpap && Array.isArray(tpap.pake) ? { pake: tpap.pake, userHash: Number(tpap.user_hash_type) || 0 } : {}),
  };
  return device;
}
function discover({ timeoutMs = 3000, hosts = [], sweep = false } = {}) {
  return new Promise(resolve => {
    const found = new Map(), sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let closed = false;
    sock.on('message', (msg, info) => {
      if (info.port !== TAPO_PORT) return;
      const d = parseTapo(msg, info.address); if (d) found.set(d.id, d);
    });
    sock.on('error', () => {});
    sock.bind(0, async () => {
      try { sock.setBroadcast(true); } catch {}
      const targets = new Set(['255.255.255.255', ...interfaces().map(x => x.broadcast), ...hosts]);
      const send = host => new Promise(r => { if (closed) return r(); try { sock.send(PROBE, TAPO_PORT, host, r); } catch { r(); } });
      for (let round=0; round<3 && !closed; round++) {
        for (const host of targets) await send(host);
        if (round === 0 && sweep) {
          for (const i of interfaces()) {
            const base = i.address.split('.').slice(0,3).join('.');
            for (let n=1; n<255; n++) await send(`${base}.${n}`);
          }
        }
        await new Promise(r => setTimeout(r, Math.min(500, timeoutMs/4)));
      }
    });
    setTimeout(() => { closed = true; try { sock.close(); } catch {} resolve([...found.values()]); }, timeoutMs);
  });
}
module.exports = { discover, parseTapo, isTapoHub };
