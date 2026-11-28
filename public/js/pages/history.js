import { api, confirmDialog, delegate, emptyState, esc, fmt, icon, pf, store, toast } from '../core.js';

export const title = 'Cronologia';

const POST_ST = {
  draft: ['', 'Bozza'], scheduled: ['accent', 'Programmato'], publishing: ['warn', 'In pubblicazione…'],
  done: ['ok', 'Pubblicato'], partial: ['warn', 'Parziale'], error: ['err', 'Fallito'],
};
const T_ST = { pending: ['', 'In attesa'], running: ['warn', 'In corso…'], done: ['ok', 'OK'], error: ['err', 'Errore'] };

export async function render(el, ctx) {
  let tab = ctx.params.tab || 'posts';
  let filter = 'all';
  let [posts, sessions] = await Promise.all([api('/api/posts'), api('/api/history/streams')]);
  const media = await api('/api/media');

  el.innerHTML = `
    <div class="page-head"><div><h1>Cronologia</h1><p>Ogni pubblicazione e ogni diretta, con l'esito per singola piattaforma.</p></div>
      <div class="actions"><div class="tabs"><button data-tab="posts">Post</button><button data-tab="streams">Dirette</button></div></div></div>
    <div id="body"></div>`;

  function renderPosts() {
    const rows = posts.filter((p) => filter === 'all' || p.status === filter);
    const counts = Object.fromEntries(Object.keys(POST_ST).map((k) => [k, posts.filter((p) => p.status === k).length]));
    return `<div class="row wrap" style="margin-bottom:12px"><div class="tabs">${[['all', `Tutti (${posts.length})`], ...Object.entries(POST_ST).filter(([k]) => counts[k]).map(([k, [, l]]) => [k, `${l} (${counts[k]})`])].map(([k, l]) => `<button data-filter="${k}" class="${filter === k ? 'active' : ''}">${l}</button>`).join('')}</div>
      <a class="btn primary right" href="#/compose">${icon('plus', 15)} Nuovo post</a></div>
      ${rows.length ? rows.map(postCard).join('') : `<div class="card">${emptyState('history', 'Nessun post', 'I post che pubblichi appariranno qui.')}</div>`}`;
  }

  function postCard(p) {
    const [cls, label] = POST_ST[p.status] || ['', p.status];
    const m = media.find((x) => x.id === p.mediaIds?.[0]);
    const canEdit = ['scheduled', 'draft'].includes(p.status);
    const hasErr = p.targets.some((t) => t.status === 'error');
    return `<div class="card" data-post="${p.id}" id="post-${p.id}" style="margin-bottom:12px">
      <div class="row" style="align-items:flex-start;gap:14px">
        ${m ? `<div style="width:120px;aspect-ratio:16/9;border-radius:8px;flex:none;background:var(--bg-2) center/cover url('${m.hasThumb ? `/media/${m.id}/thumb` : ''}')"></div>` : ''}
        <div style="flex:1;min-width:0">
          <div class="row wrap" style="gap:8px"><span class="badge ${cls}">${label}</span>
            <span class="small muted">${p.scheduledAt && p.status === 'scheduled' ? `${icon('clock', 12)} ${fmt.dt(p.scheduledAt)}` : fmt.dt(p.publishedAt || p.createdAt)}</span></div>
          <p style="margin:8px 0;white-space:pre-wrap;word-break:break-word;max-height:4.5em;overflow:hidden">${p.title ? `<b>${esc(p.title)}</b> — ` : ''}${esc(p.caption) || '<span class="faint">(senza testo)</span>'}</p>
          <div class="stack" style="gap:6px">${p.targets.map((t) => {
            const a = store.accounts.find((x) => x.id === t.accountId);
            const [tc, tl] = T_ST[t.status] || ['', t.status];
            return `<div class="row small" style="gap:8px">${pf(t.provider, 'sm')}<span class="ellipsis" style="max-width:200px">${esc(a?.name || 'account rimosso')}</span><span class="badge ${tc}">${tl}</span>
              ${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener">${icon('external', 13)} Apri</a>` : ''}
              ${t.note ? `<span class="muted">${esc(t.note)}</span>` : ''}
              ${t.error ? `<span class="ellipsis" style="color:var(--err);flex:1" title="${esc(t.error)}">${esc(t.error)}</span>` : ''}</div>`;
          }).join('')}</div>
        </div>
        <div class="row" style="gap:4px">
          ${canEdit ? `<a class="btn sm" href="#/compose?edit=${p.id}">${icon('edit', 14)} Modifica</a><button class="btn sm" data-now>${icon('send', 14)} Pubblica ora</button>` : ''}
          ${hasErr && p.status !== 'publishing' ? `<button class="btn sm" data-retry>${icon('refresh', 14)} Riprova falliti</button>` : ''}
          ${p.status !== 'publishing' ? `<button class="btn sm ghost icon" data-del title="Elimina dalla cronologia">${icon('trash', 15)}</button>` : ''}
        </div>
      </div></div>`;
  }

  function renderStreams() {
    if (!sessions.length) return `<div class="card">${emptyState('radio', 'Nessuna diretta', 'Le tue dirette appariranno qui con durata ed esito per destinazione.')}</div>`;
    return `<div class="card" style="overflow-x:auto"><table class="table"><thead><tr><th>Inizio</th><th>Ingest</th><th>Durata</th><th>Sorgente</th><th>Destinazioni</th><th>Interruzioni</th></tr></thead><tbody>
      ${sessions.map((s) => `<tr><td>${fmt.dt(s.startedAt)}</td><td>${esc(s.name)}</td><td class="mono">${s.endedAt ? fmt.dur(s.durationSec) : '<span class="badge live">LIVE</span>'}</td><td>${esc(s.source)}</td>
        <td><div class="row wrap" style="gap:4px">${(s.destinations || []).map((d) => `<span class="badge ${d.reached ? 'ok' : 'err'}" title="${esc(d.lastError || '')}">${pf(d.platform, 'sm')} ${esc(d.name)}</span>`).join('') || '—'}</div></td><td>${s.interruptions || 0}</td></tr>`).join('')}
    </tbody></table></div>`;
  }

  function renderBody() {
    el.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    el.querySelector('#body').innerHTML = tab === 'posts' ? renderPosts() : renderStreams();
    if (ctx.params.post) el.querySelector(`#post-${ctx.params.post}`)?.scrollIntoView({ block: 'center' });
  }
  renderBody();

  ctx.on('post', (p) => {
    const i = posts.findIndex((x) => x.id === p.id);
    if (i >= 0) posts[i] = p; else posts.unshift(p);
    if (tab !== 'posts') return;
    const card = el.querySelector(`#post-${p.id}`);
    if (card) card.outerHTML = postCard(p); else renderBody();
  });
  ctx.on('post:deleted', ({ id }) => { posts = posts.filter((p) => p.id !== id); if (tab === 'posts') renderBody(); });

  delegate(el, 'click', '[data-tab]', (_e, b) => { tab = b.dataset.tab; ctx.params.post = null; renderBody(); });
  delegate(el, 'click', '[data-filter]', (_e, b) => { filter = b.dataset.filter; renderBody(); });
  const pid = (b) => b.closest('[data-post]').dataset.post;
  delegate(el, 'click', '[data-now]', async (_e, b) => { await api(`/api/posts/${pid(b)}/publish`, { method: 'POST' }); toast('Pubblicazione avviata', 'ok'); });
  delegate(el, 'click', '[data-retry]', async (_e, b) => { await api(`/api/posts/${pid(b)}/publish`, { method: 'POST' }); toast('Nuovo tentativo sui target falliti', 'ok'); });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    if (!await confirmDialog('Il post verrà rimosso dalla cronologia (non viene cancellato dalle piattaforme).', { danger: true, ok: 'Rimuovi' })) return;
    await api(`/api/posts/${pid(b)}`, { method: 'DELETE' });
  });
}
