'use strict';

const net = require('net');
const { EventEmitter } = require('events');

class RtspError extends Error {
  constructor(message, status, refusal) {
    super(message);
    this.name = 'RtspError';
    this.status = status;
    this.refusal = refusal;
  }
}

/** Parses the SDP of the agent into its media sections. */
function parseSdp(sdp) {
  const media = [];
  let current = null;
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('m=')) {
      const [type, , , ...formats] = line.slice(2).split(/\s+/);
      current = { type, formats: formats.map(Number), control: null, direction: 'sendrecv', rtpmap: {} };
      media.push(current);
    } else if (current && line.startsWith('a=control:')) {
      current.control = line.slice('a=control:'.length);
    } else if (current && /^a=(sendonly|recvonly|sendrecv|inactive)$/.test(line)) {
      current.direction = line.slice(2);
    } else if (current && line.startsWith('a=rtpmap:')) {
      const m = /^a=rtpmap:(\d+)\s+([^/]+)\/(\d+)/.exec(line);
      if (m) {
        current.rtpmap[Number(m[1])] = { codec: m[2].toUpperCase(), rate: Number(m[3]) };
      }
    }
  }
  return media;
}

/**
 * Minimal RTSP client for the agent's RTSP listener: RTP over interleaved
 * TCP, Basic auth, and the ONVIF-style backchannel track (a=sendonly) of
 * /doorbell, through which the agent sends our G.711 audio to the outdoor
 * unit (it re-encodes it to Speex when the station runs Speex).
 *
 * Events: 'video' (rtpPacket), 'audio' (rtpPacket), 'close' (error|undefined)
 */
class RtspClient extends EventEmitter {
  constructor({ host, port, path, username, password, log, wantAudio = true, wantBackchannel = true }) {
    super();
    this.host = host;
    this.port = port;
    this.path = path;
    this.url = `rtsp://${host}:${port}${path}`;
    this.auth = username || password ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : null;
    this.log = log;
    this.wantAudio = wantAudio;
    this.wantBackchannel = wantBackchannel;
    this.cseq = 0;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.session = null;
    this.channels = {}; // channel -> 'audio' | 'video'
    this.backchannelChannel = null;
    this.closed = false;
  }

  async start(timeoutMs = 8000) {
    await this.connect(timeoutMs);
    const describe = await this.send('DESCRIBE', this.url, { Accept: 'application/sdp' });
    const base = describe.headers['content-base'] || `${this.url}/`;
    const media = parseSdp(describe.body.toString('utf8'));
    this.media = media;

    let nextChannel = 0;
    for (const section of media) {
      const isBackchannel = section.type === 'audio' && section.direction === 'sendonly';
      const isAudio = section.type === 'audio' && !isBackchannel;
      const isVideo = section.type === 'video';
      if ((isAudio && !this.wantAudio) || (isBackchannel && !this.wantBackchannel)) {
        continue;
      }
      if (!isAudio && !isVideo && !isBackchannel) {
        continue;
      }
      const control = section.control || '';
      const trackUrl = /^rtsp:\/\//i.test(control) ? control : `${base.replace(/\/?$/, '/')}${control}`;
      const channel = nextChannel;
      nextChannel += 2;
      const headers = { Transport: `RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1}` };
      if (this.session) {
        headers.Session = this.session;
      }
      let reply;
      try {
        reply = await this.send('SETUP', trackUrl, headers);
      } catch (err) {
        if (isBackchannel && err.status === 461) {
          // A client that joins someone else's view only listens.
          this.log.debug('RTSP: the agent declined the backchannel (joined view).');
          continue;
        }
        throw err;
      }
      if (reply.headers.session && !this.session) {
        this.session = reply.headers.session.split(';')[0].trim();
        const timeout = /timeout=(\d+)/.exec(reply.headers.session);
        this.sessionTimeout = timeout ? Number(timeout[1]) : 60;
      }
      const granted = /interleaved=(\d+)-(\d+)/.exec(reply.headers.transport || '');
      const grantedChannel = granted ? Number(granted[1]) : channel;
      if (isBackchannel) {
        this.backchannelChannel = grantedChannel;
        const pts = section.formats;
        this.backchannelPayloadType = pts.includes(0) ? 0 : pts[0];
      } else {
        this.channels[grantedChannel] = isVideo ? 'video' : 'audio';
      }
    }
    if (!Object.values(this.channels).includes('video')) {
      throw new RtspError('RTSP: no video track', 0);
    }
    await this.send('PLAY', base.replace(/\/$/, ''), { Session: this.session, Range: 'npt=0.000-' });
    const keepalive = Math.max(10, Math.min(60, (this.sessionTimeout || 60) / 3)) * 1000;
    this.keepaliveTimer = setInterval(() => {
      this.send('GET_PARAMETER', this.url, { Session: this.session }).catch(() => undefined);
    }, keepalive);
    return this;
  }

