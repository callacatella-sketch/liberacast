// LiberaCast Cam — "maximum quality" background removal engine: Robust Video Matting (Lin et al., 2021, GPL-3.0,
// github.com/PeterL1n/RobustVideoMatting, MobileNetV3), run on the graphics card with ONNX Runtime Web (MIT) over WebGPU,
// inside a worker (rvm-worker.js) so the page's main thread — and the video — never waits for it.
// Unlike a person/not-person segmenter, RVM computes a real alpha matte (strands of hair, soft edges) and is recurrent:
// it carries hidden state from frame to frame, so the outline is stable over time by design (no flicker).
// The model is downloaded once by LiberaCast into data/models (see src/cam/models.js) and served at /vendor/rvm/rvm.onnx.
//
//   const m = await createMatting();               // throws when WebGPU (or the model) is not available
//   const alpha = await m.run(src, w, h, ratio);   // src: planar RGB Float32Array in [0,1] → alpha Float32Array, w×h

export function createMatting() {
  return new Promise((resolve, reject) => {
    const worker = new Worker('/cam/rvm-worker.js', { type: 'module' });
    const pending = new Map();
    let nextId = 1;
    let ready = false;
    worker.onerror = (e) => { if (!ready) reject(new Error(e.message || 'worker RVM non avviato')); };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'ready') {
        ready = true;
        resolve({
          info: m.info,
          // The worker gets its own copy of the picture (transferred), so the caller may reuse its buffer at once.
          run(src, w, h, ratio) {
            const id = nextId++;
            const copy = src.slice();
            return new Promise((res, rej) => {
              pending.set(id, { res, rej });
              worker.postMessage({ type: 'run', id, src: copy, w, h, ratio }, [copy.buffer]);
            });
          },
          reset() { worker.postMessage({ type: 'reset' }); },
          release() { worker.postMessage({ type: 'release' }); for (const p of pending.values()) p.rej(new Error('chiuso')); pending.clear(); },
        });
      } else if (m.type === 'result') {
        pending.get(m.id)?.res(m.pha);
        pending.delete(m.id);
      } else if (m.type === 'error') {
        if (!ready) { worker.terminate(); reject(new Error(m.message)); return; }
        pending.get(m.id)?.rej(new Error(m.message));
        pending.delete(m.id);
      }
    };
    worker.postMessage({ type: 'init' });
  });
}

// 8-bit channel value → [0, 1], for packing the picture.
export const U8_TO_F32 = Float32Array.from({ length: 256 }, (_, i) => i / 255);
