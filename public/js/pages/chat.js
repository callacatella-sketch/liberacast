import { api, copyText, delegate, esc, fmt, icon, modal, pf, readForm, store, toast, toastErr } from '../core.js';

export const title = 'Chat unificata';

export async function render(el, ctx) {
  let data = await api('/api/chat');
  const overlayUrl = () => `${location.origin}/overlay/chat?token=${store.system.overlayToken}`;

  el.innerHTML = `
    <div class="page-head"><div><h1>Chat unificata</h1><p>Tutti i messaggi di Twitch e YouTube in un unico flusso, più un overlay per OBS.</p></div>
      <div class="actions" id="chat-ctl"></div></div>
    <div class="split">
      <div class="card">
        <div class="chat-feed" id="feed"></div>
        <form class="input-group" id="send" style="margin-top:10px">
          <input type="text" name="text" placeholder="Rispondi nella chat YouTube (serve un account YouTube collegato)…" autocomplete="off">
          <button class="btn primary" type="submit">${icon('send', 16)}</button>
        </form>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><h2>Sorgenti</h2><div class="actions"><button class="btn sm primary" id="add">${icon('plus', 15)} Aggiungi</button></div></div>
          <div id="sources"></div>
          <p class="small faint" style="margin:10px 0 0">La chat parte da sola quando vai in diretta. Twitch funziona senza chiavi; YouTube usa l'account Google collegato (quota API gratuita).</p></div>
        <div class="card"><div class="card-head"><h2>${icon('layers', 16)} Overlay per OBS</h2></div>
          <p class="small muted" style="margin:0 0 10px">In OBS: Sorgenti → + → Browser → incolla l'URL (larghezza 420, altezza 600). Sfondo trasparente.</p>
          <div class="input-group"><input type="text" readonly value="${esc(overlayUrl())}"><button class="btn icon" id="copy-ov">${icon('copy', 16)}</button>
            <a class="btn icon" href="${esc(overlayUrl())}" target="_blank" rel="noopener">${icon('external', 16)}</a></div>
          <p class="small muted" style="margin:14px 0 8px"><b>Pannello chat dentro OBS</b>: Pannelli → Pannelli browser personalizzati → incolla questo URL.</p>
          <div class="input-group"><input type="text" readonly id="dock-url" value="${esc(`${overlayUrl()}&dock=1`)}"><button class="btn icon" id="copy-dock">${icon('copy', 16)}</button></div>
          <button class="btn sm ghost" id="regen-ov" style="margin-top:8px">${icon('refresh', 14)} Rigenera link</button></div>
      </div>
    </div>`;

  const feed = el.querySelector('#feed');
  const msgHtml = (m) => `<div class="msg">${pf(m.platform, 'sm')}<div><span class="who" style="color:${esc(m.color || 'var(--text)')}">${esc(m.author)}</span>${m.badges?.length ? m.badges.map((b) => `<span class="badge" style="height:18px;margin-right:4px">${esc(b)}</span>`).join('') : ''}<span class="txt">${esc(m.text)}</span></div><span class="faint small right">${fmt.time(m.at)}</span></div>`;
  const renderFeed = () => {
    feed.innerHTML = data.messages.length ? data.messages.map(msgHtml).join('') : `<div class="empty">${icon('chat', 32)}<h3>Nessun messaggio</h3><p class="small">I messaggi appariranno qui in tempo reale.</p></div>`;
    feed.scrollTop = feed.scrollHeight;
  };
  const renderCtl = () => {
    el.querySelector('#chat-ctl').innerHTML = data.status.running
      ? `<span class="badge ok"><span class="dot ok"></span> Collegata</span><button class="btn" id="stop">${icon('stop', 15)} Scollega</button>`
      : `<span class="badge">Non collegata</span><button class="btn primary" id="start">${icon('play', 15)} Collega ora</button>`;
  };
  const renderSources = () => {
    const box = el.querySelector('#sources');
    box.innerHTML = data.sources.length ? `<div class="list">${data.sources.map((s) => {
      const acc = store.accounts.find((a) => a.id === s.accountId);
      return `<div class="list-item">${pf(s.platform)}<div class="ellipsis" style="flex:1"><b>${esc(s.platform === 'twitch' ? `#${s.channel}` : acc?.name || 'YouTube')}</b><div class="small muted">${s.platform === 'twitch' ? 'Twitch · lettura anonima' : 'YouTube · diretta attiva del canale'}</div></div>
        <button class="btn sm ghost icon" data-del="${s.id}">${icon('trash', 15)}</button></div>`;
    }).join('')}</div>` : '<p class="muted small" style="margin:0">Nessuna sorgente configurata.</p>';
  };
  renderFeed(); renderCtl(); renderSources();

  ctx.on('chat', (m) => {
    data.messages.push(m);
    if (data.messages.length === 1) return renderFeed();
    const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    feed.insertAdjacentHTML('beforeend', msgHtml(m));
    while (feed.children.length > 300) feed.firstElementChild.remove();
    if (atBottom) feed.scrollTop = feed.scrollHeight;
  });
  ctx.on('chat:status', (st) => { data.status = st; renderCtl(); });

  delegate(el, 'click', '#start', async () => { data.status = await api('/api/chat/start', { method: 'POST' }); renderCtl(); });
  delegate(el, 'click', '#stop', async () => { data.status = await api('/api/chat/stop', { method: 'POST' }); renderCtl(); });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    await api(`/api/chat/sources/${b.dataset.del}`, { method: 'DELETE' });
    data = await api('/api/chat');
    renderSources();
  });
  el.querySelector('#copy-ov').onclick = () => copyText(overlayUrl());
  el.querySelector('#copy-dock').onclick = () => copyText(`${overlayUrl()}&dock=1`);
  el.querySelector('#regen-ov').onclick = async () => {
    const r = await api('/api/settings/overlay-token', { method: 'POST' });
    store.system.overlayToken = r.overlayToken;
    el.querySelector('#copy-ov').previousElementSibling.value = overlayUrl();
    el.querySelector('#dock-url').value = `${overlayUrl()}&dock=1`;
    el.querySelector('a[target=_blank]').href = overlayUrl();
    toast('Link overlay rigenerato: aggiornalo in OBS', 'ok');
  };
  el.querySelector('#send').onsubmit = async (e) => {
    e.preventDefault();
    const inp = e.target.text;
    try { await api('/api/chat/send', { method: 'POST', body: { text: inp.value } }); inp.value = ''; } catch (err) { toastErr(err); }
  };
  el.querySelector('#add').onclick = () => {
    const yt = store.accounts.filter((a) => a.provider === 'youtube');
    modal({
      title: 'Aggiungi sorgente chat',
      body: `<label class="field">Piattaforma<select name="platform"><option value="twitch">Twitch</option><option value="youtube" ${yt.length ? '' : 'disabled'}>YouTube${yt.length ? '' : ' (collega prima un account YouTube)'}</option></select></label>
        <label class="field" data-f="twitch">Canale Twitch<input type="text" name="channel" placeholder="nomecanale"></label>
        <label class="field" data-f="youtube" hidden>Account YouTube<select name="accountId">${yt.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></label>`,
      actions: [{ label: 'Annulla' }, { label: 'Aggiungi', kind: 'primary', onClick: async ({ el: m }) => {
        await api('/api/chat/sources', { method: 'POST', body: readForm(m) });
        data = await api('/api/chat');
        renderSources();
      } }],
    }).el.querySelector('[name=platform]').onchange = (e) => {
      const box = e.target.closest('.modal');
      box.querySelector('[data-f=twitch]').hidden = e.target.value !== 'twitch';
      box.querySelector('[data-f=youtube]').hidden = e.target.value !== 'youtube';
    };
  };
}
