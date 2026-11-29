#!/usr/bin/env node
// Test harness for the LiberaCast Cam native USB server (android/cam-server).
//
// Pushes vendor/liberacast-cam/liberacast-cam.jar to the phone, starts it with app_process,
// forwards a local TCP port to the abstract socket, prints the hello summary, starts capture,
// records the Annex-B H.264 stream to a .h264 file for N seconds, prints stats, stops and cleans
// up (server killed, forward removed). Node built-ins only.
//
//   node scripts/test-native-cam.mjs [--camera 0] [--w 1920] [--h 1080] [--fps 30|60]
//        [--seconds 10] [--bitrate 10000000] [--bitrate-mode cbr|vbr] [--torch] [--ev -1]
//        [--zoom 2] [--out file.h264] [--serial SERIAL] [--port N] [--jar path] [--no-push]
//        [--list] [--ffprobe] [--debug]
// --torch turns the torch on at 1/3 of the run and off at 2/3. Exit code 1 if no frame arrived.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE_JAR = '/data/local/tmp/liberacast-cam.jar';
const SOCKET = 'liberacast-cam';
const MAIN_CLASS = 'com.liberacast.cam.Server';

const TYPE_JSON = 0x01;
const TYPE_CONFIG = 0x02;
const TYPE_VIDEO = 0x03;

function parseArgs(argv) {
  const o = {
    camera: '0', w: 1920, h: 1080, fps: 30, bitrate: 10_000_000, seconds: 10,
    torch: false, ev: null, zoom: null, out: null, serial: process.env.ANDROID_SERIAL || null,
    port: 0, jar: path.join(ROOT, 'vendor', 'liberacast-cam', 'liberacast-cam.jar'),
    push: true, list: false, ffprobe: false, debug: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case '--camera': o.camera = val(); break;
      case '--w': o.w = Number(val()); break;
      case '--h': o.h = Number(val()); break;
      case '--fps': o.fps = Number(val()); break;
      case '--bitrate': o.bitrate = Number(val()); break;
      case '--bitrate-mode': o.bitrateMode = val(); break;
      case '--seconds': o.seconds = Number(val()); break;
      case '--torch': o.torch = true; break;
      case '--ev': o.ev = Number(val()); break;
      case '--zoom': o.zoom = Number(val()); break;
      case '--out': o.out = path.resolve(val()); break;
      case '--serial': o.serial = val(); break;
      case '--port': o.port = Number(val()); break;
      case '--jar': o.jar = path.resolve(val()); break;
      case '--no-push': o.push = false; break;
      case '--list': o.list = true; break;
      case '--ffprobe': o.ffprobe = true; break;
      case '--debug': o.debug = true; break;
      case '-h': case '--help':
        console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 13).join('\n'));
        process.exit(0);
        break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!o.out) o.out = path.join(os.tmpdir(), `liberacast-cam-${o.camera}-${o.w}x${o.h}-${o.fps}.h264`);
  return o;
}

const opt = parseArgs(process.argv.slice(2));
const serialArgs = opt.serial ? ['-s', opt.serial] : [];

