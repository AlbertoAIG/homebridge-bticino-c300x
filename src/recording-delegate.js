'use strict';

const { spawn } = require('child_process');
const { RtspClient } = require('./rtsp-client');
const { RtpRelay } = require('./streaming-delegate');
const { bindUdp, reserveRtpPortPair, delay } = require('./util');

const MAX_EVENT_SECONDS = 180;

/** Splits FFmpeg's fragmented MP4 into the init segment and moof+mdat fragments. */
class Mp4Splitter {
  constructor(onInit, onFragment) {
    this.buffer = Buffer.alloc(0);
    this.head = [];
    this.pending = [];
    this.initDone = false;
    this.onInit = onInit;
    this.onFragment = onFragment;
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.buffer.length < 8) {
        return;
      }
      let size = this.buffer.readUInt32BE(0);
      const type = this.buffer.toString('ascii', 4, 8);
      if (size === 1) {
        if (this.buffer.length < 16) {
          return;
        }
        size = Number(this.buffer.readBigUInt64BE(8));
      }
      if (size < 8) {
        // size 0 ("to the end of the file") never comes from a fragmented stream.
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < size) {
        return;
      }
      const box = this.buffer.subarray(0, size);
      this.buffer = this.buffer.subarray(size);
      this.onBox(type, Buffer.from(box));
    }
  }

  onBox(type, box) {
    if (!this.initDone) {
      this.head.push(box);
      if (type === 'moov') {
        this.initDone = true;
        this.onInit(Buffer.concat(this.head));
        this.head = [];
      }
      return;
    }
    this.pending.push(box);
    if (type === 'mdat') {
      this.onFragment(Buffer.concat(this.pending));
      this.pending = [];
    }
  }
}

/**
 * One recording: the video of one doorbell event, from the press until the
 * motion sensor goes back to "no motion", as fragmented MP4.
 */
class EventRecording {
  constructor(delegate, configuration) {
    this.delegate = delegate;
    this.platform = delegate.platform;
    this.log = delegate.log;
    this.configuration = configuration;
    this.init = null;
    this.fragments = [];
    this.ended = false;
    this.waiters = [];
    this.startedAt = Date.now();
  }

  notify() {
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((w) => w());
  }

