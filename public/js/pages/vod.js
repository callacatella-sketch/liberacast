// "Upload & Stream": schedule a recorded video to go live on all destinations.
import { api, confirmDialog, delegate, emptyState, esc, fmt, icon, store, toast } from '../core.js';

export const title = 'Video programmati';

const ST = { scheduled: ['accent', 'Programmato'], running: ['live', '● IN ONDA'], done: ['ok', 'Completato'], error: ['err', 'Errore'], cancelled: ['', 'Annullato'] };

export async function render(el, ctx) {
  let [vod, media] = await Promise.all([api('/api/vod'), api('/api/media')]);
  const videos = () => media.filter((m) => m.type === 'video' && m.status === 'ready');
  const pre = ctx.params.media;
  const soon = new Date(Date.now() + 15 * 60000);

  el.innerHTML = `
    <div class="page-head"><div><h1>Video programmati</h1><p>Un video registrato va in diretta da solo all'orario scelto, su tutte le destinazioni dell'ingest. Ideale per repliche e premiere.</p></div></div>
    <div class="split">
      <div class="card"><div class="card-head"><h2>Programmazioni</h2></div><div id="list"></div></div>
      <form class="card stack" id="form"><h2>Nuova diretta registrata</h2>
        <label class="field">Video dalla libreria<select name="mediaId" required>${videos().map((m) => `<option value="${m.id}" ${m.id === pre ? 'selected' : ''}>${esc(m.title)} · ${fmt.dur(m.duration)}</option>`).join('') || '<option value="">Nessun video: caricane uno in Libreria</option>'}</select></label>
        <label class="field">Titolo (per te)<input type="text" name="title" placeholder="Es. [REPLAY] Dev stream di ieri"></label>
        <label class="field">Ingest / destinazioni<select name="streamId">${store.streams.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
        <div class="radio-cards">
          <label><input type="radio" name="when" value="now"><div><b>Adesso</b><small>Parte subito</small></div></label>
          <label><input type="radio" name="when" value="at" checked><div><b>Programma</b><small>Data e ora</small></div></label>
        </div>
        <label class="field" id="at-field">Inizio<input type="datetime-local" name="startAt" value="${fmt.localInput(soon)}"></label>
        <label class="field">Ripetizione<select name="repeat"><option value="none">Una volta sola</option><option value="daily">Ogni giorno alla stessa ora</option><option value="weekly">Ogni settimana</option></select></label>
        <label class="check"><input type="checkbox" name="loop"> Ripeti il video in loop finché non lo fermi</label>
        <p class="small faint" style="margin:0">I video H.264/AAC vengono trasmessi senza ricodifica (CPU quasi zero). Gli altri formati vengono convertiti al volo.</p>
        <button class="btn primary" type="submit">${icon('clock', 16)} Programma</button>
      </form>
    </div>`;

  const renderList = () => {
    const box = el.querySelector('#list');
    if (!vod.length) { box.innerHTML = emptyState('film', 'Nessuna diretta registrata', 'Le programmazioni appariranno qui.'); return; }
    box.innerHTML = `<div class="list">${vod.map((v) => {
      const m = media.find((x) => x.id === v.mediaId);
      const s = store.streams.find((x) => x.id === v.streamId);
      const [cls, label] = ST[v.status] || ['', v.status];
      return `<div class="list-item" data-id="${v.id}">
        <div style="width:96px;aspect-ratio:16/9;border-radius:8px;flex:none;background:var(--bg-2) center/cover url('${m?.hasThumb ? `/media/${m.id}/thumb` : ''}')"></div>
        <div class="ellipsis" style="flex:1"><b>${esc(v.title)}</b>
          <div class="small muted">${fmt.dt(v.startAt)} · ${esc(s?.name || '?')}${v.loop ? ' · loop' : ''}${v.repeat === 'daily' ? ' · ogni giorno' : v.repeat === 'weekly' ? ' · ogni settimana' : ''}${v.status === 'running' && v.positionSec ? ` · ${fmt.dur(v.positionSec)} / ${fmt.dur(m?.duration)}` : ''}</div>
          ${v.error ? `<div class="small" style="color:var(--err)">${esc(v.error)}</div>` : ''}</div>
        <span class="badge ${cls}">${label}</span>
        ${['scheduled', 'running'].includes(v.status) ? `<button class="btn sm" data-cancel>${icon(v.status === 'running' ? 'stop' : 'x', 14)} ${v.status === 'running' ? 'Ferma' : 'Annulla'}</button>` : `<button class="btn sm ghost icon" data-del>${icon('trash', 15)}</button>`}
      </div>`;
    }).join('')}</div>`;
  };
  renderList();

  ctx.on('vod', (v) => {
    const i = vod.findIndex((x) => x.id === v.id);
    if (i >= 0) vod[i] = v; else vod.unshift(v);
    renderList();
  });
  const form = el.querySelector('#form');
  form.when.forEach((r) => { r.onchange = () => { el.querySelector('#at-field').hidden = form.when.value === 'now'; }; });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const now = form.when.value === 'now';
    if (now && !await confirmDialog('Il video andrà in onda subito su tutte le destinazioni attive.', { title: 'Andare in diretta ora?', ok: 'Vai in diretta' })) return;
    try {
      const v = await api('/api/vod', { method: 'POST', body: {
        mediaId: form.mediaId.value, streamId: form.streamId.value, title: form.title.value, loop: form.loop.checked, repeat: form.repeat.value,
        startAt: now ? null : new Date(form.startAt.value).toISOString(),
      } });
      if (!vod.find((x) => x.id === v.id)) vod.unshift(v);
      renderList();
      toast(now ? 'In avvio…' : `Programmato per ${fmt.dt(v.startAt)}`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  };
  delegate(el, 'click', '[data-cancel]', async (_e, b) => {
    const v = await api(`/api/vod/${b.closest('[data-id]').dataset.id}/cancel`, { method: 'POST' });
    vod = vod.map((x) => (x.id === v.id ? v : x));
    renderList();
  });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    const id = b.closest('[data-id]').dataset.id;
    await api(`/api/vod/${id}`, { method: 'DELETE' });
    vod = vod.filter((x) => x.id !== id);
    renderList();
  });
}
