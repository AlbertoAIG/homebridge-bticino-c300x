'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { RtspClient } = require('./rtsp-client');
const { bindUdp, reserveRtpPortPair, ffmpegConvert, delay } = require('./util');

const VIDEO_PT_IN = 96;
const AUDIO_PT_IN = 0; // PCMU, as the agent sends it

/**
 * Copies the RTP packets that arrive over the RTSP connection to a local UDP
 * port for FFmpeg, with our own SSRC, consecutive sequence numbers and a
 * continuous timestamp, also across a reconnection of the RTSP session.
 */
class RtpRelay {
  constructor(socket, port, payloadType, step) {
    this.socket = socket;
    this.port = port;
    this.payloadType = payloadType;
    this.step = step;
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.seq = crypto.randomBytes(2).readUInt16BE(0);
    this.lastOutTs = null;
    this.offset = 0;
    this.rebase = true;
  }

  newGeneration() {
    this.rebase = true;
  }

  close() {
    this.closed = true;
  }

  push(packet) {
    if (this.closed || packet.length < 12 || (packet[0] >> 6) !== 2) {
      return;
    }
    const pt = packet[1] & 0x7f;
    if (pt >= 72 && pt <= 76) {
      return; // RTCP on the RTP channel
    }
    const inTs = packet.readUInt32BE(4);
    if (this.rebase) {
      const target = this.lastOutTs === null ? crypto.randomBytes(4).readUInt32BE(0) : (this.lastOutTs + this.step) >>> 0;
      this.offset = (target - inTs) >>> 0;
      this.rebase = false;
    }
    const out = Buffer.from(packet);
    out[1] = (out[1] & 0x80) | this.payloadType;
    this.seq = (this.seq + 1) & 0xffff;
    out.writeUInt16BE(this.seq, 2);
    const outTs = (inTs + this.offset) >>> 0;
    out.writeUInt32BE(outTs, 4);
    out.writeUInt32BE(this.ssrc, 8);
    this.lastOutTs = outTs;
    try {
      this.socket.send(out, this.port, '127.0.0.1');
    } catch (e) {
      this.closed = true;
    }
  }
}

class StreamingDelegate {
  constructor(platform) {
    this.platform = platform;
    this.log = platform.log;
    this.hap = platform.api.hap;
    this.config = platform.config;
    this.ffmpeg = platform.ffmpegPath;
    this.pending = new Map();
    this.sessions = new Map();
    this.snapshot = null; // { buffer, at }
    this.snapshotFile = path.join(os.tmpdir(), `c300x-${crypto.randomBytes(4).toString('hex')}.jpg`);
    // Written by the recording during a simulated ring.
    this.simSnapshotFile = this.snapshotFile.replace(/\.jpg$/, '-sim.jpg');
    this.ringSnapshotTask = null;
  }

