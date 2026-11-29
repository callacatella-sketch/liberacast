// LiberaCast Cam — "maximum quality" background removal computed on this PC: Robust Video Matting (GPL-3.0, see
// models.js) with ONNX Runtime (MIT) on the graphics card through DirectML on Windows (any DirectX 12 GPU: NVIDIA, AMD,
// Intel), on the CPU elsewhere. Used for native USB phones, whose H.264 LiberaCast already receives: it works where the
// browser has no WebGPU — notably OBS's browser source — and costs the viewers nothing.
//
// Pipeline per phone: FFmpeg decodes the stream, shrinks it and turns it upright (8-bit planar RGB); a worker thread
// (matting-worker.js) runs the model on the newest frame whenever it is free — never a backlog — and each alpha matte goes
// to the viewers with the timestamp of its frame, so they pair picture and matte exactly. On a GTX 1660 Ti that is about
// 20 ms per frame: every frame of a 60 fps stream gets its own matte.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { log } from '../events.js';
import { ffmpegPath } from '../media/ffmpeg.js';
import { ensureRvm } from './models.js';

const LONG = 640; // longest side given to the model (multiple of 32: its pooled sides stay even)

export const matteSize = (w, h) => {
  const r32 = (x) => Math.max(32, Math.round(x / 32) * 32);
  return w >= h ? [LONG, r32((LONG * h) / w)] : [r32((LONG * w) / h), LONG];
};

export const engineInfo = { state: 'idle', device: null, ms: null, error: null };
let worker = null;
const instances = new Map(); // id -> Matting
let nextId = 1;

// One worker (and one model on the GPU) for the whole process, started the first time a viewer asks for mattes.
function getWorker() {
  if (worker) return worker;
  engineInfo.state = 'loading';
  const w = { ready: false, thread: null };
  worker = w;
  ensureRvm().then((model) => {
    const [mw, mh] = matteSize(1080, 1920);
    let ok = true;
    try { import.meta.resolve?.('onnxruntime-node'); } catch { ok = false; }
    if (!ok) throw new Error('onnxruntime-node non installato');
    const t = new Worker(fileURLToPath(new URL('./matting-worker.js', import.meta.url)), { workerData: { model, w: mw, h: mh } });
    w.thread = t;
    t.on('message', (m) => {
      if (m.type === 'log') log('info', 'cam', `Ritaglio sul PC: ${m.msg}`);
      else if (m.type === 'engine') {
        Object.assign(engineInfo, { state: 'ready', device: m.info.device, ms: m.info.ms, error: null });
        w.ready = true;
        log('info', 'cam', `Ritaglio sul PC: Robust Video Matting su ${m.info.device === 'CPU' ? 'processore' : `scheda video (${m.info.device})`}, ${m.info.ms} ms per fotogramma`);
        for (const inst of instances.values()) inst.pump();
      } else if (m.type === 'error') {
        Object.assign(engineInfo, { state: 'error', error: m.message });
        log('warn', 'cam', `Ritaglio sul PC non disponibile: ${m.message}`);
      } else if (m.type === 'matte') instances.get(m.id)?.onWorkerMatte(m);
    });
    t.on('error', (e) => { Object.assign(engineInfo, { state: 'error', error: e.message }); log('warn', 'cam', `Ritaglio sul PC: ${e.message}`); });
    t.on('exit', () => { if (worker === w) worker = null; });
  }).catch((e) => {
    Object.assign(engineInfo, { state: 'error', error: e.message });
    log('warn', 'cam', `Ritaglio sul PC non disponibile: ${e.message}`);
    worker = null;
  });
  return w;
}

// One per native phone while some viewer wants mattes.
export class Matting {
  constructor({ name, onMatte }) {
    this.id = nextId++;
    this.name = name;
    this.onMatte = onMatte; // (pts BigInt, w, h, Uint8Array)
    this.meta = null; // { width, height, rotate, mirror } of the raw stream
    this.setupBuf = null;
    this.ff = null;
    this.fifo = []; // pts of the access units written to FFmpeg, in order (no B-frames: same order out)
    this.size = null; // [w, h] of the model input
    this.latest = null; // { pts, planes } waiting for the worker
    this.busy = false;
    this.stopped = false;
    this.waitKey = true;
    this.stats = { frames: 0, mattes: 0, ms: 0, fps: 0, mattesPerSec: 0, latencyMs: 0 };
    this.arrived = new Map(); // pts -> arrival time, to measure the delay from the phone's frame to its matte
    this.rate = { t: performance.now(), f: 0, m: 0 };
    instances.set(this.id, this);
    this.worker = getWorker();
  }

  setMeta(meta) {
    const same = this.meta && ['width', 'height', 'rotate', 'mirror', 'fps'].every((k) => this.meta[k] === meta[k]);
    this.meta = { ...meta };
    if (!same) this.restart();
  }

  setup(payload) { this.setupBuf = Buffer.from(payload); this.restart(); }

  restart() {
    this.killFf();
    this.waitKey = true;
    this.worker?.thread?.postMessage({ type: 'reset', id: this.id });
  }

  killFf() {
    if (this.ff) { try { this.ff.stdin.destroy(); this.ff.kill(); } catch { /* ignore */ } }
    this.ff = null;
    this.fifo = [];
  }