  get hasBackchannel() {
    return this.backchannelChannel !== null;
  }

  connect(timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy(new RtspError('RTSP connect timeout', 0));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.on('data', (data) => this.onData(data));
      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
        this.finish(err);
      });
      socket.on('close', () => this.finish());
    });
  }

  send(method, url, headers = {}, timeoutMs = 10000) {
    if (this.closed || !this.socket) {
      return Promise.reject(new RtspError('RTSP socket closed', 0));
    }
    const cseq = ++this.cseq;
    let text = `${method} ${url} RTSP/1.0\r\nCSeq: ${cseq}\r\nUser-Agent: homebridge-bticino-c300x\r\n`;
    if (this.auth) {
      text += `Authorization: ${this.auth}\r\n`;
    }
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) {
        text += `${k}: ${v}\r\n`;
      }
    }
    text += '\r\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(cseq);
        reject(new RtspError(`RTSP ${method} timed out`, 0));
      }, timeoutMs);
      this.pending.set(cseq, { method, resolve, reject, timer });
      this.socket.write(text);
    });
  }

  onData(data) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
    for (;;) {
      if (this.buffer.length === 0) {
        return;
      }
      if (this.buffer[0] === 0x24) { // '$' interleaved frame
        if (this.buffer.length < 4) {
          return;
        }
        const channel = this.buffer[1];
        const length = this.buffer.readUInt16BE(2);
        if (this.buffer.length < 4 + length) {
          return;
        }
        const packet = this.buffer.subarray(4, 4 + length);
        this.buffer = this.buffer.subarray(4 + length);
        const kind = this.channels[channel];
        if (kind) {
          this.emit(kind, Buffer.from(packet));
        }
        continue;
      }
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (this.buffer.length > 65536) {
          this.finish(new RtspError('RTSP: malformed response', 0));
        }
        return;
      }
      const head = this.buffer.subarray(0, headerEnd).toString('utf8');
      const lines = head.split('\r\n');
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      const length = Number(headers['content-length'] || 0);
      if (this.buffer.length < headerEnd + 4 + length) {
        return;
      }
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length);
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      const status = Number((/^RTSP\/1\.\d\s+(\d+)/.exec(lines[0]) || [])[1] || 0);
      const cseq = Number(headers.cseq || 0);
      const waiter = this.pending.get(cseq);
      if (!waiter) {
        continue;
      }
      this.pending.delete(cseq);
      clearTimeout(waiter.timer);
      if (status >= 200 && status < 300) {
        waiter.resolve({ status, headers, body: Buffer.from(body) });
      } else {
        const refusal = headers['x-c300x-refusal'];
        waiter.reject(new RtspError(`RTSP ${waiter.method} -> ${status}${refusal ? ` (${refusal})` : ''}`, status, refusal));
      }
    }
  }

  /** Sends one RTP packet to the outdoor unit through the backchannel. */
  sendBackchannel(packet) {
    if (this.closed || this.backchannelChannel === null || !this.socket || packet.length > 0xffff) {
      return;
    }
    // Do not let a slow link queue minutes of audio.
    if (this.socket.writableLength > 64 * 1024) {
      return;
    }
    const header = Buffer.alloc(4);
    header[0] = 0x24;
    header[1] = this.backchannelChannel;
    header.writeUInt16BE(packet.length, 2);
    this.socket.write(Buffer.concat([header, packet]));
  }

  async stop() {
    if (this.closed) {
      return;
    }
    if (this.session) {
      await this.send('TEARDOWN', this.url, { Session: this.session }, 2000).catch(() => undefined);
    }
    this.finish();
  }

  finish(err) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearInterval(this.keepaliveTimer);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err || new RtspError('RTSP connection closed', 0));
    }
    this.pending.clear();
    if (this.socket) {
      this.socket.destroy();
    }
    this.emit('close', err);
  }
}

module.exports = { RtspClient, RtspError, parseSdp };
