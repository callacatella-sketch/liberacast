// LiberaCast Cam — background removal: a "green screen without a green screen", free, on any GPU (no RTX needed).
// Person segmentation with Google's MediaPipe Selfie Segmenter (Apache-2.0), run on the PC (WebGL GPU, CPU fallback) on a
// small copy of each frame; the mask is smoothed over time and softened at the edges, then used to cut the person out of
// the full-resolution frame. Modes: 'remove' (transparent background, for OBS) or 'blur' (blurred background).
import { FilesetResolver, ImageSegmenter } from '/vendor/mediapipe/vision_bundle.mjs';

const MODEL = '/vendor/mediapipe/selfie_segmenter.tflite';
const WORK = 256; // segmentation width in pixels (height follows the aspect ratio)

let segmenterPromise = null;
async function getSegmenter() {
  segmenterPromise ||= (async () => {
    const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
    const make = (delegate) => ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
    });
    try { return { seg: await make('GPU'), delegate: 'GPU' }; } catch { return { seg: await make('CPU'), delegate: 'CPU' }; }
  })();
  return segmenterPromise;
}

// Draws `video` into `canvas` (sized by the caller) with the background removed or blurred.
// fit: 'contain' | 'cover'. Returns { stop(), stats }.
export function startBackgroundRemoval({ video, canvas, mode = 'remove', fit = 'contain', fps = 30, onReady = () => {}, onError = () => {} }) {
  const out = canvas.getContext('2d');
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: false });
  const maskCanvas = document.createElement('canvas');
  const mctx = maskCanvas.getContext('2d');
  const person = document.createElement('canvas');
  const pctx = person.getContext('2d');
  let maskData = null;
  let prev = null;
  let stopped = false;
  let seg = null;
  let lastTs = 0;
  let lastFrameTime = -1;
  let segTs = 0;
  const stats = { delegate: null, fps: 0, ms: 0, coverage: 0 };
  let n = 0;
  let t0 = performance.now();

  getSegmenter().then((s) => { seg = s.seg; stats.delegate = s.delegate; onReady(stats); }).catch((e) => onError(e));

  // Where the frame goes in the output canvas.
  function rect(vw, vh) {
    const cw = canvas.width; const ch = canvas.height;
    const sc = fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh);
    const w = vw * sc; const h = vh * sc;
    return [(cw - w) / 2, (ch - h) / 2, w, h];
  }

  function frame() {
    if (stopped) return;
    requestAnimationFrame(frame);
    const vw = video.videoWidth; const vh = video.videoHeight;
    if (!seg || !vw || video.readyState < 2) return;
    const now = performance.now();
    if (now - lastTs < 1000 / fps - 2) return; // pace to the camera frame rate
    if (video.currentTime === lastFrameTime && !video.srcObject) return; // MSE: same frame, nothing new
    lastFrameTime = video.currentTime;
    lastTs = now;

    // 1. Segment a small copy of the frame.
    const ww = WORK; const wh = Math.max(16, Math.round((WORK * vh) / vw));
    if (work.width !== ww || work.height !== wh) {
      work.width = ww; work.height = wh; maskCanvas.width = ww; maskCanvas.height = wh;
      maskData = mctx.createImageData(ww, wh); prev = null;
    }
    wctx.drawImage(video, 0, 0, ww, wh);
    let conf;
    const t = performance.now();
    try {
      segTs = Math.max(now, segTs + 1); // MediaPipe needs strictly increasing timestamps
      const res = seg.segmentForVideo(work, segTs);
      const m = res.confidenceMasks?.[0];
      conf = m?.getAsFloat32Array();
      res.close?.();
    } catch (e) { onError(e); return; }
    if (!conf) return;

    // 2. Mask: temporal smoothing (less flicker) and a soft threshold (smooth edges).
    if (!prev || prev.length !== conf.length) prev = new Float32Array(conf);
    const px = maskData.data;
    let covered = 0;
    for (let i = 0; i < conf.length; i++) {
      const c = prev[i] * 0.45 + conf[i] * 0.55;
      prev[i] = c;
      let a = (c - 0.3) / 0.4;
      a = a < 0 ? 0 : a > 1 ? 1 : a * a * (3 - 2 * a);
      if (a > 0.5) covered++;
      px[i * 4 + 3] = a * 255;
    }
    mctx.putImageData(maskData, 0, 0);
    stats.coverage = covered / conf.length;

    // 3. Compose at full resolution.
    const [x, y, w, h] = rect(vw, vh);
    if (person.width !== canvas.width || person.height !== canvas.height) { person.width = canvas.width; person.height = canvas.height; }
    pctx.globalCompositeOperation = 'source-over';
    pctx.clearRect(0, 0, person.width, person.height);
    pctx.drawImage(video, x, y, w, h);
    pctx.globalCompositeOperation = 'destination-in';
    pctx.filter = 'blur(2px)';
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(maskCanvas, x, y, w, h);
    pctx.filter = 'none';
    pctx.globalCompositeOperation = 'source-over';

    out.clearRect(0, 0, canvas.width, canvas.height);
    if (mode === 'blur') {
      out.filter = 'blur(18px)';
      out.drawImage(video, x, y, w, h);
      out.filter = 'none';
    }
    out.drawImage(person, 0, 0);

    stats.ms = Math.round((stats.ms * 9 + (performance.now() - t)) / 10);
    n++;
    if (now - t0 >= 2000) { stats.fps = Math.round((n * 1000) / (now - t0)); n = 0; t0 = now; }
  }
  requestAnimationFrame(frame);

  return {
    stats,
    setMode(m) { mode = m; },
    stop() { stopped = true; out.clearRect(0, 0, canvas.width, canvas.height); },
  };
}
