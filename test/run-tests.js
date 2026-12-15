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
      assert.ok(mock.requests.some((r) => r.url === '/api/v1/calls/call-1/actions/answer'), 'call was not answered');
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
