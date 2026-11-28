import { api, esc, fmt, icon, modal, pf } from '../core.js';

export const title = 'Calendario';

export async function render(el, ctx) {
  const [posts, vod, sessions] = await Promise.all([api('/api/posts'), api('/api/vod'), api('/api/history/streams')]);
  const now = new Date();
  let cursor = new Date(now.getFullYear(), now.getMonth(), 1);

  el.innerHTML = `
    <div class="page-head"><div><h1>Calendario</h1><p>Post programmati e pubblicati, dirette e video programmati in un'unica vista.</p></div>
      <div class="actions"><button class="btn icon" id="prev">${icon('chevL')}</button><button class="btn" id="today">Oggi</button><button class="btn icon" id="next">${icon('chevR')}</button>
      <a class="btn primary" href="#/compose">${icon('plus', 15)} Programma post</a></div></div>
    <h2 id="month" style="margin-bottom:12px;text-transform:capitalize"></h2>
    <div class="cal" id="cal"></div>
    <div class="row wrap small muted" style="margin-top:12px;gap:16px">
      <span class="row" style="gap:6px"><i class="dot" style="background:var(--accent)"></i>Programmato</span>
      <span class="row" style="gap:6px"><i class="dot ok"></i>Pubblicato</span>
      <span class="row" style="gap:6px"><i class="dot err"></i>Errore</span>
      <span class="row" style="gap:6px"><i class="dot" style="background:var(--live)"></i>Diretta</span>
      <span class="row" style="gap:6px"><i class="dot" style="background:var(--warn)"></i>Video programmato</span></div>`;

  const key = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  function events() {
    const map = new Map();
    const add = (date, ev) => { const k = key(new Date(date)); if (!map.has(k)) map.set(k, []); map.get(k).push({ ...ev, at: date }); };
    for (const p of posts) {
      add(p.scheduledAt && p.status === 'scheduled' ? p.scheduledAt : (p.publishedAt || p.createdAt), {
        cls: p.status === 'scheduled' || p.status === 'draft' ? '' : p.status, kind: 'post', obj: p,
        label: `${p.targets.slice(0, 3).map((t) => pf(t.provider, 'sm')).join('')}<span class="t">${esc(p.title || p.caption || 'Post')}</span>`,
      });
    }
    for (const v of vod) add(v.startAt, { cls: 'vod', kind: 'vod', obj: v, label: `${icon('film', 12)}<span class="t">${esc(v.title)}</span>` });
    for (const s of sessions) add(s.startedAt, { cls: 'stream', kind: 'stream', obj: s, label: `${icon('radio', 12)}<span class="t">${esc(s.name)} · ${fmt.dur(s.durationSec)}</span>` });
    for (const list of map.values()) list.sort((a, b) => a.at.localeCompare(b.at));
    return map;
  }

  function renderCal() {
    el.querySelector('#month').textContent = cursor.toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
    const evs = events();
    const start = new Date(cursor);
    start.setDate(1 - ((cursor.getDay() + 6) % 7)); // weeks start on Monday
    const days = [];
    for (let i = 0; i < 42; i++) { const d = new Date(start); d.setDate(start.getDate() + i); days.push(d); }
    el.querySelector('#cal').innerHTML = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'].map((d) => `<div class="dow">${d}</div>`).join('')
      + days.map((d) => {
        const list = evs.get(key(d)) || [];
        return `<div class="day ${d.getMonth() !== cursor.getMonth() ? 'other' : ''} ${key(d) === key(now) ? 'today' : ''}">
          <span class="num">${d.getDate()}</span>
          ${list.slice(0, 4).map((e, i) => `<div class="ev ${e.cls}" data-day="${key(d)}" data-i="${i}" title="${fmt.time(e.at)}">${e.label}</div>`).join('')}
          ${list.length > 4 ? `<div class="small muted" data-day="${key(d)}" data-i="all" style="cursor:pointer">+${list.length - 4} altri</div>` : ''}</div>`;
      }).join('');
    el.querySelectorAll('[data-day]').forEach((n) => { n.onclick = () => openDay(evs.get(n.dataset.day)); });
  }

  function openDay(list) {
    modal({
      title: fmt.date(list[0].at), wide: true,
      body: `<div class="list">${list.map((e) => {
        if (e.kind === 'post') {
          const p = e.obj;
          return `<div class="list-item"><span class="mono small">${fmt.time(e.at)}</span>${p.targets.map((t) => pf(t.provider, 'sm')).join('')}
            <span class="ellipsis" style="flex:1">${esc(p.title || p.caption || 'Post')}</span><span class="badge">${esc(p.status)}</span>
            ${p.status === 'scheduled' ? `<a class="btn sm" href="#/compose?edit=${p.id}">Modifica</a>` : `<a class="btn sm ghost" href="#/history?post=${p.id}">Dettagli</a>`}</div>`;
        }
        if (e.kind === 'vod') return `<div class="list-item"><span class="mono small">${fmt.time(e.at)}</span><span class="badge warn">Video programmato</span><span class="ellipsis" style="flex:1">${esc(e.obj.title)}</span><a class="btn sm ghost" href="#/vod">Apri</a></div>`;
        return `<div class="list-item"><span class="mono small">${fmt.time(e.at)}</span><span class="badge live">Diretta</span><span class="ellipsis" style="flex:1">${esc(e.obj.name)} · ${fmt.dur(e.obj.durationSec)}</span><a class="btn sm ghost" href="#/history?tab=streams">Dettagli</a></div>`;
      }).join('')}</div>`,
    });
    document.querySelectorAll('.modal a').forEach((a) => a.addEventListener('click', () => document.querySelector('.modal-back')?.remove()));
  }

  el.querySelector('#prev').onclick = () => { cursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1); renderCal(); };
  el.querySelector('#next').onclick = () => { cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1); renderCal(); };
  el.querySelector('#today').onclick = () => { cursor = new Date(now.getFullYear(), now.getMonth(), 1); renderCal(); };
  renderCal();
  ctx.on('post', (p) => { const i = posts.findIndex((x) => x.id === p.id); if (i >= 0) posts[i] = p; else posts.push(p); renderCal(); });
}
