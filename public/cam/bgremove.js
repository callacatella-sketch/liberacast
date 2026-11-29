// LiberaCast Cam — background removal and auto-framing: a "green screen without a green screen", free, on any GPU.
// Person segmentation with Google's MediaPipe Selfie Segmenter (Apache-2.0) on a small GPU copy of each frame (256 px on
// its longest side, the model's own resolution): frames never travel back to the CPU, only the small mask does.
// The mask is smoothed over time, blurred at its small size (cheap soft edges) and scaled up onto the full frame.
// Auto-framing zooms on the person (bounding box of the mask, eased over time) so they fill the output, standing on its
// bottom edge — no tiny figure when the phone is far away. Modes: 'remove' (transparent background), 'blur', or 'none'
// (original background, auto-framing only).
import { FilesetResolver, ImageSegmenter } from '/vendor/mediapipe/vision_bundle.mjs';

const MODEL = '/vendor/mediapipe/selfie_segmenter.tflite';
const WORK = 256; // longest side of the segmentation image, in pixels

const segmenters = {};
function getSegmenter(delegate) {
  segmenters[delegate] ||= (async () => {
    const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
    const make = (d) => ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate: d }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
    });
    try { return { seg: await make(delegate), delegate }; } catch { return { seg: await make('CPU'), delegate: 'CPU' }; }
  })();
  return segmenters[delegate];
}

