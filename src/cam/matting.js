// LiberaCast Cam — "maximum quality" background removal computed on this PC: Robust Video Matting (GPL-3.0, see
// models.js) with ONNX Runtime (MIT) on the graphics card through DirectML on Windows (any DirectX 12 GPU: NVIDIA, AMD,
// Intel), on the CPU elsewhere. Used for native USB phones, whose H.264 LiberaCast already receives: it works where the
// browser has no WebGPU — notably OBS's browser source — and costs the viewers nothing.
//
// Pipeline per phone: FFmpeg decodes the stream, turns it upright and shrinks it to the model's size (planar float RGB);
// the model runs on the latest frame whenever the GPU is free (frames in between are skipped, never queued); each alpha
// matte is sent to the viewers with the timestamp of its frame, so they pair picture and matte exactly.
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { log } from '../events.js';
import { ffmpegPath } from '../media/ffmpeg.js';
import { ensureRvm } from './models.js';

const LONG = 640; // longest side given to the model (multiple of 32: its pooled sides stay even)
const RATIO = 0.5; // the model's internal downsampling (core network at 320 px, refiner at 640)
const GOOD_MS = 45; // a GPU at least this fast is taken at once; otherwise the fastest one tried

const require = createRequire(import.meta.url);
const U8 = Float32Array.from({ length: 256 }, (_, i) => i / 255);
let ortModule;
function loadOrt() {
  if (ortModule === undefined) {
    try { ortModule = require('onnxruntime-node'); } catch (e) { ortModule = null; log('warn', 'cam', `Ritaglio sul PC non disponibile: onnxruntime-node non installato (${e.message.split('\n')[0]})`); }
  }
  return ortModule;
}

export const matteSize = (w, h) => {
  const r32 = (x) => Math.max(32, Math.round(x / 32) * 32);
  return w >= h ? [LONG, r32((LONG * h) / w)] : [r32((LONG * w) / h), LONG];
};

// DirectML numbers GPUs in DXGI order. On laptops the integrated GPU drives the screen and comes first, the fast one is
// second: when an Intel GPU sits next to another one, try the other one first.
function gpuOrder() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name -join "|"'], { windowsHide: true, timeout: 15000 }, (err, out) => {
      const names = String(out || '').trim().split('|').filter(Boolean);
      const intel = names.some((n) => /intel/i.test(n));
      const other = names.some((n) => !/intel|microsoft basic|virtual|remote/i.test(n));
      resolve(intel && other ? [1, 0] : [0, 1]);
    });
  });
}

async function warm(ort, session) {
  const [w, h] = matteSize(1080, 1920);
  const z = () => new ort.Tensor('float32', new Float32Array(1), [1, 1, 1, 1]);
  let rec = [z(), z(), z(), z()];
  const src = new ort.Tensor('float32', new Float32Array(3 * w * h).fill(0.5), [1, 3, h, w]);
  const ratio = new ort.Tensor('float32', new Float32Array([RATIO]), [1]);
  const times = [];
  for (let i = 0; i < 9; i++) {
    const t = performance.now();
    const o = await session.run({ src, r1i: rec[0], r2i: rec[1], r3i: rec[2], r4i: rec[3], downsample_ratio: ratio });
    if (i >= 3) times.push(performance.now() - t); // the first runs compile the GPU shaders
    rec = [o.r1o, o.r2o, o.r3o, o.r4o];
  }
  times.sort((a, b) => a - b);
  return Math.round(times[times.length >> 1]);
}

