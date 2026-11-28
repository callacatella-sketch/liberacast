// Media library + Clips editor (cut highlights from recordings, make 9:16 verticals).
import { api, confirmDialog, delegate, emptyState, esc, fmt, icon, modal, toast, toastErr, upload } from '../core.js';

export const title = 'Libreria';

const SRC = { upload: ['', 'Caricato'], recording: ['err', 'Registrazione'], clip: ['accent', 'Clip'] };

export async function render(el, ctx) {
  let media = await api('/api/media');
  let filter = 'all';

  el.innerHTML = `
    <div class="page-head"><div><h1>Libreria e clip</h1><p>Caricamenti, registrazioni delle dirette e clip. Ritaglia i momenti migliori e trasformali in Shorts/Reels/TikTok verticali.</p></div>
      <div class="actions"><div class="tabs" id="filters"></div><button class="btn primary" id="up">${icon('upload', 16)} Carica</button></div></div>
    <div class="dropzone" id="drop" style="margin-bottom:16px">${icon('upload', 22)}<div><b>Trascina qui i file</b> per caricarli (video, immagini)</div><div id="up-prog"></div></div>
    <input type="file" id="file" multiple accept="video/*,image/*" hidden>
    <div id="grid"></div>
    <p class="small faint" id="usage" style="margin-top:14px"></p>`;

  const renderFilters = () => {
    const c = (k) => media.filter((m) => k === 'all' || m.source === k || m.type === k).length;
    el.querySelector('#filters').innerHTML = [['all', 'Tutti'], ['recording', 'Registrazioni'], ['clip', 'Clip'], ['upload', 'Caricati'], ['image', 'Immagini']]
      .map(([k, l]) => `<button data-filter="${k}" class="${filter === k ? 'active' : ''}">${l} (${c(k)})</button>`).join('');
  };

  const card = (m) => {
    const [sc, sl] = SRC[m.source] || ['', m.source];
    const thumb = m.hasThumb ? `background-image:url('/media/${m.id}/thumb?v=${m.status}')` : '';
    return `<div class="media-card" data-id="${m.id}">
      <div class="thumb" data-view style="${thumb}">${m.hasThumb ? '' : icon(m.type === 'image' ? 'image' : 'film', 30)}
        <div class="tl"><span class="badge ${sc}">${sl}</span>${m.clip?.mode && m.clip.mode !== 'original' ? '<span class="badge accent">9:16</span>' : ''}</div>
        ${m.type === 'video' ? `<span class="br chip">${fmt.dur(m.duration)}</span>` : ''}</div>
      <div class="body">
        <b class="ellipsis" title="${esc(m.title)}">${esc(m.title)}</b>
        <span class="small muted">${m.width ? `${m.width}×${m.height} · ` : ''}${fmt.bytes(m.size)} · ${fmt.ago(m.createdAt)}</span>
        ${m.status === 'processing' ? `<div class="progress"><i style="width:${m.progress || 0}%"></i></div><span class="small muted">Elaborazione ${m.progress || 0}%…</span>` : ''}
        ${m.status === 'error' ? `<span class="small" style="color:var(--err)" title="${esc(m.error)}">Errore: ${esc(m.error || '')}</span>` : ''}
        <div class="actions">
          ${m.status === 'ready' ? `<a class="btn sm" href="#/compose?media=${m.id}" title="Pubblica sui social">${icon('send', 14)} Pubblica</a>
          ${m.type === 'video' ? `<button class="btn sm icon" data-clip title="Crea clip">${icon('scissors', 15)}</button>
          <a class="btn sm icon" href="#/vod?media=${m.id}" title="Programma come diretta">${icon('clock', 15)}</a>` : ''}
          <a class="btn sm icon" href="/media/${m.id}/file?dl=1" title="Scarica">${icon('download', 15)}</a>` : ''}
          <button class="btn sm ghost icon right" data-del title="Elimina">${icon('trash', 15)}</button>
        </div></div></div>`;
  };

  const renderGrid = () => {
    renderFilters();
    const rows = media.filter((m) => filter === 'all' || m.source === filter || m.type === filter);
    el.querySelector('#grid').innerHTML = rows.length ? `<div class="media-grid">${rows.map(card).join('')}</div>`
      : `<div class="card">${emptyState('folder', 'Nessun file', 'Carica un video o attiva la registrazione delle dirette.')}</div>`;
    el.querySelector('#usage').textContent = `${media.length} file · ${fmt.bytes(media.reduce((a, m) => a + (m.size || 0), 0))} occupati sul server`;
  };
  renderGrid();

  // ---------------------------------------------------------------- upload
  async function doUpload(files) {
    if (!files?.length) return;
    const fd = new FormData();
    for (const f of files) fd.append('file', f, f.name);
    const prog = el.querySelector('#up-prog');
    try {
      const items = await upload('/api/media/upload', fd, (p) => { prog.innerHTML = `<div class="progress" style="margin-top:8px"><i style="width:${Math.round(p * 100)}%"></i></div>`; });
      for (const it of items) if (!media.find((m) => m.id === it.id)) media.unshift(it);
      toast(`${items.length} file caricati`, 'ok');
    } catch (e) { toastErr(e); }
    prog.innerHTML = '';
    renderGrid();
  }
  const drop = el.querySelector('#drop');
  drop.onclick = () => el.querySelector('#file').click();
  el.querySelector('#up').onclick = () => el.querySelector('#file').click();
  el.querySelector('#file').onchange = (e) => doUpload(e.target.files);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('drag'); };
  drop.ondragleave = () => drop.classList.remove('drag');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('drag'); doUpload(e.dataTransfer.files); };

  // ---------------------------------------------------------------- realtime
  ctx.on('media', (m) => {
    const i = media.findIndex((x) => x.id === m.id);
    if (i >= 0) media[i] = m; else media.unshift(m);
    const node = el.querySelector(`.media-card[data-id="${m.id}"]`);
    if (node) node.outerHTML = card(m); else renderGrid();
  });
  ctx.on('media:deleted', ({ id }) => { media = media.filter((m) => m.id !== id); renderGrid(); });

  // ---------------------------------------------------------------- actions
  const byId = (b) => media.find((m) => m.id === b.closest('[data-id]').dataset.id);
  delegate(el, 'click', '[data-filter]', (_e, b) => { filter = b.dataset.filter; renderGrid(); });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    const m = byId(b);
    if (!await confirmDialog(`"${m.title}" verrà eliminato definitivamente dal server.`, { title: 'Eliminare il file?', danger: true, ok: 'Elimina' })) return;
    await api(`/api/media/${m.id}`, { method: 'DELETE' });
  });
  delegate(el, 'click', '[data-view]', (_e, b) => {
    const m = byId(b);
    if (m.status !== 'ready') return;
    modal({
      title: m.title, wide: true,
      body: `${m.type === 'image' ? `<img src="/media/${m.id}/file" style="max-width:100%;border-radius:10px">` : `<video src="/media/${m.id}/file" controls style="width:100%;max-height:70vh;border-radius:10px;background:#000"></video>`}
        <label class="field">Titolo<div class="input-group"><input type="text" id="ren" value="${esc(m.title)}"><button class="btn" id="ren-save">Salva</button></div></label>
        <p class="small muted" style="margin:0">${esc(m.vcodec || '')} ${esc(m.acodec || '')} · ${m.width}×${m.height} · ${fmt.bytes(m.size)} · ${fmt.dt(m.createdAt)}</p>`,
    }).el.querySelector('#ren-save').onclick = async (e) => {
      const updated = await api(`/api/media/${m.id}`, { method: 'PATCH', body: { title: e.target.previousElementSibling.value } });
      Object.assign(m, updated);
      renderGrid();
      toast('Titolo aggiornato', 'ok');
    };
  });
  delegate(el, 'click', '[data-clip]', (_e, b) => clipEditor(byId(b)));

  function clipEditor(m) {
    const dlg = modal({
      title: `Crea clip · ${m.title}`, wide: true,
      body: `<video id="cv" src="/media/${m.id}/file" controls style="width:100%;max-height:52vh;border-radius:10px;background:#000"></video>
        <div class="grid g2">
          <label class="field">Inizio (secondi)<div class="input-group"><input type="number" step="0.1" min="0" id="c-start" value="0"><button class="btn" id="set-start">${icon('clock', 15)} Ora</button></div></label>
          <label class="field">Fine (secondi)<div class="input-group"><input type="number" step="0.1" min="0" id="c-end" value="${Math.min(60, Math.floor(m.duration))}"><button class="btn" id="set-end">${icon('clock', 15)} Ora</button></div></label>
        </div>
        <div class="radio-cards">
          <label><input type="radio" name="mode" value="original" checked><div><b>Originale</b><small>Stesso formato del video</small></div></label>
          <label><input type="radio" name="mode" value="crop916"><div><b>Verticale 9:16</b><small>Ritaglio centrale (Shorts/Reels/TikTok)</small></div></label>
          <label><input type="radio" name="mode" value="blur916"><div><b>Verticale con sfondo</b><small>Video intero su sfondo sfocato</small></div></label>
        </div>
        <label class="field">Titolo della clip<input type="text" id="c-title" value="${esc(m.title)} · clip"></label>
        <p class="small muted" id="c-len" style="margin:0"></p>`,
      actions: [{ label: 'Annulla' }, { label: `${icon('scissors', 15)} Crea clip`, kind: 'primary', onClick: async ({ el: box }) => {
        const start = Number(box.querySelector('#c-start').value);
        const end = Number(box.querySelector('#c-end').value);
        if (!(end > start)) throw new Error('La fine deve essere dopo l\'inizio');
        await api(`/api/media/${m.id}/clip`, { method: 'POST', body: { start, end, mode: box.querySelector('[name=mode]:checked').value, title: box.querySelector('#c-title').value } });
        toast('Clip in elaborazione: la trovi in libreria', 'ok');
      } }],
    });
    const box = dlg.el;
    const v = box.querySelector('#cv');
    const upd = () => { box.querySelector('#c-len').textContent = `Durata clip: ${fmt.dur(Number(box.querySelector('#c-end').value) - Number(box.querySelector('#c-start').value))} · max consigliato per Shorts: 3:00, Reels: 1:30`; };
    box.querySelector('#set-start').onclick = () => { box.querySelector('#c-start').value = v.currentTime.toFixed(1); upd(); };
    box.querySelector('#set-end').onclick = () => { box.querySelector('#c-end').value = v.currentTime.toFixed(1); upd(); };
    box.querySelector('#c-start').oninput = upd;
    box.querySelector('#c-end').oninput = upd;
    upd();
  }
}