function adb(args, { check = true } = {}) {
  const r = spawnSync('adb', [...serialArgs, ...args], { encoding: 'utf8' });
  if (r.error) throw new Error(`adb ${args.join(' ')}: ${r.error.message}`);
  if (check && r.status !== 0) throw new Error(`adb ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const log = (...a) => console.log(`[${String(ms()).padStart(6)} ms]`, ...a);
const sleep = (n) => new Promise((r) => setTimeout(r, n));
const mbps = (bps) => `${(bps / 1e6).toFixed(2)} Mbps`;

let server = null;
let forwardSpec = null;
let sock = null;
let cleaned = false;

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (sock) sock.destroy();
  if (server && server.exitCode === null) {
    const exited = await Promise.race([
      new Promise((r) => server.once('exit', () => r(true))),
      sleep(3000).then(() => false),
    ]);
    if (!exited) log('server still running, killing it');
  }
  adb(['shell', 'pkill', '-f', MAIN_CLASS], { check: false });
  if (server && server.exitCode === null) server.kill();
  if (forwardSpec) adb(['forward', '--remove', forwardSpec], { check: false });
  const left = adb(['shell', 'pgrep', '-f', MAIN_CLASS], { check: false }).trim();
  log(`cleanup done (server process ${left ? `STILL ALIVE: ${left}` : 'gone'}, forward ${forwardSpec || '-'} removed)`);
}

process.on('SIGINT', () => { cleanup().then(() => process.exit(130)); });

// ---- stream state ---------------------------------------------------------------------------
const stats = {
  frames: 0, keyframes: 0, configs: 0, bytes: 0, firstPts: null, lastPts: null,
  tFirst: null, tLast: null, intervals: [], prevPts: null,
};
const statuses = [];
const events = [];
let hello = null;
let started = null;
let tStartSent = null;
let out = null;
const waiters = {};

function waitFor(name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { delete waiters[name]; reject(new Error(`timeout waiting for ${name}`)); }, timeoutMs);
    waiters[name] = (v, err) => { clearTimeout(timer); delete waiters[name]; if (err) reject(err); else resolve(v); };
  });
}
function signal(name, v) { if (waiters[name]) waiters[name](v); }
function fail(name, err) { if (waiters[name]) waiters[name](null, err); }

function send(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(5);
  header[0] = TYPE_JSON;
  header.writeUInt32BE(payload.length, 1);
  sock.write(Buffer.concat([header, payload]));
  log('->', JSON.stringify(obj));
}

function describeConfig(buf) {
  const nals = [];
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const start = buf[i + 2] === 1 ? i + 3 : i + 4;
      const type = buf[start] & 0x1f;
      let info = `NAL ${type}`;
      if (type === 7) {
        const profile = buf[start + 1];
        const level = buf[start + 3];
        const names = { 66: 'Baseline', 77: 'Main', 100: 'High' };
        info = `SPS profile ${names[profile] || profile} level ${(level / 10).toFixed(1)}`;
      } else if (type === 8) info = 'PPS';
      nals.push(info);
      i = start;
    }
  }
  return nals.join(', ');
}

function onJson(msg) {
  switch (msg.type) {
    case 'hello': {
      hello = msg;
      log(`hello: ${msg.manufacturer || ''} ${msg.model} sdk ${msg.sdk} protocol v${msg.version}, encoders: ${(msg.encoders || []).join(', ')}`);
      for (const c of msg.cameras) {
        const hs = c.highSpeed.length
          ? [...new Set(c.highSpeed.map((x) => `${x.w}x${x.h}@[${x.fpsMin},${x.fpsMax}]`))].join(' ')
          : 'none';
        log(`  camera ${c.id}: ${c.facing}, orientation ${c.sensorOrientation}, torch ${c.torch}, zoom ${JSON.stringify(c.zoom)}, ev ${JSON.stringify(c.ev)}`
          + `, focal ${c.focalLength}${c.logical ? ' (logical)' : ''}`);
        log(`     fpsRanges ${c.fpsRanges.map((r) => `[${r}]`).join(' ')}`);
        log(`     highSpeed ${hs}`);
        log(`     sizes (${c.sizes.length}): ${c.sizes.slice(0, 14).map((s) => s.join('x')).join(' ')}${c.sizes.length > 14 ? ' ...' : ''}`);
      }
      signal('hello', msg);
      break;
    }
    case 'started':
      started = msg;
      log('<- started', JSON.stringify(msg), `(${Math.round(performance.now() - tStartSent)} ms after start)`);
      signal('started', msg);
      break;
    case 'status': {
      const rel = tStartSent ? ((performance.now() - tStartSent) / 1000).toFixed(1) : '?';
      statuses.push({ t: rel, ...msg });
      log(`<- status +${rel}s fpsOut=${msg.fpsOut} fpsCamera=${msg.fpsCamera} torch=${msg.torch}`
        + ` torchState=${msg.torchState ?? '-'} flashMode=${msg.flashModeResult ?? '-'} bitrateOut=${mbps(msg.bitrateOut || 0)}`
        + ` exp=${msg.exposureMs ?? '-'}ms iso=${msg.iso ?? '-'} frameDur=${msg.frameDurationMs ?? '-'}ms dropped=${msg.dropped ?? '-'}`
        + (opt.debug ? ` results=${msg.fpsResults} queued=${msg.queuedBytes} failures=${msg.captureFailures} lost=${msg.buffersLost}` : ''));
      break;
    }
    case 'error':
      events.push(`error${msg.fatal ? ' (fatal)' : ''}: ${msg.message}`);
      log(`<- ERROR${msg.fatal ? ' (fatal)' : ''}`, msg.message);
      if (msg.fatal) fail('started', new Error(`start failed: ${msg.message}`));
      break;
    case 'stopped':
      log('<- stopped', JSON.stringify(msg));
      signal('stopped', msg);
      break;
    default:
      log('<-', JSON.stringify(msg));
  }
}

function onFrame(type, payload) {
  if (type === TYPE_JSON) {
    onJson(JSON.parse(payload.toString('utf8')));
  } else if (type === TYPE_CONFIG) {
    stats.configs++;
    log(`<- codec config ${payload.length} bytes: ${describeConfig(payload)}`);
    if (out !== null) fs.writeSync(out, payload);
  } else if (type === TYPE_VIDEO) {
    const now = performance.now();
    const pts = Number(payload.readBigInt64BE(0));
    const key = (payload[8] & 1) === 1;
    const au = payload.subarray(9);
    if (stats.frames === 0) {
      stats.firstPts = pts;
      stats.tFirst = now;
      log(`<- first video packet (${key ? 'keyframe' : 'NOT a keyframe'}, ${au.length} bytes) ${Math.round(now - tStartSent)} ms after start`);
    } else {
      stats.intervals.push((pts - stats.prevPts) / 1000);
    }
    stats.prevPts = pts;
    stats.lastPts = pts;
    stats.tLast = now;
    stats.frames++;
    stats.bytes += au.length;
    if (key) stats.keyframes++;
    if (out !== null) fs.writeSync(out, au);
  } else {
    log(`<- unknown message type ${type} (${payload.length} bytes)`);
  }
}

// ---- main -----------------------------------------------------------------------------------
async function main() {
  if (opt.push) {
    if (!fs.existsSync(opt.jar)) throw new Error(`${opt.jar} not found (run node scripts/build-native-cam.mjs)`);
    adb(['push', opt.jar, REMOTE_JAR]);
    log(`pushed ${path.basename(opt.jar)} (${fs.statSync(opt.jar).size} bytes) to ${REMOTE_JAR}`);
  }
  adb(['shell', 'pkill', '-f', MAIN_CLASS], { check: false });

  server = spawn('adb', [...serialArgs, 'shell', `CLASSPATH=${REMOTE_JAR}`, 'app_process', '/', MAIN_CLASS,
    'timeout=15000', ...(opt.debug ? ['debug'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.setEncoding('utf8');
  server.stderr.on('data', (d) => d.split(/\r?\n/).filter(Boolean).forEach((l) => log(`[phone] ${l}`)));
  server.on('exit', (code) => log(`server process exited (code ${code})`));
  const ready = new Promise((resolve, reject) => {
    let acc = '';
    server.stdout.setEncoding('utf8');
    server.stdout.on('data', (d) => {
      acc += d;
      if (acc.includes('LIBERACAST_CAM_READY')) resolve();
      if (acc.includes('LIBERACAST_CAM_ERROR')) reject(new Error(acc.trim()));
    });
    server.once('exit', (code) => reject(new Error(`server exited early (code ${code}): ${acc.trim()}`)));
    setTimeout(() => reject(new Error('server did not become ready in 10 s')), 10000);
  });
  await ready;
  log('server ready');

  const fwd = adb(['forward', `tcp:${opt.port}`, `localabstract:${SOCKET}`]).trim();
  const port = opt.port || Number(fwd);
  forwardSpec = `tcp:${port}`;
  log(`adb forward tcp:${port} -> localabstract:${SOCKET}`);

  sock = net.connect({ host: '127.0.0.1', port });
  sock.setNoDelay(true);
  let chunks = [];
  let have = 0;
  sock.on('data', (chunk) => {
    chunks.push(chunk);
    have += chunk.length;
    while (have >= 5) {
      let buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks = [buf];
      const len = buf.readUInt32BE(1);
      if (have < 5 + len) break;
      const type = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      chunks = buf.length ? [buf] : [];
      have = buf.length;
      onFrame(type, payload);
    }
  });
  sock.on('close', () => { log('socket closed'); signal('stopped', { closed: true }); });
  sock.on('error', (e) => log('socket error', e.message));

  await waitFor('hello', 8000);
  if (opt.list) return;

  out = fs.openSync(opt.out, 'w');
  tStartSent = performance.now();
  send({ cmd: 'start', camera: opt.camera, w: opt.w, h: opt.h, fps: opt.fps, bitrate: opt.bitrate,
    ...(opt.bitrateMode ? { bitrateMode: opt.bitrateMode } : {}) });
  await waitFor('started', 15000);
  if (opt.ev !== null) send({ cmd: 'ev', value: opt.ev });
  if (opt.zoom !== null) send({ cmd: 'zoom', ratio: opt.zoom });

  const totalMs = opt.seconds * 1000;
  const begin = performance.now();
  if (opt.torch) {
    await sleep(totalMs / 3);
    events.push(`torch ON sent at +${((performance.now() - tStartSent) / 1000).toFixed(1)}s, frame #${stats.frames}`);
    send({ cmd: 'torch', on: true });
    await sleep(totalMs / 3);
    events.push(`torch OFF sent at +${((performance.now() - tStartSent) / 1000).toFixed(1)}s, frame #${stats.frames}`);
    send({ cmd: 'torch', on: false });
  }
  await sleep(Math.max(0, totalMs - (performance.now() - begin)));

  send({ cmd: 'stop' });
  await waitFor('stopped', 5000).catch((e) => log(e.message));
  fs.closeSync(out);
  out = null;
}

