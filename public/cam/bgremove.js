// LiberaCast Cam — background removal, virtual background and auto-framing: a "green screen without a green screen",
// free, on any GPU. Everything after the AI runs on the graphics card (WebGL2):
//  1. The AI. "Maximum quality" (default): Robust Video Matting on WebGPU (rvm.js) — a real alpha matte, recurrent so it
//     is stable from frame to frame. Fallback when WebGPU is missing, or engine 'fast': Google's MediaPipe Selfie
//     Segmenter (Apache-2.0) on a small copy of the frame (256 px on its longest side, the model's own resolution).
//  2. Temporal smoothing with motion awareness: where the mask barely changes it is averaged over several frames (no
//     flicker around a still person); where it changes a lot (you moved) it follows immediately (no ghosting).
//  3. Edge refinement: a joint bilateral filter upsamples the small mask using the full-resolution picture as a guide, so
//     the outline snaps to the real edges of hair, shoulders and hands instead of a blocky, noisy blob.
//  4. Composition: transparent background ('remove'), blurred room ('blur'), a picture of your choice ('image', with a
//     touch of "light wrap" so you sit in the scene), or the original background ('none', auto-framing only).
// Auto-framing zooms on the person (bounding box of the mask, eased over time) so they fill the output, standing on its
// bottom edge — no tiny figure when the phone is far away.
import { FilesetResolver, ImageSegmenter } from '/vendor/mediapipe/vision_bundle.mjs';

const MODEL = '/vendor/mediapipe/selfie_segmenter.tflite';
const WORK = 256; // longest side of the MediaPipe segmentation image, in pixels
const RVM_LONG = 640; // longest side of the picture given to Robust Video Matting (multiple of 32)
const RVM_RATIO = 0.5; // RVM's internal downsampling: its core network sees 320 px, its refiner works at 640
const RVM_MAX_MS = 100; // slower than this per frame after warm-up: keep the fast engine
// RVM input size for a video: multiples of 32 (so its pooled sides stay even), longest side RVM_LONG.
function rvmSize(vw, vh) {
  const r32 = (x) => Math.max(32, Math.round(x / 32) * 32);
  return vw >= vh ? [RVM_LONG, r32((RVM_LONG * vh) / vw)] : [r32((RVM_LONG * vw) / vh), RVM_LONG];
}
const MODES = { remove: 0, blur: 1, image: 2, none: 3 };

const segmenters = new Map();
function getSegmenter(delegate, canvas) {
  if (!segmenters.has(delegate)) {
    segmenters.set(delegate, (async () => {
      const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
      const make = (d) => ImageSegmenter.createFromOptions(fileset, {
        canvas, baseOptions: { modelAssetPath: MODEL, delegate: d }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
      });
      let r;
      try { r = { seg: await make(delegate), delegate }; } catch { r = { seg: await make('CPU'), delegate: 'CPU' }; }
      // The canvas is also our output: MediaPipe must not resize it to its input size or draw on it.
      const runner = Object.values(r.seg).find((v) => v && typeof v.setAutoResizeCanvas === 'function');
      runner?.setAutoResizeCanvas(false);
      runner?.setAutoRenderToScreen?.(false);
      return r;
    })());
  }
  return segmenters.get(delegate);
}

// ------------------------------------------------------------------------------------------------ shaders
const VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

// Small copy of the picture (mask resolution): the colour reference for the edge filter.
// Pictures pushed straight from the decoder are still in the camera's orientation: vuv() maps an upright (display)
// coordinate to the texture, turning and mirroring as the viewer would.
const VUV = `
uniform int uRot; uniform float uMirror;
vec2 vuv(vec2 uv) {
  if (uMirror > 0.5) uv.x = 1.0 - uv.x;
  if (uRot == 1) return vec2(uv.y, 1.0 - uv.x);
  if (uRot == 2) return vec2(1.0 - uv.x, 1.0 - uv.y);
  if (uRot == 3) return vec2(1.0 - uv.y, uv.x);
  return uv;
}`;
const FS_GUIDE = `#version 300 es
precision highp float;
uniform sampler2D uVideo; uniform vec2 uSize;
${VUV}
out vec4 o;
void main() { o = texture(uVideo, vuv(gl_FragCoord.xy / uSize)); }`;

