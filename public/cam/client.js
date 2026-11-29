// LiberaCast Cam — viewer side. Plays a phone camera into a <video> element, whichever way the phone is connected:
//  - Wi-Fi: WebRTC peer connection set up through the LiberaCast hub (the phone sends the offer);
//  - USB:   WebM chunks relayed by the hub, played with Media Source Extensions, kept close to the live edge;
//  - USB native mode (no browser on the phone, up to 60 fps): H.264 access units relayed by the hub, decoded with WebCodecs.
// Used by the OBS browser source (view.html), the dashboard page and the browser Studio.
//
//   const cam = connectCam({ video, token, phone: 'any', label: 'OBS', onState, onPhones });
//   cam.command(phoneId, { camera: 'back' });  cam.watch(phoneId);  cam.close();

// Native mode extras: wantMatte asks LiberaCast for background mattes computed on the PC; frameSink then gets each
// decoded VideoFrame at once — push(frame, {rotate, mirror}), it closes the frame — and, when its matte is known,
// present(timestamp, mattePrev, matteNext, mix): its own matte, or the two nearest with a blend factor.
export function connectCam({ video, token = '', phone = 'any', label = 'Viewer', onState = () => {}, onPhones = () => {}, wantMatte = false, frameSink = null, reloadOnUpdate = false }) {
  let build = null; // LiberaCast's start id: a different one after a reconnection means it was updated
  let ws = null;
  let closed = false;
  let retry = 0;
  let want = phone;
  let pc = null;
  let pcFrom = null;
  let pendingIce = [];
  let mse = null; // { ms, sb, queue, url }
  let nat = null; // native mode: { from, canvas, ctx, stream, meta, config, codec, dec, needKey }
  let state = '';
  const setState = (s, info) => { if (s !== state || info) { state = s; onState(s, info); } };
  const send = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify(o)); };

  function resetMedia() {
    if (pc) { pc.close(); pc = null; }
    pcFrom = null;
    pendingIce = [];
    if (mse) {
      try { if (mse.ms.readyState === 'open') mse.ms.endOfStream(); } catch { /* ignore */ }
      URL.revokeObjectURL(mse.url);
      mse = null;
    }
    if (nat) {
      try { if (nat.dec && nat.dec.state !== 'closed') nat.dec.close(); } catch { /* ignore */ }
      nat.stream.getTracks().forEach((t) => t.stop());
      nat = null;
    }
    video.removeAttribute('src');
    video.srcObject = null;
  }

  // ---------------------------------------------------------------- Wi-Fi: WebRTC answerer
  async function onSignal(from, data) {
    if (data.sdp && data.sdp.type === 'offer') {
      resetMedia();
      pcFrom = from;
      pc = new RTCPeerConnection({ iceServers: [] });
      const stream = new MediaStream();
      pc.ontrack = (e) => {
        stream.addTrack(e.track);
        if (video.srcObject !== stream) video.srcObject = stream;
        video.play().catch(() => {});
      };
      pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'signal', to: from, data: { candidate: e.candidate } }); };
      pc.onconnectionstatechange = () => {
        if (pc?.connectionState === 'connected') setState('live', { transport: 'webrtc' });
        if (pc && ['failed', 'disconnected'].includes(pc.connectionState)) setState('connecting');
      };
      await pc.setRemoteDescription(data.sdp);
      for (const c of pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      await pc.setLocalDescription(await pc.createAnswer());
      send({ type: 'signal', to: from, data: { sdp: pc.localDescription } });
    } else if (data.candidate && from === pcFrom) {
      if (pc?.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else pendingIce.push(data.candidate);
    }
  }

  // ---------------------------------------------------------------- USB: Media Source Extensions
  function startMse(mime, from) {
    resetMedia();
    if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) {
      // This viewer cannot play H.264/MP4 (e.g. a browser without H.264): ask the phone to send WebM instead.
      if (/mp4/i.test(mime) && from) { send({ type: 'command', phone: from, cmd: { codec: 'webm' } }); setState('connecting'); return; }
      setState('error', { message: `Formato non supportato: ${mime}` });
      return;
    }
    const ms = new MediaSource();
    const url = URL.createObjectURL(ms);
    mse = { ms, sb: null, queue: [], url };
    ms.addEventListener('sourceopen', () => {
      if (!mse || mse.ms !== ms) return;
      mse.sb = ms.addSourceBuffer(mime);
      mse.sb.mode = 'sequence';
      mse.sb.addEventListener('updateend', pump);
      pump();
    }, { once: true });
    video.src = url;
    video.play().catch(() => {});
    setState('live', { transport: 'ws' });
  }
  function pump() {
    const sb = mse?.sb;
    if (!sb || sb.updating || !mse.queue.length) return;
    try { sb.appendBuffer(mse.queue.shift()); } catch (e) {
      if (e.name === 'QuotaExceededError') trim(true); else console.warn('LiberaCast Cam:', e);
    }
  }
  // Stay close to the live edge without visible jumps: play slightly faster to catch up, seek only when far behind.
  // Old data is dropped so memory stays flat during long streams.
  function trim(force = false) {
    const sb = mse?.sb;
    if (!sb || !video.buffered.length) { if (video.playbackRate !== 1) video.playbackRate = 1; return; }
    const end = video.buffered.end(video.buffered.length - 1);
    const lag = end - video.currentTime;
    if (lag > 3) { video.currentTime = end - 0.3; video.playbackRate = 1; }
    else if (lag > 0.9) video.playbackRate = 1.12;
    else if (lag > 0.45) video.playbackRate = 1.04;
    else video.playbackRate = 1;
    const start = video.buffered.start(0);
    if (!sb.updating && (force || video.currentTime - start > 20)) { try { sb.remove(start, Math.max(start, video.currentTime - 5)); } catch { /* ignore */ } }
  }
  const timer = setInterval(() => { trim(); if (video.paused && (video.srcObject || video.src)) video.play().catch(() => {}); }, 250);

  // ---------------------------------------------------------------- USB native mode: WebCodecs
  // LiberaCast runs a small program on the phone that films with the camera API and the hardware encoder. The hub relays
  // binary messages: [2][SPS+PPS] (codec setup) or [3][8-byte timestamp µs][flags, bit0 = keyframe][Annex-B H.264].
  // Frames are decoded (on the GPU when possible) and drawn — turned as asked — on a canvas whose stream feeds the <video>,
  // so background removal, OBS and the dashboard work exactly as with the other transports.
  function avcCodec(cfg) {
    for (let i = 0; i + 6 < cfg.length; i++) {
      if (cfg[i] === 0 && cfg[i + 1] === 0 && cfg[i + 2] === 1 && (cfg[i + 3] & 0x1f) === 7) {
        const hex = (b) => b.toString(16).padStart(2, '0');
        return `avc1.${hex(cfg[i + 4])}${hex(cfg[i + 5])}${hex(cfg[i + 6])}`;
      }
    }
    return 'avc1.640028';
  }
  function startNative(meta, from) {
    resetMedia();
    if (!window.VideoDecoder) { setState('error', { message: 'Questo browser non supporta la modalità nativa (WebCodecs)' }); return; }
    const canvas = document.createElement('canvas');
    canvas.width = meta.width || 1920; canvas.height = meta.height || 1080;
    const ctx = canvas.getContext('2d', { alpha: false });
    nat = { from, canvas, ctx, stream: canvas.captureStream(), meta, config: null, codec: null, dec: null, needKey: true, lastAsk: 0,
      queue: [], mattes: new Map(), lastMatte: null, lastMatteAt: 0 };
    if (wantMatte) send({ type: 'want-matte', on: true });
    video.srcObject = nat.stream;
    video.play().catch(() => {});
    setState('live', { transport: 'native' });
  }
  // PC mattes: a decoded frame waits (briefly) for the matte computed for that very frame, so picture and outline match
  // exactly even when someone moves fast. Without mattes coming, frames are drawn at once as usual.
  const MATTE_WAIT = 120; // ms
  function onMatte(buf) {
    const n = nat;
    const dv = new DataView(buf);
    const m = { ts: Number(dv.getBigUint64(1)), w: dv.getUint16(9), h: dv.getUint16(11), data: new Uint8Array(buf, 13) };
    n.mattes.set(m.ts, m);
    if (n.mattes.size > 16) n.mattes.delete(n.mattes.keys().next().value);
    n.lastMatte = m;
    n.lastMatteAt = performance.now();
    releaseFrames(n);
  }
  function releaseFrames(n) {
    const now = performance.now();
    while (n.queue.length) {
      const f = n.queue[0];
      const own = n.mattes.get(f.ts);
      if (own) { n.queue.shift(); frameSink.present(f.ts, own, null, 0); continue; }
      // No matte of its own (the AI analyses every other frame at 60 fps): blend the nearest before and after.
      let prev = null; let next = null;
      for (const m of n.mattes.values()) {
        if (m.ts < f.ts && (!prev || m.ts > prev.ts)) prev = m;
        if (m.ts > f.ts && (!next || m.ts < next.ts)) next = m;
      }
      if (next) { n.queue.shift(); frameSink.present(f.ts, prev || next, prev ? next : null, prev ? (f.ts - prev.ts) / (next.ts - prev.ts) : 0); continue; }
      if (now - f.t < MATTE_WAIT && n.queue.length < 10) break; // its matte (or the next one) is on its way
      n.queue.shift();
      frameSink.present(f.ts, prev || n.lastMatte, null, 0);
    }
  }
  setInterval(() => { if (nat?.queue.length) releaseFrames(nat); }, 15);

  function drawNative(n, frame) {
    if (nat !== n) { frame.close(); return; }
    if (frameSink && wantMatte && performance.now() - n.lastMatteAt < 1000) {
      n.queue.push({ ts: frame.timestamp, t: performance.now() });
      frameSink.push(frame, { rotate: n.meta.rotate || 0, mirror: !!n.meta.mirror }); // to the GPU at once
      releaseFrames(n);
      return;
    }
    const w = frame.displayWidth; const h = frame.displayHeight;
    const r = (((n.meta.rotate || 0) % 360) + 360) % 360;
    const W = r % 180 ? h : w; const H = r % 180 ? w : h;
    if (n.canvas.width !== W || n.canvas.height !== H) { n.canvas.width = W; n.canvas.height = H; }
    n.ctx.setTransform(1, 0, 0, 1, W / 2, H / 2);
    if (n.meta.mirror) n.ctx.scale(-1, 1); // mirror the upright picture, then turn the frame
    n.ctx.rotate((r * Math.PI) / 180);
    n.ctx.drawImage(frame, -w / 2, -h / 2, w, h);
    frame.close();
  }
  function configureNative(n) {
    try { if (n.dec && n.dec.state !== 'closed') n.dec.close(); } catch { /* ignore */ }
    n.codec = avcCodec(n.config);
    n.dec = new VideoDecoder({
      output: (frame) => drawNative(n, frame),
      error: (e) => { console.warn('LiberaCast Cam:', e.message); n.dec = null; n.needKey = true; },
    });
    n.dec.configure({ codec: n.codec, optimizeForLatency: true });
    n.needKey = true;
  }
  const askKey = (n) => {
    if (performance.now() - n.lastAsk < 800) return;
    n.lastAsk = performance.now();
    send({ type: 'command', phone: n.from, cmd: { keyframe: true } });
  };
  function onNative(buf) {
    const n = nat;
    const b = new Uint8Array(buf);
    if (b[0] === 2) { n.config = b.slice(1); configureNative(n); return; }
    if (b[0] !== 3 || b.length < 11 || !n.config) return;
    const key = (b[9] & 1) === 1;
    if (!n.dec || n.dec.state === 'closed') configureNative(n);
    if (n.needKey && !key) { askKey(n); return; }
    // The decoder is falling behind (slow PC): skip to the next keyframe instead of drifting late.
    if (!key && n.dec.decodeQueueSize > 4) { n.needKey = true; askKey(n); return; }
    let data = b.subarray(10);
    if (key) { // the codec setup travels once: put it in front of every keyframe so any of them can start decoding
      const k = new Uint8Array(n.config.length + data.length);
      k.set(n.config); k.set(data, n.config.length);
      data = k;
      n.needKey = false;
    }
    const timestamp = Number(new DataView(buf, 1, 8).getBigUint64(0));
    try { n.dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data })); } catch { n.needKey = true; askKey(n); }
  }

  // ---------------------------------------------------------------- hub connection
  function open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/cam?role=viewer${token ? `&token=${encodeURIComponent(token)}` : ''}`);
    ws.binaryType = 'arraybuffer';
    setState('connecting');
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') {
        if (nat) { if (new Uint8Array(ev.data, 0, 1)[0] === 4) onMatte(ev.data); else onNative(ev.data); }
        else if (mse) { mse.queue.push(ev.data); if (mse.queue.length > 120) mse.queue.splice(0, mse.queue.length - 60); pump(); }
        return;
      }
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'hello') {
        if (reloadOnUpdate && build && m.build && m.build !== build) { location.reload(); return; }
        build = m.build || build;
        retry = 0; onPhones(m.phones || []); send({ type: 'watch', phone: want, label });
      }
      else if (m.type === 'phones') onPhones(m.list || []);
      else if (m.type === 'attached') { if (!m.phone) { resetMedia(); setState('waiting'); } else setState('connecting', { phone: m.phone }); }
      else if (m.type === 'phone-left') { resetMedia(); setState('waiting'); }
      else if (m.type === 'signal') onSignal(m.from, m.data).catch((e) => console.warn('LiberaCast Cam:', e));
      else if (m.type === 'media-start') { if (m.native) startNative(m.native, m.from); else startMse(m.mime, m.from); }
      else if (m.type === 'media-meta' && nat && m.native) Object.assign(nat.meta, m.native);
      else if (m.type === 'error') setState('error', { message: m.message });
    };
    ws.onclose = () => {
      resetMedia();
      if (closed) return;
      setState('offline');
      setTimeout(open, Math.min(10000, 1000 * 2 ** retry++));
    };
  }
  open();

  return {
    watch(id) { want = id || 'any'; send({ type: 'watch', phone: want, label }); },
    command(phoneId, cmd) { send({ type: 'command', phone: phoneId, cmd }); },
    // Diagnostics shown in LiberaCast's log (an OBS browser source has no visible console).
    report(data) { send({ type: 'diag', data }); },
    close() { closed = true; clearInterval(timer); ws?.close(); resetMedia(); },
    get state() { return state; },
  };
}