  createController({ motionService, recordingDelegate } = {}) {
    const hap = this.hap;
    const audioCodec = this.platform.audioCodec === 'OPUS'
      ? { type: hap.AudioStreamingCodecType.OPUS, samplerate: [hap.AudioStreamingSamplerate.KHZ_16, hap.AudioStreamingSamplerate.KHZ_24] }
      : { type: hap.AudioStreamingCodecType.AAC_ELD, samplerate: hap.AudioStreamingSamplerate.KHZ_16 };
    const options = {
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1280, 720, 30], [1024, 768, 30], [960, 540, 30], [800, 600, 30], [640, 480, 30],
            [640, 360, 30], [480, 360, 30], [480, 270, 30], [320, 240, 30], [320, 240, 15], [320, 180, 30],
          ],
          codec: {
            profiles: [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH],
            levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
          },
        },
        audio: {
          twoWayAudio: this.platform.twoWayAudio,
          codecs: [audioCodec],
        },
      },
    };
    if (recordingDelegate) {
      // HomeKit Secure Video. The doorbell press (DoorbellController) and the
      // linked motion sensor are the recording triggers.
      options.recording = {
        options: {
          prebufferLength: 4000,
          mediaContainerConfiguration: [{ type: hap.MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 }],
          video: {
            type: hap.VideoCodecType.H264,
            parameters: {
              profiles: [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH],
              levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
            },
            resolutions: [
              [1280, 720, 30], [1024, 768, 30], [960, 540, 30], [800, 600, 30], [640, 480, 30],
              [640, 360, 30], [480, 360, 30], [480, 270, 30], [320, 240, 30], [320, 240, 15], [320, 180, 30],
            ],
          },
          audio: {
            codecs: [
              { type: hap.AudioRecordingCodecType.AAC_LC, samplerate: [hap.AudioRecordingSamplerate.KHZ_16, hap.AudioRecordingSamplerate.KHZ_24, hap.AudioRecordingSamplerate.KHZ_32], audioChannels: 1 },
              { type: hap.AudioRecordingCodecType.AAC_ELD, samplerate: [hap.AudioRecordingSamplerate.KHZ_16, hap.AudioRecordingSamplerate.KHZ_24], audioChannels: 1 },
            ],
          },
        },
        delegate: recordingDelegate,
      };
    }
    if (motionService) {
      options.sensors = { motion: motionService };
    }
    this.controller = new hap.DoorbellController(options);
    return this.controller;
  }

  // ------------------------------------------------------------- snapshots
  handleSnapshotRequest(request, callback) {
    this.getSnapshot(request)
      .then((buffer) => callback(undefined, buffer))
      .catch((err) => {
        this.log.debug(`Snapshot failed: ${err.message}`);
        callback(err);
      });
  }

  async getSnapshot(request) {
    const width = Math.min(Number(request.width) || 640, 1280);
    // 1. A running live view writes a picture every two seconds.
    if (this.sessions.size > 0) {
      try {
        const stat = fs.statSync(this.snapshotFile);
        if (Date.now() - stat.mtimeMs < 6000) {
          const buffer = fs.readFileSync(this.snapshotFile);
          this.snapshot = { buffer, at: Date.now() };
          return buffer;
        }
      } catch (e) {
        // no picture yet
      }
    }
    // 2. While the door rings: the picture of the ring.
    const simulated = this.platform.activeRing() && this.platform.activeRing().simulated;
    if (simulated && !this.ringSnapshotTask) {
      const buffer = this.readFreshFile(this.simSnapshotFile, 6000);
      if (buffer) {
        this.snapshot = { buffer, at: Date.now() };
        return buffer;
      }
    }
    if (this.ringSnapshotTask) {
      const result = await Promise.race([this.ringSnapshotTask, delay(4500).then(() => null)]);
      if (result) {
        return result;
      }
    } else if (!simulated && this.platform.activeRing() && (!this.snapshot || Date.now() - this.snapshot.at > 3000)) {
      const buffer = await this.fetchAgentSnapshot(width).catch(() => null);
      if (buffer) {
        return buffer;
      }
    }
    // 3. The last picture we had (the last ring or live view).
    if (this.snapshot) {
      return this.snapshot.buffer;
    }
    return this.placeholder();
  }

  /** Starts fetching the visitor's picture right after a press of the bell. */
  prefetchRingSnapshot() {
    if (this.ringSnapshotTask) {
      return;
    }
    const ring = this.platform.activeRing();
    const simulated = Boolean(ring && ring.simulated);
    const since = Date.now();
    const task = (async () => {
      const rec = this.platform.recordingDelegate && this.platform.recordingDelegate.current;
      if (simulated && rec && !rec.stopping && !rec.ended) {
        // No ring picture without a call: the recording writes one.
        for (let i = 0; i < 40; i++) {
          await delay(200);
          const buffer = this.readFreshFile(this.simSnapshotFile, Date.now() - since);
          if (buffer) {
            this.snapshot = { buffer, at: Date.now() };
            return buffer;
          }
        }
      }
      // The station needs a moment until the caller's video is there.
      await delay(this.platform.ringSnapshotDelayMs);
      for (let attempt = 0; attempt < 5; attempt++) {
        const buffer = await this.fetchAgentSnapshot(1280).catch((err) => {
          this.log.debug(`Ring snapshot attempt ${attempt + 1}: ${err.message}`);
          return null;
        });
        if (buffer) {
          return buffer;
        }
        await delay(2100);
      }
      return null;
    })();
    this.ringSnapshotTask = task;
    task.finally(() => {
      setTimeout(() => {
        if (this.ringSnapshotTask === task) {
          this.ringSnapshotTask = null;
        }
      }, 3000);
    });
  }

  readFreshFile(file, maxAgeMs) {
    try {
      const stat = fs.statSync(file);
      if (stat.size > 0 && Date.now() - stat.mtimeMs <= maxAgeMs) {
        return fs.readFileSync(file);
      }
    } catch (e) {
      // not there
    }
    return null;
  }

  async fetchAgentSnapshot(width) {
    const scale = `scale='min(${width},iw)':-2`;
    const out = ['-frames:v', '1', '-vf', scale, '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', 'pipe:1'];
    let buffer = null;
    try {
      const high = await this.platform.client.ringHighSnapshot();
      buffer = await ffmpegConvert(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', ...out], high.body);
    } catch (err) {
      this.log.debug(`High ring still unavailable (${err.code || err.message}), using the station display.`);
    }
    if (!buffer) {
      const bmp = await this.platform.client.framebufferSnapshot();
      buffer = await ffmpegConvert(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'bmp_pipe', '-i', 'pipe:0', ...out], bmp.body);
    }
    this.snapshot = { buffer, at: Date.now() };
    return buffer;
  }

  async placeholder() {
    if (!this.placeholderImage) {
      this.placeholderImage = await ffmpegConvert(this.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x1c1c1e:s=640x360',
        '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1',
      ]);
    }
    return this.placeholderImage;
  }

  // ------------------------------------------------------------- streaming
  async prepareStream(request, callback) {
    try {
      const ipv6 = request.addressVersion === 'ipv6';
      const videoReturn = await bindUdp(0, ipv6 ? '::' : '0.0.0.0', ipv6 ? 'udp6' : 'udp4');
      const audioReturnPort = await reserveRtpPortPair(ipv6 ? '::' : '0.0.0.0', ipv6 ? 'udp6' : 'udp4');
      const videoSsrc = this.hap.CameraController.generateSynchronisationSource();
      const audioSsrc = this.hap.CameraController.generateSynchronisationSource();
      this.pending.set(request.sessionID, {
        id: request.sessionID,
        address: request.targetAddress,
        ipv6,
        videoPort: request.video.port,
        audioPort: request.audio.port,
        videoSrtp: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        audioSrtp: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
        videoSsrc,
        audioSsrc,
        videoReturn,
        audioReturnPort,
      });
      callback(undefined, {
        video: { port: videoReturn.address().port, ssrc: videoSsrc, srtp_key: request.video.srtp_key, srtp_salt: request.video.srtp_salt },
        audio: { port: audioReturnPort, ssrc: audioSsrc, srtp_key: request.audio.srtp_key, srtp_salt: request.audio.srtp_salt },
      });
    } catch (err) {
      this.log.error(`Could not prepare the stream: ${err.message}`);
      callback(err);
    }
  }

  handleStreamRequest(request, callback) {
    const { StreamRequestTypes } = this.hap;
    switch (request.type) {
      case StreamRequestTypes.START:
        this.startStream(request)
          .then(() => callback())
          .catch((err) => {
            this.log.error(`Could not start the stream: ${err.message}`);
            this.stopStream(request.sessionID);
            callback(err);
          });
        break;
      case StreamRequestTypes.RECONFIGURE:
        this.log.debug(`HomeKit asked for ${request.video.width}x${request.video.height}@${request.video.fps}, kept the running stream.`);
        callback();
        break;
      case StreamRequestTypes.STOP:
      default:
        this.stopStream(request.sessionID);
        callback();
        break;
    }
  }

  async startStream(request) {
    const session = this.pending.get(request.sessionID);
    if (!session) {
      throw new Error('unknown session');
    }
    this.pending.delete(request.sessionID);
    this.sessions.set(session.id, session);
    session.stopped = false;
    session.timers = [];
    session.video = request.video;
    session.audio = request.audio;
    session.startedAt = Date.now();
    session.lastVideoAt = Date.now();
    session.lastHomeKitAt = Date.now();
    session.failures = 0;

    // Local ports FFmpeg reads the station's media from.
    session.relaySocket = await bindUdp(0, '127.0.0.1');
    session.videoInPort = await reserveRtpPortPair('127.0.0.1');
    session.audioInPort = await reserveRtpPortPair('127.0.0.1');
    session.videoRelay = new RtpRelay(session.relaySocket, session.videoInPort, VIDEO_PT_IN, 3000);
    session.audioRelay = new RtpRelay(session.relaySocket, session.audioInPort, AUDIO_PT_IN, 160);

    this.spawnMainFfmpeg(session);
    if (this.platform.twoWayAudio && request.audio) {
      session.backchannelSocket = await bindUdp(0, '127.0.0.1');
      session.backchannelSocket.on('message', (msg) => {
        if (session.rtsp && !session.stopped) {
          session.rtsp.sendBackchannel(msg);
        }
      });
      this.spawnReturnFfmpeg(session);
    }

    // HomeKit sends RTCP receiver reports for the video while it watches.
    session.videoReturn.on('message', () => {
      session.lastHomeKitAt = Date.now();
    });

    session.timers.push(setInterval(() => this.watchdog(session), 1000));
    // FFmpeg must listen before the agent sends the first keyframe.
    session.starting = true;
    try {
      await delay(250);
      await this.startMedia(session);
    } finally {
      session.starting = false;
      session.lastVideoAt = Math.max(session.lastVideoAt, Date.now() - 2000);
    }
  }

  spawnMainFfmpeg(session) {
    const { video, audio } = session;
    const host = session.ipv6 ? `[${session.address}]` : session.address;
    const sdp = [
      'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=C300X', 'c=IN IP4 127.0.0.1', 't=0 0',
      `m=audio ${session.audioInPort} RTP/AVP ${AUDIO_PT_IN}`, `a=rtpmap:${AUDIO_PT_IN} PCMU/8000`,
      `m=video ${session.videoInPort} RTP/AVP ${VIDEO_PT_IN}`, `a=rtpmap:${VIDEO_PT_IN} H264/90000`,
      `a=fmtp:${VIDEO_PT_IN} packetization-mode=1`,
    ].join('\r\n') + '\r\n';

    const args = [
      '-hide_banner', '-loglevel', this.platform.debugFfmpeg ? 'verbose' : 'error',
      '-protocol_whitelist', 'pipe,file,udp,rtp',
      '-fflags', '+genpts+nobuffer+discardcorrupt', '-flags', 'low_delay',
      '-analyzeduration', '1500000', '-probesize', '2000000',
      '-f', 'sdp', '-i', 'pipe:0',
      '-map', '0:v:0', '-an', '-sn', '-dn',
      ...this.videoEncoderArgs(video),
      '-payload_type', String(video.pt), '-ssrc', String(session.videoSsrc),
      '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', session.videoSrtp.toString('base64'),
      `srtp://${host}:${session.videoPort}?rtcpport=${session.videoPort}&pkt_size=${video.mtu || 1316}`,
    ];
    if (audio) {
      args.push(
        '-map', '0:a:0', '-vn', '-sn', '-dn',
        ...this.audioEncoderArgs(audio),
        '-payload_type', String(audio.pt), '-ssrc', String(session.audioSsrc),
        '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', session.audioSrtp.toString('base64'),
        `srtp://${host}:${session.audioPort}?rtcpport=${session.audioPort}&pkt_size=188`,
      );
    }
    if (this.platform.snapshotFromStream) {
      args.push(
        '-map', '0:v:0', '-an', '-vf', 'fps=1/2,scale=640:-2', '-q:v', '6',
        '-f', 'image2', '-update', '1', '-y', this.snapshotFile,
      );
    }
    this.log.debug(`FFmpeg: ${this.ffmpeg} ${args.join(' ').replace(/srtp_out_params \S+/g, 'srtp_out_params ***')}`);
    const proc = spawn(this.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    session.ffmpeg = proc;
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(sdp);
    this.attachFfmpegLog(proc, 'video');
    proc.on('exit', (code, signal) => {
      if (!session.stopped) {
        this.log.warn(`FFmpeg (video) ended unexpectedly (${signal || code}); stopping the stream.`);
        this.forceStop(session);
      }
    });
  }

  videoEncoderArgs(video) {
    const encoder = this.platform.videoCodec;
    if (encoder === 'copy') {
      return ['-c:v', 'copy'];
    }
    const { H264Profile, H264Level } = this.hap;
    const profile = video.profile === H264Profile.HIGH ? 'high' : video.profile === H264Profile.MAIN ? 'main' : 'baseline';
    const level = video.level === H264Level.LEVEL4_0 ? '4.0' : video.level === H264Level.LEVEL3_2 ? '3.2' : '3.1';
    const bitrate = Math.min(video.max_bit_rate || 800, this.platform.maxBitrate);
    const fps = Math.min(video.fps || 25, 25);
    const args = [
      '-c:v', encoder,
      '-r', String(fps),
      '-vf', `scale='min(${video.width},iw)':'min(${video.height},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
      '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
      '-g', String(fps * 2),
    ];
    if (encoder === 'libx264') {
      args.push('-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', profile, '-level:v', level);
    } else {
      args.push('-pix_fmt', 'yuv420p');
    }
    return args;
  }

  audioEncoderArgs(audio) {
    const sampleRate = Number(audio.sample_rate) || 16;
    const bitrate = Number(audio.max_bit_rate) || 24;
    if (audio.codec === this.hap.AudioStreamingCodecType.OPUS) {
      return [
        '-c:a', 'libopus', '-application', 'lowdelay', '-frame_duration', String(audio.packet_time || 20),
        '-ar', `${sampleRate * 1000}`, '-b:a', `${bitrate}k`, '-ac', '1',
      ];
    }
    return [
      '-c:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header',
      '-ar', `${sampleRate * 1000}`, '-b:a', `${bitrate}k`, '-ac', '1',
    ];
  }

  spawnReturnFfmpeg(session) {
    const { audio } = session;
    const ipv = session.ipv6 ? 'IP6' : 'IP4';
    const opus = audio.codec === this.hap.AudioStreamingCodecType.OPUS;
    const sampleRate = (Number(audio.sample_rate) || 16) * 1000;
    const lines = [
      'v=0', `o=- 0 0 IN ${ipv} ${session.address}`, 's=HomeKit talk', `c=IN ${ipv} ${session.address}`, 't=0 0',
      `m=audio ${session.audioReturnPort} RTP/AVP 110`, 'b=AS:24',
    ];
    if (opus) {
      lines.push('a=rtpmap:110 opus/48000/2', 'a=fmtp:110 minptime=10;useinbandfec=1');
    } else {
      // AAC-ELD, mono; the config string matches the sample rate.
      const config = sampleRate === 24000 ? 'F8EC212C00BC00' : 'F8F0212C00BC00';
      lines.push(
        `a=rtpmap:110 MPEG4-GENERIC/${sampleRate}/1`,
        `a=fmtp:110 profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=${config}`,
      );
    }
    lines.push('a=rtcp-mux', `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${session.audioSrtp.toString('base64')}`);
    const sdp = lines.join('\r\n') + '\r\n';

    const decoder = !opus && this.platform.ffmpegCaps.libfdk_aac_decoder ? ['-c:a', 'libfdk_aac'] : [];
    const filters = [];
    if (this.platform.talkGain !== 1) {
      filters.push(`volume=${this.platform.talkGain}`);
    }
    const args = [
      '-hide_banner', '-loglevel', this.platform.debugFfmpeg ? 'verbose' : 'error',
      '-protocol_whitelist', 'pipe,file,udp,rtp,crypto',
      '-fflags', '+nobuffer', '-flags', 'low_delay',
      '-f', 'sdp', ...decoder, '-i', 'pipe:0',
      '-map', '0:a:0',
      ...(filters.length ? ['-af', filters.join(',')] : []),
      '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw',
      '-f', 'rtp', '-payload_type', '0',
      `rtp://127.0.0.1:${session.backchannelSocket.address().port}?pkt_size=172`,
    ];
    const proc = spawn(this.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    session.returnFfmpeg = proc;
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(sdp);
    this.attachFfmpegLog(proc, 'talk');
    proc.on('exit', (code, signal) => {
      if (!session.stopped && code !== 0) {
        this.log.warn(`FFmpeg (talk) ended (${signal || code}); the visitor will not hear you in this stream.`);
      }
    });
  }

  attachFfmpegLog(proc, label) {
    let tail = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      if (this.platform.debugFfmpeg) {
        text.split('\n').filter(Boolean).forEach((l) => this.log.info(`[ffmpeg ${label}] ${l}`));
      } else {
        tail = (tail + text).slice(-1000);
      }
    });
    proc.on('exit', (code) => {
      if (code && code !== 255 && tail.trim()) {
        this.log.warn(`[ffmpeg ${label}] ${tail.trim().split('\n').slice(-3).join(' | ')}`);
      }
    });
    proc.on('error', (err) => this.log.error(`Could not run FFmpeg (${this.ffmpeg}): ${err.message}`));
  }

  // ----------------------------------------------------------------- media
  async startMedia(session) {
    const ring = this.platform.activeRing();
    // A simulated ring has no call: it is an on-demand view (below).
    if (ring && !ring.simulated) {
      session.mode = 'ring';
      session.callId = ring.callId;
      this.log.info(`Live view of the ringing call${ring.unit ? ` (outdoor unit ${ring.unit})` : ''}.`);
      // Answer before the RTSP connection: while a call is unanswered the
      // agent shares it only with video-only clients (such as the HomeKit
      // recording); a client with audio is admitted once the answer runs.
      if (this.platform.answerOnStream && ring.state === 'ringing' && !ring.answeredByUs) {
        try {
          await this.platform.client.answer(ring.callId);
          ring.answeredByUs = true;
          ring.state = 'answered';
          session.answeredCallId = ring.callId;
          this.log.info('Call answered from HomeKit.');
        } catch (err) {
          this.log.warn(`Could not answer the call: ${err.message}`);
        }
      } else if (ring.answeredByUs) {
        session.answeredCallId = ring.callId;
      }
      const talk = Boolean(session.answeredCallId) || ring.state === 'answered';
      await this.connectRtsp(session, talk ? this.platform.rtspPath : this.platform.rtspVideoPath);
      return;
    }
    session.mode = 'view';
    // A recording still holding the camera after a call would make the agent
    // refuse this view (it shares an on-demand view only between alike clients).
    // The recording of a simulated ring asks for the same tracks and is shared.
    if (!ring && this.platform.recordingDelegate && this.platform.recordingDelegate.releaseCamera('live view')) {
      this.log.debug('The recording let go of the camera for the live view.');
      await delay(300);
    }
    await this.activateView(session);
    await this.connectRtsp(session);
  }

  async activateView(session) {
    const unit = this.platform.preferredUnit();
    try {
      const result = await this.platform.client.activateVideo({ audio: true, unit });
      this.log.info(`Live view of outdoor unit ${unit || '(default)'}${result.view_joined ? ' (joined a running view)' : ''}.`);
    } catch (err) {
      if (unit && err.status === 409 && /unit_video_unsupported|unknown_unit/.test(err.code || '')) {
        this.log.warn(`Outdoor unit ${unit} cannot be viewed (${err.code}); trying the station's default.`);
        await this.platform.client.activateVideo({ audio: true });
        return;
      }
      throw err;
    }
  }

  async connectRtsp(session, path = this.platform.rtspPath) {
    if (session.stopped) {
      return;
    }
    const videoOnly = path === this.platform.rtspVideoPath;
    session.rtspPath = path;
    const cfg = this.platform.config;
    const rtsp = new RtspClient({
      host: this.platform.host,
      port: this.platform.rtspPort,
      path,
      username: cfg.rtspUsername || '',
      password: cfg.rtspPassword || '',
      log: this.log,
      wantAudio: Boolean(session.audio) && !videoOnly,
      wantBackchannel: Boolean(session.returnFfmpeg) && !videoOnly,
    });
    session.videoRelay.newGeneration();
    session.audioRelay.newGeneration();
    rtsp.on('video', (packet) => {
      if (!session.firstVideoLogged) {
        session.firstVideoLogged = true;
        this.log.debug(`First video from the station ${Date.now() - session.startedAt} ms after HomeKit asked.`);
      }
      session.lastVideoAt = Date.now();
      session.videoRelay.push(packet);
    });
    rtsp.on('audio', (packet) => session.audioRelay.push(packet));
    rtsp.on('close', (err) => {
      if (session.rtsp === rtsp && !session.stopped) {
        this.log.debug(`RTSP closed${err ? `: ${err.message}` : ''}.`);
        session.rtsp = null;
      }
    });
    session.rtsp = rtsp;
    try {
      await rtsp.start();
    } catch (err) {
      rtsp.finish();
      if (session.rtsp === rtsp) {
        session.rtsp = null;
      }
      // 453: the agent does not share the running call with a client that
      // has audio (e.g. the call was answered elsewhere): watch it video-only.
      if (err.status === 453 && !videoOnly && session.mode === 'ring') {
        this.log.info(`The agent refused audio for this call (${err.refusal || 'busy'}); showing video only.`);
        await this.connectRtsp(session, this.platform.rtspVideoPath);
        return;
      }
      // 453 on an on-demand view: something else holds the view with other
      // tracks. If it is our own recording, release it and try once more.
      if (err.status === 453 && session.mode === 'view' && !session.retried453) {
        const rec = this.platform.recordingDelegate;
        if (rec && rec.releaseCamera('live view')) {
          session.retried453 = true;
          this.log.info('A recording held the camera; it was released for the live view.');
          await delay(500);
          await this.connectRtsp(session, path);
          return;
        }
      }
      throw err;
    }
    if (videoOnly) {
      return;
    }
    if (session.returnFfmpeg && !rtsp.hasBackchannel) {
      this.log.warn('The agent gave this stream no talk channel (another client started the view); the visitor will not hear you.');
    }
  }

  async watchdog(session) {
    if (session.stopped || session.recovering || session.starting) {
      return;
    }
    const now = Date.now();
    if (now - session.lastHomeKitAt > 30000) {
      this.log.info('HomeKit stopped watching; ending the stream.');
      this.forceStop(session);
      return;
    }
    const silent = now - session.lastVideoAt;
    if (session.rtsp && silent < 6000) {
      session.failures = 0;
      return;
    }
    if (session.mode === 'ring' && !this.platform.activeRing()) {
      this.log.info('The call ended; ending the stream.');
      this.forceStop(session);
      return;
    }
    {
      session.recovering = true;
      session.failures++;
      try {
        if (session.failures > 3) {
          this.log.warn('No video from the station; ending the stream.');
          this.forceStop(session);
          return;
        }
        this.log.debug(`No video for ${Math.round(silent / 1000)} s, reconnecting (attempt ${session.failures}).`);
        if (session.rtsp) {
          const old = session.rtsp;
          session.rtsp = null;
          await old.stop();
        }
        session.lastVideoAt = Date.now();
        if (session.mode === 'view' || !this.platform.activeRing()) {
          session.mode = 'view';
          await this.activateView(session);
          await this.connectRtsp(session);
        } else {
          await this.connectRtsp(session, session.rtspPath);
        }
      } catch (err) {
        this.log.debug(`Reconnect failed: ${err.message}`);
      } finally {
        session.recovering = false;
      }
    }
  }

  forceStop(session) {
    if (session.stopped) {
      return;
    }
    try {
      this.controller.forceStopStreamingSession(session.id);
    } catch (e) {
      // ignore
    }
    this.stopStream(session.id);
  }

  stopStream(sessionId) {
    const pending = this.pending.get(sessionId);
    if (pending) {
      this.pending.delete(sessionId);
      try { pending.videoReturn.close(); } catch (e) { /* ignore */ }
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.stopped) {
      return;
    }
    session.stopped = true;
    this.sessions.delete(sessionId);
    session.timers.forEach((t) => clearInterval(t));
    if (session.videoRelay) {
      session.videoRelay.close();
      session.audioRelay.close();
    }
    if (session.rtsp) {
      session.rtsp.removeAllListeners('video');
      session.rtsp.removeAllListeners('audio');
    }
    for (const proc of [session.ffmpeg, session.returnFfmpeg]) {
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        setTimeout(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); }, 2000);
      }
    }
    for (const sock of [session.videoReturn, session.relaySocket, session.backchannelSocket]) {
      try { if (sock) sock.close(); } catch (e) { /* ignore */ }
    }
    const rtsp = session.rtsp;
    session.rtsp = null;
    (async () => {
      if (rtsp) {
        await rtsp.stop();
      }
      if (session.answeredCallId && this.platform.hangupOnStreamEnd) {
        const stillOurs = [...this.sessions.values()].some((s) => s.answeredCallId === session.answeredCallId);
        if (!stillOurs) {
          await this.platform.client.hangup(session.answeredCallId)
            .then(() => this.log.info('Call hung up.'))
            .catch((err) => this.log.debug(`Hang-up: ${err.message}`));
        }
      } else if (session.mode === 'view') {
        const otherViews = [...this.sessions.values()].some((s) => s.mode === 'view');
        if (!otherViews && !this.platform.activeRing()) {
          await this.platform.client.stopVideo().catch((err) => this.log.debug(`Stop view: ${err.message}`));
        }
      }
      this.log.debug('Stream stopped.');
    })();
  }

  hasViewSessions() {
    return [...this.sessions.values()].some((s) => s.mode === 'view' && !s.stopped);
  }

  shutdown() {
    for (const id of [...this.sessions.keys()]) {
      this.stopStream(id);
    }
    try { fs.unlinkSync(this.snapshotFile); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(this.simSnapshotFile); } catch (e) { /* ignore */ }
  }
}

module.exports = { StreamingDelegate, RtpRelay };
