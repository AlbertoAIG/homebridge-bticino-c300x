'use strict';

const http = require('http');

class AgentApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'AgentApiError';
    this.status = status;
    this.body = body;
    this.code = body && typeof body === 'object' ? body.error : undefined;
  }
}

/**
 * Small client for the HTTP API of memphi2's C300X native agent
 * (native_agent/API.md in ha-bticino-c300x). Only the routes that the
 * HomeKit bridge needs are wrapped here.
 */
class AgentClient {
  constructor({ host, port = 8091, token = '', timeoutMs = 6000, log }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.agent = new http.Agent({ keepAlive: false, maxSockets: 6 });
  }

  request(method, path, { body, timeoutMs, raw = false, headers = {} } = {}) {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const reqHeaders = { Accept: raw ? '*/*' : 'application/json', ...headers };
    if (this.token) {
      reqHeaders.Authorization = `Bearer ${this.token}`;
    }
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = payload.length;
    } else if (method !== 'GET') {
      // The agent refuses non-GET requests without a JSON content type
      // (cross-site protection), so always send one.
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = 2;
    }

    return new Promise((resolve, reject) => {
      const req = http.request({
        host: this.host,
        port: this.port,
        method,
        path,
        headers: reqHeaders,
        agent: this.agent,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] || '');
          let parsed = buffer;
          if (!raw || contentType.includes('json')) {
            try {
              parsed = buffer.length ? JSON.parse(buffer.toString('utf8')) : {};
            } catch (e) {
              parsed = { ok: false, error: 'invalid_json', text: buffer.toString('utf8').slice(0, 200) };
            }
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(raw ? { status: res.statusCode, headers: res.headers, body: parsed } : parsed);
          } else {
            const code = parsed && parsed.error ? parsed.error : `http_${res.statusCode}`;
            reject(new AgentApiError(`${method} ${path} -> HTTP ${res.statusCode} ${code}`, res.statusCode, parsed));
          }
        });
        res.on('error', reject);
      });
      req.setTimeout(timeoutMs || this.timeoutMs, () => {
        req.destroy(new AgentApiError(`${method} ${path} timed out`, 0, null));
      });
      req.on('error', (err) => reject(err instanceof AgentApiError ? err : new AgentApiError(`${method} ${path}: ${err.message}`, 0, null)));
      if (payload) {
        req.write(payload);
      } else if (method !== 'GET') {
        req.write('{}');
      }
      req.end();
    });
  }

  // --- Health and metadata -------------------------------------------------
  health() { return this.request('GET', '/api/v1/health', { timeoutMs: 3000 }); }
  capabilities() { return this.request('GET', '/api/v1/capabilities'); }
  outdoorUnits() { return this.request('GET', '/api/v1/outdoor-units'); }
  calls(timeoutMs) { return this.request('GET', '/api/v1/calls', { timeoutMs }); }
  recentEvents(timeoutMs) { return this.request('GET', '/api/v1/events/recent', { timeoutMs }); }
  videoStatus() { return this.request('GET', '/api/v1/video/doorbell/status'); }
  ringStatus() { return this.request('GET', '/api/v1/calls/doorbell/status'); }

  // --- Events ---------------------------------------------------------------
  subscriptions() { return this.request('GET', '/api/v1/events/subscriptions'); }
  subscribe(callbackUrl, token, events) {
    return this.request('POST', '/api/v1/events/subscriptions', {
      body: { callback_url: callbackUrl, token, events },
    });
  }

  // --- Doors and lights -----------------------------------------------------
  unlockUnit(unitId, callId) {
    const body = callId ? { call_id: callId } : undefined;
    return this.request('POST', `/api/v1/outdoor-units/${encodeURIComponent(unitId)}/actions/unlock`, { body });
  }
  unlockDefaultLock() { return this.request('POST', '/api/v1/locks/default/actions/unlock'); }
  stairLight(address) {
    return this.request('POST', '/api/v1/stair-light/actions/activate', {
      body: address ? { address } : undefined,
    });
  }

  // --- Calls and media -----------------------------------------------------
  answer(callId) { return this.request('POST', `/api/v1/calls/${encodeURIComponent(callId)}/actions/answer`, { timeoutMs: 10000 }); }
  hangup(callId) { return this.request('POST', `/api/v1/calls/${encodeURIComponent(callId)}/actions/hangup`, { timeoutMs: 10000 }); }
  activateVideo({ audio = true, unit } = {}) {
    const body = { audio };
    if (unit) {
      body.unit = unit;
    }
    return this.request('POST', '/api/v1/video/doorbell/actions/activate', { body, timeoutMs: 12000 });
  }
  stopVideo() { return this.request('POST', '/api/v1/video/doorbell/actions/stop', { timeoutMs: 8000 }); }

  /** BMP of the station's video plane (works while the station shows video, e.g. during a ring). */
  framebufferSnapshot(width, height) {
    const query = width && height ? `?width=${width}&height=${height}` : '';
    return this.request('GET', `/api/v1/video/doorbell/snapshot${query}`, { raw: true, timeoutMs: 5000 });
  }
  /** H.264 IDR (Annex B) of the active ring, when the ring runs in High resolution. */
  ringHighSnapshot() {
    return this.request('GET', '/api/v1/video/doorbell/snapshot/high', { raw: true, timeoutMs: 5000 });
  }
}

module.exports = { AgentClient, AgentApiError };