// Motion-aware temporal smoothing of the raw mask (mask resolution).
// Mattes computed on the PC (native phones). A and B are the mattes of the two nearest analysed frames, blended for a
// frame in between (60 fps with a matte every other frame). Then motion-guided stabilisation: where the picture itself
// did not change (still hair, shoulders), the outline is averaged over a few frames — the shimmer of fine strands goes
// away; where something moved, the new outline is taken at once — no trail behind a movement.
const FS_PCMATTE = `#version 300 es
precision highp float;
uniform sampler2D uA; uniform sampler2D uB; uniform float uMix;
uniform sampler2D uPrev; uniform sampler2D uGNow; uniform sampler2D uGPrev;
uniform float uFirst; uniform float uKStatic;
out vec4 o;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(uA, 0) - 1;
  float raw = mix(texelFetch(uA, c, 0).r, texelFetch(uB, c, 0).r, uMix);
  float prev = texelFetch(uPrev, c, 0).r;
  float mot = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    ivec2 q = clamp(c + ivec2(i, j), ivec2(0), hi);
    mot += length(texelFetch(uGNow, q, 0).rgb - texelFetch(uGPrev, q, 0).rgb);
  }
  mot /= 9.0;
  float k = uFirst > 0.5 ? 1.0 : mix(uKStatic, 1.0, smoothstep(0.02, 0.07, mot));
  o = vec4(mix(prev, raw, k), 0.0, 0.0, 1.0);
}`;

const FS_TEMPORAL = `#version 300 es
precision highp float;
uniform highp sampler2D uRaw; uniform sampler2D uPrev; uniform float uFirst; uniform float uFlip; uniform float uKmin;
out vec4 o;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 rs = textureSize(uRaw, 0);
  ivec2 rc = uFlip > 0.5 ? ivec2(c.x, rs.y - 1 - c.y) : c;
  float raw = clamp(texelFetch(uRaw, rc, 0).r, 0.0, 1.0);
  float prev = texelFetch(uPrev, c, 0).r;
  float k = uFirst > 0.5 ? 1.0 : mix(uKmin, 1.0, smoothstep(0.1, 0.5, abs(raw - prev)));
  o = vec4(mix(prev, raw, k), 0.0, 0.0, 1.0);
}`;

// Picture for Robust Video Matting: planar R, G, B planes (one after the other) of uIn pixels, packed 4 values per texel
// so that one readPixels gives the model's input layout directly.
const FS_PACK = `#version 300 es
precision highp float;
uniform sampler2D uVideo; uniform vec2 uIn; uniform float uLod;
${VUV}
out vec4 o;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  int h = int(uIn.y);
  int plane = c.y / h; int row = c.y - plane * h;
  vec4 r;
  for (int k = 0; k < 4; k++) {
    vec3 col = textureLod(uVideo, vuv((vec2(float(c.x * 4 + k), float(row)) + 0.5) / uIn), uLod).rgb;
    r[k] = plane == 0 ? col.r : plane == 1 ? col.g : col.b;
  }
  o = r;
}`;

// Final picture (output canvas resolution).
const FS_COMPOSE = `#version 300 es
precision highp float;
uniform sampler2D uVideo; uniform sampler2D uMask; uniform sampler2D uGuide; uniform sampler2D uBg;
uniform vec2 uCanvas; uniform vec3 uXf; uniform vec2 uVideoSize; uniform vec2 uMaskSize;
uniform int uMode; uniform vec4 uBgXf; uniform vec2 uEdge; uniform float uWrap; uniform float uTint; uniform float uBottomFade;
${VUV}
out vec4 o;
vec3 background(vec2 p, vec2 uv) {
  if (uMode == 2) return texture(uBg, p / uCanvas * uBgXf.xy + uBgXf.zw).rgb;
  vec2 c = clamp(uv, 0.0, 1.0);
  vec2 d = 3.0 / uMaskSize;
  return 0.25 * (textureLod(uVideo, vuv(c + vec2(-d.x, -d.y)), 5.0).rgb + textureLod(uVideo, vuv(c + vec2(d.x, -d.y)), 5.0).rgb
    + textureLod(uVideo, vuv(c + vec2(-d.x, d.y)), 5.0).rgb + textureLod(uVideo, vuv(c + vec2(d.x, d.y)), 5.0).rgb);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, uCanvas.y - gl_FragCoord.y);
  vec2 uv = (p - uXf.yz) / uXf.x / uVideoSize;
  bool inside = uv.x >= 0.0 && uv.y >= 0.0 && uv.x <= 1.0 && uv.y <= 1.0;
  if (uMode == 3) { o = inside ? vec4(texture(uVideo, vuv(uv)).rgb, 1.0) : vec4(0.0); return; }
  vec3 bg = uMode == 0 ? vec3(0.0) : background(p, uv);
  if (!inside) { o = uMode == 0 ? vec4(0.0) : vec4(bg, 1.0); return; }
  vec3 col = texture(uVideo, vuv(uv)).rgb;
  vec2 ts = 1.0 / uMaskSize;
  float c0 = texture(uMask, uv + ts * vec2(-2.0, -2.0)).r, c1 = texture(uMask, uv + ts * vec2(2.0, -2.0)).r;
  float c2 = texture(uMask, uv + ts * vec2(-2.0, 2.0)).r, c3 = texture(uMask, uv + ts * vec2(2.0, 2.0)).r;
  float lo = min(min(c0, c1), min(c2, c3)), hi = max(max(c0, c1), max(c2, c3));
  float m;
  if (hi < 0.02) m = 0.0;
  else if (lo > 0.98) m = 1.0;
  else {
    // joint bilateral upsampling: neighbours that look like this pixel count more
    float acc = 0.0, ws = 0.0;
    for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
      vec2 off = vec2(float(i), float(j));
      vec2 q = uv + off * ts;
      vec3 dc = texture(uGuide, q).rgb - col;
      float w = exp(-dot(off, off) / 4.5 - dot(dc, dc) / 0.012);
      acc += texture(uMask, q).r * w; ws += w;
    }
    m = acc / max(ws, 1e-5);
  }
  float a = smoothstep(uEdge.x, uEdge.y, m);
  // The camera's own frame edges (sides and top) fade out instead of cutting the person with a straight line.
  vec2 e = smoothstep(vec2(0.0), vec2(0.1), uv) * smoothstep(vec2(0.0), vec2(0.1), 1.0 - uv);
  a *= e.x * (uv.y < 0.5 ? e.y : 1.0);
  // Bust framing: the body fades out at the bottom of the box instead of a straight cut.
  if (uBottomFade > 0.0) a *= smoothstep(0.0, uBottomFade, 1.0 - p.y / uCanvas.y);
  if (uMode == 0) { o = vec4(col * a, a); return; }
  if (uMode == 2) { // a touch of the room's light colour on the person, so they sit in the picture
    vec3 amb = textureLod(uBg, vec2(0.5), 12.0).rgb;
    col = mix(col, col * amb / max(dot(amb, vec3(0.3333)), 0.05), uTint);
  }
  vec3 pc = mix(col, bg, a * (1.0 - a) * 4.0 * uWrap); // light wrap: the edges take a little of the scene's light
  o = vec4(mix(bg, pc, a), 1.0);
}`;

