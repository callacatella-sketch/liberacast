// LiberaCast Cam — worker thread of the PC matting (see matting.js): loads Robust Video Matting with ONNX Runtime on the
// best device (DirectML GPU on Windows, else the CPU), then turns each frame it receives into an alpha matte. Running here
// keeps LiberaCast's main thread free for the video traffic, so 60 frames per second keep flowing.
//
// Messages in:  { type: 'frame', id, pts, w, h, planes: ArrayBuffer (8-bit R, G, B planes) } · { type: 'reset', id }
// Messages out: { type: 'engine', info } · { type: 'matte', id, pts, w, h, alpha: ArrayBuffer, ms } · { type: 'error', message }
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

const RATIO = 0.5; // the model's internal downsampling (core network at 320 px, refiner at 640)
const GOOD_MS = 30; // a GPU at least this fast is taken at once; otherwise the fastest one tried
const U8 = Float32Array.from({ length: 256 }, (_, i) => i / 255);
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

async function warm(ort, session, w, h) {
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

async function loadEngine() {
  const ort = require('onnxruntime-node');
  const { model, w, h } = workerData;
  const opts = { graphOptimizationLevel: 'all' };
  let best = null;
  for (const id of await gpuOrder()) {
    try {
      const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: [{ name: 'dml', deviceId: id }] });
      const ms = await warm(ort, session, w, h);
      say(`scheda video DirectML ${id}: ${ms} ms per fotogramma`);
      if (!best || ms < best.ms) { await best?.session.release?.(); best = { session, ms, device: `DirectML ${id}` }; } else await session.release?.();
      if (ms <= GOOD_MS) break;
    } catch (e) { say(`DirectML ${id} non disponibile (${e.message.split('\n')[0].slice(0, 120)})`); }
  }
  if (!best) {
    const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: ['cpu'] });
    best = { session, ms: await warm(ort, session, w, h), device: 'CPU' };
  }
  return { ort, ...best };
}

const engine = await loadEngine().catch((e) => { parentPort.postMessage({ type: 'error', message: e.message }); return null; });
if (engine) parentPort.postMessage({ type: 'engine', info: { device: engine.device, ms: engine.ms } });

const streams = new Map(); // id -> { size, rec, src }
parentPort.on('message', async (m) => {
  if (!engine) return;
  if (m.type === 'reset') { streams.delete(m.id); return; }
  if (m.type !== 'frame') return;
  const t = performance.now();
  try {
    const { ort, session } = engine;
    const { w, h } = m;
    const n = w * h;
    let st = streams.get(m.id);
    if (!st || st.size !== `${w}x${h}`) {
      const z = () => new ort.Tensor('float32', new Float32Array(1), [1, 1, 1, 1]);
      st = { size: `${w}x${h}`, rec: [z(), z(), z(), z()], src: new Float32Array(3 * n) };
      streams.set(m.id, st);
    }
    const p = new Uint8Array(m.planes);
    const src = st.src;
    for (let i = 0; i < 3 * n; i++) src[i] = U8[p[i]];
    const [r1i, r2i, r3i, r4i] = st.rec;
    const o = await session.run({
      src: new ort.Tensor('float32', src, [1, 3, h, w]), r1i, r2i, r3i, r4i,
      downsample_ratio: new ort.Tensor('float32', new Float32Array([RATIO]), [1]),
    });
    st.rec = [o.r1o, o.r2o, o.r3o, o.r4o];
    const a = o.pha.data;
    const alpha = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const v = a[i]; alpha[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0; }
    parentPort.postMessage({ type: 'matte', id: m.id, pts: m.pts, w, h, alpha: alpha.buffer, ms: performance.now() - t }, [alpha.buffer]);
  } catch (e) {
    parentPort.postMessage({ type: 'matte', id: m.id, pts: m.pts, error: e.message.split('\n')[0].slice(0, 200) });
  }
});