function report() {
  if (opt.list || !tStartSent) return;
  console.log('\n================ summary ================');
  console.log(`request:          camera ${opt.camera} ${opt.w}x${opt.h} @${opt.fps} fps, ${mbps(opt.bitrate)}`);
  if (started) {
    console.log(`started:          camera ${started.camera} (${started.facing}) ${started.w}x${started.h} fps ${started.fps}, highSpeed ${started.highSpeed},`
      + ` range [${started.fpsRange}], sensorOrientation ${started.sensorOrientation}, encoder ${started.encoder}, startMs ${started.startMs}`);
  }
  const spanS = stats.frames > 1 ? (stats.lastPts - stats.firstPts) / 1e6 : 0;
  const wallS = stats.frames > 1 ? (stats.tLast - stats.tFirst) / 1000 : 0;
  console.log(`frames received:  ${stats.frames} (keyframes ${stats.keyframes}, codec configs ${stats.configs})`);
  if (stats.frames > 1) {
    const iv = stats.intervals;
    const avg = iv.reduce((a, b) => a + b, 0) / iv.length;
    const sorted = [...iv].sort((a, b) => a - b);
    const p = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    console.log(`fps (by PTS):     ${((stats.frames - 1) / spanS).toFixed(2)} over ${spanS.toFixed(2)} s`);
    console.log(`fps (wall clock): ${((stats.frames - 1) / wallS).toFixed(2)} over ${wallS.toFixed(2)} s`);
    console.log(`frame interval:   avg ${avg.toFixed(2)} ms, min ${sorted[0].toFixed(2)}, p50 ${p(0.5).toFixed(2)}, p99 ${p(0.99).toFixed(2)}, max ${sorted[sorted.length - 1].toFixed(2)} ms`);
    console.log(`avg bitrate:      ${mbps((stats.bytes * 8) / spanS)} (${stats.bytes} bytes)`);
  }
  if (stats.tFirst) console.log(`first frame:      ${Math.round(stats.tFirst - tStartSent)} ms after start command`);
  if (statuses.length) {
    const steady = statuses.slice(1);
    const avgOf = (k) => {
      const v = steady.map((s) => s[k]).filter((x) => typeof x === 'number');
      return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : '-';
    };
    console.log(`status (${statuses.length}):       avg fpsOut ${avgOf('fpsOut')}, avg fpsCamera ${avgOf('fpsCamera')} (first status excluded)`);
  }
  for (const e of events) console.log(`event:            ${e}`);
  console.log(`output:           ${opt.out}`);
  if (opt.ffprobe && stats.frames) {
    const r = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries',
      'stream=codec_name,profile,level,width,height,r_frame_rate,avg_frame_rate,nb_read_frames', '-of', 'compact', opt.out], { encoding: 'utf8' });
    console.log(`ffprobe:          ${(r.stdout || r.stderr || String(r.error)).trim()}`);
  }
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  log('FAILED:', e.message);
} finally {
  if (out !== null) fs.closeSync(out);
  await cleanup();
  report();
}
process.exit(failed || (!opt.list && stats.frames === 0) ? 1 : 0);