let enginePromise = null;
export const engineInfo = { state: 'idle', device: null, ms: null, error: null };
// One model for the whole process, on the best device found (loaded the first time a viewer asks for it).
function getEngine() {
  enginePromise ||= (async () => {
    const ort = loadOrt();
    if (!ort) throw new Error('onnxruntime-node non installato');
    engineInfo.state = 'loading';
    const model = await ensureRvm();
    const opts = { graphOptimizationLevel: 'all' };
    // Graphics cards first. The warm-up timing is inflated while the GPU is busy, so the fastest one tried wins.
    let best = null;
    for (const id of await gpuOrder()) {
      try {
        const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: [{ name: 'dml', deviceId: id }] });
        const ms = await warm(ort, session);
        log('info', 'cam', `Ritaglio sul PC: scheda video DirectML ${id}: ${ms} ms per fotogramma`);
        if (!best || ms < best.ms) { await best?.session.release?.(); best = { session, ms, id }; } else await session.release?.();
        if (ms <= GOOD_MS) break;
      } catch (e) { log('info', 'cam', `Ritaglio sul PC: DirectML ${id} non disponibile (${e.message.split('\n')[0].slice(0, 120)})`); }
    }
    if (best) {
      Object.assign(engineInfo, { state: 'ready', device: `DirectML ${best.id}`, ms: best.ms });
      log('info', 'cam', `Ritaglio sul PC: Robust Video Matting su scheda video (DirectML ${best.id}), ${best.ms} ms per fotogramma`);
      return { ort, session: best.session };
    }
    const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: ['cpu'] });
    const ms = await warm(ort, session);
    Object.assign(engineInfo, { state: 'ready', device: 'CPU', ms });
    log('info', 'cam', `Ritaglio sul PC: Robust Video Matting sul processore, ${ms} ms per fotogramma`);
    return { ort, session };
  })().catch((e) => { enginePromise = null; Object.assign(engineInfo, { state: 'error', error: e.message }); throw e; });
  return enginePromise;
}

// One per native phone while some viewer wants mattes.
export class Matting {
  constructor({ name, onMatte }) {
    this.name = name;
    this.onMatte = onMatte; // (pts BigInt, w, h, Uint8Array)
    this.meta = null; // { width, height, rotate, mirror } of the raw stream
    this.setupBuf = null;
    this.ff = null;
    this.fifo = []; // pts of the access units written to FFmpeg, in order (no B-frames: same order out)
    this.out = Buffer.alloc(0);
    this.size = null; // [w, h] of the model input
    this.latest = null; // { pts, planes } waiting for the GPU
    this.busy = false;
    this.rec = null;
    this.engine = null;
    this.stopped = false;
    this.waitKey = true;
    this.stats = { frames: 0, mattes: 0, ms: 0 };
    getEngine().then((e) => { this.engine = e; }).catch((e) => log('warn', 'cam', `Ritaglio sul PC non disponibile: ${e.message}`));
  }

  setMeta(meta) {
    const same = this.meta && ['width', 'height', 'rotate', 'mirror'].every((k) => this.meta[k] === meta[k]);
    this.meta = { ...meta };
    if (!same) this.restart();
  }

  setup(payload) { this.setupBuf = Buffer.from(payload); this.restart(); }

  restart() {
    this.killFf();
    this.waitKey = true;
    this.rec = null;
  }

  killFf() {
    if (this.ff) { try { this.ff.stdin.destroy(); this.ff.kill(); } catch { /* ignore */ } }
    this.ff = null;
    this.fifo = [];
    this.out = Buffer.alloc(0);
  }

