// LiberaCast Cam: use a phone as a webcam (Wi-Fi with WebRTC, or USB through adb), free, without installing an app.
import { api, copyText, esc, icon, toast, toastErr } from '../core.js';
import { qrSvg } from '../qr.js';
import { connectCam } from '/cam/client.js';

export const title = 'Fotocamera telefono';

const PHONE_LABEL = (p) => `${p.name}${p.transport === 'native' ? '' : p.transport === 'ws' ? (p.status?.released ? ' · USB, in pausa (modalità nativa attiva)' : ' · USB') : ' · Wi-Fi'}`;

export async function render(el, ctx) {
  let st = await api('/api/cam');
  let selected = 'any';
  let phones = st.phones || [];
  const obs = { phone: 'any', fit: 'auto', mirror: false, audio: false, wait: true, bg: '', ai: 'fast' };
  let cam = null;
  let wifiIdx = 0;

  el.innerHTML = `
    <div class="page-head"><div><h1>Fotocamera del telefono</h1>
      <p>Usa il telefono come webcam per OBS e per lo Studio, via Wi-Fi o con il cavo USB. Gratis, senza app da installare: basta il browser del telefono.</p></div>
      <div class="actions"><label class="row small" style="gap:8px">Attiva <label class="switch"><input type="checkbox" id="enabled" ${st.enabled ? 'checked' : ''}><span></span></label></label></div>
    </div>
    <div id="body"></div>`;

  function obsUrl() {
    const q = new URLSearchParams({ token: st.viewerToken });
    if (obs.phone !== 'any') q.set('phone', obs.phone);
    if (obs.fit === 'cover') q.set('fit', 'cover');
    if (obs.fit === 'auto' || obs.fit === 'bust') q.set('frame', obs.fit); else if (obs.bg) q.set('frame', 'off');
    if (obs.bg && obs.ai === 'best') q.set('ai', 'best');
    if (obs.mirror) q.set('mirror', '1');
    if (obs.audio) q.set('audio', '1');
    if (!obs.wait) q.set('wait', '0');
    if (obs.bg) q.set('bg', obs.bg);
    return `${location.origin}/cam/view.html?${q}`;
  }

  function adbCard() {
    const a = st.adb || {};
    let inner;
    if (!a.found) {
      inner = `<div class="callout warn">${icon('info')}<div>Per il cavo serve <b>adb</b>, lo strumento gratuito di Google per Android. Su Windows installalo con:<pre class="code" style="margin:8px 0">winget install Google.PlatformTools</pre>
        su macOS <code>brew install android-platform-tools</code>, su Linux <code>sudo apt install adb</code>. LiberaCast lo trova da solo.</div></div>`;
    } else if (!a.devices?.length) {
      inner = `<p class="small muted" style="margin:0">Nessun telefono collegato via USB. Collega il cavo e, la prima volta, accetta <b>«Consentire il debug USB?»</b> sul telefono.</p>`;
    } else {
      inner = a.devices.map((d) => { const nat = (st.native || []).find((x) => x.serial === d.serial); return `<div class="list-item row wrap" style="justify-content:space-between;gap:10px">
        <div><b>${esc(d.model || d.serial)}</b><div class="small muted">${d.state === 'device' ? (d.reversed ? '✅ tunnel USB attivo' : `⚠️ ${esc(d.error || 'tunnel non attivo')}`) : d.state === 'unauthorized' ? '⚠️ Sul telefono tocca «Consenti» alla richiesta di debug USB' : esc(d.state)}</div></div>
        <div class="row wrap" style="gap:8px">
        ${d.state === 'device' && d.reversed && !nat ? `<button class="btn sm" data-open="${esc(d.serial)}">${icon('external', 14)} Apri nel browser del telefono</button>` : ''}
        ${d.state === 'device' ? (nat && nat.state !== 'error' && nat.state !== 'stopped'
    ? `<button class="btn sm" data-native-stop="${esc(d.serial)}">⏹ Ferma la modalità nativa</button>`
    : `<button class="btn sm primary" data-native="${esc(d.serial)}" title="Senza browser: LiberaCast usa direttamente la fotocamera e il codificatore video del telefono">⚡ Modalità nativa (fino a 60 fps)</button>`) : ''}
        </div>
        ${nat ? `<div class="small ${nat.state === 'error' ? '' : 'muted'}" style="flex-basis:100%">${nat.state === 'error' ? `⚠️ ${esc(nat.error || 'errore')}` : nat.started ? `⚡ Nativa: ${nat.started.w}×${nat.started.h} a ${nat.started.fps} fps${nat.started.highSpeed ? ' (sensore ad alta velocità: serve buona luce)' : ''}${nat.fpsOut != null ? ` · ${Math.round(nat.fpsOut)} fps reali` : ''}` : '⏳ Avvio sul telefono…'}</div>` : ''}
      </div>`; }).join('');
    }
    return `<div class="card"><div class="card-head"><h2>${icon('link', 18)} Collega con il cavo USB</h2><span class="badge">Consigliato con Wi-Fi lento</span></div><div class="stack">
      <ol class="small" style="margin:0;padding-left:18px;line-height:1.7">
        <li>Sul telefono attiva le <b>Opzioni sviluppatore</b> (Impostazioni → Info sul telefono → Informazioni software → tocca 7 volte «Numero build») e poi <b>Debug USB</b>.</li>
        <li>Collega il telefono al PC con il cavo.</li>
        <li>Premi <b>Apri sul telefono</b> qui sotto (oppure apri sul telefono <code>${esc(st.usbUrl)}</code>).</li>
      </ol>
      ${inner}
      <p class="small faint" style="margin:0">Il video passa nel cavo, senza Wi-Fi e senza avvisi di certificato. Con iPhone usa il Wi-Fi.<br><b>Modalità nativa</b> (Android): niente browser, LiberaCast usa direttamente la fotocamera e il codificatore del telefono — fino a 60 fps dove il telefono lo permette, meno ritardo, telefono meno caldo. Chiudi prima la pagina LiberaCast Cam nel browser del telefono. Tieni il telefono di lato per l'immagine orizzontale.</p>
    </div></div>`;
  }

  function wifiCard() {
    const urls = st.wifiUrls || [];
    const url = urls[wifiIdx] || urls[0];
    return `<div class="card"><div class="card-head"><h2>${icon('globe', 18)} Collega via Wi-Fi</h2></div><div class="stack">
      ${st.error ? `<div class="callout err">${icon('alert')}<div>${esc(st.error)}</div></div>` : ''}
      ${url ? `<div class="row" style="gap:16px;align-items:flex-start;flex-wrap:wrap">
        <div style="background:#fff;padding:10px;border-radius:12px;line-height:0">${qrSvg(url, { ecc: 'M', border: 2, size: 180 })}</div>
        <ol class="small" style="margin:0;padding-left:18px;line-height:1.7;flex:1;min-width:220px">
          <li>Telefono e PC sulla <b>stessa rete Wi-Fi</b>.</li>
          <li>Inquadra il codice QR con la fotocamera del telefono.</li>
          <li>La prima volta il browser dice che la connessione non è privata: tocca <b>Avanzate → Procedi</b>. Il certificato è creato dal tuo LiberaCast.</li>
          <li>Consenti l'uso della fotocamera.</li>
        </ol></div>
        ${urls.length > 1 ? `<label class="field">Rete del PC<select id="wifi-ip">${urls.map((u, i) => `<option value="${i}" ${i === wifiIdx ? 'selected' : ''}>${esc(new URL(u).hostname)}</option>`).join('')}</select></label>` : ''}
        <div class="input-group"><input type="text" readonly value="${esc(url)}"><button class="btn" data-copy="${esc(url)}">${icon('copy', 15)}</button></div>
        <p class="small muted" style="margin:0">Codice di collegamento: <b class="mono">${esc(st.code)}</b> · <a href="#" id="new-code">nuovo codice</a> (scollega i telefoni)</p>`
      : `<p class="small muted">Nessuna rete trovata: collega il PC al Wi-Fi o al router, oppure usa il cavo USB.</p>`}
    </div></div>`;
  }

  // The phone shown and controlled: the one picked, else a native-mode one (started on purpose), else one with its camera
  // running (a browser page that handed its camera to native mode has nothing to control).
  function currentPhone() {
    return phones.find((x) => x.id === selected) || phones.find((x) => x.transport === 'native')
      || phones.find((x) => !x.status?.released) || phones[0];
  }

  function phoneCard() {
    const p = currentPhone();
    const s = p?.status || {};
    const controls = p ? `<div class="row wrap" style="gap:8px">
        <button class="btn sm" data-cmd='{"camera":"toggle"}'>${icon('refresh', 14)} ${s.camera === 'front' ? 'Passa alla posteriore' : 'Passa alla frontale'}</button>
        ${s.lenses > 1 ? `<select class="sm" data-cmdsel="lensIndex" title="Obiettivo">${Array.from({ length: s.lenses }, (_, i) => `<option value="${i}" ${s.lens === i ? 'selected' : ''}>${i === 0 ? 'Obiettivo principale' : `Obiettivo alternativo ${i}`}</option>`).join('')}</select>` : ''}
        <select class="sm" data-cmdsel="res">${[['720', '720p'], ['1080', '1080p'], ['2160', '4K']].map(([v, l]) => `<option value="${v}" ${String(s.res) === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${(s.fpsMax || 30) >= 50 ? `<select class="sm" data-cmdsel="fps">${['30', '60'].map((v) => `<option value="${v}" ${String(s.fps >= 50 ? 60 : 30) === v ? 'selected' : ''}>${v} fps</option>`).join('')}</select>` : '<span class="small muted">30 fps (massimo del telefono)</span>'}
        <button class="btn sm ${s.mic ? 'primary' : ''}" data-cmd='{"mic":${!s.mic}}'>${icon('mic', 14)} Microfono ${s.mic ? 'acceso' : 'spento'}</button>
        ${s.torchAvailable ? `<button class="btn sm ${s.torch ? 'primary' : ''}" data-cmd='{"torch":${!s.torch}}'>${s.lightKind === 'screen' ? '☀️ Luce dallo schermo' : '🔦 Torcia'}</button>` : ''}
        <button class="btn sm" data-cmd='{"rotate":"next"}' title="Gira l'immagine di 90°: con il telefono di lato ottieni 1920×1080">↻ Ruota immagine${s.rotate ? ` (${s.rotate}°)` : ''}</button>
        <button class="btn sm" data-cmd='{"dim":true}'>🌙 Schermo del telefono scuro</button>
      </div>
      ${s.zoomMax && s.zoomMax > (s.zoomMin ?? 1) ? `<label class="field">Zoom<input type="range" id="zoom" min="${s.zoomMin}" max="${s.zoomMax}" step="0.1" value="${s.zoom || s.zoomMin}"></label>` : ''}
      ${s.torchAvailable ? `<label class="field">Intensità luce <span class="hint">${s.lightKind === 'screen' ? 'Lo schermo del telefono fa da pannello luminoso.' : 'Dal browser il LED si può solo accendere o spegnere: l’intensità viene applicata come esposizione (50% = metà luce).'}</span><input type="range" id="light" min="10" max="100" step="5" value="${s.light || 100}"></label>` : ''}` : '';
    return `<div class="card"><div class="card-head"><h2>${icon('phone', 18)} Telefoni collegati</h2>
        ${phones.length > 1 ? `<select id="sel-phone">${phones.map((x) => `<option value="${esc(x.id)}" ${x.id === p?.id ? 'selected' : ''}>${esc(PHONE_LABEL(x))}</option>`).join('')}</select>` : ''}</div>
      <div class="stack">
        <div class="player" style="aspect-ratio:16/9;background:#000;border-radius:10px;overflow:hidden;position:relative">
          <video id="preview" autoplay playsinline muted style="width:100%;height:100%;object-fit:contain"></video>
          <div class="overlay-badge" id="pv-badge" style="position:absolute;left:8px;top:8px"></div>
        </div>
        ${p ? `<div class="small muted">${esc(PHONE_LABEL(p))} · ${s.camera === 'front' ? 'fotocamera frontale' : 'fotocamera posteriore'}${s.orientation ? ` · ${s.orientation === 'landscape' ? 'orizzontale' : 'verticale'}` : ''}${s.width ? ` · ${s.width}×${s.height}` : ''}${s.fpsReal ? ` · ${s.fpsReal} fps reali${s.fps && s.fpsReal < s.fps * 0.7 ? ' ⚠️ (poca luce o telefono caldo)' : ''}` : s.fps ? ` · ${s.fps} fps` : ''}${s.codec === 'h264' ? ' · H.264' : s.codec === 'webm' ? ' · WebM' : ''}${s.battery != null ? ` · batteria ${s.battery}%${s.charging ? ' ⚡' : ''}` : ''}${s.hidden ? ' · ⚠️ pagina in secondo piano sul telefono' : ''}${!s.running ? (s.released ? ' · ⚡ fotocamera ceduta alla modalità nativa' : ' · ⚠️ fotocamera non avviata sul telefono') : ''}</div>${controls}`
        : `<div class="empty" style="padding:18px">${icon('phone', 30)}<h3>Nessun telefono collegato</h3><p class="small">Collega il telefono via Wi-Fi o USB: l'anteprima apparirà qui.</p></div>`}
      </div></div>`;
  }

  function obsCard() {
    return `<div class="card"><div class="card-head"><h2>${icon('monitor', 18)} Usala in OBS</h2></div><div class="stack">
      <div class="grid g2">
        <label class="field">Telefono<select id="o-phone"><option value="any">Il primo collegato</option>${phones.map((x) => `<option value="${esc(x.id)}" ${obs.phone === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
        <label class="field">Inquadratura<select id="o-fit"><option value="auto" ${obs.fit === 'auto' ? 'selected' : ''}>Segui la persona (zoom automatico)</option><option value="bust" ${obs.fit === 'bust' ? 'selected' : ''}>Mezzo busto (zoom automatico)</option><option value="contain" ${obs.fit === 'contain' ? 'selected' : ''}>Intera (con bordi se serve)</option><option value="cover" ${obs.fit === 'cover' ? 'selected' : ''}>Riempi (taglia i bordi)</option></select></label>
      </div>
      <label class="field">Sfondo <span class="hint">«Rimosso» lascia solo te, su sfondo trasparente: un green screen senza green screen. Funziona con qualsiasi scheda video, anche senza RTX.</span><select id="o-bg"><option value="" ${!obs.bg ? 'selected' : ''}>Originale</option><option value="remove" ${obs.bg === 'remove' ? 'selected' : ''}>Rimosso (green screen virtuale)</option><option value="blur" ${obs.bg === 'blur' ? 'selected' : ''}>Sfocato</option></select></label>
      <label class="field">Qualità del ritaglio <span class="hint">«Massima» usa Robust Video Matting sulla scheda video (WebGPU): bordi e capelli puliti, niente tremolio. Parte con la «Veloce» e passa alla «Massima» solo se la scheda video regge; dentro OBS oggi WebGPU non c'è, quindi resta la «Veloce».</span><select id="o-ai"><option value="fast" ${obs.ai !== 'best' ? 'selected' : ''}>Veloce (MediaPipe)</option><option value="best" ${obs.ai === 'best' ? 'selected' : ''}>Massima (Robust Video Matting, WebGPU)</option></select></label>
      <div class="row wrap" style="gap:14px">
        <label class="check"><input type="checkbox" id="o-mirror" ${obs.mirror ? 'checked' : ''}> Specchia</label>
        <label class="check"><input type="checkbox" id="o-audio" ${obs.audio ? 'checked' : ''}> Usa il microfono del telefono</label>
        <label class="check"><input type="checkbox" id="o-wait" ${obs.wait ? 'checked' : ''}> Mostra «in attesa del telefono»</label>
      </div>
      <div class="input-group"><input type="text" readonly id="obs-url" value="${esc(obsUrl())}"><button class="btn primary" id="copy-obs">${icon('copy', 15)} Copia</button></div>
      <ol class="small" style="margin:0;padding-left:18px;line-height:1.7">
        <li>In OBS: <b>Sorgenti → + → Browser</b>, incolla il link.</li>
        <li>Larghezza e altezza: la misura del riquadro che vuoi in scena, per esempio <b>720 × 900</b> per un riquadro a figura intera, <b>1920 × 1080</b> a tutto schermo. Con «Segui la persona» l'immagine si adatta da sola al riquadro.</li>
        <li>Se usi il microfono del telefono, spunta <b>«Controlla l'audio tramite OBS»</b>.</li>
      </ol>
      <p class="small faint" style="margin:0">Il link contiene una chiave privata: non condividerlo. <a href="#" id="new-token">Genera un nuovo link</a> (va poi aggiornato in OBS).</p>
    </div></div>`;
  }

  function draw() {
    const body = el.querySelector('#body');
    if (!st.enabled) {
      body.innerHTML = `<div class="card"><div class="stack">
        <div class="callout">${icon('info')}<div>Attivando la funzione, LiberaCast apre sulla rete di casa la porta <b>${st.port}</b> con <b>solo</b> la pagina della fotocamera, protetta da un codice. La dashboard resta privata. Con il cavo USB non serve nemmeno quella.</div></div>
        <div class="row"><button class="btn primary lg" id="enable">${icon('phone', 18)} Attiva la fotocamera del telefono</button></div>
        <p class="small muted" style="margin:0">Funziona con Android (Wi-Fi o USB) e con iPhone (Wi-Fi). Qualità fino a 4K, fotocamera frontale o posteriore, microfono, torcia e zoom comandabili dal PC. Nessuna filigrana, nessun abbonamento.</p>
      </div></div>`;
      body.querySelector('#enable').onclick = () => setEnabled(true);
      return;
    }
    body.innerHTML = `<div class="split">
      <div class="stack">${wifiCard()}${adbCard()}</div>
      <div class="stack">${phoneCard()}${obsCard()}
        <div class="card"><div class="card-head"><h2>${icon('video', 18)} Nello Studio nel browser</h2></div>
          <p class="small muted" style="margin:0">Nello <a href="#/studio">Studio</a> scegli <b>📱 Telefono (LiberaCast Cam)</b> come camera: puoi andare in diretta senza OBS.</p></div>
        <details class="opts"><summary>${icon('sliders', 16)} Impostazioni avanzate</summary><div class="stack">
          <label class="field">Porta per il Wi-Fi<input type="number" id="port" min="1024" max="65535" value="${st.port}"></label>
          <button class="btn sm" id="save-port">Salva porta</button>
          ${st.cert ? `<p class="small faint" style="margin:0">Certificato del PC valido fino al ${new Date(st.cert.notAfter).toLocaleDateString()} · impronta SHA-256 ${esc(String(st.cert.fingerprint256 || '').slice(0, 23))}…</p>` : ''}
        </div></details>
      </div></div>`;
    attachPreview();
  }

  function attachPreview() {
    const video = el.querySelector('#preview');
    if (!video) { cam?.close(); cam = null; return; }
    if (cam) cam.close();
    cam = connectCam({
      video, phone: selected, label: 'Dashboard',
      onState: (s, info) => {
        // The phone card is redrawn when the phone status changes: always look the badge up again.
        const badge = el.querySelector('#pv-badge');
        if (!badge) return;
        badge.textContent = s === 'live' ? `● ${info?.transport === 'ws' ? 'USB' : 'Wi-Fi'}` : s === 'waiting' ? 'In attesa del telefono…' : s === 'error' ? `⚠️ ${info?.message || ''}` : 'Collegamento…'; },
      onPhones: (list) => {
        const before = JSON.stringify(phones.map((x) => [x.id, x.status]));
        phones = list;
        if (before !== JSON.stringify(phones.map((x) => [x.id, x.status]))) redrawPhones();
      },
    });
  }

  // Redraw only the phone card and the OBS card (keeps the preview playing).
  function redrawPhones() {
    const cards = [...el.querySelectorAll('.split > .stack:last-child > .card')];
    if (cards.length < 2) return draw();
    const video = el.querySelector('#preview');
    const tmp = document.createElement('div');
    tmp.innerHTML = phoneCard();
    const fresh = tmp.firstElementChild;
    const freshVideo = fresh.querySelector('#preview');
    if (video && freshVideo) freshVideo.replaceWith(video);
    cards[0].replaceWith(fresh);
    const tmp2 = document.createElement('div');
    tmp2.innerHTML = obsCard();
    cards[1].replaceWith(tmp2.firstElementChild);
    if (!video && fresh.querySelector('#preview')) attachPreview();
  }

  async function setEnabled(on) {
    try { st = await api('/api/cam', { method: 'PATCH', body: { enabled: on } }); } catch (e) { toastErr(e); }
    el.querySelector('#enabled').checked = st.enabled;
    if (st.enabled && st.error) toast(st.error, 'err', 7000);
    draw();
  }

  // ---------------------------------------------------------------- events
  el.querySelector('#enabled').onchange = (e) => setEnabled(e.target.checked);
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('button, a');
    if (!b) return;
    if (b.dataset.copy) copyText(b.dataset.copy);
    if (b.id === 'copy-obs') copyText(obsUrl(), 'Link per OBS copiato');
    if (b.dataset.cmd) { const p = currentPhone(); if (p) cam?.command(p.id, JSON.parse(b.dataset.cmd)); }
    if (b.dataset.native || b.dataset.nativeStop) {
      const serial = b.dataset.native || b.dataset.nativeStop;
      b.disabled = true;
      try { st = await api('/api/cam/native', { method: 'POST', body: { serial, action: b.dataset.nativeStop ? 'stop' : 'start', fps: 60 } }); draw(); } catch (err) { toastErr(err); b.disabled = false; }
    }
    if (b.dataset.open) {
      try { await api('/api/cam/open-on-phone', { method: 'POST', body: { serial: b.dataset.open } }); toast('Pagina aperta sul telefono: consenti la fotocamera', 'ok'); } catch (err) { toastErr(err); }
    }
    if (b.id === 'new-code' || b.id === 'new-token') {
      e.preventDefault();
      if (!confirm(b.id === 'new-code' ? 'Generare un nuovo codice? I telefoni collegati andranno ricollegati.' : 'Generare un nuovo link per OBS? Andrà aggiornato nella sorgente Browser di OBS.')) return;
      try { st = await api('/api/cam/regenerate', { method: 'POST', body: { what: b.id === 'new-code' ? 'code' : 'token' } }); draw(); } catch (err) { toastErr(err); }
    }
    if (b.id === 'save-port') {
      try { st = await api('/api/cam', { method: 'PATCH', body: { port: Number(el.querySelector('#port').value) } }); toast(st.error || 'Porta salvata', st.error ? 'err' : 'ok'); draw(); } catch (err) { toastErr(err); }
    }
  });
  el.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'sel-phone') { selected = t.value; cam?.watch(selected); redrawPhones(); }
    if (t.id === 'wifi-ip') { wifiIdx = Number(t.value); draw(); }
    if (t.dataset.cmdsel) { const p = currentPhone(); if (p) cam?.command(p.id, { [t.dataset.cmdsel]: Number(t.value) }); }
    if (['o-phone', 'o-fit', 'o-mirror', 'o-audio', 'o-wait', 'o-bg', 'o-ai'].includes(t.id)) {
      obs.bg = el.querySelector('#o-bg').value;
      obs.ai = el.querySelector('#o-ai').value;
      obs.phone = el.querySelector('#o-phone').value; obs.fit = el.querySelector('#o-fit').value;
      obs.mirror = el.querySelector('#o-mirror').checked; obs.audio = el.querySelector('#o-audio').checked; obs.wait = el.querySelector('#o-wait').checked;
      el.querySelector('#obs-url').value = obsUrl();
    }
  });
  el.addEventListener('input', (e) => {
    if (e.target.id === 'zoom') { const p = currentPhone(); if (p) cam?.command(p.id, { zoom: Number(e.target.value) }); }
    if (e.target.id === 'light') { const p = currentPhone(); if (p) cam?.command(p.id, { light: Number(e.target.value) }); }
  });

  // USB devices come and go: refresh that card every few seconds.
  const poll = setInterval(async () => {
    if (!st.enabled) return;
    try {
      const next = await api('/api/cam');
      const changed = JSON.stringify(next.adb?.devices) !== JSON.stringify(st.adb?.devices) || next.adb?.found !== st.adb?.found || next.error !== st.error
        || JSON.stringify(next.native) !== JSON.stringify(st.native);
      st = { ...next, phones };
      if (changed) {
        const adbEl = [...el.querySelectorAll('.split > .stack:first-child > .card')][1];
        if (adbEl) { const t = document.createElement('div'); t.innerHTML = adbCard(); adbEl.replaceWith(t.firstElementChild); }
      }
    } catch { /* offline */ }
  }, 4000);
  ctx.onCleanup(() => { clearInterval(poll); cam?.close(); });

  draw();
}
