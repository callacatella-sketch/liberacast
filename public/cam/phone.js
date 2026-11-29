// LiberaCast Cam — phone side. Captures the camera (and optionally the microphone) and sends it to LiberaCast:
//  - over Wi-Fi with WebRTC, one peer connection per viewer (OBS, dashboard, Studio), straight to the PC;
//  - over USB (page opened at http://localhost through the adb tunnel) as MediaRecorder WebM chunks on the WebSocket.
// The PC can also control the phone remotely (camera, quality, light and its intensity, zoom, microphone).
const $ = (s) => document.querySelector(s);
// Wi-Fi pages are always https (LAN listener); the USB tunnel serves plain http on localhost. The server confirms the
// transport in its 'welcome' message, which is what counts.
let usb = location.protocol === 'http:';
let transport = usb ? 'ws' : 'webrtc';
const RES = { 720: [1280, 720, 4_000_000], 1080: [1920, 1080, 8_000_000], 2160: [3840, 2160, 20_000_000] };

const mem = {
  get(k, d) { try { const v = localStorage.getItem(`lccam.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`lccam.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
const phoneId = mem.get('id', null) || (() => { const v = randomId(); mem.set('id', v); return v; })();
const defaultName = () => (/iPhone/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Telefono Android' : 'Fotocamera');

const cfg = {
  facing: mem.get('facing', 'environment'), res: Number(mem.get('res', 1080)), fps: Number(mem.get('fps', 30)),
  mic: mem.get('mic', true), name: mem.get('name', defaultName()), rotate: Number(mem.get('rotate', 0)) || 0,
  light: Math.min(100, Math.max(10, Number(mem.get('light', 100)) || 100)), // light intensity, %
};
let code = (location.pathname.match(/^\/c\/([\w-]+)/) || [])[1] || mem.get('code', '');
let stream = null;
let ws = null;
let opened = false;
let failures = 0;
const viewers = new Set();
const peers = new Map(); // vid -> RTCPeerConnection (Wi-Fi)
let recorder = null; // USB
let backlog = false;
let wakeLock = null;
let torchOn = false;
let battery = null;

// ---------------------------------------------------------------- ui helpers
function toast(text, ms = 3500) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
function pill(text, kind = '') { const p = $('#pill'); p.textContent = text; p.className = `pill ${kind}`; }
function updatePill() {
  if (!ws || ws.readyState !== 1) return pill(opened ? 'Riconnessione…' : 'Collegamento…', 'warn');
  if (!stream) return pill('Collegato · avvia la fotocamera', 'warn');
  pill(viewers.size ? `In uso · ${viewers.size} ${viewers.size === 1 ? 'sorgente' : 'sorgenti'}` : 'Collegato · in attesa', viewers.size ? 'ok' : '');
}
function outSize() {
  const st = stream?.getVideoTracks()[0]?.getSettings() || {};
  return cfg.rotate % 180 ? [st.height, st.width] : [st.width, st.height];
}
function updateInfo() {
  const v = stream?.getVideoTracks()[0];
  const st = v?.getSettings() || {};
  const [ow, oh] = outSize();
  $('#info').textContent = v ? `${ow}×${oh}${cfg.rotate ? ` · ruotata ${cfg.rotate}°` : ''} · ${fpsReal ?? Math.round(st.frameRate || cfg.fps)} fps · ${usb ? 'USB' : 'Wi-Fi'}${usb && recorder ? ` · ${/mp4/.test(recorder.mimeType) ? 'H.264' : 'WebM'}` : ''}` : '';
  $('#flip').querySelector('span').textContent = cfg.facing === 'user' ? '🤳' : '📷';
  $('#mic').classList.toggle('off', !cfg.mic);
  $('#torch').classList.toggle('on', released ? nativeTorch : torchOn);
  $('#torch').lastChild.textContent = lightKind() === 'screen' ? 'Luce schermo' : 'Torcia';
  $('#light').value = String(cfg.light); $('#light2').value = String(cfg.light);
  $('#light-val').textContent = `${cfg.light}%`;
  $('#res').value = String(cfg.res);
  $('#fps').value = String(cfg.fps);
  $('#rotate').value = String(cfg.rotate);
}

// ---------------------------------------------------------------- rotation (on the phone, before sending)
// Phones usually keep the screen rotation locked: a phone lying on its side then still produces portrait frames with the
// scene turned by 90°, and Samsung Internet ignores the page's orientation lock. So LiberaCast turns the image itself:
// every camera frame is drawn rotated on a canvas whose stream is what gets sent. Viewers (OBS, dashboard, Studio) get it
// upright — 1920×1080 from a phone on its side. Torch, zoom and lens keep working on the real camera track.
let out = null; // { stream, stop() } while cfg.rotate !== 0
const outStream = () => out?.stream || stream;
async function buildOutput() {
  out?.stop();
  out = null;
  if (!stream || !cfg.rotate) return;
  const src = document.createElement('video');
  Object.assign(src, { muted: true, playsInline: true, autoplay: true });
  src.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(src);
  src.srcObject = new MediaStream(stream.getVideoTracks());
  await src.play().catch(() => {});
  if (!src.videoWidth) await new Promise((r) => { src.onloadedmetadata = r; setTimeout(r, 1500); });
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { alpha: false });
  const rot = cfg.rotate;
  let alive = true;
  const draw = () => {
    if (!alive) return;
    const w = src.videoWidth; const h = src.videoHeight;
    if (w && h) {
      const W = rot % 180 ? h : w; const H = rot % 180 ? w : h;
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      ctx.setTransform(1, 0, 0, 1, W / 2, H / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(src, -w / 2, -h / 2, w, h);
    }
    if (src.requestVideoFrameCallback) src.requestVideoFrameCallback(draw); else requestAnimationFrame(draw);
  };
  draw(); // sizes the canvas before its stream starts, so encoders never see a size change
  const cs = c.captureStream(cfg.fps);
  for (const t of stream.getAudioTracks()) cs.addTrack(t);
  const vt = cs.getVideoTracks()[0];
  if (vt) vt.contentHint = 'motion';
  out = { stream: cs, stop() { alive = false; vt?.stop(); src.srcObject = null; src.remove(); } };
}
async function setRotation(deg) {
  cfg.rotate = ((Number(deg) % 360) + 360) % 360;
  if (![0, 90, 180, 270].includes(cfg.rotate)) cfg.rotate = 0;
  mem.set('rotate', cfg.rotate);
  if (!stream) return updateInfo();
  const old = outStream();
  await buildOutput();
  $('#pv').srcObject = outStream();
  await streamChanged(old);
  updateInfo(); sendStatus();
}

// ---------------------------------------------------------------- camera
// Phones have several lenses per side. Browsers often pick a secondary one for facingMode (on the Galaxy Z Flip 6 the
// "back" camera was the ultra-wide, without flash): LiberaCast picks the main lens — the lowest "camera N" on Android —
// unless the user chose another one in "Obiettivo".
let cameras = []; // [{ deviceId, label, index, facing }]
async function listCameras() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
  cameras = devs.map((d, i) => {
    const n = d.label.match(/camera\s*(\d+)/i);
    const facing = /back|rear|environment|posterior|retro/i.test(d.label) ? 'environment' : /front|user|anterior|frontal/i.test(d.label) ? 'user' : null;
    return { deviceId: d.deviceId, label: d.label, index: n ? Number(n[1]) : 100 + i, facing };
  });
}
const lensesFor = (facing) => cameras.filter((c) => c.facing === facing).sort((a, b) => a.index - b.index);
function pickDevice() {
  const list = lensesFor(cfg.facing);
  const saved = mem.get(`lens.${cfg.facing}`, null);
  return (list.find((c) => c.deviceId === saved) || list[0])?.deviceId || null;
}
function fillLenses() {
  const list = lensesFor(cfg.facing);
  const current = stream?.getVideoTracks()[0]?.getSettings().deviceId;
  $('#lens-row').hidden = list.length < 2;
  $('#lens').innerHTML = list.map((c, i) => `<option value="${c.deviceId}" ${c.deviceId === current ? 'selected' : ''}>${i === 0 ? 'Principale' : `Alternativo ${i}`} (${c.label.replace(/,.*/, '')})</option>`).join('');
}

let retargeted = false;
// ---------------------------------------------------------------- native mode hand-over
// Android lets only one camera user at a time here: when the PC starts LiberaCast's native mode (its own camera program,
// up to 60 fps), this page lets go of the camera, and takes it back when native mode stops.
let released = false;
function releaseCamera() {
  released = true;
  stopRecorder();
  for (const pc of peers.values()) pc.close();
  peers.clear();
  out?.stop();
  out = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  torchOn = false;
  nativeTorch = false;
  $('#pv').srcObject = null;
  $('#released').hidden = false;
  updateInfo(); updatePill(); sendStatus();
  nativeButtons();
}
// While native mode runs, Torch, Switch and Rotate on this page drive it (through LiberaCast).
let nativeTorch = false;
const nativeCmd = (cmd) => send({ type: 'native-command', cmd });
function nativeButtons() {
  for (const id of ['torch', 'flip', 'rotate-btn']) $('#' + id).disabled = false;
  $('#torch').lastChild.textContent = 'Torcia';
  $('#torch').classList.toggle('on', nativeTorch);
  for (const id of ['mic', 'dim-btn']) $('#' + id).disabled = false;
}
async function resumeCamera() {
  if (!released) return;
  released = false;
  nativeTorch = false;
  $('#released').hidden = true;
  await startCamera().catch((e) => toast(e.message));
}

async function startCamera() {
  if (released) return;
  const [w, h] = RES[cfg.res] || RES[1080];
  if (!cameras.some((c) => c.label)) await listCameras().catch(() => {});
  const dev = pickDevice();
  const video = { ...(dev ? { deviceId: { exact: dev } } : { facingMode: { ideal: cfg.facing } }), width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: cfg.fps, max: cfg.fps } };
  // Android opens one camera at a time: release the current one before opening another.
  stream?.getVideoTracks().forEach((t) => t.stop());
  const audio = cfg.mic ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false;
  let next;
  try {
    next = await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (e) {
    if (!audio) throw e;
    next = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    cfg.mic = false;
    toast('Microfono non disponibile: solo video');
  }
  const old = stream;
  stream = next;
  const vt = stream.getVideoTracks()[0];
  if (vt) vt.contentHint = 'motion';
  // First run: labels are only known after the permission; if the browser opened a secondary lens, switch to the main one.
  if (!dev && !retargeted) {
    retargeted = true;
    await listCameras().catch(() => {});
    const main = pickDevice();
    if (main && main !== vt?.getSettings().deviceId) { old?.getTracks().forEach((t) => t.stop()); return startCamera(); }
  }
  await buildOutput();
  $('#pv').srcObject = outStream();
  $('#pv').classList.toggle('mirror', cfg.facing === 'user');
  $('#start').hidden = true;
  torchOn = false;
  await applyLight();
  setupCapabilities();
  fillLenses();
  // Some phones report the torch only once the camera is fully running: check again shortly after.
  setTimeout(setupCapabilities, 1000);
  setTimeout(setupCapabilities, 3000);
  await streamChanged(old);
  old?.getTracks().forEach((t) => t.stop());
  keepAwake();
  updateInfo();
  updatePill();
  sendStatus();
}

// Frames per second the camera really delivers (low light or a hot phone can drop well below the requested rate).
let fpsReal = null;
(function measureFps() {
  const v = $('#pv');
  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return;
  let n = 0;
  let t0 = performance.now();
  const tick = () => {
    n++;
    const dt = performance.now() - t0;
    if (dt >= 2000) { fpsReal = Math.round((n * 1000) / dt); n = 0; t0 = performance.now(); updateInfo(); }
    v.requestVideoFrameCallback(tick);
  };
  v.requestVideoFrameCallback(tick);
}());

function setupCapabilities() {
  const vt = stream?.getVideoTracks()[0];
  const caps = vt?.getCapabilities?.() || {};
  $('#torch').disabled = !lightKind();
  $('#light-row').hidden = !lightKind();
  // Offer 60 fps only when the camera allows it (many phones give web pages 30 fps at most).
  const fpsMax = caps.frameRate?.max || 30;
  const opt60 = $('#fps').querySelector('option[value="60"]');
  if (opt60) { opt60.disabled = fpsMax < 50; opt60.textContent = fpsMax < 50 ? '60 fps (non disponibile su questo telefono)' : '60 fps'; }
  if (fpsMax < 50 && cfg.fps > 30) { cfg.fps = 30; mem.set('fps', 30); $('#fps').value = '30'; }
  const z = caps.zoom;
  $('#zoom-row').hidden = !z || z.max <= z.min;
  if (z && z.max > z.min) {
    const zr = $('#zoom');
    Object.assign(zr, { min: z.min, max: z.max, step: z.step || 0.1 });
    zr.value = vt.getSettings().zoom || z.min;
    $('#zoom-val').textContent = `${Number(zr.value).toFixed(1)}×`;
  }
}

// ---------------------------------------------------------------- light
// Back camera: the LED torch. Browsers can only switch it on or off (no strength level), so its intensity is applied as
// exposure, in real photographic stops: 50% = half the light = -1 EV, 25% = -2 EV.
// Front camera (no LED): the screen becomes a white light panel whose brightness follows the same slider.
function lightKind() {
  const caps = stream?.getVideoTracks()[0]?.getCapabilities?.() || {};
  if (caps.torch) return 'led';
  return stream && cfg.facing === 'user' ? 'screen' : null;
}
async function applyLight() {
  const vt = stream?.getVideoTracks()[0];
  const caps = vt?.getCapabilities?.() || {};
  const kind = lightKind();
  const sl = $('#screenlight');
  sl.hidden = !(torchOn && kind === 'screen');
  const g = Math.round(255 * (0.08 + 0.92 * (cfg.light / 100)));
  sl.style.background = `rgb(${g}, ${g}, ${g})`;
  if (!sl.hidden) $('#dim').hidden = true;
  const ec = caps.exposureCompensation;
  if (vt && ec && kind === 'led') {
    const step = ec.step || 0.1;
    const ev = torchOn ? Math.max(ec.min, Math.min(0, Math.log2(cfg.light / 100))) : 0;
    await vt.applyConstraints({ advanced: [{ exposureCompensation: Math.round(ev / step) * step }] }).catch(() => {});
  }
}
async function setTorch(on) {
  const vt = stream?.getVideoTracks()[0];
  if (!vt) return;
  const kind = lightKind();
  if (kind === 'led') {
    try { await vt.applyConstraints({ advanced: [{ torch: !!on }] }); torchOn = !!on; } catch { toast('Torcia non disponibile'); }
  } else if (kind === 'screen') {
    torchOn = !!on;
    if (torchOn) toast('Luce dallo schermo: alza la luminosità del telefono al massimo', 4500);
  } else toast('Luce non disponibile con questa fotocamera');
  await applyLight();
  updateInfo(); sendStatus();
}
async function setLight(level) {
  cfg.light = Math.min(100, Math.max(10, Math.round(Number(level) || 100)));
  mem.set('light', cfg.light);
  await applyLight();
  updateInfo(); sendStatus();
}
async function setZoom(v) {
  const vt = stream?.getVideoTracks()[0];
  if (!vt) return;
  try { await vt.applyConstraints({ advanced: [{ zoom: Number(v) }] }); } catch { /* unsupported */ }
  $('#zoom').value = v;
  $('#zoom-val').textContent = `${Number(v).toFixed(1)}×`;
  sendStatus();
}
async function setMic(on) {
  cfg.mic = !!on;
  mem.set('mic', cfg.mic);
  const at = stream?.getAudioTracks()[0];
  if (at) at.enabled = cfg.mic; // keep the track: no renegotiation, just silence
  else if (cfg.mic && stream) await startCamera(); // the stream has no microphone yet: ask for it
  updateInfo(); sendStatus();
}

async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* ignore */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake();
  sendStatus();
});

// ---------------------------------------------------------------- Wi-Fi: one WebRTC peer per viewer
async function createPeer(vid) {
  peers.get(vid)?.close();
  if (!stream) return;
  const pc = new RTCPeerConnection({ iceServers: [] });
  peers.set(vid, pc);
  const media = outStream();
  for (const t of media.getTracks()) pc.addTrack(t, media);
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'signal', to: vid, data: { candidate: e.candidate } }); };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') tuneBitrate(pc);
    if (pc.connectionState === 'failed' && peers.get(vid) === pc) {
      pc.close(); peers.delete(vid);
      setTimeout(() => { if (viewers.has(vid) && !peers.has(vid)) createPeer(vid); }, 2000);
    }
  };
  pc.pending = [];
  await pc.setLocalDescription(await pc.createOffer());
  send({ type: 'signal', to: vid, data: { sdp: pc.localDescription } });
}
async function tuneBitrate(pc) {
  for (const s of pc.getSenders()) {
    if (s.track?.kind !== 'video') continue;
    const p = s.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = (RES[cfg.res] || RES[1080])[2];
    p.encodings[0].maxFramerate = cfg.fps;
    // A webcam should stay sharp: under congestion lower the frame rate, not the resolution.
    p.degradationPreference = 'maintain-resolution';
    await s.setParameters(p).catch(async () => { delete p.degradationPreference; await s.setParameters(p).catch(() => {}); });
  }
}
async function onSignal(from, data) {
  const pc = peers.get(from);
  if (!pc) return;
  if (data.sdp) {
    await pc.setRemoteDescription(data.sdp);
    for (const c of pc.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
  } else if (data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pc.pending.push(data.candidate);
  }
}

// ---------------------------------------------------------------- USB: MediaRecorder over the WebSocket
// H.264 in MP4 is encoded by the phone's video chip (cool and smooth); VP8/WebM is often software (hot, ~10 fps at 1080p
// on a Galaxy Z Flip 6). The H.264 level follows the chosen quality.
let preferWebm = mem.get('webm', false);
function pickMime(hasAudio) {
  const level = cfg.res >= 2160 ? '640033' : cfg.res >= 1080 ? (cfg.fps > 30 ? '64002A' : '640028') : '64001F';
  const mp4 = hasAudio ? [`video/mp4;codecs=avc1.${level},mp4a.40.2`, 'video/mp4;codecs=avc1.42E01F,mp4a.40.2'] : [`video/mp4;codecs=avc1.${level}`, 'video/mp4;codecs=avc1.42E01F'];
  const webm = hasAudio ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'] : ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
  return [...(preferWebm ? [] : mp4), ...webm].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
}
function stopRecorder() {
  if (recorder) { recorder.ondataavailable = null; try { recorder.stop(); } catch { /* ignore */ } }
  recorder = null;
}
// Every viewer must receive a fresh WebM header and start on a keyframe: the recorder restarts when a viewer joins.
function restartRecorder() {
  stopRecorder();
  backlog = false;
  if (!stream || !viewers.size || ws?.readyState !== 1) return;
  const media = outStream();
  const mime = pickMime(media.getAudioTracks().length > 0);
  if (!mime) { toast('Questo browser non può inviare video via USB'); return; }
  const opts = { mimeType: mime, videoBitsPerSecond: (RES[cfg.res] || RES[1080])[2], audioBitsPerSecond: 128000, videoKeyFrameIntervalDuration: 500 };
  try { recorder = new MediaRecorder(media, opts); } catch { recorder = new MediaRecorder(media, { mimeType: mime }); }
  send({ type: 'media-start', mime });
  recorder.ondataavailable = (e) => {
    if (!e.data.size || ws?.readyState !== 1) return;
    // If the cable link falls behind, start again from a keyframe instead of sending a broken stream.
    if (ws.bufferedAmount > 6 * 1024 * 1024) { if (!backlog) { backlog = true; setTimeout(restartRecorder, 1500); } return; }
    if (!backlog) ws.send(e.data);
  };
  recorder.start(40);
}

async function streamChanged(old) {
  if (usb) return restartRecorder();
  // Viewers that joined before the camera was ready have no peer connection yet: create it now.
  for (const vid of viewers) if (!peers.has(vid)) createPeer(vid).catch(() => {});
  // Wi-Fi: swap tracks in place; renegotiate only when the set of tracks changed (e.g. microphone added).
  for (const [vid, pc] of peers) {
    const senders = pc.getSenders();
    const kinds = senders.map((s) => s.track?.kind).filter(Boolean).sort().join();
    const next = outStream().getTracks().map((t) => t.kind).sort().join();
    if (kinds !== next || !old) { createPeer(vid); continue; }
    for (const s of senders) {
      const t = outStream().getTracks().find((x) => x.kind === s.track?.kind);
      if (t) await s.replaceTrack(t).catch(() => createPeer(vid));
    }
    tuneBitrate(pc);
  }
}

// ---------------------------------------------------------------- remote control from the PC
async function applyCommand(cmd) {
  if (cmd.release) { releaseCamera(); return; }
  if (cmd.resume) { await resumeCamera(); return; }
  if (cmd.camera) cfg.facing = cmd.camera === 'toggle' ? (cfg.facing === 'user' ? 'environment' : 'user') : cmd.camera === 'front' ? 'user' : 'environment';
  if (cmd.res && RES[cmd.res]) cfg.res = Number(cmd.res);
  if (cmd.fps && [24, 25, 30, 50, 60].includes(Number(cmd.fps))) cfg.fps = Number(cmd.fps);
  mem.set('facing', cfg.facing); mem.set('res', cfg.res); mem.set('fps', cfg.fps);
  if (cmd.camera || cmd.res || cmd.fps) await startCamera().catch((e) => toast(e.message));
  if ('mic' in cmd) await setMic(cmd.mic);
  if ('torch' in cmd) await setTorch(cmd.torch);
  if ('light' in cmd) await setLight(cmd.light);
  if ('zoom' in cmd) await setZoom(cmd.zoom);
  if ('dim' in cmd) $('#dim').hidden = !cmd.dim;
  if ('rotate' in cmd) await setRotation(cmd.rotate === 'next' ? cfg.rotate + 90 : cmd.rotate);
  // A viewer that cannot play H.264/MP4 asks for WebM instead.
  if (cmd.codec === 'webm' && !preferWebm) { preferWebm = true; mem.set('webm', true); if (usb) restartRecorder(); }
  if (cmd.lens) { mem.set(`lens.${cfg.facing}`, cmd.lens); await startCamera().catch((e) => toast(e.message)); }
  if (Number.isInteger(cmd.lensIndex)) {
    const c = lensesFor(cfg.facing)[cmd.lensIndex];
    if (c) { mem.set(`lens.${cfg.facing}`, c.deviceId); await startCamera().catch((e) => toast(e.message)); }
  }
}

// ---------------------------------------------------------------- hub connection
const send = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify(o)); };
function sendStatus() {
  const vt = stream?.getVideoTracks()[0];
  const st = vt?.getSettings() || {};
  const caps = vt?.getCapabilities?.() || {};
  send({
    type: 'status', name: cfg.name, running: !!stream, released, hidden: document.visibilityState !== 'visible',
    camera: cfg.facing === 'user' ? 'front' : 'back', width: outSize()[0] || null, height: outSize()[1] || null, rotate: cfg.rotate,
    fps: Math.round(st.frameRate || 0) || null, fpsReal, res: cfg.res, codec: recorder ? (/mp4/.test(recorder.mimeType) ? 'h264' : 'webm') : (usb ? null : 'webrtc'),
    lens: lensesFor(cfg.facing).findIndex((c) => c.deviceId === st.deviceId), lenses: lensesFor(cfg.facing).length,
    fpsMax: caps.frameRate?.max || null, orientation: outSize()[0] && outSize()[1] ? (outSize()[0] >= outSize()[1] ? 'landscape' : 'portrait') : null, mic: cfg.mic && !!stream?.getAudioTracks().length,
    torch: torchOn, torchAvailable: !!lightKind(), lightKind: lightKind(), light: cfg.light, zoom: st.zoom || null, zoomMin: caps.zoom?.min ?? null, zoomMax: caps.zoom?.max ?? null,
    battery: battery ? Math.round(battery.level * 100) : null, charging: battery ? battery.charging : null, viewers: viewers.size,
  });
}
setInterval(sendStatus, 10000);

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/cam?role=phone&code=${encodeURIComponent(code)}`);
  let wasOpen = false;
  ws.onopen = () => {
    wasOpen = true; opened = true; failures = 0;
    send({ type: 'hello', id: phoneId, name: cfg.name, transport });
    updatePill();
  };
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'welcome') {
      if (m.transport) { transport = m.transport; usb = transport === 'ws'; linkInfo(); updateInfo(); }
      // LiberaCast restarted: native mode is not running any more, take the camera back (it asks again if needed).
      if (released) resumeCamera();
      sendStatus();
    }
    else if (m.type === 'viewer-join') { viewers.add(m.vid); if (usb) restartRecorder(); else createPeer(m.vid).catch((e) => toast(e.message)); }
    else if (m.type === 'viewer-leave') { viewers.delete(m.vid); peers.get(m.vid)?.close(); peers.delete(m.vid); if (usb && !viewers.size) stopRecorder(); }
    else if (m.type === 'signal') onSignal(m.from, m.data).catch(() => {});
    else if (m.type === 'command') applyCommand(m.cmd || {}).catch(() => {});
    else if (m.type === 'error') toast(m.message);
    updatePill(); sendStatus();
  };
  ws.onclose = (ev) => {
    viewers.clear();
    for (const pc of peers.values()) pc.close();
    peers.clear();
    stopRecorder();
    if (!wasOpen) failures++;
    if (failures >= 3 && !opened) { showPair('Codice non valido o fotocamera disattivata su LiberaCast. Controlla il codice sul PC.'); return; }
    updatePill();
    setTimeout(connect, Math.min(8000, 800 * 2 ** Math.min(failures, 4)));
    if (ev.code === 4001) toast('Il PC ha cambiato il codice di collegamento');
  };
}

// ---------------------------------------------------------------- screen rotation
// With auto-rotate on, turning the phone rotates the screen and the camera frames: restart so the stream changes size cleanly.
let lastShape = null;
function onRotate() {
  clearTimeout(onRotate.t);
  onRotate.t = setTimeout(async () => {
    const shape = innerWidth > innerHeight ? 'landscape' : 'portrait';
    if (shape === lastShape || !stream) { lastShape = shape; return; }
    lastShape = shape;
    // Restart the camera so the frames take the new orientation (and USB viewers get a fresh stream header).
    await startCamera().catch((e) => toast(e.message));
  }, 700);
}
screen.orientation?.addEventListener?.('change', onRotate);
addEventListener('resize', onRotate);

// ---------------------------------------------------------------- page setup
function linkInfo() {
  $('#link-info').textContent = usb ? 'Collegato con il cavo USB: il video viaggia nel cavo, senza Wi-Fi.'
    : `Collegato via Wi-Fi a ${location.hostname}. Con il Wi-Fi lento usa il cavo USB (vedi la pagina "Fotocamera telefono" sul PC).`;
}

function showPair(error = '') {
  $('#main').hidden = true;
  $('#pair').hidden = false;
  $('#pair-error').textContent = error;
  $('#pair-code').value = code || '';
}

function init() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { $('#insecure').hidden = false; pill('Pagina non sicura', 'err'); return; }
  if (!code) { showPair(); pill('Da collegare', 'warn'); return; }
  mem.set('code', code);
  $('#pair').hidden = true;
  $('#main').hidden = false;
  $('#name').value = cfg.name;
  linkInfo();
  updateInfo();
  lastShape = innerWidth > innerHeight ? 'landscape' : 'portrait';
  connect();
  navigator.getBattery?.().then((b) => { battery = b; b.addEventListener('levelchange', sendStatus); b.addEventListener('chargingchange', sendStatus); }).catch(() => {});
  // Browsers usually allow the camera without a tap; if not, the start button stays visible.
  startCamera().catch(() => { $('#start').hidden = false; });
}

$('#pair-form').onsubmit = (e) => {
  e.preventDefault();
  code = $('#pair-code').value.trim();
  failures = 0; opened = false;
  history.replaceState(null, '', `/c/${encodeURIComponent(code)}`);
  init();
};
$('#start').onclick = () => startCamera().catch((e) => toast(`Fotocamera non disponibile: ${e.message}`, 6000));
$('#flip').onclick = () => (released ? (nativeTorch = false, nativeCmd({ camera: 'toggle' }), nativeButtons()) : applyCommand({ camera: 'toggle' }));
$('#mic').onclick = () => setMic(!cfg.mic);
$('#torch').onclick = () => {
  if (!released) return setTorch(!torchOn);
  nativeTorch = !nativeTorch;
  nativeCmd({ torch: nativeTorch });
  nativeButtons();
};
$('#light').oninput = (e) => setLight(e.target.value);
$('#light2').oninput = (e) => setLight(e.target.value);
$('#light-off').onclick = () => setTorch(false);
$('#dim-btn').onclick = () => { $('#dim').hidden = false; };
$('#dim').onclick = () => { $('#dim').hidden = true; };
$('#res').onchange = (e) => applyCommand({ res: Number(e.target.value) });
$('#fps').onchange = (e) => applyCommand({ fps: Number(e.target.value) });
$('#zoom').oninput = (e) => setZoom(e.target.value);
$('#lens').onchange = (e) => applyCommand({ lens: e.target.value });
$('#rotate').onchange = (e) => setRotation(Number(e.target.value));
$('#rotate-btn').onclick = () => (released ? nativeCmd({ rotate: 'next' }) : setRotation(cfg.rotate + 90));
$('#name').onchange = (e) => { cfg.name = e.target.value.trim() || defaultName(); mem.set('name', cfg.name); sendStatus(); };

init();