  startFf() {
    const { width, height, rotate = 0, mirror = false } = this.meta;
    const r = ((rotate % 360) + 360) % 360;
    const dispW = r % 180 ? height : width; const dispH = r % 180 ? width : height;
    this.size = matteSize(dispW, dispH);
    const [w, h] = this.size;
    const turn = { 90: ['transpose=1'], 180: ['hflip', 'vflip'], 270: ['transpose=2'] }[r] || [];
    // Shrink first (area filter: no aliasing on fine hair, which would make the matte shimmer), then turn upright;
    // 8-bit planar R, G, B (gbrp's planes reordered).
    const [sw, sh] = r % 180 ? [h, w] : [w, h];
    const vf = [`scale=${sw}:${sh}:flags=area`, ...turn, ...(mirror ? ['hflip'] : []), 'format=gbrp', 'shuffleplanes=2:0:1'].join(',');
    // At 30 fps one decoding thread in low-delay mode is plenty and adds no delay; at 60 fps two threads keep up even when
    // the CPU is busy (a game, OBS), for one frame of extra delay.
    // No -fflags nobuffer: it makes FFmpeg drop the first frames, which would break the frame ↔ timestamp pairing.
    const threads = (this.meta.fps || 30) >= 50 ? ['-threads', '2'] : ['-flags', 'low_delay'];
    const ff = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', ...threads, '-probesize', '32', '-analyzeduration', '0',
      '-f', 'h264', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-vf', vf, '-f', 'rawvideo', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    ff.stdin.on('error', () => {});
    ff.stderr.on('data', (d) => { const t = String(d).trim(); if (t) log('warn', 'cam', `Ritaglio sul PC (FFmpeg): ${t.slice(0, 200)}`); });
    ff.on('exit', () => { if (this.ff === ff) { this.ff = null; this.waitKey = true; } });
    const frameBytes = w * h * 3;
    let cur = new Uint8Array(frameBytes); // the frame being assembled from FFmpeg's output chunks
    let filled = 0;
    ff.stdout.on('data', (d) => {
      if (this.ff !== ff) return;
      let off = 0;
      while (off < d.length) {
        const k = Math.min(frameBytes - filled, d.length - off);
        cur.set(d.subarray(off, off + k), filled);
        filled += k; off += k;
        if (filled < frameBytes) break;
        filled = 0;
        const pts = this.fifo.shift();
        if (pts === undefined) continue;
        this.stats.frames++;
        this.tick('f');
        // At 60 fps the model takes every other frame (30 mattes/s, regular); viewers blend the two nearest for the
        // frames in between. At 30 fps, every frame.
        if ((this.meta.fps || 30) >= 50 && (this.decoded = (this.decoded || 0) + 1) % 2) continue;
        // Keep only the newest frame for the worker: never fall behind the live picture.
        this.latest = { pts, planes: cur };
        cur = new Uint8Array(frameBytes);
        this.pump();
      }
    });
    this.ff = ff;
    log('info', 'cam', `Ritaglio sul PC: ${this.name}, maschere ${w}×${h}`);
  }

  // An access unit from the phone: [timestamp µs, keyframe?, Annex-B data]. Returns true when a keyframe is needed.
  video(pts, key, au) {
    if (this.stopped || !this.meta || !this.setupBuf) return false;
    if (this.waitKey) {
      if (!key) return true;
      this.waitKey = false;
      this.startFf();
      this.ff.stdin.write(this.setupBuf);
    }
    if (!this.ff) return false;
    if (this.fifo.length > 120) { log('warn', 'cam', 'Ritaglio sul PC: la decodifica è rimasta indietro, riparto'); this.restart(); return true; }
    this.fifo.push(pts);
    this.arrived.set(pts, performance.now());
    if (this.arrived.size > 240) this.arrived.delete(this.arrived.keys().next().value);
    this.ff.stdin.write(au);
    return false;
  }

  pump() {
    if (this.busy || !this.latest || this.stopped || !this.worker?.ready) return;
    const { pts, planes } = this.latest;
    this.latest = null;
    this.busy = true;
    const [w, h] = this.size;
    this.worker.thread.postMessage({ type: 'frame', id: this.id, pts, w, h, planes: planes.buffer }, [planes.buffer]);
  }

  onWorkerMatte(m) {
    this.busy = false;
    if (!m.error && !this.stopped) {
      this.onMatte(m.pts, m.w, m.h, new Uint8Array(m.alpha));
      this.stats.mattes++;
      this.tick('m');
      this.stats.ms = Math.round((this.stats.ms * 9 + m.ms) / 10);
      const at = this.arrived.get(m.pts);
      if (at) this.stats.latencyMs = Math.round((this.stats.latencyMs * 9 + (performance.now() - at)) / 10);
    } else if (m.error && Date.now() - (this.lastErr || 0) > 10000) { this.lastErr = Date.now(); log('warn', 'cam', `Ritaglio sul PC: ${m.error}`); }
    this.pump();
  }

  tick(k) {
    this.rate[k]++;
    const now = performance.now();
    if (now - this.rate.t >= 2000) {
      this.stats.fps = Math.round((this.rate.f * 1000) / (now - this.rate.t));
      this.stats.mattesPerSec = Math.round((this.rate.m * 1000) / (now - this.rate.t));
      this.rate = { t: now, f: 0, m: 0 };
    }
  }

  stop() {
    this.stopped = true;
    this.killFf();
    this.latest = null;
    this.worker?.thread?.postMessage({ type: 'reset', id: this.id });
    instances.delete(this.id);
  }
}
