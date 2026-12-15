'use strict';

/* eslint-disable no-console */
const assert = require('assert');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const hap = require('hap-nodejs');
const { PlatformAccessory } = require('homebridge/lib/platformAccessory');
const { MockAgent } = require('./mock-agent');
const { parseSdp } = require('../src/rtsp-client');
const { AgentEvents } = require('../src/events');
const { BticinoC300XPlatform } = require('../src/platform');
const { Mp4Splitter } = require('../src/recording-delegate');

const FFMPEG = require('ffmpeg-for-homebridge');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push([name, true]);
    console.log(`  ok   ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    results.push([name, false]);
    console.log(`  FAIL ${name}: ${err.stack}`);
  }
}

function makeLog(lines) {
  const write = (level) => (msg) => { lines.push(`[${level}] ${msg}`); if (process.env.VERBOSE) console.log(`    [${level}] ${msg}`); };
  const log = write('info');
  log.info = write('info');
  log.warn = write('warn');
  log.error = write('error');
  log.debug = write('debug');
  return log;
}

async function waitFor(check, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  console.log('Unit tests');
  await test('parseSdp finds receive audio, video and the backchannel', () => {
    const sdp = 'v=0\r\nm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=control:streamid=0\r\nm=video 0 RTP/AVP 96\r\na=control:streamid=1\r\nm=audio 0 RTP/AVP 8 0\r\na=control:streamid=2\r\na=sendonly\r\n';
    const m = parseSdp(sdp);
    assert.strictEqual(m.length, 3);
    assert.strictEqual(m[2].direction, 'sendonly');
    assert.deepStrictEqual(m[2].formats, [8, 0]);
    assert.strictEqual(m[1].control, 'streamid=1');
  });

  await test('poll events: new ring, second press, unit, end', () => {
    const log = makeLog([]);
    const ev = new AgentEvents({ client: {}, log });
    const seen = [];
    ['ring', 'unit', 'ended', 'answered'].forEach((t) => ev.on(t, (e) => seen.push([t, e])));
    ev.applyCallTable({ boot_id: 'b', calls: [] });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c1', kind: 'ring', state: 'ringing', unit: null, press_seq: 1, age_ms: 5 }] });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c1', kind: 'ring', state: 'ringing', unit: '21', attribution: 'caller_frame', press_seq: 1, age_ms: 900 }] });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c1', kind: 'ring', state: 'ringing', unit: '21', attribution: 'caller_frame', press_seq: 2, age_ms: 5000 }] });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c1', kind: 'ring', state: 'answered', unit: '21', press_seq: 2, age_ms: 6000, answered_by: 'station' }] });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c1', kind: 'ring', state: 'ended', unit: '21', press_seq: 2, age_ms: 9000 }] });
    const types = seen.map((s) => s[0]);
    assert.deepStrictEqual(types, ['ring', 'unit', 'ring', 'unit', 'answered', 'ended']);
    assert.strictEqual(seen[1][1].attribution, 'caller_frame');
    assert.strictEqual(seen[2][1].pressSeq, 2);
  });

  await test('poll events: an old ring at start-up does not ring', () => {
    const ev = new AgentEvents({ client: {}, log: makeLog([]) });
    let rang = 0;
    ev.on('ring', () => rang++);
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'old', kind: 'ring', state: 'answered', unit: '21', press_seq: 1, age_ms: 40000 }] });
    assert.strictEqual(rang, 0);
  });

  await test('webhook and poll together ring once per press', () => {
    const ev = new AgentEvents({ client: {}, log: makeLog([]) });
    let rang = 0;
    ev.on('ring', () => rang++);
    ev.applyCallTable({ boot_id: 'b', calls: [] });
    ev.applyPushEvent({ type: 'doorbell.pressed', data: { call_id: 'c9', press_seq: 1, unit: null } });
    ev.applyCallTable({ boot_id: 'b', calls: [{ call_id: 'c9', kind: 'ring', state: 'ringing', unit: null, press_seq: 1, age_ms: 100 }] });
    assert.strictEqual(rang, 1);
  });

  await test('Mp4Splitter: init segment, then moof+mdat fragments', async () => {
    const mp4 = await new Promise((resolve) => {
      const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1']);
      const out = [];
      p.stdout.on('data', (c) => out.push(c));
      p.on('close', () => resolve(Buffer.concat(out)));
    });
    let init = null;
    const frags = [];
    const sp = new Mp4Splitter((b) => { init = b; }, (b) => frags.push(b));
    for (let i = 0; i < mp4.length; i += 777) sp.push(mp4.subarray(i, i + 777));
    assert.strictEqual(init.toString('ascii', 4, 8), 'ftyp');
    assert.ok(init.includes(Buffer.from('moov')));
    assert.ok(frags.length >= 3, `fragments: ${frags.length}`);
    assert.ok(frags.every((f) => f.toString('ascii', 4, 8) === 'moof'));
    // Everything but the closing 'mfra' index, which HomeKit does not use.
    const mfra = mp4.lastIndexOf(Buffer.from('mfra')) - 4;
    assert.strictEqual(init.length + frags.reduce((a, f) => a + f.length, 0), mfra);
  });

  console.log('Integration tests against a mock agent');
  const mock = new MockAgent({ ffmpeg: FFMPEG });
  await mock.start();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'c300x-test-'));
  const logLines = [];
  const published = [];
  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    on() {},
    user: { storagePath: () => storage },
    publishExternalAccessories: (plugin, accs) => published.push(...accs),
  };
  const platform = new BticinoC300XPlatform(makeLog(logLines), {
    platform: 'BticinoC300X',
    host: '127.0.0.1',
    apiPort: mock.apiPort,
    rtspPort: mock.rtspPort,
    token: mock.token,
    audioCodec: process.env.AUDIO === 'OPUS' ? 'OPUS' : 'AAC-ELD',
    stairLight: true,
    exposeAllUnits: true,
    pollIntervalMs: 200,
    unlockResetSeconds: 1,
    motionSeconds: 10,
    recordingTailSeconds: 1,
    simulateRingSwitch: true,
    simulateSeconds: 16,
  }, api);
  await platform.start();
  const accessory = published[0];

  await test('publishes one video doorbell with locks, light and contact', () => {
    assert.ok(accessory, 'no accessory');
    const types = accessory.services.map((s) => s.constructor.name || s.UUID);
    const locks = accessory.services.filter((s) => s.UUID === hap.Service.LockMechanism.UUID);
    assert.strictEqual(locks.length, 3, 'main door + 2 units');
    assert.ok(accessory.services.some((s) => s.UUID === hap.Service.Doorbell.UUID), `no doorbell in ${types}`);
    assert.ok(accessory.services.some((s) => s.UUID === hap.Service.Microphone.UUID), 'no microphone');
    assert.ok(accessory.services.some((s) => s.UUID === hap.Service.Speaker.UUID), 'no speaker');
    assert.ok(accessory.services.some((s) => s.UUID === hap.Service.ContactSensor.UUID), 'no contact sensor');
  });

  let rings = 0;
  const original = platform.doorbellController.ringDoorbell.bind(platform.doorbellController);
  platform.doorbellController.ringDoorbell = () => { rings++; original(); };

  await test('a press of the bell rings HomeKit within one poll', async () => {
    const t0 = Date.now();
    mock.ring('call-1', null);
    await waitFor(() => rings === 1, 2000, 'ring');
    const latency = Date.now() - t0;
    assert.ok(latency < 600, `latency ${latency} ms`);
  });

  await test('the caller frame of unit 21 is learned as the door', async () => {
    mock.identify('call-1', '21');
    await waitFor(() => platform.state.learnedUnit === '21', 2000, 'learned unit');
    assert.strictEqual(platform.preferredUnit(), '21');
    const saved = JSON.parse(fs.readFileSync(path.join(storage, 'bticino-c300x.json'), 'utf8'));
    assert.strictEqual(saved.learnedUnit, '21');
  });

  await test('snapshot during the ring comes from the station (BMP -> JPEG)', async () => {
    const jpeg = await new Promise((resolve, reject) => {
      platform.delegate.handleSnapshotRequest({ width: 640, height: 360 }, (err, buf) => (err ? reject(err) : resolve(buf)));
    });
    assert.ok(jpeg[0] === 0xff && jpeg[1] === 0xd8, 'not a JPEG');
  });

  // ---- live stream during the ring: answer, video, door audio, talk, hang up
  async function runStream(label, expectAnswer) {
    const sessionID = crypto.randomUUID();
    const videoKey = crypto.randomBytes(16);
    const videoSalt = crypto.randomBytes(14);
    const audioKey = crypto.randomBytes(16);
    const audioSalt = crypto.randomBytes(14);

    // HomeKit side: an FFmpeg that decrypts and decodes our video, and a socket for audio.
    const hkVideoPort = 30000 + Math.floor(Math.random() * 10000) * 2;
    const hkAudio = dgram.createSocket('udp4');
    await new Promise((r) => hkAudio.bind(0, '127.0.0.1', r));
    let audioPackets = 0;
    hkAudio.on('message', () => audioPackets++);
    const verifierSdp = [
      'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=hk', 'c=IN IP4 127.0.0.1', 't=0 0',
      `m=video ${hkVideoPort} RTP/AVP 99`, 'a=rtpmap:99 H264/90000',
      `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${Buffer.concat([videoKey, videoSalt]).toString('base64')}`,
    ].join('\r\n') + '\r\n';
    const verifier = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'info', '-protocol_whitelist', 'pipe,udp,rtp,crypto', '-f', 'sdp', '-i', 'pipe:0', '-f', 'null', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let verifierLog = '';
    verifier.stderr.on('data', (c) => { verifierLog += c.toString(); });
    verifier.stdin.end(verifierSdp);
    await delay(300);

    const prepared = await new Promise((resolve, reject) => {
      platform.delegate.prepareStream({
        sessionID, sourceAddress: '127.0.0.1', targetAddress: '127.0.0.1', addressVersion: 'ipv4',
        video: { port: hkVideoPort, srtp_key: videoKey, srtp_salt: videoSalt, srtpCryptoSuite: 0 },
        audio: { port: hkAudio.address().port, srtp_key: audioKey, srtp_salt: audioSalt, srtpCryptoSuite: 0 },
      }, (err, res) => (err ? reject(err) : resolve(res)));
    });
    const opus = platform.audioCodec === 'OPUS';
    await new Promise((resolve, reject) => {
      platform.delegate.handleStreamRequest({
        sessionID,
        type: hap.StreamRequestTypes.START,
        video: { codec: 0, profile: hap.H264Profile.MAIN, level: hap.H264Level.LEVEL3_1, packetizationMode: 0, width: 1280, height: 720, fps: 30, pt: 99, max_bit_rate: 299, rtcp_interval: 0.5, mtu: 1378 },
        audio: { codec: opus ? hap.AudioStreamingCodecType.OPUS : hap.AudioStreamingCodecType.AAC_ELD, channel: 1, bit_rate: 0, sample_rate: 16, packet_time: opus ? 20 : 30, pt: 110, max_bit_rate: 24, rtcp_interval: 5, comfort_noise_pt: 13 },
      }, (err) => (err ? reject(err) : resolve()));
    });

    // HomeKit talks: AAC-ELD/OPUS over SRTP to the port we gave it.
    const talk = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=16000', '-t', '6',
      ...(opus
        ? ['-c:a', 'libopus', '-application', 'lowdelay', '-frame_duration', '20', '-ar', '16000', '-b:a', '24k', '-ac', '1']
        : ['-c:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header', '-ar', '16000', '-b:a', '24k', '-ac', '1']),
      '-payload_type', '110', '-ssrc', '1234', '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
      '-srtp_out_params', Buffer.concat([audioKey, audioSalt]).toString('base64'),
      `srtp://127.0.0.1:${prepared.audio.port}?rtcpport=${prepared.audio.port}&pkt_size=188`,
    ], { stdio: ['ignore', 'ignore', 'ignore'] });

    // HomeKit's receiver reports keep the session alive.
    const rtcp = dgram.createSocket('udp4');
    const keep = setInterval(() => rtcp.send(Buffer.from([0x80, 201, 0, 1, 0, 0, 0, 0]), prepared.video.port, '127.0.0.1'), 500);

    mock.backchannelPackets = [];
    await delay(5000);
    const frames = Number((verifierLog.match(/frame=\s*(\d+)/g) || []).pop()?.replace(/\D/g, '') || 0);
    const decodedVideo = /Stream #0:0: Video: h264/.test(verifierLog);
    const talkPackets = mock.backchannelPackets.length;
    const pcmu = mock.backchannelPackets.filter((p) => (p[1] & 0x7f) === 0 && p.length === 172).length;
    if (process.env.VERBOSE) console.log('talk sizes', [...new Set(mock.backchannelPackets.map((p) => `${p[1] & 0x7f}/${p.length}`))]);

    await new Promise((resolve) => platform.delegate.handleStreamRequest({ sessionID, type: hap.StreamRequestTypes.STOP }, resolve));
    clearInterval(keep);
    rtcp.close();
    talk.kill('SIGKILL');
    verifier.kill('SIGKILL');
    await delay(800);
    hkAudio.close();
    console.log(`       ${label}: video stream decoded=${decodedVideo} frames>=${frames}, audio packets to HomeKit=${audioPackets}, talk packets to the door=${talkPackets} (PCMU 20 ms: ${pcmu})`);
    assert.ok(decodedVideo, `HomeKit side could not decode the video:\n${verifierLog.slice(-1500)}`);
    assert.ok(audioPackets > 20, 'no audio towards HomeKit');
    assert.ok(talkPackets > 50 && pcmu > 50, 'no talk audio towards the door');
    if (expectAnswer) {
      assert.ok(mock.requests.some((r) => /^\/api\/v1\/calls\/[^/]+\/actions\/answer$/.test(r.url)), 'call was not answered');
    }
  }

  await test('live view during the ring: answers, video + audio to HomeKit, talk to the door, hang-up', async () => {
    await runStream('ring', true);
    await waitFor(() => mock.requests.some((r) => r.url === '/api/v1/calls/call-1/actions/hangup'), 3000, 'hang-up');
  });

  await test('unlock with no call opens the learned unit 21', async () => {
    mock.endCall('call-1');
    await delay(500);
    platform.ring.endedAt = Date.now() - 60000; // the call ended a while ago
    mock.requests = [];
    await platform.unlockMainDoor();
    assert.ok(mock.requests.some((r) => r.url === '/api/v1/outdoor-units/21/actions/unlock'), JSON.stringify(mock.requests));
  });

  await test('unlock during a call waits for the caller frame and opens that door', async () => {
    mock.requests = [];
    mock.ring('call-2', null);
    await waitFor(() => platform.ring && platform.ring.callId === 'call-2', 2000, 'ring 2');
    setTimeout(() => mock.identify('call-2', '21'), 300);
    await platform.unlockMainDoor();
    const unlocks = mock.requests.filter((r) => /unlock/.test(r.url));
    assert.ok(unlocks.length >= 2 && unlocks.every((r) => r.url === '/api/v1/outdoor-units/current/actions/unlock' && r.body.call_id === 'call-2'), JSON.stringify(unlocks));
    mock.endCall('call-2');
    await delay(500);
  });

  await test('on-demand live view dials unit 21 explicitly', async () => {
    mock.requests = [];
    await runStream('on demand', false);
    const activate = mock.requests.find((r) => r.url === '/api/v1/video/doorbell/actions/activate');
    assert.ok(activate && activate.body.unit === '21', JSON.stringify(activate));
    await waitFor(() => mock.requests.some((r) => r.url === '/api/v1/video/doorbell/actions/stop'), 3000, 'stop');
  });

  await test('the lock characteristic opens and closes again', async () => {
    const lock = accessory.services.find((s) => s.UUID === hap.Service.LockMechanism.UUID && s.subtype === 'door');
    await lock.getCharacteristic(hap.Characteristic.LockTargetState).handleSetRequest(hap.Characteristic.LockTargetState.UNSECURED);
    assert.strictEqual(lock.getCharacteristic(hap.Characteristic.LockCurrentState).value, hap.Characteristic.LockCurrentState.UNSECURED);
    await delay(1300);
    assert.strictEqual(lock.getCharacteristic(hap.Characteristic.LockCurrentState).value, hap.Characteristic.LockCurrentState.SECURED);
  });

  await test('motion sensor is linked to the camera recording and idle at rest', async () => {
    const motion = accessory.services.find((s) => s.UUID === hap.Service.MotionSensor.UUID);
    // The rings of the earlier tests keep "motion" for 10 s after their press.
    await waitFor(() => motion.getCharacteristic(hap.Characteristic.MotionDetected).value === false, 12000, 'no motion');
    const rec = accessory.services.find((s) => s.UUID === hap.Service.CameraEventRecordingManagement.UUID);
    assert.ok(motion, 'no motion sensor');
    assert.ok(rec, 'no HomeKit Secure Video service');
    assert.ok(rec.linkedServices.includes(motion), 'motion sensor not linked to the recording service');
    assert.strictEqual(motion.getCharacteristic(hap.Characteristic.MotionDetected).value, false);
  });

  // The home hub drops a recording when more than 5 s pass without data.
  function checkHubTiming(times, label) {
    const gaps = times.map((t, i) => t - (i ? times[i - 1] : times.start));
    const worst = Math.max(...gaps);
    console.log(`       ${label}: first data after ${gaps[0]} ms, longest wait between packets ${worst} ms`);
    assert.ok(worst < 5000, `HomeKit would time out: waits ${JSON.stringify(gaps)}`);
  }
  function checkClipPackets(packets) {
    assert.strictEqual(packets[0].data.toString('ascii', 4, 8), 'ftyp');
    const media = packets.slice(1, -1);
    assert.ok(media.length >= 2, `media packets: ${media.length}`);
    assert.ok(media.every((p) => p.data.toString('ascii', 4, 8) === 'moof' && !p.isLast), 'media packets must be moof+mdat');
    const last = packets[packets.length - 1];
    assert.ok(last.isLast && last.data.length === 1, 'the stream must end with the one-byte end marker');
  }

  await test('HomeKit Secure Video: a ring records an fMP4 clip while a live view answers the call', async () => {
    const motion = accessory.services.find((s) => s.UUID === hap.Service.MotionSensor.UUID);
    const rd = platform.recordingDelegate;
    rd.updateRecordingActive(true);
    rd.updateRecordingConfiguration({
      prebufferLength: 4000,
      eventTriggerTypes: [1, 2],
      mediaContainerConfiguration: { type: 0, fragmentLength: 4000 },
      videoCodec: { type: 0, parameters: { profile: hap.H264Profile.MAIN, level: hap.H264Level.LEVEL3_1, bitRate: 800, iFrameInterval: 4000 }, resolution: [1280, 720, 24] },
      audioCodec: { type: hap.AudioRecordingCodecType.AAC_LC, audioChannels: 1, bitrate: 32, samplerate: hap.AudioRecordingSamplerate.KHZ_32 },
    });
    mock.refusals = [];
    const pressedAt = Date.now();
    mock.ring('call-3', '21');
    await waitFor(() => platform.ring && platform.ring.callId === 'call-3', 2000, 'ring 3');
    assert.strictEqual(motion.getCharacteristic(hap.Characteristic.MotionDetected).value, true);
    // The home hub asks for the recording right after the event.
    const packets = [];
    const times = [];
    times.start = Date.now();
    const reader = (async () => {
      for await (const p of rd.handleRecordingStreamRequest(1)) { packets.push(p); times.push(Date.now()); }
    })();
    await delay(2500);
    // Someone opens the live view while the recording runs: answer, then /doorbell.
    await runStream('ring + recording', true);
    assert.deepStrictEqual(mock.refusals, [], 'the agent refused a connection');
    mock.endCall('call-3');
    await reader;
    // The clip ends with the call; "motion" lasts at least 10 s from the press.
    await waitFor(() => motion.getCharacteristic(hap.Characteristic.MotionDetected).value === false, 12000, 'motion off');
    const motionOffAfter = Date.now() - pressedAt;
    assert.ok(motionOffAfter >= 10000, `motion ended after ${motionOffAfter} ms`);
    checkClipPackets(packets);
    checkHubTiming(times, 'ring recording');
    const file = path.join(storage, 'clip.mp4');
    fs.writeFileSync(file, Buffer.concat(packets.slice(0, -1).map((p) => p.data)));
    const probe = await new Promise((resolve) => {
      const p = spawn(FFMPEG, ['-hide_banner', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
      let e = '';
      p.stderr.on('data', (c) => { e += c; });
      p.on('close', (code) => resolve({ code, e }));
    });
    const seconds = (() => { const m = /time=(\d+):(\d+):([\d.]+)/g; let last; let x; while ((x = m.exec(probe.e))) last = x; return last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : 0; })();
    console.log(`       clip: ${packets.length} packets, ${Math.round(fs.statSync(file).size / 1024)} KiB, ${seconds.toFixed(1)} s`);
    assert.strictEqual(probe.code, 0, probe.e.slice(-800));
    assert.ok(/Video: h264.*1280x720/.test(probe.e), probe.e.slice(-800));
    assert.ok(/Audio: aac/.test(probe.e), 'no AAC audio track');
    assert.ok(seconds >= 5, `clip of ${seconds} s`);
  });

  await test('live view while ringing without answering uses the shared video-only path', async () => {
    platform.answerOnStream = false;
    mock.requests = [];
    mock.ring('call-4', '21');
    await waitFor(() => platform.ring && platform.ring.callId === 'call-4', 2000, 'ring 4');
    const rtspUris = [];
    const onRtsp = (e) => rtspUris.push(e.uri);
    mock.on('rtsp', onRtsp);
    await runStream('preview', false).catch((err) => {
      // Video only: no audio to HomeKit and no talk is expected here.
      if (!/no audio towards HomeKit|no talk audio/.test(err.message)) throw err;
    });
    mock.removeListener('rtsp', onRtsp);
    platform.answerOnStream = true;
    assert.ok(rtspUris.some((u) => u.includes('/doorbell-video')), JSON.stringify(rtspUris));
    assert.ok(!mock.requests.some((r) => /actions\/answer$/.test(r.url)), 'the call must not be answered');
    mock.endCall('call-4');
    await delay(500);
  });

  const recorderClients = () => [...mock.rtspState.values()].filter((c) => c.path === 'video').length;

  await test('when the call ends the recording lets go of the camera at once and a live view gets in', async () => {
    const rd = platform.recordingDelegate;
    mock.refusals = [];
    mock.ring('call-5', '21');
    await waitFor(() => platform.ring && platform.ring.callId === 'call-5', 2000, 'ring 5');
    await waitFor(() => recorderClients() === 1, 4000, 'recorder connected');
    await delay(1500);
    mock.endCall('call-5');
    const endedAt = Date.now();
    await waitFor(() => recorderClients() === 0, 2000, 'recorder released');
    console.log(`       recorder released ${Date.now() - endedAt} ms after the end of the call (motion still ${platform.motionDetected})`);
    assert.ok(platform.motionDetected, 'motion should still be on (10 s minimum)');
    mock.requests = [];
    await runStream('on demand after a ring', false);
    assert.deepStrictEqual(mock.refusals, [], 'the agent refused the live view');
    await waitFor(() => rd.current && rd.current.ended, 8000, 'recording finished');
  });

  await test('a recording still on the camera is released for an on-demand live view', async () => {
    const rd = platform.recordingDelegate;
    const callEnded = rd.callEnded;
    rd.callEnded = () => undefined; // as if the end of the call had been missed
    try {
      mock.refusals = [];
      mock.ring('call-6', '21');
      await waitFor(() => platform.ring && platform.ring.callId === 'call-6', 2000, 'ring 6');
      await waitFor(() => recorderClients() === 1, 4000, 'recorder connected');
      mock.endCall('call-6');
      await waitFor(() => platform.ring.state === 'ended', 2000, 'end seen');
      assert.strictEqual(recorderClients(), 1, 'the recorder should still be connected here');
      // The agent itself would refuse a view with audio next to it.
      await runStream('on demand next to a recording', false);
      assert.deepStrictEqual(mock.refusals, [], 'the agent refused the live view');
    } finally {
      rd.callEnded = callEnded;
    }
  });

  await test('the "Simular timbre" switch plays a ring with the real camera and makes no call', async () => {
    const sim = accessory.services.find((s) => s.UUID === hap.Service.Switch.UUID && s.subtype === 'simulate-ring');
    const motion = accessory.services.find((s) => s.UUID === hap.Service.MotionSensor.UUID);
    const rd = platform.recordingDelegate;
    assert.ok(sim, 'no simulate switch');
    await waitFor(() => motion.getCharacteristic(hap.Characteristic.MotionDetected).value === false, 15000, 'no motion');
    await waitFor(() => recorderClients() === 0 && !platform.activeRing(), 5000, 'idle');
    mock.requests = [];
    mock.refusals = [];
    const rtspUris = [];
    const onRtsp = (e) => rtspUris.push(e.uri);
    mock.on('rtsp', onRtsp);
    const ringsBefore = rings;
    const t0 = Date.now();
    await sim.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    await waitFor(() => rings === ringsBefore + 1, 3000, 'doorbell event');
    const activate = mock.requests.find((r) => r.url === '/api/v1/video/doorbell/actions/activate');
    assert.ok(activate && activate.body.unit === '21', `camera not switched on: ${JSON.stringify(activate)}`);
    // Motion (the hub's cue to record) waits for the video, at most 4 s.
    await waitFor(() => motion.getCharacteristic(hap.Characteristic.MotionDetected).value === true, 4500, 'motion');
    assert.strictEqual(await sim.getCharacteristic(hap.Characteristic.On).handleGetRequest(), true);
    // The home hub asks for the recording.
    const packets = [];
    const times = [];
    const reader = (async () => {
      // Like the hub: it asks once it sees the motion.
      await waitFor(() => motion.getCharacteristic(hap.Characteristic.MotionDetected).value === true, 6000, 'motion');
      times.start = Date.now();
      for await (const p of rd.handleRecordingStreamRequest(2)) { packets.push(p); times.push(Date.now()); }
    })();
    // The doorbell notification asks for a picture.
    const jpeg = await platform.delegate.getSnapshot({ width: 640 });
    const snapshotMs = Date.now() - t0;
    assert.ok(jpeg[0] === 0xff && jpeg[1] === 0xd8, 'snapshot is not a JPEG');
    assert.ok(!mock.requests.some((r) => /snapshot/.test(r.url)), 'the picture should come from the recording');
    // Live view during the simulated ring: on demand, shared with the recording.
    await runStream('simulated ring', false);
    assert.deepStrictEqual(mock.refusals, [], 'the agent refused a client');
    assert.ok(!mock.requests.some((r) => /\/calls\//.test(r.url)), 'a call was answered or hung up');
    assert.ok(!mock.requests.some((r) => r.url === '/api/v1/video/doorbell/actions/stop'), 'camera switched off during the simulation');
    await waitFor(() => !platform.activeRing(), 20000, 'end of the simulation');
    await reader;
    mock.removeListener('rtsp', onRtsp);
    await waitFor(() => mock.requests.some((r) => r.url === '/api/v1/video/doorbell/actions/stop'), 3000, 'camera off');
    assert.strictEqual(sim.getCharacteristic(hap.Characteristic.On).value, false);
    assert.ok(!rtspUris.some((u) => u.includes('/doorbell-video')), JSON.stringify(rtspUris));
    checkClipPackets(packets);
    checkHubTiming(times, 'simulated ring recording');
    const kib = Math.round(packets.reduce((a, p) => a + p.data.length, 0) / 1024);
    console.log(`       simulated ring: snapshot after ${snapshotMs} ms (${Math.round(jpeg.length / 1024)} KiB), clip ${packets.length} packets ${kib} KiB, over after ${Math.round((Date.now() - t0) / 1000)} s`);
  });

  platform.recordingDelegate.shutdown();
  platform.events.stop();
  platform.delegate.shutdown();
  mock.stop();
  const failed = results.filter((r) => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (failed) {
    console.log(logLines.slice(-40).join('\n'));
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
