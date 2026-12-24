'use strict';
const http = require('node:http');
const agent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 10000 });
function httpPost(url, body, { cookie, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST', agent,
      headers: { 'Content-Length': body.length, ...(cookie ? { Cookie: cookie } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, body: Buffer.concat(chunks), setCookie: [].concat(res.headers['set-cookie'] || [])[0] });
      });
      res.on('error', err => { clearTimeout(timer); reject(err); });
    });
    const timer = setTimeout(() => {
      const err = new Error(`No answer within ${timeoutMs} ms`); err.code = 'ETIMEDOUT'; req.destroy(err);
    }, timeoutMs);
    req.on('error', err => { clearTimeout(timer); reject(err); });
    req.end(body);
  });
}
module.exports = { httpPost };