  waitForChange(timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async start() {
    const cfg = this.configuration;
    const [width, height, fps] = cfg.videoCodec.resolution;
    const params = cfg.videoCodec.parameters;
    const { H264Profile, H264Level, AudioRecordingCodecType } = this.platform.hap;
    const profile = params.profile === H264Profile.HIGH ? 'high' : params.profile === H264Profile.MAIN ? 'main' : 'baseline';
    const level = params.level === H264Level.LEVEL4_0 ? '4.0' : params.level === H264Level.LEVEL3_2 ? '3.2' : '3.1';
    const bitrate = Math.max(300, Math.min(Number(params.bitRate) || 800, this.platform.maxBitrate * 2));
    const keyframeSeconds = Math.max(1, (Number(params.iFrameInterval) || 4000) / 1000);
    const sampleRate = samplerateHz(cfg.audioCodec.samplerate);
    const audioBitrate = Number(cfg.audioCodec.bitrate) || 32;
    const eld = cfg.audioCodec.type === AudioRecordingCodecType.AAC_ELD;

    this.relaySocket = await bindUdp(0, '127.0.0.1');
    this.videoInPort = await reserveRtpPortPair('127.0.0.1');
    this.relay = new RtpRelay(this.relaySocket, this.videoInPort, 96, 3000);

    const sdp = [
      'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=C300X recording', 'c=IN IP4 127.0.0.1', 't=0 0',
      `m=video ${this.videoInPort} RTP/AVP 96`, 'a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1',
    ].join('\r\n') + '\r\n';
    // Before the call is answered the station sends no door audio, and the
    // video-only path never does: the recording gets a silent audio track,
    // which HomeKit expects.
    const args = [
      '-hide_banner', '-loglevel', this.platform.debugFfmpeg ? 'verbose' : 'error',
      '-protocol_whitelist', 'pipe,file,udp,rtp',
      '-fflags', '+genpts+discardcorrupt', '-analyzeduration', '1500000', '-probesize', '2000000',
      '-thread_queue_size', '512', '-f', 'sdp', '-i', 'pipe:0',
      '-re', '-thread_queue_size', '512', '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=${sampleRate}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', this.platform.recordingEncoder,
      ...(this.platform.recordingEncoder === 'libx264'
        ? ['-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', profile, '-level:v', level]
        : []),
      '-pix_fmt', 'yuv420p', '-r', String(Math.min(fps || 25, 25)),
      '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
      '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
      // Keyframes at 0, K/2, 3K/2, 5K/2...: the first fragment is half as long,
      // so the first video reaches HomeKit well within its 5 s limit.
      '-force_key_frames', `expr:gte(t,if(eq(n_forced,0),0,n_forced*${keyframeSeconds}-${keyframeSeconds / 2}))`,
      '-c:a', 'libfdk_aac', '-profile:a', eld ? 'aac_eld' : 'aac_low',
      '-ar', String(sampleRate), '-b:a', `${audioBitrate}k`, '-ac', '1',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+skip_sidx+skip_trailer',
      '-flush_packets', '1',
      'pipe:1',
    ];
    // A simulated ring has no ring picture: the recording writes one.
    const ring = this.platform.activeRing();
    this.simulated = Boolean(ring && ring.simulated);
    const snapshotFile = this.simulated && this.platform.delegate && this.platform.delegate.simSnapshotFile;
    if (snapshotFile) {
      args.push('-map', '0:v:0', '-vf', "fps=1,scale='min(1280,iw)':-2", '-q:v', '4', '-update', '1', '-f', 'image2', '-y', snapshotFile);
    }
    this.log.debug(`Recording FFmpeg: ${args.join(' ')}`);
    const proc = spawn(this.platform.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.ffmpeg = proc;
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(sdp);
    const splitter = new Mp4Splitter(
      (init) => { this.init = init; this.notify(); },
      (fragment) => { this.fragments.push(fragment); this.notify(); },
    );
    proc.stdout.on('data', (c) => splitter.push(c));
    let tail = '';
    proc.stderr.on('data', (c) => {
      const text = c.toString();
      if (this.platform.debugFfmpeg) {
        text.split('\n').filter(Boolean).forEach((l) => this.log.info(`[ffmpeg recording] ${l}`));
      } else {
        tail = (tail + text).slice(-800);
      }
    });
    proc.on('error', (err) => this.log.error(`Recording FFmpeg: ${err.message}`));
    // 'close': after the last output was read, so no finished fragment is lost.
    proc.on('close', (code) => {
      if (code && code !== 255 && tail.trim()) {
        this.log.warn(`[ffmpeg recording] ${tail.trim().split('\n').slice(-2).join(' | ')}`);
      }
      this.ended = true;
      this.cleanup();
      this.notify();
    });

    this.maxTimer = setTimeout(() => this.finish('limit'), MAX_EVENT_SECONDS * 1000);
    await delay(200); // FFmpeg must listen before the keyframe arrives
    await this.connect();
  }

  async connect() {
    // The video-only path shares the ringing call with every other client
    // (Home Assistant, a HomeKit live view) and never answers it.
    if (this.ended || this.stopping) {
      return;
    }
    if (!this.platform.activeRing()) {
      this.finish('no call any more'); // no video will come: do not wait for the time limit
      return;
    }
    // A simulated ring is an on-demand view: with no call the agent shares
    // it only between clients that ask for the same tracks, so ask for what
    // a live view asks for (video and audio, the audio is not used).
    const simulated = Boolean(this.platform.activeRing().simulated);
    const rtsp = new RtspClient({
      host: this.platform.host,
      port: this.platform.rtspPort,
      path: simulated ? this.platform.rtspPath : this.platform.rtspVideoPath,
      username: this.platform.config.rtspUsername || '',
      password: this.platform.config.rtspPassword || '',
      log: this.log,
      wantAudio: simulated,
      wantBackchannel: false,
    });
    this.relay.newGeneration();
    rtsp.on('video', (packet) => this.relay.push(packet));
    rtsp.on('close', () => {
      if (this.rtsp === rtsp) {
        this.rtsp = null;
      }
    });
    this.rtsp = rtsp;
    try {
      await rtsp.start();
      this.log.debug('Recording the doorbell event.');
    } catch (err) {
      this.rtsp = null;
      rtsp.finish();
      this.log.warn(`Recording: could not get the doorbell video (${err.message}).`);
    }
  }

  /** The event is over (no motion any more): flush the last fragment and end. */
  finish(reason) {
    if (this.stopping || this.ended) {
      return;
    }
    this.stopping = true;
    this.stoppedAt = Date.now();
    this.log.debug(`Recording ends (${reason}).`);
    clearTimeout(this.maxTimer);
    const rtsp = this.rtsp;
    this.rtsp = null;
    if (rtsp) {
      rtsp.removeAllListeners('video');
      rtsp.stop();
    }
    // With RTP input FFmpeg does not end on SIGINT or SIGTERM (it would go on
    // encoding), and HomeKit allows only 5 s between packets: so the piece
    // after the last finished fragment (under 4 s, often after the call) is
    // given up and FFmpeg is stopped at once, which ends the stream.
    const proc = this.ffmpeg;
    if (proc && proc.exitCode === null) {
      proc.kill('SIGINT');
      setTimeout(() => {
        if (proc.exitCode === null) {
          proc.kill('SIGKILL');
        }
      }, 500);
    }
  }

  cleanup() {
    clearTimeout(this.maxTimer);
    if (this.relay) {
      this.relay.close();
    }
    try { if (this.relaySocket) this.relaySocket.close(); } catch (e) { /* ignore */ }
    this.relaySocket = null;
  }

  /** Yields the init segment and every fragment; the last one carries isLast. */
  /** Resolves when FFmpeg has the video's header (or gave up), at most after ms. */
  async waitForInit(ms) {
    const until = Date.now() + ms;
    while (!this.init && !this.ended && Date.now() < until) {
      await this.waitForChange(Math.max(1, Math.min(250, until - Date.now())));
    }
    return Boolean(this.init);
  }

  async *read(signal) {
    // HomeKit gives up on a recording when more than 5 s pass without data,
    // and then keeps nothing. So every fragment goes out the moment FFmpeg
    // has finished it, and if nothing comes for HOMEKIT_WAIT_MS the stream is
    // ended cleanly (a one-byte end packet, which HomeKit accepts), which
    // keeps the clip HomeKit already has.
    let lastSent = Date.now();
    const waitUntil = async (deadline) => {
      await this.waitForChange(Math.max(1, Math.min(1000, deadline - Date.now())));
    };
    while (!this.init && !this.ended) {
      if (signal && signal.aborted) {
        return;
      }
      if (Date.now() - lastSent >= HOMEKIT_WAIT_MS) {
        this.log.warn('Recording: no video from the station in time for HomeKit.');
        yield { data: END_OF_STREAM, isLast: true };
        return;
      }
      await waitUntil(lastSent + HOMEKIT_WAIT_MS);
    }
    if (!this.init) {
      throw new Error('the recording produced no video');
    }
    yield { data: this.init, isLast: false };
    lastSent = Date.now();
    this.sent = { packets: 1, bytes: this.init.length };
    let index = 0;
    for (;;) {
      if (signal && signal.aborted) {
        return;
      }
      if (index < this.fragments.length) {
        const fragment = this.fragments[index++];
        this.sent.packets++;
        this.sent.bytes += fragment.length;
        yield { data: fragment, isLast: false };
        lastSent = Date.now();
        continue;
      }
      if (this.ended) {
        yield { data: END_OF_STREAM, isLast: true };
        return;
      }
      if (Date.now() - lastSent >= HOMEKIT_WAIT_MS) {
        // The end of a call (FFmpeg still writing the last piece) or the
        // station's video stalled: end here rather than let HomeKit time out.
        if (!this.stopping) {
          this.log.debug('Recording: the video stalled; ending the clip for HomeKit.');
          this.finish('video stalled');
        }
        yield { data: END_OF_STREAM, isLast: true };
        return;
      }
      await waitUntil(lastSent + HOMEKIT_WAIT_MS);
    }
  }

}

const END_OF_STREAM = Buffer.alloc(1);
// HomeKit allows 5 s between two packets of a recording; stay below it.
const HOMEKIT_WAIT_MS = 4500;

// Why HomeKit closed a recording stream (HDSProtocolSpecificErrorReason).
const CLOSE_REASONS = {
  0: 'normal end',
  1: 'not allowed (recording off for this mode in the Home app?)',
  2: 'busy',
  3: 'cancelled',
  4: 'unsupported',
  5: 'unexpected failure',
  6: 'timeout: the video came too slowly',
  7: 'bad data: HomeKit could not use the video',
  8: 'protocol error',
  9: 'invalid configuration',
};

function samplerateHz(value) {
  // AudioRecordingSamplerate: 0=8k 1=16k 2=24k 3=32k 4=44.1k 5=48k
  return [8000, 16000, 24000, 32000, 44100, 48000][Number(value)] || 32000;
}

/**
 * HomeKit Secure Video for the doorbell. The station's camera is only on
 * during a call, so there is no pre-buffer: a recording starts with the
 * press of the bell and ends when the motion sensor goes back to "no motion".
 */
class RecordingDelegate {
  constructor(platform) {
    this.platform = platform;
    this.log = platform.log;
    this.active = false;
    this.configuration = undefined;
    this.current = null;
    this.streams = new Map();
  }

  updateRecordingActive(active) {
    if (this.active !== active) {
      this.log.info(`HomeKit Secure Video recording ${active ? 'on' : 'off'}.`);
    }
    this.active = active;
    if (!active && this.current) {
      this.current.finish('recording off');
    }
  }

  updateRecordingConfiguration(configuration) {
    this.configuration = configuration;
    if (configuration) {
      const [w, h, fps] = configuration.videoCodec.resolution;
      this.log.debug(`Recording configuration: ${w}x${h}@${fps}, ${configuration.videoCodec.parameters.bitRate} kbit/s.`);
    }
  }

  /** Called on the press of the bell: start capturing at once. */
  eventStarted() {
    if (!this.active || !this.configuration) {
      return null;
    }
    if (this.current && !this.current.stopping && !this.current.ended) {
      return this.current;
    }
    const recording = new EventRecording(this, this.configuration);
    this.current = recording;
    recording.start().catch((err) => {
      this.log.warn(`Recording could not start: ${err.message}`);
      recording.finish('error');
    });
    return recording;
  }

  /** Called when the motion sensor goes back to "no motion". */
  eventEnded() {
    if (this.current) {
      // HomeKit records a few seconds past the end of the motion.
      const recording = this.current;
      setTimeout(() => recording.finish('event over'), this.platform.recordingTailSeconds * 1000);
    }
  }

  /**
   * The call is over: the station sends no more video, so end the clip now.
   * Above all this lets go of the agent's RTSP stream at once: with no call
   * running the agent shares its view only between clients that ask for the
   * same tracks, and a video-only recorder left connected would keep out a
   * live view with audio (HomeKit's or Home Assistant's) with a 453.
   */
  callEnded() {
    if (this.current && !this.current.stopping && !this.current.ended) {
      this.current.finish('call ended');
    }
  }

  /** Give the camera to a live view: true if a recording had to let go of it. */
  releaseCamera(reason) {
    const recording = this.current;
    if (!recording) {
      return false;
    }
    if (recording.stopping || recording.ended) {
      // Its TEARDOWN may still be on its way: worth one more try.
      return Date.now() - (recording.stoppedAt || 0) < 2000;
    }
    if (!recording.rtsp) {
      return false;
    }
    recording.finish(reason);
    return true;
  }

  async *handleRecordingStreamRequest(streamId, signal) {
    let recording = this.current && !this.current.ended ? this.current : null;
    if (!recording && this.platform.activeRing()) {
      recording = this.eventStarted();
    }
    if (!recording) {
      throw new Error('no doorbell event to record');
    }
    this.log.info('HomeKit is recording the doorbell event.');
    recording.requestedAt = Date.now();
    this.streams.set(streamId, recording);
    // Kept until HomeKit closes or acknowledges the stream, for the log line.
    yield* recording.read(signal);
  }

  acknowledgeStream(streamId) {
    this.closeRecordingStream(streamId);
  }

  closeRecordingStream(streamId, reason) {
    const recording = this.streams.get(streamId);
    this.streams.delete(streamId);
    const sent = recording && recording.sent
      ? `${recording.sent.packets} packets, ${Math.round(recording.sent.bytes / 1024)} KiB in ${Math.round((Date.now() - recording.requestedAt) / 1000)} s`
      : 'no video sent';
    if (reason === undefined || reason === 0) {
      this.log.info(`HomeKit finished the recording (${sent}).`);
    } else {
      this.log.warn(`HomeKit stopped the recording: ${CLOSE_REASONS[reason] || `reason ${reason}`} (${sent}).`);
    }
  }

  shutdown() {
    if (this.current) {
      this.current.finish('shutdown');
    }
  }
}

module.exports = { RecordingDelegate, Mp4Splitter };
