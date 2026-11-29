// LiberaCast Cam — viewer side. Plays a phone camera into a <video> element, whichever way the phone is connected:
//  - Wi-Fi: WebRTC peer connection set up through the LiberaCast hub (the phone sends the offer);
//  - USB:   WebM chunks relayed by the hub, played with Media Source Extensions, kept close to the live edge.
// Used by the OBS browser source (view.html), the dashboard page and the browser Studio.
//
//   const cam = connectCam({ video, token, phone: 'any', label: 'OBS', onState, onPhones });
//   cam.command(phoneId, { camera: 'back' });  cam.watch(phoneId);  cam.close();

export function connectCam({ video, token = '', phone = 'any', label = 'Viewer', onState = () => {}, onPhones = () => {} }) {
  let ws = null;
  let closed = false;
  let retry = 0;
  let want = phone;
  let pc = null;
  let pcFrom = null;
  let pendingIce = [];
  let mse = null; // { ms, sb, queue, url }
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

  // ---------------------------------------------------------------- hub connection
  function open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/cam?role=viewer${token ? `&token=${encodeURIComponent(token)}` : ''}`);
    ws.binaryType = 'arraybuffer';
    setState('connecting');
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') {
        if (mse) { mse.queue.push(ev.data); if (mse.queue.length > 120) mse.queue.splice(0, mse.queue.length - 60); pump(); }
        return;
      }
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'hello') { retry = 0; onPhones(m.phones || []); send({ type: 'watch', phone: want, label }); }
      else if (m.type === 'phones') onPhones(m.list || []);
      else if (m.type === 'attached') { if (!m.phone) { resetMedia(); setState('waiting'); } else setState('connecting', { phone: m.phone }); }
      else if (m.type === 'phone-left') { resetMedia(); setState('waiting'); }
      else if (m.type === 'signal') onSignal(m.from, m.data).catch((e) => console.warn('LiberaCast Cam:', e));
      else if (m.type === 'media-start') startMse(m.mime, m.from);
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
    close() { closed = true; clearInterval(timer); ws?.close(); resetMedia(); },
    get state() { return state; },
  };
}
