// LiberaCast Cam — Robust Video Matting worker: ONNX Runtime Web (WebGPU) runs here, off the page's main thread, so the
// video keeps flowing while the AI works. Messages: init → ready | error; run {id, src, w, h, ratio} → result {id, pha};
// reset; release. See rvm.js.
import * as ort from '/vendor/ort/ort.webgpu.bundle.min.mjs';

const MODEL = '/vendor/rvm/rvm.onnx';
ort.env.wasm.wasmPaths = '/vendor/ort/';
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';

let session = null;
let rec = null;
let shape = '';
const zero = () => new ort.Tensor('float32', new Float32Array(1), [1, 1, 1, 1]);
const reset = () => { for (const t of rec || []) t.dispose?.(); rec = [zero(), zero(), zero(), zero()]; };

self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'init') {
      if (!navigator.gpu) throw new Error('WebGPU non disponibile');
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw new Error('nessuna scheda video WebGPU');
      const ai = adapter.info || {};
      if (adapter.isFallbackAdapter || ai.isFallbackAdapter || /swiftshader|llvmpipe|basic render/i.test(`${ai.vendor} ${ai.architecture} ${ai.description}`)) throw new Error('WebGPU solo software');
      session = await ort.InferenceSession.create(MODEL, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all',
        // the recurrent state stays on the GPU between frames; only the alpha matte comes back
        preferredOutputLocation: { fgr: 'gpu-buffer', pha: 'cpu', r1o: 'gpu-buffer', r2o: 'gpu-buffer', r3o: 'gpu-buffer', r4o: 'gpu-buffer' },
      });
      reset();
      self.postMessage({ type: 'ready', info: { adapter: ai.description || ai.vendor || '' } });
    } else if (m.type === 'run') {
      if (shape !== `${m.w}x${m.h}`) { shape = `${m.w}x${m.h}`; reset(); }
      const out = await session.run({
        src: new ort.Tensor('float32', m.src, [1, 3, m.h, m.w]),
        r1i: rec[0], r2i: rec[1], r3i: rec[2], r4i: rec[3],
        downsample_ratio: new ort.Tensor('float32', new Float32Array([m.ratio]), [1]),
      });
      const old = rec;
      rec = [out.r1o, out.r2o, out.r3o, out.r4o];
      for (const t of old) t.dispose?.();
      out.fgr?.dispose?.();
      const pha = out.pha.data;
      self.postMessage({ type: 'result', id: m.id, pha }, [pha.buffer]);
    } else if (m.type === 'reset') {
      reset();
    } else if (m.type === 'release') {
      for (const t of rec || []) t.dispose?.();
      await session?.release?.();
      self.close();
    }
  } catch (e) {
    self.postMessage({ type: 'error', id: m.id, message: String(e?.message || e) });
  }
};
