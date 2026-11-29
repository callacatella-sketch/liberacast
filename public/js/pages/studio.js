// Browser Studio: camera + screen + mic composited on a canvas, streamed to the server.
import { api, esc, fmt, icon, pf, store, toast, toastErr } from '../core.js';
import { connectCam } from '/cam/client.js';

const PHONE = '__phone__'; // LiberaCast Cam: a phone used as webcam (Wi-Fi or USB)

export const title = 'Studio';

const LAYOUTS = {
  cam: ['Camera', '<b style="inset:2px"></b>'],
  screen: ['Schermo', '<b style="inset:2px;background:var(--faint)"></b>'],
  pip: ['Schermo + cam', '<b style="inset:2px;background:var(--faint)"></b><b style="right:3px;bottom:3px;width:14px;height:9px"></b>'],
  side: ['Affiancati', '<b style="left:2px;top:2px;bottom:2px;width:27px;background:var(--faint)"></b><b style="right:2px;top:2px;bottom:2px;width:12px"></b>'],
};

export async function render(el, ctx) {
  const dests = await api('/api/destinations');
  const s = {
    layout: 'cam', cam: null, screen: null, mic: null, camId: '', micId: '',
    title: '', banner: '', showBanner: false, res: 720, kbps: 4500, streamId: store.streams[0]?.id,
    ws: null, rec: null, live: false, startedAt: null, sentBytes: 0,
  };
  const camVideo = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
  const scrVideo = Object.assign(document.createElement('video'), { muted: true, playsInline: true });

  el.innerHTML = `
    <div class="page-head"><div><h1>Studio nel browser</h1><p>Vai in diretta su tutte le destinazioni senza installare nulla: camera, schermo, microfono e grafiche.</p></div></div>
    <div class="split">
      <div class="stack">
        <div class="card tight">
          <div class="player"><canvas id="cv" width="1280" height="720"></canvas><div class="overlay-badge" id="st-badge"></div></div>
          <div class="row wrap" style="padding:12px 4px 2px">
            <button class="btn live lg" id="golive">${icon('radio', 18)} Vai in diretta</button>
            <span id="st-info" class="muted small"></span>
          </div>
        </div>
        <div class="callout">${icon('info')}<div>Lo Studio invia il video al tuo server, che lo codifica e lo ritrasmette alle destinazioni dell'ingest scelto. Per la massima qualità con giochi o scene complesse usa OBS.</div></div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><h2>Sorgenti</h2></div><div class="stack">
          <div class="input-group"><select id="cam-sel"><option value="">Camera disattivata</option></select></div>
          <div class="input-group"><select id="mic-sel"><option value="">Microfono disattivato</option></select></div>
          <button class="btn" id="share">${icon('monitor', 16)} Condividi schermo</button>
          <div class="studio-layouts">${Object.entries(LAYOUTS).map(([k, [l, b]]) => `<button data-layout="${k}" class="${k === s.layout ? 'active' : ''}"><i>${b}</i>${l}</button>`).join('')}</div>
        </div></div>
        <div class="card"><div class="card-head"><h2>Grafiche</h2></div><div class="stack">
          <label class="field">Titolo in alto<input type="text" id="g-title" placeholder="Es. Dev stream · Giorno 12"></label>
          <label class="field">Banner in basso<input type="text" id="g-banner" placeholder="Es. Segui il canale e vota i potenziamenti in chat!"></label>
          <label class="check"><input type="checkbox" id="g-show"> Mostra banner</label>
        </div></div>
        <div class="card"><div class="card-head"><h2>Uscita</h2></div><div class="stack">
          <label class="field">Ingest<select id="o-stream">${store.streams.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>
          <div class="grid g2">
            <label class="field">Risoluzione<select id="o-res"><option value="720">1280×720</option><option value="1080">1920×1080</option></select></label>
            <label class="field">Bitrate<select id="o-kbps"><option value="2500">2,5 Mbps</option><option value="4500" selected>4,5 Mbps</option><option value="6000">6 Mbps</option></select></label>
          </div>
          <div id="o-dests" class="chips"></div>
        </div></div>
      </div>
    </div>`;

  const cv = el.querySelector('#cv');
  const g = cv.getContext('2d');

  // ---------------------------------------------------------------- devices
  async function listDevices() {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, current, off) => {
      sel.innerHTML = `<option value="">${off}</option>${devs.filter((d) => d.kind === kind).map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === current ? 'selected' : ''}>${esc(d.label || `${kind} ${i + 1}`)}</option>`).join('')}`;
    };
    fill(el.querySelector('#cam-sel'), 'videoinput', s.camId, 'Camera disattivata');
    el.querySelector('#cam-sel').insertAdjacentHTML('beforeend', `<option value="${PHONE}" ${s.camId === PHONE ? 'selected' : ''}>📱 Telefono (LiberaCast Cam)</option>`);
    fill(el.querySelector('#mic-sel'), 'audioinput', s.micId, 'Microfono disattivato');
  }
  async function setCam(id) {
    s.cam?.getTracks().forEach((t) => t.stop());
    s.phoneCam?.close(); s.phoneCam = null;
    camVideo.srcObject = null; camVideo.removeAttribute('src');
    s.cam = null; s.camId = id;
    if (id === PHONE) {
      // The phone camera plays into camVideo (WebRTC on Wi-Fi, a live WebM stream on USB) and is drawn like any camera.
      s.cam = { getTracks: () => [] };
      s.phoneCam = connectCam({ video: camVideo, phone: 'any', label: 'Studio',
        onState: (st) => { if (st === 'waiting') toast('Collega il telefono dalla pagina «Fotocamera telefono»', 'warn', 6000); } });
      return;
    }
    if (id !== '') {
      s.cam = await navigator.mediaDevices.getUserMedia({ video: id ? { deviceId: { exact: id }, width: 1920, height: 1080 } : { width: 1920, height: 1080 } });
      camVideo.srcObject = s.cam;
      await camVideo.play().catch(() => {});
      s.camId = s.cam.getVideoTracks()[0].getSettings().deviceId || id;
    }
  }
  async function setMic(id) {
    s.mic?.getTracks().forEach((t) => t.stop());
    s.mic = null; s.micId = id;
    if (id !== '') {
      s.mic = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id }, echoCancellation: true, noiseSuppression: true } : true });
      s.micId = s.mic.getAudioTracks()[0].getSettings().deviceId || id;
    }
    rewireAudio();
  }
  const denied = [];
  await setCam(null).catch(() => denied.push('camera'));
  await setMic(null).catch(() => denied.push('microfono'));
  await listDevices().catch(() => {});
  if (denied.length) toast(`Accesso negato o assente: ${denied.join(' e ')}. Puoi comunque usare la condivisione schermo.`, 'warn', 7000);
  el.querySelector('#cam-sel').onchange = (e) => setCam(e.target.value).catch(toastErr);
  el.querySelector('#mic-sel').onchange = (e) => setMic(e.target.value).catch(toastErr);
  el.querySelector('#share').onclick = async () => {
    if (s.screen) { s.screen.getTracks().forEach((t) => t.stop()); return; }
    try {
      s.screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
      scrVideo.srcObject = s.screen;
      await scrVideo.play().catch(() => {});
      s.screen.getVideoTracks()[0].onended = () => { s.screen = null; updateShare(); rewireAudio(); if (s.layout !== 'cam') setLayout('cam'); };
      if (s.layout === 'cam') setLayout(s.cam ? 'pip' : 'screen');
      updateShare();
      rewireAudio();
    } catch { /* user cancelled */ }
  };
  const updateShare = () => { el.querySelector('#share').innerHTML = `${icon('monitor', 16)} ${s.screen ? 'Interrompi condivisione' : 'Condividi schermo'}`; };

  // ---------------------------------------------------------------- audio mix
  const actx = new AudioContext();
  const mixOut = actx.createMediaStreamDestination();
  // Keep the audio graph always active: with no input connected, Chrome's MediaRecorder
  // receives no audio samples and stalls without ever emitting data.
  const silence = actx.createConstantSource();
  silence.offset.value = 0;
  silence.connect(mixOut);
  silence.start();
  let sources = [];
  function rewireAudio() {
    sources.forEach((n) => n.disconnect());
    sources = [];
    for (const st of [s.mic, s.screen]) {
      if (st && st.getAudioTracks().length) {
        const n = actx.createMediaStreamSource(new MediaStream(st.getAudioTracks()));
        n.connect(mixOut);
        sources.push(n);
      }
    }
  }

  // ---------------------------------------------------------------- compositor
  function drawCover(v, x, y, w, h) {
    const vw = v.videoWidth; const vh = v.videoHeight;
    if (!vw) return;
    const sc = Math.max(w / vw, h / vh);
    const sw = w / sc; const sh = h / sc;
    g.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
  }
  function drawContain(v, x, y, w, h) {
    const vw = v.videoWidth; const vh = v.videoHeight;
    if (!vw) return;
    const sc = Math.min(w / vw, h / vh);
    const dw = vw * sc; const dh = vh * sc;
    g.drawImage(v, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }
  function roundRect(x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  function placeholder(x, y, w, h, text) {
    const grad = g.createLinearGradient(x, y, x + w, y + h);
    grad.addColorStop(0, '#1b1630'); grad.addColorStop(1, '#0f1118');
    g.fillStyle = grad; g.fillRect(x, y, w, h);
    g.fillStyle = '#8d95a8'; g.font = `${Math.round(h / 18)}px system-ui`; g.textAlign = 'center';
    g.fillText(text, x + w / 2, y + h / 2);
    g.textAlign = 'left';
  }
  function draw() {
    const W = cv.width; const H = cv.height; const u = H / 720;
    g.fillStyle = '#0b0d12'; g.fillRect(0, 0, W, H);
    const hasCam = s.cam && camVideo.videoWidth; const hasScr = s.screen && scrVideo.videoWidth;
    if (s.layout === 'cam') hasCam ? drawCover(camVideo, 0, 0, W, H) : placeholder(0, 0, W, H, 'Camera non attiva');
    if (s.layout === 'screen' || s.layout === 'pip') hasScr ? drawContain(scrVideo, 0, 0, W, H) : placeholder(0, 0, W, H, 'Condividi lo schermo');
    if (s.layout === 'pip' && hasCam) {
      const w = W * 0.26; const h = w * 9 / 16; const x = W - w - 24 * u; const y = H - h - (s.showBanner ? 110 : 24) * u;
      g.save(); roundRect(x, y, w, h, 14 * u); g.clip(); drawCover(camVideo, x, y, w, h); g.restore();
      g.strokeStyle = '#8b6cff'; g.lineWidth = 3 * u; roundRect(x, y, w, h, 14 * u); g.stroke();
    }
    if (s.layout === 'side') {
      const lw = W * 0.66;
      hasScr ? drawContain(scrVideo, 0, 0, lw, H) : placeholder(0, 0, lw, H, 'Schermo');
      hasCam ? drawCover(camVideo, lw, 0, W - lw, H) : placeholder(lw, 0, W - lw, H, 'Camera');
    }
    if (s.title) {
      g.font = `600 ${22 * u}px system-ui`;
      const tw = g.measureText(s.title).width;
      g.fillStyle = 'rgba(11,13,18,.72)'; roundRect(20 * u, 20 * u, tw + 28 * u, 40 * u, 10 * u); g.fill();
      g.fillStyle = '#fff'; g.fillText(s.title, 34 * u, 47 * u);
    }
    if (s.showBanner && s.banner) {
      const h = 64 * u; const y = H - h - 24 * u;
      g.font = `600 ${26 * u}px system-ui`;
      const tw = Math.min(W - 80 * u, g.measureText(s.banner).width + 48 * u);
      g.fillStyle = '#8b6cff'; roundRect(24 * u, y, 10 * u, h, 4 * u); g.fill();
      g.fillStyle = 'rgba(255,255,255,.96)'; roundRect(40 * u, y, tw, h, 10 * u); g.fill();
      g.fillStyle = '#12141b'; g.fillText(s.banner, 64 * u, y + h / 2 + 9 * u, tw - 48 * u);
    }
    if (s.live) {
      g.fillStyle = '#ff3b5c'; roundRect(W - 96 * u, 20 * u, 76 * u, 30 * u, 8 * u); g.fill();
      g.fillStyle = '#fff'; g.font = `700 ${16 * u}px system-ui`; g.fillText('● LIVE', W - 86 * u, 41 * u);
    }
  }
  // A worker-driven clock keeps drawing even when the tab is in background (rAF/timers get throttled).
  const worker = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),33)'], { type: 'text/javascript' })));
  worker.onmessage = draw;

  // ---------------------------------------------------------------- controls
  function setLayout(k) {
    s.layout = k;
    el.querySelectorAll('[data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === k));
  }
  el.querySelectorAll('[data-layout]').forEach((b) => { b.onclick = () => setLayout(b.dataset.layout); });
  el.querySelector('#g-title').oninput = (e) => { s.title = e.target.value; };
  el.querySelector('#g-banner').oninput = (e) => { s.banner = e.target.value; };
  el.querySelector('#g-show').onchange = (e) => { s.showBanner = e.target.checked; };
  el.querySelector('#o-res').onchange = (e) => {
    s.res = Number(e.target.value);
    cv.width = s.res === 1080 ? 1920 : 1280; cv.height = s.res === 1080 ? 1080 : 720;
  };
  el.querySelector('#o-kbps').onchange = (e) => { s.kbps = Number(e.target.value); };
  const renderDests = () => {
    const list = dests.filter((d) => d.streamId === s.streamId && d.enabled);
    el.querySelector('#o-dests').innerHTML = list.length
      ? list.map((d) => `<span class="badge">${pf(d.platform, 'sm')} ${esc(d.name)}</span>`).join('')
      : '<span class="small muted">Nessuna destinazione attiva: <a href="#/live">aggiungine una</a>.</span>';
  };
  el.querySelector('#o-stream').onchange = (e) => { s.streamId = e.target.value; renderDests(); };
  renderDests();

  // ---------------------------------------------------------------- go live
  const btn = el.querySelector('#golive');
  const info = el.querySelector('#st-info');
  function setUi() {
    btn.className = `btn lg ${s.live ? '' : 'live'}`;
    btn.innerHTML = s.live ? `${icon('stop', 18)} Termina diretta` : `${icon('radio', 18)} Vai in diretta`;
    el.querySelector('#o-stream').disabled = s.live;
    el.querySelector('#o-res').disabled = s.live;
    el.querySelector('#o-kbps').disabled = s.live;
  }
  function stopLive() {
    if (s.rec && s.rec.state !== 'inactive') s.rec.stop();
    s.rec = null;
    try { if (s.ws?.readyState === 1) s.ws.send('stop'); s.ws?.close(); } catch { /* ignore */ }
    s.ws = null;
    s.live = false;
    info.textContent = '';
    setUi();
  }
  btn.onclick = () => {
    if (s.live) return stopLive();
    if (actx.state === 'suspended') actx.resume();
    const mime = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime) return toastErr(new Error('Il browser non supporta MediaRecorder WebM: usa Chrome, Edge o Firefox'));
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/studio?streamId=${s.streamId}&kbps=${s.kbps}`);
    ws.binaryType = 'arraybuffer';
    s.ws = ws;
    info.textContent = 'Connessione al server…';
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'ready') {
        const out = new MediaStream([...cv.captureStream(30).getVideoTracks(), ...mixOut.stream.getAudioTracks()]);
        const rec = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: s.kbps * 1500, audioBitsPerSecond: 160000 });
        rec.ondataavailable = async (e) => {
          if (e.data.size && ws.readyState === 1) { s.sentBytes += e.data.size; ws.send(await e.data.arrayBuffer()); }
        };
        rec.start(500);
        s.rec = rec;
        s.live = true;
        s.startedAt = Date.now();
        setUi();
        toast('Sei in diretta dallo Studio!', 'ok');
      } else if (m.type === 'progress') {
        info.textContent = `${fmt.dur((Date.now() - s.startedAt) / 1000)} · codifica ${m.fps ? Math.round(m.fps) : '…'} fps · ${m.speed ? m.speed.toFixed(2) : '…'}x`;
      } else if (m.type === 'error') {
        toastErr(new Error(m.message || 'Errore dello Studio'));
      }
    };
    ws.onclose = () => { if (s.live) toast('Diretta dallo Studio terminata', 'info'); stopLive(); };
    ws.onerror = () => toastErr(new Error('Connessione WebSocket fallita'));
  };
  setUi();

  ctx.onCleanup(() => {
    stopLive();
    worker.terminate();
    for (const st of [s.cam, s.mic, s.screen]) st?.getTracks().forEach((t) => t.stop());
    s.phoneCam?.close();
    actx.close();
  });
}
