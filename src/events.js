'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const http = require('http');
const { EventEmitter } = require('events');

const WEBHOOK_PATH = '/c300x/events';
const WEBHOOK_EVENTS = [
  'doorbell.pressed',
  'call.caller_identified',
  'call.answered',
  'call.ended',
  'door.opened',
  'door.closed',
  'outdoor_units.changed',
  'agent.restarted',
];

/**
 * Turns the agent's call table and/or its push events into a few simple
 * events for the HomeKit side:
 *
 *   ring        { callId, pressSeq, unit }   a new press of the door bell
 *   unit        { callId, unit }             the caller's outdoor unit is known
 *   answered    { callId, by }
 *   ended       { callId }
 *   door        { unit, open }
 *   unitsChanged
 *   online / offline
 *
 * Two sources are supported:
 *
 * - "poll": reads GET /api/v1/calls every few hundred milliseconds. It works
 *   next to Home Assistant, because the agent keeps only ONE push
 *   subscription and Home Assistant renews its own every five minutes.
 * - "webhook": the agent pushes its events to an HTTP server in Homebridge.
 *   Instant, but it replaces the subscription of Home Assistant: use it only
 *   when Home Assistant no longer uses the agent. A slow poll stays on as a
 *   safety net.
 */
class AgentEvents extends EventEmitter {
  constructor({ client, log, mode = 'poll', pollIntervalMs = 300, webhookPort = 8581, webhookHost = '' }) {
    super();
    this.client = client;
    this.log = log;
    this.mode = mode;
    this.pollIntervalMs = Math.max(150, pollIntervalMs);
    this.webhookPort = webhookPort;
    this.webhookHost = webhookHost;
    this.webhookToken = crypto.randomBytes(24).toString('hex');
    this.seenPresses = new Map(); // "callId#pressSeq" -> timestamp
    this.calls = new Map(); // callId -> { state, unit, pressSeq }
    this.bootId = null;
    this.primed = false;
    this.online = null;
    this.failures = 0;
    this.stopped = false;
    this.timers = [];
  }

  async start() {
    if (this.mode === 'webhook') {
      await this.startWebhookServer();
      await this.subscribe().catch((err) => this.log.warn(`Event subscription failed: ${err.message}`));
      this.timers.push(setInterval(() => {
        this.subscribe().catch((err) => this.log.debug(`Event subscription renewal failed: ${err.message}`));
      }, 60 * 1000));
      // Safety net: a slower poll of the call table.
      this.pollIntervalMs = Math.max(this.pollIntervalMs, 1500);
    }
    this.pollLoop();
  }

  stop() {
    this.stopped = true;
    this.timers.forEach((t) => clearInterval(t));
    if (this.server) {
      this.server.close();
    }
  }

  // ---------------------------------------------------------------- polling
  async pollLoop() {
    while (!this.stopped) {
      const started = Date.now();
      try {
        const calls = await this.client.calls(Math.max(2000, this.pollIntervalMs * 4));
        this.setOnline(true);
        this.failures = 0;
        this.applyCallTable(calls);
      } catch (err) {
        this.failures++;
        if (this.failures === 3) {
          this.log.warn(`The C300X agent does not answer: ${err.message}`);
        }
        if (this.failures >= 3) {
          this.setOnline(false);
        }
      }
      const wait = this.failures >= 3 ? 5000 : Math.max(0, this.pollIntervalMs - (Date.now() - started));
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  setOnline(online) {
    if (this.online !== online) {
      this.online = online;
      this.emit(online ? 'online' : 'offline');
    }
  }

  applyCallTable(payload) {
    if (!payload || !Array.isArray(payload.calls)) {
      return;
    }
    if (payload.boot_id && payload.boot_id !== this.bootId) {
      if (this.bootId !== null) {
        this.log.info('The C300X agent restarted.');
        this.emit('agentRestarted');
      }
      this.bootId = payload.boot_id;
      this.calls.clear();
    }
    const firstRead = !this.primed;
    this.primed = true;

    for (const call of payload.calls) {
      if (!call || call.kind !== 'ring' || !call.call_id) {
        continue;
      }
      const known = this.calls.get(call.call_id);
      const pressSeq = Number(call.press_seq) || 1;
      const unit = typeof call.unit === 'string' && call.unit ? call.unit : null;
      const live = call.state === 'ringing' || call.state === 'answered';
      const fresh = typeof call.age_ms === 'number' ? call.age_ms < 15000 : true;

      if (!known) {
        this.calls.set(call.call_id, { state: call.state, unit, pressSeq, attribution: call.attribution });
        // On the very first read only a ring that is still young counts.
        if (live && (!firstRead || (call.state === 'ringing' && fresh))) {
          this.handleRing(call.call_id, pressSeq, unit);
        }
        if (unit) {
          this.emit('unit', { callId: call.call_id, unit, attribution: call.attribution });
        }
        continue;
      }
      if (pressSeq > known.pressSeq && live) {
        this.handleRing(call.call_id, pressSeq, unit);
      }
      if (unit && (unit !== known.unit || call.attribution !== known.attribution)) {
        this.emit('unit', { callId: call.call_id, unit, attribution: call.attribution });
      }
      known.attribution = call.attribution;
      if (call.state !== known.state) {
        if (call.state === 'answered') {
          this.emit('answered', { callId: call.call_id, by: call.answered_by || null });
        } else if (call.state === 'ended') {
          this.emit('ended', { callId: call.call_id });
        }
      }
      known.state = call.state;
      known.unit = unit || known.unit;
      known.pressSeq = Math.max(known.pressSeq, pressSeq);
    }
    // Forget calls the agent no longer lists.
    const listed = new Set(payload.calls.map((c) => c && c.call_id));
    for (const [id, known] of this.calls) {
      if (!listed.has(id)) {
        if (known.state !== 'ended') {
          this.emit('ended', { callId: id });
        }
        this.calls.delete(id);
      }
    }
  }

  handleRing(callId, pressSeq, unit) {
    const key = `${callId}#${pressSeq}`;
    if (this.seenPresses.has(key)) {
      return;
    }
    const now = Date.now();
    this.seenPresses.set(key, now);
    for (const [k, t] of this.seenPresses) {
      if (now - t > 10 * 60 * 1000) {
        this.seenPresses.delete(k);
      }
    }
    const known = this.calls.get(callId);
    if (known) {
      known.pressSeq = Math.max(known.pressSeq, pressSeq);
    } else {
      this.calls.set(callId, { state: 'ringing', unit, pressSeq });
    }
    this.emit('ring', { callId, pressSeq, unit });
  }

  // ---------------------------------------------------------------- webhook
  async localAddressFor(host, port) {
    if (this.webhookHost) {
      return this.webhookHost;
    }
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.on('error', reject);
      socket.connect(port, host, () => {
        const address = socket.address().address;
        socket.close();
        resolve(address);
      });
    });
  }

