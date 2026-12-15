'use strict';

const dgram = require('dgram');
const { spawn, execFile } = require('child_process');

/** Binds a UDP socket to `port` (0 = any) on `host` and resolves with it. */
function bindUdp(port = 0, host = '0.0.0.0', type = 'udp4') {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(type);
    socket.once('error', reject);
    socket.bind(port, host, () => {
      socket.removeListener('error', reject);
      // A late ICMP error must never become an uncaught exception.
      socket.on('error', () => undefined);
      resolve(socket);
    });
  });
}

/**
 * Finds an even UDP port whose successor is free too (RTP + RTCP), for
 * sockets that FFmpeg opens itself. There is a short window between the
 * check and FFmpeg's bind; ports come from the ephemeral range so a clash is
 * unlikely.
 */
async function reserveRtpPortPair(host = '127.0.0.1', type = 'udp4') {
  for (let attempt = 0; attempt < 30; attempt++) {
    const probe = await bindUdp(0, host, type);
    let port = probe.address().port;
    probe.close();
    if (port % 2 === 1) {
      port -= 1;
    }
    if (port < 10000 || port > 65530) {
      continue;
    }
    try {
      const a = await bindUdp(port, host, type);
      try {
        const b = await bindUdp(port + 1, host, type);
        b.close();
        a.close();
        return port;
      } catch (e) {
        a.close();
      }
    } catch (e) {
      // try again
    }
  }
  throw new Error('No free UDP port pair');
}

/** Runs FFmpeg with `input` on stdin and resolves with stdout. */
function ffmpegConvert(ffmpegPath, args, input, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, timeoutMs);
    proc.stdout.on('data', (c) => out.push(c));
    proc.stderr.on('data', (c) => { err = (err + c.toString()).slice(-2000); });
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const buffer = Buffer.concat(out);
      if (buffer.length > 0) {
        resolve(buffer);
      } else {
        reject(new Error(`ffmpeg exited with ${code}: ${err.trim().split('\n').pop() || 'no output'}`));
      }
    });
    proc.stdin.on('error', () => undefined);
    if (input) {
      proc.stdin.end(input);
    } else {
      proc.stdin.end();
    }
  });
}

/** Lists which of the codecs we care about this FFmpeg has. */
function probeFfmpeg(ffmpegPath) {
  const run = (arg) => new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', arg], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout));
    });
  });
  return Promise.all([run('-encoders'), run('-decoders')]).then(([enc, dec]) => ({
    found: enc.length > 0,
    libfdk_aac: /\slibfdk_aac\s/.test(enc),
    libfdk_aac_decoder: /\slibfdk_aac\s/.test(dec),
    libopus: /\slibopus\s/.test(enc),
    libx264: /\slibx264\s/.test(enc),
  }));
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { bindUdp, reserveRtpPortPair, ffmpegConvert, probeFfmpeg, delay };
