// LiberaCast Cam — worker thread of the PC matting (see matting.js): loads Robust Video Matting with ONNX Runtime on the
// best device (DirectML GPU on Windows, else the CPU), then turns each frame it receives into an alpha matte. Running here
// keeps LiberaCast's main thread free for the video traffic, so 60 frames per second keep flowing.
//
// Messages in:  { type: 'frame', id, pts, w, h, planes: ArrayBuffer (8-bit R, G, B planes) } · { type: 'reset', id }
// Messages out: { type: 'engine', info } · { type: 'matte', id, pts, w, h, alpha: ArrayBuffer, ms } · { type: 'error', message }
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

// onnxruntime-node takes float16 data as Uint16Array only: hide this thread's native Float16Array from it.
const F16 = globalThis.Float16Array;
delete globalThis.Float16Array;

const RATIO = 0.5; // the model's internal downsampling (core network at 320 px, refiner at 640)
const GOOD_MS = 30; // a GPU at least this fast is taken at once; otherwise the fastest one tried
const U8 = Float32Array.from({ length: 256 }, (_, i) => i / 255);
const U8_HALF = new Uint16Array(F16.from({ length: 256 }, (_, i) => i / 255).buffer); // 8-bit → float16 bits
const HALF_U8 = (() => { // float16 bits → 8-bit alpha
  const f = new F16(Uint16Array.from({ length: 65536 }, (_, i) => i).buffer);
  return Uint8Array.from(f, (v) => (!(v > 0) ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0));
})();
const require = createRequire(import.meta.url);
const say = (msg) => parentPort.postMessage({ type: 'log', msg });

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

// Tensor helpers for either precision; float16 outputs are re-wrapped as Uint16Array to be fed back.
const T = (half) => ({
  type: half ? 'float16' : 'float32',
  zeros: (n) => (half ? new Uint16Array(n) : new Float32Array(n)),
  input: (ort, data, dims) => new ort.Tensor(half ? 'float16' : 'float32', data, dims),
  back: (ort, t) => (half && !(t.data instanceof Uint16Array) ? new ort.Tensor('float16', new Uint16Array(t.data.buffer, t.data.byteOffset, t.data.length), t.dims) : t),
});

async function warm(ort, session, w, h, half) {
  const tt = T(half);
  const z = () => tt.input(ort, tt.zeros(1), [1, 1, 1, 1]);
  let rec = [z(), z(), z(), z()];
  const src = tt.input(ort, half ? new Uint16Array(3 * w * h).fill(U8_HALF[128]) : new Float32Array(3 * w * h).fill(0.5), [1, 3, h, w]);
  const ratio = new ort.Tensor('float32', new Float32Array([RATIO]), [1]);
  const times = [];
  for (let i = 0; i < 9; i++) {
    const t = performance.now();
    const o = await session.run({ src, r1i: rec[0], r2i: rec[1], r3i: rec[2], r4i: rec[3], downsample_ratio: ratio });
    if (i >= 3) times.push(performance.now() - t); // the first runs compile the GPU shaders
    rec = [o.r1o, o.r2o, o.r3o, o.r4o].map((x) => tt.back(ort, x));
  }
  times.sort((a, b) => a - b);
  return Math.round(times[times.length >> 1]);
}

async function loadEngine() {
  const ort = require('onnxruntime-node');
  const { models, w, h } = workerData;
  const opts = { graphOptimizationLevel: 'all' };
  let best = null;
  for (const id of await gpuOrder()) {
    try {
      // float16 on graphics cards: same mattes, faster
      const session = await ort.InferenceSession.create(models.fp16, { ...opts, executionProviders: [{ name: 'dml', deviceId: id }] });
      const ms = await warm(ort, session, w, h, true);
      say(`scheda video DirectML ${id}: ${ms} ms per fotogramma`);
      if (!best || ms < best.ms) { await best?.session.release?.(); best = { session, ms, device: `DirectML ${id}`, half: true }; } else await session.release?.();
      if (ms <= GOOD_MS) break;
    } catch (e) { say(`DirectML ${id} non disponibile (${e.message.split('\n')[0].slice(0, 120)})`); }
  }
  if (!best) {
    const session = await ort.InferenceSession.create(models.fp32, { ...opts, executionProviders: ['cpu'] });
    best = { session, ms: await warm(ort, session, w, h, false), device: 'CPU', half: false };
  }
  return { ort, ...best };
}