  startFf() {
    const { width, height, rotate = 0, mirror = false } = this.meta;
    const r = ((rotate % 360) + 360) % 360;
    const dispW = r % 180 ? height : width; const dispH = r % 180 ? width : height;
    this.size = matteSize(dispW, dispH);
    const [w, h] = this.size;
    const turn = { 90: ['transpose=1'], 180: ['hflip', 'vflip'], 270: ['transpose=2'] }[r] || [];
    // Shrink first (cheap), then turn upright; 8-bit planar output (G, B, R planes), converted to float here.
    const [sw, sh] = r % 180 ? [h, w] : [w, h];
    const vf = [`scale=${sw}:${sh}:flags=bilinear`, ...turn, ...(mirror ? ['hflip'] : []), 'format=gbrp'].join(',');
    const ff = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-f', 'h264', '-i', 'pipe:0',
      '-fps_mode', 'passthrough', '-vf', vf, '-f', 'rawvideo', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    ff.stdin.on('error', () => {});
    ff.stderr.on('data', (d) => { const t = String(d).trim(); if (t) log('warn', 'cam', `Ritaglio sul PC (FFmpeg): ${t.slice(0, 200)}`); });
    ff.on('exit', () => { if (this.ff === ff) { this.ff = null; this.waitKey = true; } });
    const frameBytes = w * h * 3;
    ff.stdout.on('data', (d) => {
      if (this.ff !== ff) return;
      this.out = this.out.length ? Buffer.concat([this.out, d]) : d;
      while (this.out.length >= frameBytes) {
        const frame = this.out.subarray(0, frameBytes);
        this.out = this.out.subarray(frameBytes);
        const pts = this.fifo.shift();
        if (pts === undefined) continue;
        this.stats.frames++;
        // Keep only the newest frame for the GPU: never fall behind the live picture.
        this.latest = { pts, planes: new Uint8Array(frame) }; // own copy
        this.pump();
      }
    });
    this.ff = ff;
    log('info', 'cam', `Ritaglio sul PC: ${this.name}, maschere ${w}×${h}`);
  }

  // An access unit from the phone: [timestamp µs, keyframe?, Annex-B data].
  video(pts, key, au) {
    if (this.stopped || !this.meta || !this.setupBuf) return false;
    if (this.waitKey) {
      if (!key) return true; // asks native.js for a keyframe
      this.waitKey = false;
      this.startFf();
      this.ff.stdin.write(this.setupBuf);
    }
    if (!this.ff) return false;
    if (this.fifo.length > 90) { this.restart(); return true; } // FFmpeg stuck (1.5 s behind): start again from a keyframe
    this.fifo.push(pts);
    this.ff.stdin.write(au);
    return false;
  }

  async pump() {
    if (this.busy || !this.latest || !this.engine || this.stopped) return;
    const { pts, planes } = this.latest;
    this.latest = null;
    this.busy = true;
    const t = performance.now();
    try {
      const { ort, session } = this.engine;
      const [w, h] = this.size;
      const n = w * h;
      const src = new Float32Array(n * 3); // planar R, G, B in [0, 1] from FFmpeg's G, B, R planes
      for (let i = 0; i < n; i++) { src[i] = U8[planes[2 * n + i]]; src[n + i] = U8[planes[i]]; src[2 * n + i] = U8[planes[n + i]]; }
      if (!this.rec || this.rec.size !== `${w}x${h}`) {
        const z = () => new ort.Tensor('float32', new Float32Array(1), [1, 1, 1, 1]);
        this.rec = { size: `${w}x${h}`, t: [z(), z(), z(), z()] };
      }
      const [r1i, r2i, r3i, r4i] = this.rec.t;
      const o = await session.run({
        src: new ort.Tensor('float32', src, [1, 3, h, w]), r1i, r2i, r3i, r4i,
        downsample_ratio: new ort.Tensor('float32', new Float32Array([RATIO]), [1]),
      });
      if (this.rec?.size === `${w}x${h}`) this.rec.t = [o.r1o, o.r2o, o.r3o, o.r4o];
      const a = o.pha.data;
      const alpha = new Uint8Array(n);
      for (let i = 0; i < n; i++) { const v = a[i]; alpha[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0; }
      if (!this.stopped) this.onMatte(pts, w, h, alpha);
      this.stats.mattes++;
      this.stats.ms = Math.round((this.stats.ms * 9 + (performance.now() - t)) / 10);
    } catch (e) {
      log('warn', 'cam', `Ritaglio sul PC: ${e.message.split('\n')[0].slice(0, 200)}`);
    } finally {
      this.busy = false;
      if (this.latest) setImmediate(() => this.pump());
    }
  }

  stop() { this.stopped = true; this.killFf(); this.latest = null; }
}
