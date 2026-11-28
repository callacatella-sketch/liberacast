import {
  api, confirmDialog, copyText, delegate, esc, fmt, icon, ingestServer, modal, pf, readForm, store, toast, toastErr,
} from '../core.js';

export const title = 'Diretta';

const HLS_SRC = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';
let hlsLoading;
const loadHls = () => (hlsLoading ||= new Promise((ok, ko) => {
  if (window.Hls) return ok(window.Hls);
  const s = document.createElement('script');
  s.src = HLS_SRC;
  s.onload = () => ok(window.Hls);
  s.onerror = ko;
  document.head.append(s);
}));

const STATUS = {
  live: ['ok', 'In onda'], connecting: ['warn', 'Connessione…'], reconnecting: ['warn', 'Riconnessione…'],
  error: ['err', 'Errore'], off: ['', 'Disattivata'], idle: ['', 'Pronta'],
};

export async function render(el, ctx) {
  let streamId = ctx.params.stream || store.streams[0]?.id;
  let dests = await api('/api/destinations');
  let showKey = false;
  let hls = null;
  let previewFor = null;

  const stream = () => store.streams.find((s) => s.id === streamId) || store.streams[0];
  const state = () => store.live[streamId] || { status: 'offline', outputs: {} };

  el.innerHTML = `
    <div class="page-head"><div><h1>Diretta e destinazioni</h1><p>Un solo segnale da OBS (o dallo Studio), ritrasmesso a tutte le piattaforme in parallelo.</p></div>
      <div class="actions" id="stream-tabs"></div></div>
    <div class="split">
      <div class="stack">
        <div class="card tight"><div class="player" id="player"></div>
          <div class="row wrap" style="padding:12px 4px 2px" id="ingest-stats"></div></div>
        <div class="card" id="ingest"></div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><h2>Destinazioni</h2><div class="actions">
          <button class="btn sm primary" id="add-dest">${icon('plus', 15)} Aggiungi</button></div></div>
          <div id="dests"></div></div>
        <div class="card" id="danger"></div>
      </div>
    </div>`;

  // ---------------------------------------------------------------- renderers
  function renderTabs() {
    el.querySelector('#stream-tabs').innerHTML = `${store.streams.length > 1 ? `<div class="tabs">${store.streams.map((s) => `<button data-stream="${s.id}" class="${s.id === streamId ? 'active' : ''}">${store.live[s.id]?.status !== 'offline' ? '● ' : ''}${esc(s.name)}</button>`).join('')}</div>` : ''}
      <button class="btn" id="new-stream">${icon('plus', 15)} Nuovo ingest</button>`;
  }

  function renderPlayer() {
    const st = state();
    const box = el.querySelector('#player');
    const live = st.status !== 'offline';
    if (live && st.preview && st.previewUrl) {
      if (previewFor !== streamId || !box.querySelector('video')) startPreview(box, st.previewUrl);
    } else {
      stopPreview();
      box.innerHTML = `<div class="placeholder">${icon(live ? 'radio' : 'video', 34)}<h3>${live ? (st.status === 'reconnecting' ? 'Encoder disconnesso: in attesa…' : 'In diretta (anteprima disattivata)') : 'Nessun segnale'}</h3>
        <p class="small">${live ? 'Le destinazioni restano agganciate per qualche secondo.' : 'Avvia lo streaming da OBS o dallo Studio nel browser.'}</p></div>`;
    }
    const badge = st.status === 'live' ? '<span class="badge live">● LIVE</span>' : st.status === 'reconnecting' ? '<span class="badge warn">RICONNESSIONE</span>' : '<span class="badge">OFFLINE</span>';
    el.querySelector('#ingest-stats').innerHTML = `${badge}
      ${live ? `<span class="mono">${fmt.dur((Date.now() - new Date(st.startedAt)) / 1000)}</span>
      <span class="badge">${icon('activity', 12)} ${fmt.kbps(st.ingest?.bitrateKbps)}</span>
      ${st.ingest?.video ? `<span class="badge">${esc(st.ingest.video)}</span>` : ''}
      ${st.recording ? '<span class="badge err">● REC</span>' : ''}
      <span class="faint small">sorgente: ${esc(st.source)}</span>` : '<span class="muted small">Pronto a ricevere su porta RTMP ' + store.system.rtmpPort + '</span>'}`;
  }

  async function startPreview(box, url) {
    stopPreview();
    previewFor = streamId;
    box.innerHTML = '<video muted autoplay playsinline controls></video><div class="overlay-badge"><span class="badge live">ANTEPRIMA</span></div>';
    const video = box.querySelector('video');
    const mine = streamId;
    // The first HLS segments take a few seconds to appear after the stream starts.
    for (let i = 0; i < 30; i++) {
      const r = await fetch(url, { method: 'HEAD' }).catch(() => null);
      if (r?.ok || previewFor !== mine) break;
      await new Promise((ok) => setTimeout(ok, 1500));
    }
    if (previewFor !== mine) return;
    const Hls = await loadHls().catch(() => null);
    if (previewFor !== mine) return;
    if (Hls?.isSupported()) {
      hls = new Hls({ liveSyncDurationCount: 2, manifestLoadingRetryDelay: 2000, manifestLoadingMaxRetry: 30 });
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) setTimeout(() => { if (previewFor === mine) { hls?.destroy(); hls = null; previewFor = null; renderPlayer(); } }, 3000);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url; // Safari: native HLS
    } else {
      box.innerHTML = '<div class="placeholder"><p class="small">Impossibile caricare il lettore di anteprima (hls.js).</p></div>';
    }
  }
  function stopPreview() { hls?.destroy(); hls = null; previewFor = null; }
  ctx.onCleanup(stopPreview);

  function renderIngest() {
    const s = stream();
    const server = ingestServer();
    const lan = store.system.lan?.[0];
    el.querySelector('#ingest').innerHTML = `
      <div class="card-head"><h2>${icon('key', 16)} Ingest · ${esc(s.name)}</h2><div class="actions"><button class="btn sm ghost" id="rename">${icon('edit', 14)} Rinomina</button></div></div>
      <div class="stack">
        <label class="field">Server (in OBS: Impostazioni → Stream → Personalizzato)
          <div class="input-group"><input type="text" readonly value="${esc(server)}"><button class="btn icon" data-copy="${esc(server)}" title="Copia">${icon('copy', 16)}</button></div>
          ${lan && ['localhost', '127.0.0.1'].includes(location.hostname) ? `<span class="hint">Da un altro computer della tua rete usa <span class="mono">rtmp://${esc(lan)}:${store.system.rtmpPort}/live</span></span>` : ''}
        </label>
        <label class="field">Chiave stream
          <div class="input-group"><input type="${showKey ? 'text' : 'password'}" readonly value="${esc(s.key)}">
            <button class="btn icon" id="toggle-key" title="Mostra/nascondi">${icon(showKey ? 'eyeOff' : 'eye', 16)}</button>
            <button class="btn icon" data-copy="${esc(s.key)}" title="Copia">${icon('copy', 16)}</button>
            <button class="btn icon" id="regen" title="Rigenera">${icon('refresh', 16)}</button></div>
          <span class="hint">Non condividere la chiave: chi la conosce può trasmettere sui tuoi canali. Senza OBS puoi usare lo Studio nel browser.</span>
        </label>
        <details class="opts"><summary>${icon('sliders', 16)} Impostazioni consigliate per OBS</summary><div class="small muted">
          <div>• Encoder: <b>x264</b> o hardware (NVENC / QuickSync / AMF), controllo bitrate <b>CBR</b></div>
          <div>• Intervallo fotogrammi chiave: <b>2 s</b> (richiesto da YouTube, Twitch, Facebook)</div>
          <div>• 1080p30: 4500–6000 kbps · 720p30: 3000–4000 kbps · Audio AAC 160 kbps, 48 kHz</div>
          <div>• Il server ritrasmette il segnale così com'è: il tuo upload serve <b>una volta sola</b>, non una per piattaforma.</div>
        </div></details>
        <div class="row wrap" style="gap:18px">
          <label class="check"><input type="checkbox" data-setting="record" ${s.record ? 'checked' : ''}> Registra ogni diretta in libreria</label>
          <label class="check"><input type="checkbox" data-setting="preview" ${s.preview ? 'checked' : ''}> Anteprima nella dashboard</label>
          <label class="row small muted">Protezione disconnessione
            <input type="number" min="0" max="600" style="width:76px" data-setting="graceSeconds" value="${s.graceSeconds ?? 30}"> s</label>
        </div>
      </div>`;
  }

  function destStatus(d) {
    const st = state();
    const o = st.outputs?.[d.id];
    if (!d.enabled) return ['', 'Disattivata'];
    if (st.status === 'offline') return ['', 'Pronta'];
    return STATUS[o?.status] || ['warn', 'In avvio…'];
  }

  function renderDests() {
    const list = dests.filter((d) => d.streamId === streamId);
    const box = el.querySelector('#dests');
    if (!list.length) {
      box.innerHTML = `<div class="empty">${icon('globe', 32)}<h3>Nessuna destinazione</h3><p class="small">Aggiungi YouTube, Twitch, Kick, Facebook, Steam o qualsiasi server RTMP/SRT. Nessun limite di canali.</p></div>`;
      return;
    }
    const st = state();
    box.innerHTML = list.map((d) => {
      const [cls, label] = destStatus(d);
      const o = st.outputs?.[d.id];
      const p = store.platforms.find((x) => x.id === d.platform);
      const tmode = d.transcode?.mode && d.transcode.mode !== 'copy'
        ? `<span class="badge accent">${d.transcode.mode === 'vertical' ? '9:16' : `${d.transcode.resolution}p`} · ${d.transcode.videoKbps} kbps</span>` : '';
      return `<div class="dest" data-id="${d.id}">
        ${pf(d.platform)}
        <div class="meta"><b class="ellipsis">${esc(d.name)}</b>
          <div class="row small muted" style="gap:6px"><span class="dot ${cls}"></span>${label}${o?.status === 'live' ? ` · ${fmt.kbps(o.bitrateKbps)}` : ''} ${tmode} <span class="faint ellipsis">${esc(p?.name || '')}</span></div>
          ${o?.lastError && o.status !== 'live' && st.status !== 'offline' ? `<div class="err-line ellipsis" title="${esc(o.lastError)}">${esc(o.lastError)}</div>` : ''}
        </div>
        <label class="switch" title="Attiva/disattiva (anche durante la diretta)"><input type="checkbox" data-toggle ${d.enabled ? 'checked' : ''}><span></span></label>
        <button class="btn sm ghost icon" data-edit title="Modifica">${icon('edit', 15)}</button>
        <button class="btn sm ghost icon" data-del title="Elimina">${icon('trash', 15)}</button>
      </div>`;
    }).join('');
  }

  function renderDanger() {
    const live = state().status !== 'offline';
    el.querySelector('#danger').innerHTML = `<div class="row wrap">
      <div style="flex:1;min-width:200px"><h3>${live ? 'Termina la diretta' : 'Gestione ingest'}</h3><p class="small muted" style="margin:4px 0 0">${live ? 'Disconnette l\'encoder e chiude tutte le destinazioni.' : 'Puoi creare più ingest per trasmettere dirette diverse in contemporanea.'}</p></div>
      ${live ? `<button class="btn live" id="stop">${icon('stop', 15)} Termina</button>` : (store.streams.length > 1 ? `<button class="btn danger" id="del-stream">${icon('trash', 15)} Elimina ingest</button>` : '')}</div>`;
  }

  const renderAll = () => { renderTabs(); renderPlayer(); renderIngest(); renderDests(); renderDanger(); };
  renderAll();

  // ---------------------------------------------------------------- live updates
  let lastStatus = state().status;
  ctx.on('live', (st) => {
    if (st.streamId !== streamId) return renderTabs();
    renderPlayer();
    renderDests();
    if (st.status !== lastStatus) { renderDanger(); renderTabs(); lastStatus = st.status; }
  });
  const timer = setInterval(() => { if (state().status !== 'offline') renderPlayer(); }, 1000);
  ctx.onCleanup(() => clearInterval(timer));

  // ---------------------------------------------------------------- actions
  delegate(el, 'click', '[data-copy]', (_e, b) => copyText(b.dataset.copy));
  delegate(el, 'click', '[data-stream]', (_e, b) => { streamId = b.dataset.stream; previewFor = null; lastStatus = state().status; renderAll(); });
  delegate(el, 'click', '#toggle-key', () => { showKey = !showKey; renderIngest(); });
  delegate(el, 'click', '#regen', async () => {
    if (!await confirmDialog('La chiave attuale smetterà di funzionare: dovrai aggiornarla in OBS.', { title: 'Rigenerare la chiave?', ok: 'Rigenera', danger: true })) return;
    const s = await api(`/api/streams/${streamId}/regenerate-key`, { method: 'POST' });
    Object.assign(stream(), s);
    renderIngest();
    toast('Nuova chiave generata', 'ok');
  });
  delegate(el, 'change', '[data-setting]', async (_e, inp) => {
    const k = inp.dataset.setting;
    const v = inp.type === 'checkbox' ? inp.checked : Number(inp.value);
    try { Object.assign(stream(), await api(`/api/streams/${streamId}`, { method: 'PATCH', body: { [k]: v } })); toast('Impostazione salvata', 'ok', 1500); } catch (e) { toastErr(e); }
  });
  delegate(el, 'click', '#rename', () => {
    modal({
      title: 'Rinomina ingest', body: `<label class="field">Nome<input type="text" name="name" value="${esc(stream().name)}"></label>`,
      actions: [{ label: 'Annulla' }, { label: 'Salva', kind: 'primary', onClick: async ({ el: m }) => {
        Object.assign(stream(), await api(`/api/streams/${streamId}`, { method: 'PATCH', body: { name: m.querySelector('[name=name]').value } }));
        renderAll();
      } }],
    });
  });
  delegate(el, 'click', '#new-stream', () => {
    modal({
      title: 'Nuovo ingest', body: '<p class="muted small" style="margin:0">Ogni ingest ha la sua chiave e le sue destinazioni: utile per trasmettere due dirette diverse nello stesso momento.</p><label class="field">Nome<input type="text" name="name" placeholder="Es. Canale inglese"></label>',
      actions: [{ label: 'Annulla' }, { label: 'Crea', kind: 'primary', onClick: async ({ el: m }) => {
        const s = await api('/api/streams', { method: 'POST', body: { name: m.querySelector('[name=name]').value } });
        store.streams.push(s);
        store.live[s.id] = s.state;
        streamId = s.id;
        renderAll();
      } }],
    });
  });
  delegate(el, 'click', '#del-stream', async () => {
    if (!await confirmDialog(`Eliminare "${stream().name}" e tutte le sue destinazioni?`, { danger: true, ok: 'Elimina' })) return;
    await api(`/api/streams/${streamId}`, { method: 'DELETE' });
    store.streams = store.streams.filter((s) => s.id !== streamId);
    dests = dests.filter((d) => d.streamId !== streamId);
    streamId = store.streams[0].id;
    renderAll();
  });
  delegate(el, 'click', '#stop', async () => {
    if (!await confirmDialog('Tutte le destinazioni verranno chiuse.', { title: 'Terminare la diretta?', ok: 'Termina', danger: true })) return;
    await api(`/api/streams/${streamId}/stop`, { method: 'POST' });
  });
  delegate(el, 'change', '[data-toggle]', async (_e, inp) => {
    const id = inp.closest('.dest').dataset.id;
    try {
      const d = await api(`/api/destinations/${id}`, { method: 'PATCH', body: { enabled: inp.checked } });
      dests = dests.map((x) => (x.id === id ? d : x));
      renderDests();
    } catch (e) { toastErr(e); inp.checked = !inp.checked; }
  });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    const d = dests.find((x) => x.id === b.closest('.dest').dataset.id);
    if (!await confirmDialog(`Eliminare la destinazione "${d.name}"?`, { danger: true, ok: 'Elimina' })) return;
    await api(`/api/destinations/${d.id}`, { method: 'DELETE' });
    dests = dests.filter((x) => x.id !== d.id);
    renderDests();
  });
  delegate(el, 'click', '[data-edit]', (_e, b) => destForm(dests.find((x) => x.id === b.closest('.dest').dataset.id)));
  el.querySelector('#add-dest').onclick = () => pickPlatform();

  function pickPlatform() {
    const m = modal({
      title: 'Aggiungi destinazione', wide: true,
      body: `<p class="muted small" style="margin:0">Scegli la piattaforma. Nessun limite al numero di canali, nessun watermark.</p>
        <div class="platform-grid">${store.platforms.map((p) => `<button data-p="${p.id}">${pf(p.id, 'sm')}<span>${esc(p.name)}</span></button>`).join('')}</div>`,
    });
    m.el.querySelectorAll('[data-p]').forEach((b) => { b.onclick = () => { m.close(); destForm(null, b.dataset.p); }; });
  }

  function destForm(dest, platformId) {
    const p = store.platforms.find((x) => x.id === (dest?.platform || platformId));
    const t = dest?.transcode || { mode: 'copy', resolution: 720, videoKbps: 3500, fps: 30, audioKbps: 128 };
    const m = modal({
      title: dest ? `Modifica · ${dest.name}` : `Nuova destinazione · ${p.name}`,
      body: `<div class="callout">${icon('info')}<div>${esc(p.hint)}</div></div>
        <label class="field">Nome<input type="text" name="name" value="${esc(dest?.name || p.name)}"></label>
        <label class="field">URL del server<input type="text" name="url" value="${esc(dest?.url ?? p.url)}" placeholder="rtmp://… / rtmps://… / srt://…">
          ${p.alt?.length ? `<span class="hint">Alternativa: <span class="mono">${esc(p.alt[0])}</span></span>` : ''}</label>
        <label class="field">Chiave stream<div class="input-group"><input type="password" name="key" value="${esc(dest?.key || '')}" autocomplete="off"><button class="btn icon" type="button" data-peek>${icon('eye', 16)}</button></div></label>
        <label class="field">Qualità in uscita<select name="mode">
          <option value="copy" ${t.mode === 'copy' ? 'selected' : ''}>Originale — nessuna ricodifica (consigliato, zero CPU)</option>
          <option value="custom" ${t.mode === 'custom' ? 'selected' : ''}>Ricodifica — risoluzione/bitrate diversi per questa piattaforma</option>
          <option value="vertical" ${t.mode === 'vertical' ? 'selected' : ''}>Verticale 9:16 — ritaglio centrale per TikTok/Shorts live</option></select></label>
        <div class="grid g3" id="tc" ${t.mode === 'copy' ? 'hidden' : ''}>
          <label class="field">Altezza<select name="resolution">${[1920, 1080, 720, 480].map((r) => `<option ${Number(t.resolution) === r ? 'selected' : ''} value="${r}">${r}p</option>`).join('')}</select></label>
          <label class="field">Video kbps<input type="number" name="videoKbps" value="${t.videoKbps || 3500}" min="300" max="20000"></label>
          <label class="field">FPS<select name="fps">${[30, 60, 25, 24].map((f) => `<option ${Number(t.fps) === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
        </div>
        <p class="small faint" style="margin:0">La ricodifica usa la CPU del server: attivala solo dove serve (es. una piattaforma con limite di bitrate).</p>`,
      actions: [{ label: 'Annulla' }, { label: dest ? 'Salva' : 'Aggiungi', kind: 'primary', onClick: async ({ el: box }) => {
        const f = readForm(box);
        const body = {
          name: f.name, url: f.url, key: f.key, platform: p.id, streamId,
          transcode: { mode: f.mode, resolution: Number(f.resolution), videoKbps: Number(f.videoKbps), fps: Number(f.fps), audioKbps: 128 },
        };
        const saved = dest
          ? await api(`/api/destinations/${dest.id}`, { method: 'PATCH', body })
          : await api('/api/destinations', { method: 'POST', body });
        dests = dest ? dests.map((x) => (x.id === saved.id ? saved : x)) : [...dests, saved];
        renderDests();
        toast(dest ? 'Destinazione aggiornata' : 'Destinazione aggiunta', 'ok');
      } }],
    });
    m.el.querySelector('[name=mode]').onchange = (e) => { m.el.querySelector('#tc').hidden = e.target.value === 'copy'; };
    m.el.querySelector('[data-peek]').onclick = () => { const k = m.el.querySelector('[name=key]'); k.type = k.type === 'password' ? 'text' : 'password'; };
  }
}