function compile(gl, vs, fs) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(prog, 0, 'p');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const u = {};
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const { name } = gl.getActiveUniform(prog, i); u[name] = gl.getUniformLocation(prog, name); }
  return { prog, u };
}

// Draws `video` into `canvas` (sized by the caller). mode: 'remove' | 'blur' | 'image' | 'none'. background: an image
// (HTMLImageElement / ImageBitmap) for 'image'. delegate: 'GPU' (default, CPU fallback) or 'CPU'.
export function startBackgroundRemoval({
  video, canvas, mode = 'remove', background = null, fit = 'contain', autoFrame = true, fps = 30, delegate = 'GPU', engine = 'fast',
  edge = null, wrap = 0.35, tint = 0.12, onReady = () => {}, onError = () => {},
}) {
  // autoFrame: false | true (whole person) | 'bust' (head to mid-chest)
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false });
  if (!gl) { onError(new Error('WebGL2 non disponibile: attiva l\'accelerazione hardware del browser')); return { stats: {}, setMode() {}, setBackground() {}, stop() {} }; }
  gl.getExtension('OES_texture_float_linear');
  gl.getExtension('EXT_color_buffer_float');

  const work = document.createElement('canvas'); // small copy fed to the AI
  const wctx = work.getContext('2d', { willReadFrequently: delegate === 'CPU' });
  const progGuide = compile(gl, VS, FS_GUIDE);
  const progTemporal = compile(gl, VS, FS_TEMPORAL);
  const progCompose = compile(gl, VS, FS_COMPOSE);
  const progPack = compile(gl, VS, FS_PACK);
  const progPc = compile(gl, VS, FS_PCMATTE);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  const tex = (filter, mip = false) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const videoTex = tex(gl.LINEAR, true);
  const bgTex = tex(gl.LINEAR, true);
  const rawTex = tex(gl.NEAREST); // CPU-delegate masks are uploaded here
  const rvmTex = tex(gl.NEAREST); // RVM alpha mattes (float32) are uploaded here
  const pcTex = tex(gl.NEAREST); // mattes computed on the PC (8-bit), pushed with their frames
  let rot = 0; let mirror = 0; // orientation of the picture in curTex (pushed frames only)
  let curTex = videoTex; // the picture being composed: the video element's copy, or a pushed frame from the ring
  const ring = []; // pushed frames waiting for their matte: { tex, ts, w, h, rot, mirror }
  const matteTexs = []; // uploaded PC mattes, reused: { tex, ts }
  let guides = null; // [current, previous] small copies of the picture (motion detection)
  let lastPush = 0;
  const target = (w, h) => {
    const t = tex(gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, fb, w, h };
  };
  let guide = null; let masks = null; // masks: [current, previous] ping-pong
  let pack = null; let packBytes = null; let srcF = null; // RVM input
  let rvm = null; let rvmMod = null; let rvmBusy = false; let rvmErrors = 0;
  let sizeKey = '';
  let bgSize = null;
  let maskReady = false;
  let firstMask = true;
  const pbo = gl.createBuffer();
  let readback = null; // pending asynchronous mask readback (auto-framing): { sync, w, h }
  let lastRead = 0;
  let stopped = false;
  let seg = null;
  let lastTs = 0;
  let segTs = 0;
  let frameNo = 0;
  let view = null; // eased crop { cx, bottom, h } in normalized video coordinates
  const stats = { engine: null, delegate: null, fps: 0, ms: 0, segMs: 0, aiFps: 0, coverage: 0, gpu: true, flip: null, engineError: null };
  let aiN = 0; let aiT0 = performance.now();
  let n = 0;
  let t0 = performance.now();
  let vw = 0; let vh = 0;
  let flipRaw = null; // row order of MediaPipe's GPU mask texture, checked once against its CPU copy

  // Engines. MediaPipe starts at once (ready in about a second). Robust Video Matting loads meanwhile (model download the
  // first time, GPU shaders) and takes over only after a warm-up proves it fast enough on this graphics card; otherwise —
  // no WebGPU, a software or slow GPU — the fast engine simply stays.
  let fastStarted = false;
  const startFast = () => {
    if (fastStarted) return;
    fastStarted = true;
    getSegmenter(delegate, canvas)
      .then((x) => { seg = x.seg; if (!rvm) { stats.delegate = x.delegate; stats.engine = 'mediapipe'; } onReady(stats); })
      .catch((e) => onError(e));
  };
  startFast();
  if (engine !== 'fast') {
    stats.engineState = 'loading';
    import('./rvm.js')
      .then(async (m) => {
        rvmMod = m;
        const cand = await m.createMatting();
        // Warm-up at the size it will really use (portrait or landscape, from the video once it plays).
        while (!stopped && !video.videoWidth) await new Promise((r) => setTimeout(r, 200));
        const [w, h] = rvmSize(video.videoWidth, video.videoHeight);
        const grey = new Float32Array(w * h * 3).fill(0.5);
        // The first runs compile GPU shaders: judge the speed on the best of the following ones.
        let ms = Infinity;
        for (let i = 0; i < 7; i++) { const t = performance.now(); await cand.run(grey, w, h, RVM_RATIO); if (i >= 3) ms = Math.min(ms, performance.now() - t); }
        stats.rvmWarmMs = Math.round(ms);
        if (ms > RVM_MAX_MS) throw new Error(`troppo lento su questa scheda video (${Math.round(ms)} ms)`);
        cand.reset();
        if (stopped) { cand.release(); return; }
        rvm = cand;
        stats.engine = 'rvm'; stats.delegate = 'WebGPU'; stats.engineState = 'ready';
      })
      .catch((e) => { stats.engineError = String(e?.message || e); stats.engineState = 'unavailable'; });
  }
  // RVM gives a real soft matte: keep it soft (hardening it makes fine hair blink in and out).
  const edges = () => edge || (stats.engine === 'rvm-pc' ? [0.02, 0.98] : /^rvm/.test(stats.engine || '') ? [0.06, 0.94] : [0.42, 0.72]);

  function setBackground(img) {
    background = img || null;
    bgSize = null;
    if (!background) return;
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, background);
    gl.generateMipmap(gl.TEXTURE_2D);
    bgSize = [background.naturalWidth || background.width, background.naturalHeight || background.height];
  }
  if (background) setBackground(background);

  // Bounding box of the person in the smoothed mask (normalized), or null when nobody is in view.
  function personBox(px, w, h) {
    let minX = w; let maxX = -1; let minY = h; let maxY = -1; let count = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (px[(row + x) * 4] > 128) { count++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      }
    }
    stats.coverage = count / (w * h);
    if (count < w * h * 0.004) return null;
    // Head: the top quarter of the person, for bust framing (arms and hands do not pull the frame sideways).
    let hx0 = w; let hx1 = -1;
    const headEnd = minY + Math.max(1, Math.round((maxY - minY) * 0.25));
    for (let y = minY; y <= headEnd; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) if (px[(row + x) * 4] > 128) { if (x < hx0) hx0 = x; if (x > hx1) hx1 = x; }
    }
    return { x0: minX / w, x1: (maxX + 1) / w, y0: minY / h, y1: (maxY + 1) / h, hx0: hx0 / w, hx1: (hx1 + 1) / w };
  }

  // Crop so the person fills the output height (with headroom), centered on them, standing on the bottom edge.
  function updateView(box) {
    let want = { cx: 0.5, bottom: 1, h: 1 };
    if (box && autoFrame === 'bust') {
      // Head to mid-chest: about 60% of the visible person, starting just above the head.
      const crop = Math.min(1, (box.y1 - box.y0) * 0.6 + 0.05);
      want = { cx: (box.hx0 + box.hx1) / 2, bottom: Math.min(1, box.y0 - 0.04 + crop), h: crop };
    } else if (box) want = { cx: (box.x0 + box.x1) / 2, bottom: box.y1, h: Math.min(1, (box.y1 - box.y0) * 1.12 + 0.03) };
    if (!view) { view = { ...want }; return; }
    const k = box ? 0.15 : 0.04; // drift back slowly when nobody is there
    if (Math.abs(want.cx - view.cx) > 0.01) view.cx += (want.cx - view.cx) * k;
    if (Math.abs(want.bottom - view.bottom) > 0.01) view.bottom += (want.bottom - view.bottom) * k;
    if (Math.abs(want.h - view.h) > 0.01) view.h += (want.h - view.h) * k;
  }

  // Transform from video pixels to canvas pixels: [scale, offsetX, offsetY].
  function transform() {
    const cw = canvas.width; const ch = canvas.height;
    if (!autoFrame || !view) {
      const sc = fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh);
      return [sc, (cw - vw * sc) / 2, (ch - vh * sc) / 2];
    }
    const sc = ch / (view.h * vh);
    const bottomPx = Math.min(view.bottom * vh, vh);
    return [sc, cw / 2 - view.cx * vw * sc, ch - bottomPx * sc];
  }

  function draw(fb, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  const bindTex = (unit, t, loc) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); gl.uniform1i(loc, unit); };

  // Reads the smoothed mask back without stalling the GPU (pixel buffer + fence), a few times per second.
  function pollReadback() {
    if (!readback) return;
    const st = gl.clientWaitSync(readback.sync, 0, 0);
    if (st !== gl.ALREADY_SIGNALED && st !== gl.CONDITION_SATISFIED) return;
    gl.deleteSync(readback.sync);
    const px = new Uint8Array(readback.w * readback.h * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const box = personBox(px, readback.w, readback.h);
    readback = null;
    if (autoFrame) updateView(box);
  }
  function requestReadback() {
    const now = performance.now();
    if (readback || now - lastRead < 150) return;
    lastRead = now;
    const { fb, w, h } = masks[0];
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * 4, gl.STREAM_READ);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    readback = { sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), w, h };
  }

  // MediaPipe shares this WebGL context: put back the state our passes rely on.
  function resetState() {
    gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.STENCIL_TEST); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
  }
  function temporalPass(rawTexture, out, prev, first, flip, kmin = 0.2) {
    gl.bindVertexArray(vao);
    resetState();
    gl.useProgram(progTemporal.prog);
    bindTex(0, rawTexture, progTemporal.u.uRaw);
    bindTex(1, prev.t, progTemporal.u.uPrev);
    gl.uniform1f(progTemporal.u.uFirst, first ? 1 : 0);
    gl.uniform1f(progTemporal.u.uFlip, flip ? 1 : 0);
    gl.uniform1f(progTemporal.u.uKmin, kmin);
    draw(out.fb, out.w, out.h);
    gl.bindVertexArray(null);
  }

  // Row order of MediaPipe's GPU mask texture compared with the image: checked on the CPU copy of a mask with enough
  // contrast between its top and bottom thirds (a person is usually lower in the frame).
  function detectFlip(mask, w, h) {
    const f = mask.getAsFloat32Array(); // CPU copy, top row first
    const third = Math.floor(h / 3) * w;
    let top = 0; let bottom = 0;
    for (let i = 0; i < third; i++) { top += f[i]; bottom += f[f.length - 1 - i]; }
    if (Math.abs(top - bottom) < third * 0.05) return null; // not enough contrast yet: check again on the next mask
    const scratch = target(w, h);
    temporalPass(mask.getAsWebGLTexture(), scratch, masks[1], true, false);
    const px = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let gTop = 0; let gBottom = 0;
    for (let i = 0; i < third; i++) { gTop += px[i * 4]; gBottom += px[(w * h - 1 - i) * 4]; }
    gl.deleteFramebuffer(scratch.fb); gl.deleteTexture(scratch.t);
    return (top > bottom) !== (gTop > gBottom);
  }

  // Runs the AI on the small copy and folds its mask into the smoothed one (on the GPU).
  function segment(now) {
    const ww = masks[0].w; const wh = masks[0].h;
    wctx.drawImage(video, 0, 0, ww, wh);
    segTs = Math.max(now, segTs + 1); // MediaPipe needs strictly increasing timestamps
    const ts = performance.now();
    const res = seg.segmentForVideo(work, segTs);
    const mask = res.confidenceMasks?.[0];
    if (!mask) { res.close?.(); return; }
    let rawTexture;
    if (stats.delegate === 'GPU' && mask.hasWebGLTexture?.()) {
      if (flipRaw === null) { flipRaw = detectFlip(mask, ww, wh); stats.flip = flipRaw; }
      rawTexture = mask.getAsWebGLTexture();
    } else {
      const f = mask.getAsFloat32Array();
      const u8 = new Uint8Array(f.length);
      for (let i = 0; i < f.length; i++) u8[i] = f[i] * 255;
      gl.bindTexture(gl.TEXTURE_2D, rawTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, ww, wh, 0, gl.RED, gl.UNSIGNED_BYTE, u8);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      rawTexture = rawTex;
    }
    masks.reverse(); // masks[0] = output, masks[1] = previous
    temporalPass(rawTexture, masks[0], masks[1], firstMask, rawTexture !== rawTex && flipRaw);
    res.close?.();
    firstMask = false;
    maskReady = true;
    stats.segMs = Math.round((stats.segMs * 9 + (performance.now() - ts)) / 10);
  }

  // Robust Video Matting: the picture is packed on the GPU at the model's size, read back (small), converted to float16
  // and run asynchronously; frames keep being drawn with the latest matte meanwhile, so the video never waits for it.
  function segmentRvm() {
    if (rvmBusy) return;
    const { w, h } = masks[0];
    gl.bindVertexArray(vao);
    resetState();
    gl.useProgram(progPack.prog);
    bindTex(0, videoTex, progPack.u.uVideo);
    gl.uniform2f(progPack.u.uIn, w, h);
    gl.uniform1f(progPack.u.uLod, Math.max(0, Math.log2(vh / h) - 0.5));
    gl.uniform1i(progPack.u.uRot, 0); gl.uniform1f(progPack.u.uMirror, 0);
    draw(pack.fb, pack.w, pack.h);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, pack.fb);
    gl.readPixels(0, 0, pack.w, pack.h, gl.RGBA, gl.UNSIGNED_BYTE, packBytes);
    const lut = rvmMod.U8_TO_F32;
    for (let i = 0; i < packBytes.length; i++) srcF[i] = lut[packBytes[i]];
    rvmBusy = true;
    const ts = performance.now();
    rvm.run(srcF, w, h, RVM_RATIO).then((pha) => {
      rvmBusy = false;
      rvmErrors = 0;
      if (stopped || !masks || masks[0].w !== w || masks[0].h !== h) return;
      gl.bindTexture(gl.TEXTURE_2D, rvmTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, pha);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      masks.reverse();
      temporalPass(rvmTex, masks[0], masks[1], firstMask, false, 0.6);
      firstMask = false;
      maskReady = true;
      stats.segMs = Math.round((stats.segMs * 9 + (performance.now() - ts)) / 10);
      aiN++;
      const now = performance.now();
      if (now - aiT0 >= 2000) { stats.aiFps = Math.round((aiN * 1000) / (now - aiT0)); aiN = 0; aiT0 = now; }
    }, (e) => {
      rvmBusy = false;
      onError(e);
      // A GPU that keeps failing: back to the fast engine for good.
      if (++rvmErrors >= 3) { stats.engineError = String(e?.message || e); rvm?.release(); rvm = null; sizeKey = ''; stats.engine = 'mediapipe'; }
    });
  }

  // One pass per new video frame (requestVideoFrameCallback, any frame rate up to 60). If the browser stops reporting
  // frames (some do for a hidden source video, or during a stall), animation frames take over at the camera's usual rate
  // until it reports frames again.
  const hasRvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  let rvfcArmed = false;
  let lastRvfc = 0;
  const armRvfc = () => {
    if (!hasRvfc || rvfcArmed || stopped) return;
    rvfcArmed = true;
    video.requestVideoFrameCallback(() => { rvfcArmed = false; lastRvfc = performance.now(); frame(true); armRvfc(); });
  };
  function loop() {
    if (stopped) return;
    requestAnimationFrame(loop);
    armRvfc();
    if (performance.now() - lastRvfc > 500) frame(false);
  }

  function frame(newFrame) {
    if (performance.now() - lastPush < 500) return; // frames are being pushed with PC mattes (native phones)
    if (stopped || gl.isContextLost() || !(rvm || seg) || !video.videoWidth || video.readyState < 2) return;
    rot = 0; mirror = 0; curTex = videoTex;
    const now = performance.now();
    if (!newFrame && now - lastTs < 1000 / fps - 2) return; // fallback: pace to the camera's usual frame rate
    lastTs = now;
    const t = performance.now();
    try {
      const key = `${video.videoWidth}x${video.videoHeight}:${rvm ? 'rvm' : 'mp'}`;
      if (key !== sizeKey || !masks) {
        sizeKey = key;
        vw = video.videoWidth; vh = video.videoHeight;
        let ww; let wh;
        if (rvm) {
          [ww, wh] = rvmSize(vw, vh);
          if (pack) { gl.deleteFramebuffer(pack.fb); gl.deleteTexture(pack.t); }
          pack = target(ww / 4, wh * 3);
          packBytes = new Uint8Array(ww * wh * 3);
          srcF = new Float32Array(ww * wh * 3);
          rvm.reset();
        } else {
          ww = vw >= vh ? WORK : Math.max(16, Math.round((WORK * vw) / vh));
          wh = vw >= vh ? Math.max(16, Math.round((WORK * vh) / vw)) : WORK;
        }
        work.width = ww; work.height = wh;
        for (const m of masks || []) { gl.deleteFramebuffer(m.fb); gl.deleteTexture(m.t); }
        if (guide) { gl.deleteFramebuffer(guide.fb); gl.deleteTexture(guide.t); }
        masks = [target(ww, wh), target(ww, wh)];
        guide = target(ww, wh);
        guides = null; // the pushed-frame guides shared one of the textures just released
        firstMask = true; maskReady = false; flipRaw = null;
        if (readback) { gl.deleteSync(readback.sync); readback = null; }
      }
      pollReadback();

      // 1. Picture on the GPU (with mipmaps: a cheap blur and a clean small copy).
      gl.bindTexture(gl.TEXTURE_2D, videoTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.generateMipmap(gl.TEXTURE_2D);

      // 2. Mask. The AI is the costly part: with the original background it only frames, so it runs less often; when the
      // GPU is busy (a game running) the mask is refreshed every other frame.
      frameNo++;
      if (rvm) { if (mode !== 'none' || frameNo % 4 === 0) segmentRvm(); } else {
        const segEvery = mode === 'none' ? 4 : stats.segMs > 9 ? 2 : 1;
        if (!maskReady || frameNo % segEvery === 0) segment(now);
      }
      if (!maskReady) return;
      composite(now, t);
    } catch (e) { onError(e); }
  }

  // Guide picture, final composition and stats: shared by the video path and pushed frames.
  function renderGuide(into) {
    gl.bindVertexArray(vao);
    resetState();
    gl.useProgram(progGuide.prog);
    gl.uniform1i(progGuide.u.uRot, rot); gl.uniform1f(progGuide.u.uMirror, mirror);
    bindTex(0, curTex, progGuide.u.uVideo);
    gl.uniform2f(progGuide.u.uSize, into.w, into.h);
    draw(into.fb, into.w, into.h);
  }

  function composite(now, t, guideDone = false) {
      if (autoFrame || frameNo % 15 === 0) requestReadback();

      if (!guideDone) renderGuide(guide);
      gl.bindVertexArray(vao);
      resetState();

      // 3. Compose on the output canvas.
      const [sc, tx, ty] = transform();
      const m = MODES[mode] ?? 0;
      const useImage = m === 2 && bgSize;
      const u = progCompose.u;
      gl.useProgram(progCompose.prog);
      bindTex(0, curTex, u.uVideo);
      bindTex(1, masks[0].t, u.uMask);
      bindTex(2, guide.t, u.uGuide);
      bindTex(3, bgTex, u.uBg);
      gl.uniform1i(u.uRot, rot); gl.uniform1f(u.uMirror, mirror);
      gl.uniform2f(u.uCanvas, canvas.width, canvas.height);
      gl.uniform3f(u.uXf, sc, tx, ty);
      gl.uniform2f(u.uVideoSize, vw, vh);
      gl.uniform2f(u.uMaskSize, masks[0].w, masks[0].h);
      gl.uniform1i(u.uMode, m === 2 && !useImage ? 1 : m); // picture not loaded yet: blurred room meanwhile
      const [e0, e1] = edges();
      gl.uniform2f(u.uEdge, e0, e1);
      gl.uniform1f(u.uBottomFade, autoFrame === 'bust' && mode !== 'none' ? 0.08 : 0);
      gl.uniform1f(u.uWrap, wrap);
      gl.uniform1f(u.uTint, tint);
      if (useImage) { // cover-fit the picture into the canvas
        const [bw, bh] = bgSize;
        const s = Math.max(canvas.width / bw, canvas.height / bh);
        const fw = canvas.width / (bw * s); const fh = canvas.height / (bh * s);
        gl.uniform4f(u.uBgXf, fw, fh, (1 - fw) / 2, (1 - fh) / 2);
      } else gl.uniform4f(u.uBgXf, 1, 1, 0, 0);
      draw(null, canvas.width, canvas.height);
      gl.bindVertexArray(null);
      gl.activeTexture(gl.TEXTURE0);

    stats.ms = Math.round((stats.ms * 9 + (performance.now() - t)) / 10);
    n++;
    if (now - t0 >= 2000) { stats.fps = Math.round((n * 1000) / (now - t0)); n = 0; t0 = now; }
  }

  // Native phones with mattes computed on the PC. pushFrame() uploads a decoded frame at once into a small ring of GPU
  // textures (the decoder gets its frame back immediately); presentFrame() shows it when its matte is known: its own,
  // or a blend of the two nearest (60 fps with a matte every other frame). Picture and outline always match.
  function pushFrame(vf, meta) {
    lastPush = performance.now();
    try {
      if (stopped || gl.isContextLost()) return;
      let slot = ring.find((s) => s.ts === null);
      if (!slot && ring.length < 10) { slot = { tex: tex(gl.LINEAR, true), ts: null }; ring.push(slot); }
      if (!slot) slot = ring.reduce((a, c) => (c.ts < a.ts ? c : a)); // all busy: reuse the oldest
      const r = ((((meta?.rotate || 0) % 360) + 360) % 360) / 90 | 0;
      Object.assign(slot, { ts: vf.timestamp, w: vf.displayWidth, h: vf.displayHeight, rot: r, mirror: meta?.mirror ? 1 : 0 });
      gl.bindTexture(gl.TEXTURE_2D, slot.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, vf);
      gl.generateMipmap(gl.TEXTURE_2D);
    } catch (e) { onError(e); } finally { vf.close(); }
  }

  function matteTexture(m) {
    let e = matteTexs.find((x) => x.ts === m.ts && x.w === m.w);
    if (e) return e.tex;
    e = matteTexs.length < 4 ? { tex: tex(gl.NEAREST) } : matteTexs.reduce((a, c) => (c.used < a.used ? c : a));
    if (!matteTexs.includes(e)) matteTexs.push(e);
    Object.assign(e, { ts: m.ts, w: m.w, used: performance.now() });
    gl.bindTexture(gl.TEXTURE_2D, e.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, m.w, m.h, 0, gl.RED, gl.UNSIGNED_BYTE, m.data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    return e.tex;
  }

  // a, b: mattes { ts, w, h, data } (b may be null); mix: 0 = a, 1 = b.
  function presentFrame(ts, a, b, mix = 0) {
    lastPush = performance.now();
    const t = performance.now();
    const slot = ring.find((s) => s.ts === ts);
    if (!slot) return;
    try {
      if (stopped || gl.isContextLost()) return;
      curTex = slot.tex; rot = slot.rot; mirror = slot.mirror;
      vw = rot % 2 ? slot.h : slot.w; vh = rot % 2 ? slot.w : slot.h;
      const m = a || b;
      if (m) {
        const key = `pc:${m.w}x${m.h}`;
        if (key !== sizeKey || !masks || !guides) {
          sizeKey = key;
          for (const x of [...(masks || []), ...(guides || [])]) { gl.deleteFramebuffer(x.fb); gl.deleteTexture(x.t); }
          if (guide && !guides?.includes(guide)) { gl.deleteFramebuffer(guide.fb); gl.deleteTexture(guide.t); }
          masks = [target(m.w, m.h), target(m.w, m.h)];
          guides = [target(m.w, m.h), target(m.w, m.h)];
          firstMask = true; maskReady = false;
          if (readback) { gl.deleteSync(readback.sync); readback = null; }
        }
        guides.reverse(); // guides[1] = previous picture
        renderGuide(guides[0]);
        guide = guides[0];
        const ta = matteTexture(a || b); const tb = b ? matteTexture(b) : ta;
        masks.reverse();
        gl.bindVertexArray(vao);
        resetState();
        gl.useProgram(progPc.prog);
        bindTex(0, ta, progPc.u.uA);
        bindTex(1, tb, progPc.u.uB);
        bindTex(2, masks[1].t, progPc.u.uPrev);
        bindTex(3, guides[0].t, progPc.u.uGNow);
        bindTex(4, guides[1].t, progPc.u.uGPrev);
        gl.uniform1f(progPc.u.uMix, b && a ? mix : 0);
        gl.uniform1f(progPc.u.uFirst, firstMask ? 1 : 0);
        gl.uniform1f(progPc.u.uKStatic, 0.3);
        draw(masks[0].fb, masks[0].w, masks[0].h);
        gl.bindVertexArray(null);
        firstMask = false;
        maskReady = true;
        stats.engine = 'rvm-pc'; stats.delegate = 'PC';
        aiN++;
        if (t - aiT0 >= 2000) { stats.aiFps = Math.round((aiN * 1000) / (t - aiT0)); aiN = 0; aiT0 = t; }
      }
      pollReadback();
      frameNo++;
      if (!maskReady || !masks) return;
      composite(t, t, !!m);
    } catch (e) { onError(e); } finally { slot.ts = null; }
  }
  loop();

  return {
    stats,
    setMode(md) { mode = md; },
    setBackground,
    pushFrame,
    presentFrame,
    stop() {
      stopped = true;
      rvm?.release();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
  };
}
