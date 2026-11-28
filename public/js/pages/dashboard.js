import { api, esc, fmt, icon, pf, store } from '../core.js';

export const title = 'Panoramica';

export async function render(el, ctx) {
  const [stats, posts, vod, logs, dests] = await Promise.all([
    api('/api/stats'), api('/api/posts?status=scheduled'), api('/api/vod'), api('/api/logs'), api('/api/destinations'),
  ]);
  const upcomingVod = vod.filter((v) => v.status === 'scheduled');
  const checklist = [
    [dests.length > 0, 'Aggiungi almeno una destinazione live', '#/live'],
    [store.accounts.length > 0, 'Collega un account social per pubblicare', '#/accounts'],
    [!!store.system.ffmpeg, 'FFmpeg rilevato sul server', '#/settings'],
  ];
  const setupDone = checklist.every(([ok]) => ok);

  el.innerHTML = `
    <div class="page-head"><div><h1>Panoramica</h1><p>Trasmetti ovunque e pubblica su tutti i social, senza abbonamenti.</p></div>
      <div class="actions"><a class="btn" href="#/compose">${icon('pen', 16)} Nuovo post</a><a class="btn primary" href="#/live">${icon('radio', 16)} Vai in diretta</a></div></div>
    <div id="live-card"></div>
    <div class="grid g4" style="margin-top:16px">
      ${tile(stats.streams30d, 'Dirette negli ultimi 30 giorni', 'radio')}
      ${tile(`${stats.hoursLive30d} h`, 'Ore in diretta (30 giorni)', 'clock')}
      ${tile(stats.postsPublished, `Post pubblicati${stats.postsFailed ? ` · ${stats.postsFailed} falliti` : ''}`, 'send')}
      ${tile(stats.scheduled + upcomingVod.length, 'Contenuti programmati', 'calendar')}
    </div>
    <div class="split" style="margin-top:16px">
      <div class="stack">
        ${setupDone ? '' : `<div class="card"><div class="card-head"><h2>Primi passi</h2></div><div class="list">${checklist.map(([ok, label, href]) => `
          <a class="list-item" href="${href}" style="color:inherit;text-decoration:none">${ok ? `<span class="badge ok">${icon('check', 14)}</span>` : '<span class="badge">○</span>'}<span>${label}</span><span class="right faint">${icon('chevR', 16)}</span></a>`).join('')}</div></div>`}
        <div class="card"><div class="card-head"><h2>In programma</h2><div class="actions"><a class="btn sm ghost" href="#/calendar">Calendario ${icon('chevR', 14)}</a></div></div>
          ${upcoming(posts, upcomingVod)}</div>
      </div>
      <div class="card"><div class="card-head"><h2>Attività</h2><span class="faint small right">${icon('activity', 14)}</span></div>
        <div class="list" id="activity">${logs.slice(-10).reverse().map(logRow).join('') || '<p class="muted small">Nessuna attività ancora.</p>'}</div></div>
    </div>`;

  const renderLive = () => {
    const stream = store.streams[0];
    const items = store.streams.map((s) => ({ s, st: store.live[s.id] })).filter((x) => x.st && x.st.status !== 'offline');
    const card = el.querySelector('#live-card');
    if (!items.length) {
      card.innerHTML = `<div class="card row wrap" style="gap:16px">
        <span class="pf lg" style="background:var(--panel-2);color:var(--muted)">${icon('radio', 20)}</span>
        <div style="flex:1;min-width:220px"><h2>Nessuna diretta in corso</h2><p class="muted small" style="margin:4px 0 0">Imposta OBS su <span class="mono">${esc(`rtmp://${location.hostname}:${store.system.rtmpPort}/live`)}</span> con la chiave di "${esc(stream?.name || '')}", oppure usa lo Studio nel browser.</p></div>
        <a class="btn" href="#/studio">${icon('video', 16)} Studio</a><a class="btn" href="#/live">${icon('key', 16)} Chiave stream</a></div>`;
      return;
    }
    card.innerHTML = items.map(({ s, st }) => {
      const outs = Object.values(st.outputs || {});
      const on = outs.filter((o) => o.status === 'live').length;
      return `<a class="card row wrap" href="#/live?stream=${s.id}" style="gap:16px;color:inherit;text-decoration:none;border-color:var(--live)">
        <span class="badge live">● LIVE</span><div style="flex:1;min-width:200px"><h2>${esc(s.name)}</h2>
        <p class="muted small" style="margin:4px 0 0">${esc(st.ingest?.video || 'In attesa del segnale')} · ${fmt.kbps(st.ingest?.bitrateKbps)} · sorgente: ${esc(st.source)}</p></div>
        <div class="stat" style="text-align:right"><span class="v mono">${fmt.dur((Date.now() - new Date(st.startedAt)) / 1000)}</span><span class="l">${on}/${outs.length} destinazioni attive</span></div></a>`;
    }).join('');
  };
  renderLive();
  ctx.on('live', renderLive);
  const t = setInterval(renderLive, 1000);
  ctx.onCleanup(() => clearInterval(t));
  ctx.on('log', (entry) => {
    const list = el.querySelector('#activity');
    if (!list) return;
    list.insertAdjacentHTML('afterbegin', logRow(entry));
    while (list.children.length > 10) list.lastElementChild.remove();
  });
}

const tile = (v, l, ic) => `<div class="card"><div class="row"><div class="stat"><span class="v">${esc(v)}</span><span class="l">${esc(l)}</span></div><span class="right faint">${icon(ic, 22)}</span></div></div>`;

function logRow(e) {
  const cls = { error: 'err', warn: 'warn' }[e.level] || 'ok';
  return `<div class="list-item small"><span class="dot ${cls}"></span><span class="ellipsis" style="flex:1" title="${esc(e.message)}"><b>${esc(e.scope)}</b> · ${esc(e.message)}</span><span class="faint">${fmt.time(e.t)}</span></div>`;
}

function upcoming(posts, vod) {
  const rows = [
    ...posts.map((p) => ({ at: p.scheduledAt, html: `${p.targets.slice(0, 4).map((t) => pf(t.provider, 'sm')).join('')}<span class="ellipsis" style="flex:1">${esc(p.caption || p.title || 'Post senza testo')}</span>` })),
    ...vod.map((v) => ({ at: v.startAt, html: `<span class="badge warn">${icon('film', 12)} Live programmata</span><span class="ellipsis" style="flex:1">${esc(v.title)}</span>` })),
  ].sort((a, b) => a.at.localeCompare(b.at)).slice(0, 8);
  if (!rows.length) return '<p class="muted small" style="margin:0">Niente in programma. <a href="#/compose">Programma un post</a> o <a href="#/vod">una diretta registrata</a>.</p>';
  return `<div class="list">${rows.map((r) => `<div class="list-item">${r.html}<span class="faint small">${fmt.dt(r.at)}</span></div>`).join('')}</div>`;
}