const engine = await loadEngine().catch((e) => { parentPort.postMessage({ type: 'error', message: e.message }); return null; });
if (engine) parentPort.postMessage({ type: 'engine', info: { device: engine.device, ms: engine.ms } });

// Pipelined: while the GPU computes one matte, this thread already converts the next frame and, once the GPU is free,
// starts it before post-processing the finished one. Only the newest waiting frame is kept (never a backlog); the
// recurrent state follows the frames actually analysed.
const streams = new Map(); // id -> { size, rec, bufs, next, running, runningBuf }
const RATIO_T = () => new engine.ort.Tensor('float32', new Float32Array([RATIO]), [1]);

function stream(id, w, h) {
  let st = streams.get(id);
  if (!st || st.size !== `${w}x${h}`) {
    const tt = T(engine.half);
    const z = () => tt.input(engine.ort, tt.zeros(1), [1, 1, 1, 1]);
    st = { size: `${w}x${h}`, w, h, rec: [z(), z(), z(), z()], bufs: [tt.zeros(3 * w * h), tt.zeros(3 * w * h)], next: null, running: false, runningBuf: null };
    streams.set(id, st);
  }
  return st;
}

async function runNext(id, st) {
  if (st.running || !st.next || streams.get(id) !== st) return;
  const job = st.next;
  st.next = null;
  st.running = true;
  st.runningBuf = job.buf;
  const t = performance.now();
  const { w, h } = st;
  let o;
  try {
    const [r1i, r2i, r3i, r4i] = st.rec;
    const tt = T(engine.half);
    o = await engine.session.run({ src: tt.input(engine.ort, job.buf, [1, 3, h, w]), r1i, r2i, r3i, r4i, downsample_ratio: RATIO_T() });
    st.rec = [o.r1o, o.r2o, o.r3o, o.r4o].map((x) => tt.back(engine.ort, x));
  } catch (e) {
    parentPort.postMessage({ type: 'matte', id, pts: job.pts, error: e.message.split('\n')[0].slice(0, 200) });
  }
  st.running = false;
  st.runningBuf = null;
  runNext(id, st); // the GPU starts on the next frame right away…
  if (!o) return;
  const n = w * h; // …while the finished matte is converted and sent
  const a = o.pha.data;
  const alpha = new Uint8Array(n);
  if (engine.half) { const u = new Uint16Array(a.buffer, a.byteOffset, n); for (let i = 0; i < n; i++) alpha[i] = HALF_U8[u[i]]; }
  else for (let i = 0; i < n; i++) { const v = a[i]; alpha[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0; }
  parentPort.postMessage({ type: 'matte', id, pts: job.pts, w, h, alpha: alpha.buffer, ms: performance.now() - t, waited: job.waited }, [alpha.buffer]);
}

parentPort.on('message', (m) => {
  if (!engine) return;
  if (m.type === 'reset') { streams.delete(m.id); return; }
  if (m.type !== 'frame') return;
  const st = stream(m.id, m.w, m.h);
  if (st.next) parentPort.postMessage({ type: 'skipped', id: m.id, pts: st.next.pts }); // replaced by a newer frame
  const buf = st.runningBuf === st.bufs[0] ? st.bufs[1] : st.bufs[0]; // never the one the GPU is reading
  const p = new Uint8Array(m.planes);
  const lut = engine.half ? U8_HALF : U8;
  for (let i = 0; i < buf.length; i++) buf[i] = lut[p[i]];
  st.next = { pts: m.pts, buf, waited: performance.now() };
  runNext(m.id, st);
});
