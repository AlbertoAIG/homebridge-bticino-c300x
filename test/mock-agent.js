'use strict';

// A stand-in for the C300X native agent: enough of its HTTP API and of its
// RTSP listener (interleaved TCP, /doorbell with a backchannel track) to run
// the plugin against. Video and audio come from FFmpeg test sources.

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const SDP = [
  'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=BTicino Doorbell', 'c=IN IP4 0.0.0.0', 't=0 0',
  'm=audio 0 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', 'a=control:streamid=0',
  'm=video 0 RTP/AVP 96', 'a=rtpmap:96 H264/90000', 'a=fmtp:96 profile-level-id=42801F;packetization-mode=1',
  'a=control:streamid=1',
  'm=audio 0 RTP/AVP 8 0', 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:0 PCMU/8000', 'a=control:streamid=2', 'a=sendonly',
].join('\r\n') + '\r\n';

const SDP_VIDEO = [
  'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=BTicino Doorbell', 'c=IN IP4 0.0.0.0', 't=0 0',
  'm=video 0 RTP/AVP 96', 'a=rtpmap:96 H264/90000', 'a=fmtp:96 profile-level-id=42801F;packetization-mode=1',
  'a=control:streamid=1',
].join('\r\n') + '\r\n';

class MockAgent extends EventEmitter {
  constructor({ ffmpeg, token = 'secret-token' }) {
    super();
    this.ffmpeg = ffmpeg;
    this.token = token;
    this.calls = [];
    this.bootId = 'boot-1';
    this.requests = [];
    this.backchannelPackets = [];
    this.units = [
      { id: '20', where: '20', action_where: '20', lock_where: '20', name: 'Portal', source: 'archive', unit_stream_supported: true, on_demand_supported: true, default: true, video: null, door: null },
      { id: '21', where: '21', action_where: '21', lock_where: '21', name: null, source: 'seen', unit_stream_supported: true, on_demand_supported: true, default: false, video: true, door: { state: 'closed', age_ms: 1000 } },
    ];
    this.rtspClients = new Set();
    this.rtspState = new Map(); // socket -> client
    this.refusals = [];
  }

  async start() {
    this.http = http.createServer((req, res) => this.onHttp(req, res));
    await new Promise((r) => this.http.listen(0, '127.0.0.1', r));
    this.apiPort = this.http.address().port;
    this.rtsp = net.createServer((socket) => this.onRtsp(socket));
    await new Promise((r) => this.rtsp.listen(0, '127.0.0.1', r));
    this.rtspPort = this.rtsp.address().port;
  }

  stop() {
    this.http.close();
    this.rtsp.close();
    for (const c of this.rtspClients) {
      c.destroy();
    }
    this.stopSources();
  }

  ring(callId, unit = null, pressSeq = 1) {
    const existing = this.calls.find((c) => c.call_id === callId);
    if (existing) {
      existing.press_seq = pressSeq;
      existing.state = 'ringing';
      return;
    }
    this.calls.push({ call_id: callId, kind: 'ring', state: 'ringing', unit, attribution: unit ? 'caller_frame' : 'pending', answered_by: null, end_reason: null, age_ms: 10, can_hangup: true, press_seq: pressSeq });
  }

  identify(callId, unit) {
    const call = this.calls.find((c) => c.call_id === callId);
    call.unit = unit;
    call.attribution = 'caller_frame';
  }

  endCall(callId) {
    const call = this.calls.find((c) => c.call_id === callId);
    call.state = 'ended';
  }