// Draws `video` into `canvas` (sized by the caller) with the background removed or blurred, optionally auto-framed.
// delegate: 'GPU' (default, falls back to the CPU when WebGL is missing) or 'CPU'.
export function startBackgroundRemoval({ video, canvas, mode = 'remove', fit = 'contain', autoFrame = true, fps = 30, delegate = 'GPU', onReady = () => {}, onError = () => {} }) {
  const out = canvas.getContext('2d');
  const work = document.createElement('canvas');
  // GPU path: keep the small copy on the GPU (a CPU canvas would read every full-size video frame back: that was the lag).
  const wctx = work.getContext('2d', { willReadFrequently: delegate === 'CPU' });
  const maskCanvas = document.createElement('canvas');
  const mctx = maskCanvas.getContext('2d');
  const softMask = document.createElement('canvas');
  const sctx = softMask.getContext('2d');
  const person = document.createElement('canvas');
  const pctx = person.getContext('2d');
  let maskData = null;
  let prev = null;
  let stopped = false;
  let seg = null;
  let lastTs = 0;
  let segTs = 0;
  let frameNo = 0;
  let view = null; // eased crop { cx, bottom, h } in normalized video coordinates
  const stats = { delegate: null, fps: 0, ms: 0, segMs: 0, coverage: 0 };
  let n = 0;
  let t0 = performance.now();

  getSegmenter(delegate).then((s) => { seg = s.seg; stats.delegate = s.delegate; onReady(stats); }).catch((e) => onError(e));

  // Bounding box of the person in the smoothed mask (normalized), or null when nobody is in view.
  function personBox(w, h) {
    let minX = w; let maxX = -1; let minY = h; let maxY = -1; let count = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (prev[row + x] > 0.5) { count++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      }
    }
    if (count < w * h * 0.004) return null;
    return { x0: minX / w, x1: (maxX + 1) / w, y0: minY / h, y1: (maxY + 1) / h };
  }

  // Crop so the person fills the output height (with headroom), centered on them, standing on the bottom edge.
  function updateView(box, vw, vh) {
    const target = box
      ? { cx: (box.x0 + box.x1) / 2, bottom: box.y1, h: Math.min(1, (box.y1 - box.y0) * 1.12 + 0.03) }
      : { cx: 0.5, bottom: 1, h: 1 };
    if (!view) { view = { ...target }; return; }
    const k = box ? 0.08 : 0.02; // ease in ~0.5 s, drift back slowly when nobody is there
    // small dead zone: ignore tiny movements so the frame does not wobble
    if (Math.abs(target.cx - view.cx) > 0.01) view.cx += (target.cx - view.cx) * k;
    if (Math.abs(target.bottom - view.bottom) > 0.01) view.bottom += (target.bottom - view.bottom) * k;
    if (Math.abs(target.h - view.h) > 0.01) view.h += (target.h - view.h) * k;
  }

  // Transform from video pixels to canvas pixels.
  function transform(vw, vh) {
    const cw = canvas.width; const ch = canvas.height;
    if (!autoFrame || !view) {
      const sc = fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh);
      return [sc, (cw - vw * sc) / 2, (ch - vh * sc) / 2];
    }
    const sc = ch / (view.h * vh); // the crop height fills the canvas height
    const bottomPx = Math.min(view.bottom * vh, vh);
    const ty = ch - bottomPx * sc; // person's lowest point on the canvas bottom edge
    const tx = cw / 2 - view.cx * vw * sc; // centered horizontally
    return [sc, tx, ty];
  }

  // One pass per new video frame (requestVideoFrameCallback); if the browser does not report frames for the hidden source
  // video, a watchdog switches to animation frames.
  let rvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  let lastCall = performance.now();
  const next = () => (rvfc ? video.requestVideoFrameCallback(frame) : requestAnimationFrame(frame));
  const watchdog = setInterval(() => {
    if (!stopped && rvfc && performance.now() - lastCall > 1500 && video.readyState >= 2 && !video.paused) { rvfc = false; next(); }
  }, 1000);
  function frame() {
    if (stopped) return;
    lastCall = performance.now();
    next();
    const vw = video.videoWidth; const vh = video.videoHeight;
    if (!seg || !vw || video.readyState < 2) return;
    const now = performance.now();
    if (now - lastTs < 1000 / fps - 2) return; // pace to the camera frame rate
    lastTs = now;
    const t = performance.now();

    // Segmentation is the costly part: when it takes long (busy GPU, e.g. a game running), refresh the mask every other
    // frame and reuse it in between; the picture itself is still drawn at the full frame rate.
    frameNo++;
    const segEvery = mode === 'none' ? 4 : stats.segMs > 9 ? 2 : 1; // framing only needs the outline now and then
    if (!prev || frameNo % segEvery === 0) {
      // 1. Segment a small copy of the frame.
      const ww = vw >= vh ? WORK : Math.max(16, Math.round((WORK * vw) / vh));
      const wh = vw >= vh ? Math.max(16, Math.round((WORK * vh) / vw)) : WORK;
      if (work.width !== ww || work.height !== wh) {
        work.width = ww; work.height = wh; maskCanvas.width = ww; maskCanvas.height = wh; softMask.width = ww; softMask.height = wh;
        maskData = mctx.createImageData(ww, wh); prev = null;
      }
      wctx.drawImage(video, 0, 0, ww, wh);
      let conf;
      try {
        segTs = Math.max(now, segTs + 1); // MediaPipe needs strictly increasing timestamps
        const ts = performance.now();
        const res = seg.segmentForVideo(work, segTs);
        conf = res.confidenceMasks?.[0]?.getAsFloat32Array();
        res.close?.();
        stats.segMs = Math.round((stats.segMs * 9 + (performance.now() - ts)) / 10);
      } catch (e) { onError(e); return; }
      if (!conf) return;

      // 2. Mask: temporal smoothing (less flicker) and a soft threshold; edges softened at the small size (cheap).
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
      sctx.clearRect(0, 0, ww, wh);
      sctx.filter = 'blur(1px)';
      sctx.drawImage(maskCanvas, 0, 0);
      sctx.filter = 'none';
      stats.coverage = covered / conf.length;
      if (autoFrame) updateView(personBox(ww, wh), vw, vh);
    }

    // 3. Compose on the output canvas (only its own size is drawn: small canvas = little work).
    const [sc, tx, ty] = transform(vw, vh);
    if (mode !== 'none') {
      if (person.width !== canvas.width || person.height !== canvas.height) { person.width = canvas.width; person.height = canvas.height; }
      pctx.setTransform(1, 0, 0, 1, 0, 0);
      pctx.globalCompositeOperation = 'source-over';
      pctx.clearRect(0, 0, person.width, person.height);
      pctx.setTransform(sc, 0, 0, sc, tx, ty);
      pctx.drawImage(video, 0, 0, vw, vh);
      pctx.globalCompositeOperation = 'destination-in';
      pctx.imageSmoothingEnabled = true;
      pctx.imageSmoothingQuality = 'medium';
      pctx.drawImage(softMask, 0, 0, vw, vh);
      pctx.globalCompositeOperation = 'source-over';
      pctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    out.setTransform(1, 0, 0, 1, 0, 0);
    out.clearRect(0, 0, canvas.width, canvas.height);
    if (mode === 'none') {
      out.setTransform(sc, 0, 0, sc, tx, ty);
      out.drawImage(video, 0, 0, vw, vh);
      out.setTransform(1, 0, 0, 1, 0, 0);
    } else if (mode === 'blur') {
      out.setTransform(sc, 0, 0, sc, tx, ty);
      out.filter = 'blur(14px)';
      out.drawImage(video, 0, 0, vw, vh);
      out.filter = 'none';
      out.setTransform(1, 0, 0, 1, 0, 0);
    }
    if (mode !== 'none') out.drawImage(person, 0, 0);

    stats.ms = Math.round((stats.ms * 9 + (performance.now() - t)) / 10);
    n++;
    if (now - t0 >= 2000) { stats.fps = Math.round((n * 1000) / (now - t0)); n = 0; t0 = now; }
  }
  next();

  return {
    stats,
    setMode(m) { mode = m; },
    stop() { stopped = true; clearInterval(watchdog); out.clearRect(0, 0, canvas.width, canvas.height); },
  };
}