  startWebhookServer() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.onWebhook(req, res));
      this.server.on('error', reject);
      this.server.listen(this.webhookPort, '0.0.0.0', () => {
        this.log.info(`Listening for agent events on port ${this.webhookPort}.`);
        resolve();
      });
    });
  }

  async subscribe() {
    const address = await this.localAddressFor(this.client.host, this.client.port);
    const url = `http://${address}:${this.webhookPort}${WEBHOOK_PATH}`;
    const result = await this.client.subscribe(url, this.webhookToken, WEBHOOK_EVENTS);
    if (!this.subscribedOnce) {
      this.subscribedOnce = true;
      this.log.info(`Subscribed to the agent's push events (${url}).`);
    }
    return result;
  }

  onWebhook(req, res) {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || !req.url.startsWith(WEBHOOK_PATH)) {
      return reply(404, { ok: false });
    }
    const supplied = String(req.headers['x-bticino-c300x-event-token'] || '');
    const a = Buffer.from(supplied);
    const b = Buffer.from(this.webhookToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return reply(401, { ok: false, error: 'unauthorized' });
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      reply(200, { ok: true });
      let event;
      try {
        event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        return;
      }
      this.applyPushEvent(event);
    });
  }

  applyPushEvent(event) {
    if (!event || typeof event.type !== 'string') {
      return;
    }
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const unit = typeof data.unit === 'string' && data.unit ? data.unit : null;
    this.log.debug(`Agent event ${event.type} ${JSON.stringify(data).slice(0, 300)}`);
    switch (event.type) {
      case 'doorbell.pressed':
        if (data.call_id) {
          this.handleRing(data.call_id, Number(data.press_seq) || 1, unit);
        }
        break;
      case 'call.caller_identified':
        if (data.call_id && unit) {
          const known = this.calls.get(data.call_id);
          if (known) {
            known.unit = unit;
          }
          this.emit('unit', { callId: data.call_id, unit, attribution: data.attribution });
        }
        break;
      case 'call.answered':
        if (data.call_id) {
          this.emit('answered', { callId: data.call_id, by: data.answered_by || null });
        }
        break;
      case 'call.ended':
        if (data.call_id) {
          const known = this.calls.get(data.call_id);
          if (known) {
            known.state = 'ended';
          }
          this.emit('ended', { callId: data.call_id });
        }
        break;
      case 'door.opened':
      case 'door.closed':
        if (unit) {
          this.emit('door', { unit, open: event.type === 'door.opened' });
        }
        break;
      case 'outdoor_units.changed':
        this.emit('unitsChanged');
        break;
      case 'agent.restarted':
        this.emit('agentRestarted');
        this.subscribe().catch(() => undefined);
        break;
      default:
        break;
    }
  }
}

module.exports = { AgentEvents };