  onHttp(req, res) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : {};
      this.requests.push({ method: req.method, url: req.url, body });
      this.emit('request', { method: req.method, url: req.url, body });
      const send = (status, obj, type = 'application/json') => {
        const buf = Buffer.isBuffer(obj) ? obj : Buffer.from(JSON.stringify(obj));
        res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length });
        res.end(buf);
      };
      if (req.url === '/api/v1/health') {
        return send(200, { ok: true, agent: 'native-c', version: '3.5.0' });
      }
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        return send(401, { ok: false, error: 'unauthorized' });
      }
      const u = req.url;
      if (u === '/api/v1/capabilities') {
        return send(200, { ok: true, api_version: '2', device: { id: 'c300x-aabbccddeeff', model: 'C300X', firmware: '1.7.19', article: '344642' }, capabilities: { video: true, unit_stream: true } });
      }
      if (u === '/api/v1/outdoor-units') {
        return send(200, { ok: true, default_unit: '20', archive: 'ok', units: this.units });
      }
      if (u === '/api/v1/calls') {
        return send(200, { ok: true, boot_id: this.bootId, current_call_id: null, station_state: null, calls: this.calls });
      }
      if (u === '/api/v1/video/doorbell/actions/activate') {
        if (body.unit && !this.units.some((x) => x.id === body.unit)) {
          return send(409, { ok: false, error: 'unit_video_unsupported' });
        }
        this.activatedUnit = body.unit || null;
        return send(200, { ok: true, audio: true });
      }
      if (u === '/api/v1/video/doorbell/actions/stop') {
        return send(200, { ok: true });
      }
      let m = /^\/api\/v1\/calls\/([^/]+)\/actions\/(answer|hangup)$/.exec(u);
      if (m) {
        const call = this.calls.find((c) => c.call_id === m[1]);
        if (!call) {
          return send(409, { ok: false, error: 'call_not_current' });
        }
        call.state = m[2] === 'answer' ? 'answered' : 'ended';
        call.answered_by = m[2] === 'answer' ? 'ha' : call.answered_by;
        return send(200, { ok: true });
      }
      m = /^\/api\/v1\/outdoor-units\/([^/]+)\/actions\/unlock$/.exec(u);
      if (m) {
        let unit = m[1];
        if (unit === 'current') {
          const call = this.calls.find((c) => c.call_id === body.call_id);
          if (call && !call.unit) {
            return send(409, { ok: false, error: 'call_unit_pending', call_id: call.call_id, retry_after_ms: 200 });
          }
          unit = call ? call.unit : '20';
        }
        if (!this.units.some((x) => x.id === unit)) {
          return send(404, { ok: false, error: 'unknown_unit' });
        }
        return send(200, { ok: true, unit, lock_where: unit });
      }
      if (u === '/api/v1/locks/default/actions/unlock') {
        return send(200, { ok: true, lock_id: 'default', unit: '20', lock_where: '20' });
      }
      if (u === '/api/v1/stair-light/actions/activate') {
        return send(200, { ok: true, address: body.address || '11' });
      }
      if (u === '/api/v1/video/doorbell/snapshot/high') {
        return send(404, { ok: false, error: 'ring_high_snapshot_disabled' });
      }
      if (u.startsWith('/api/v1/video/doorbell/snapshot')) {
        const proc = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=800x480', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'bmp', 'pipe:1']);
        const out = [];
        proc.stdout.on('data', (c) => out.push(c));
        proc.on('close', () => send(200, Buffer.concat(out), 'image/bmp'));
        return undefined;
      }
      if (u === '/api/v1/events/subscriptions' && req.method === 'POST') {
        this.subscription = body;
        return send(201, { ok: true, subscription: { id: 'native-1-0' } });
      }
      return send(501, { ok: false, error: 'not_implemented' });
    });
  }

  // ---------------------------------------------------------------- RTSP
  onRtsp(socket) {
    this.rtspClients.add(socket);
    const client = { socket, channels: {}, backchannel: null, buffer: Buffer.alloc(0) };
    this.rtspState.set(socket, client);
    socket.on('close', () => {
      this.rtspClients.delete(socket);
      this.rtspState.delete(socket);
      if (this.rtspClients.size === 0) {
        this.stopSources();
      }
    });
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      client.buffer = Buffer.concat([client.buffer, data]);
      for (;;) {
        if (client.buffer[0] === 0x24) {
          if (client.buffer.length < 4) return;
          const len = client.buffer.readUInt16BE(2);
          if (client.buffer.length < 4 + len) return;
          const ch = client.buffer[1];
          const pkt = client.buffer.subarray(4, 4 + len);
          client.buffer = client.buffer.subarray(4 + len);
          if (ch === client.backchannel) {
            this.backchannelPackets.push(Buffer.from(pkt));
          }
          continue;
        }
        const end = client.buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const text = client.buffer.subarray(0, end).toString();
        client.buffer = client.buffer.subarray(end + 4);
        this.onRtspRequest(client, text);
      }
    });
  }

  onRtspRequest(client, text) {
    const lines = text.split('\r\n');
    const [method, uri] = lines[0].split(' ');
    const headers = {};
    lines.slice(1).forEach((l) => {
      const i = l.indexOf(':');
      headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
    });
    const cseq = headers.cseq;
    const reply = (status, extra = '', body = '') => {
      client.socket.write(`RTSP/1.0 ${status} OK\r\nCSeq: ${cseq}\r\n${extra}${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${body}`);
    };
    this.emit('rtsp', { method, uri });
    if (method === 'DESCRIBE') {
      const videoOnly = uri.includes('/doorbell-video');
      client.path = videoOnly ? 'video' : 'audio';
      // The agent's sharing rule while a call runs (ring_preview_sharing /
      // ring_answer_stream_sharing): a second client is admitted video-only
      // while the call is unanswered, with audio once it was answered.
      const others = [...this.rtspState.values()].filter((c) => c !== client && c.path);
      const ring = this.calls.find((c) => c.kind === 'ring' && (c.state === 'ringing' || c.state === 'answered'));
      if (others.length && ring) {
        const answered = ring.state === 'answered' && ring.answered_by === 'ha';
        if ((videoOnly && answered) || (!videoOnly && !answered)) {
          this.refusals.push(uri);
          client.socket.write(`RTSP/1.0 453 Not Enough Bandwidth\r\nCSeq: ${cseq}\r\nX-C300X-Refusal: incompatible_path\r\n\r\n`);
          client.path = null;
          return undefined;
        }
      }
      // No call: the agent shares the on-demand view only between clients
      // that ask for the same thing (rtsp_client_slots_compatible), so a
      // leftover video-only client keeps a view with audio out.
      if (others.length && !ring && others.some((c) => c.path !== client.path)) {
        this.refusals.push(uri);
        client.socket.write(`RTSP/1.0 453 Not Enough Bandwidth\r\nCSeq: ${cseq}\r\nX-C300X-Refusal: incompatible_path\r\n\r\n`);
        client.path = null;
        return undefined;
      }
      return reply(200, `Content-Type: application/sdp\r\nContent-Base: ${uri}/\r\n`, videoOnly ? SDP_VIDEO : SDP);
    }
    if (method === 'SETUP') {
      const ch = Number((/interleaved=(\d+)/.exec(headers.transport) || [])[1]);
      if (uri.includes('streamid=2')) client.backchannel = ch;
      else if (uri.includes('streamid=0')) client.channels.audio = ch;
      else client.channels.video = ch;
      return reply(200, `Transport: RTP/AVP/TCP;unicast;interleaved=${ch}-${ch + 1};ssrc=1A2B3C4D\r\nSession: abc123;timeout=180\r\n`);
    }
    if (method === 'PLAY') {
      reply(200, 'Session: abc123\r\n');
      client.playing = true;
      this.startSources();
      return undefined;
    }
    if (method === 'TEARDOWN') {
      reply(200);
      client.socket.end();
      return undefined;
    }
    return reply(200);
  }

  async startSources() {
    if (this.sources) return;
    const v = dgram.createSocket('udp4');
    const a = dgram.createSocket('udp4');
    await new Promise((r) => v.bind(0, '127.0.0.1', r));
    await new Promise((r) => a.bind(0, '127.0.0.1', r));
    const forward = (kind) => (msg) => {
      for (const c of this.rtspState.values()) {
        const s = c.socket;
        if (!c.playing) continue;
        const ch = c.channels[kind];
        if (ch === undefined) continue;
        const h = Buffer.alloc(4);
        h[0] = 0x24; h[1] = ch; h.writeUInt16BE(msg.length, 2);
        s.write(Buffer.concat([h, msg]));
      }
    };
    v.on('message', forward('video'));
    a.on('message', forward('audio'));
    const proc = spawn(this.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-re',
      '-f', 'lavfi', '-i', 'testsrc=size=960x576:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000',
      '-map', '0:v', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-tune', 'zerolatency', '-preset', 'ultrafast', '-g', '25',
      '-payload_type', '96', '-f', 'rtp', `rtp://127.0.0.1:${v.address().port}?pkt_size=1300`,
      '-map', '1:a', '-c:a', 'pcm_mulaw', '-payload_type', '0', '-f', 'rtp', `rtp://127.0.0.1:${a.address().port}?pkt_size=172`,
    ], { stdio: ['ignore', 'ignore', 'ignore'] });
    process.once('exit', () => proc.kill('SIGKILL'));
    this.sources = { v, a, proc };
  }

  stopSources() {
    if (!this.sources) return;
    this.sources.proc.kill('SIGKILL');
    this.sources.v.close();
    this.sources.a.close();
    this.sources = null;
  }
}

module.exports = { MockAgent };
