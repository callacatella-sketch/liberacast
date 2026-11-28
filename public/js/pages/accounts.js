// Social accounts & profiles (an Upload-Post "profile" = a brand/client with its own set of accounts).
import {
  api, confirmDialog, delegate, esc, fmt, icon, modal, pf, readForm, refreshAccounts, store, toast, toastErr,
} from '../core.js';

export const title = 'Account social';

export async function render(el, ctx) {
  if (ctx.params.connected) toast(`Account collegato: ${ctx.params.connected}`, 'ok');
  if (ctx.params.error) toast(ctx.params.error, 'err', 9000);
  if (ctx.params.connected || ctx.params.error) history.replaceState(null, '', '#/accounts');
  await refreshAccounts();
  let profile = store.profiles[0]?.id;

  el.innerHTML = `
    <div class="page-head"><div><h1>Account social</h1><p>Collega i tuoi account con le API ufficiali. I token restano cifrati sul tuo server: nessun intermediario.</p></div>
      <div class="actions"><div class="tabs" id="profiles"></div><button class="btn" id="new-prof">${icon('plus', 15)} Profilo</button></div></div>
    <div class="split">
      <div class="card"><div class="card-head"><h2>Account collegati</h2><span class="small muted right" id="prof-note"></span></div><div id="list"></div></div>
      <div class="card"><div class="card-head"><h2>Collega una piattaforma</h2></div><div class="stack" id="providers"></div></div>
    </div>`;

  const renderProfiles = () => {
    el.querySelector('#profiles').innerHTML = store.profiles.map((p) => `<button data-prof="${p.id}" class="${p.id === profile ? 'active' : ''}">${esc(p.name)} (${store.accounts.filter((a) => a.profileId === p.id).length})</button>`).join('');
    el.querySelector('#prof-note').innerHTML = store.profiles.length > 1 ? `Profilo: <b>${esc(store.profiles.find((p) => p.id === profile)?.name)}</b> <a href="#" id="del-prof">elimina</a>` : 'Usa i profili per separare brand o clienti';
  };

  const renderList = () => {
    const accs = store.accounts.filter((a) => a.profileId === profile);
    el.querySelector('#list').innerHTML = accs.length ? `<div class="list">${accs.map((a) => {
      const p = store.providers.find((x) => x.id === a.provider);
      return `<div class="list-item" data-id="${a.id}">
        <div class="avatar-wrap">${a.avatar ? `<img class="avatar" src="${esc(a.avatar)}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar" style="display:grid;place-items:center">${icon('users', 16)}</span>`}${pf(a.provider, 'sm')}</div>
        <div class="ellipsis" style="flex:1"><b>${esc(a.name)}</b>${a.handle ? ` <span class="muted small">@${esc(a.handle.replace(/^@/, ''))}</span>` : ''}
          <div class="small muted">${esc(p?.name || a.provider)} · ${a.auth === 'oauth' ? 'OAuth' : 'credenziali'} · collegato ${fmt.ago(a.createdAt)}${a.meta?.tokenExpiresAt ? ` · <span style="color:${new Date(a.meta.tokenExpiresAt) - Date.now() < 7 * 86400000 ? 'var(--err)' : 'inherit'}">rinnova l'accesso entro il ${fmt.date(a.meta.tokenExpiresAt)}</span>` : ''}</div>
          ${a.status === 'error' ? `<div class="small" style="color:var(--err)">${esc(a.lastError)}</div>` : ''}</div>
        <span class="badge ${a.status === 'error' ? 'err' : 'ok'}">${a.status === 'error' ? 'Errore' : 'Attivo'}</span>
        ${store.profiles.length > 1 ? `<select data-move style="width:auto">${store.profiles.map((pp) => `<option value="${pp.id}" ${pp.id === a.profileId ? 'selected' : ''}>${esc(pp.name)}</option>`).join('')}</select>` : ''}
        <button class="btn sm ghost icon" data-verify title="Verifica connessione">${icon('refresh', 15)}</button>
        <button class="btn sm ghost icon" data-del title="Scollega">${icon('trash', 15)}</button></div>`;
    }).join('')}</div>` : `<div class="empty">${icon('users', 32)}<h3>Nessun account in questo profilo</h3><p class="small">Scegli una piattaforma qui a destra.</p></div>`;
  };

  const renderProviders = () => {
    el.querySelector('#providers').innerHTML = store.providers.map((p) => {
      const n = store.accounts.filter((a) => a.provider === p.id && a.profileId === profile).length;
      const kinds = [p.supports.video && 'video', p.supports.image && 'foto', p.supports.text && 'testo'].filter(Boolean).join(' · ');
      const needsApp = p.auth === 'oauth' && !p.oauthReady;
      return `<div class="row" style="gap:12px">${pf(p.id)}<div class="ellipsis" style="flex:1"><b>${esc(p.name)}</b>${n ? ` <span class="badge ok">${n}</span>` : ''}<div class="small muted">${kinds}${needsApp ? ' · <span style="color:var(--warn)">serve configurare l\'app</span>' : ''}</div></div>
        <button class="btn sm ${needsApp ? '' : 'primary'}" data-connect="${p.id}">${needsApp ? 'Configura' : 'Collega'}</button></div>`;
    }).join('');
  };

  const renderAll = () => { renderProfiles(); renderList(); renderProviders(); };
  renderAll();
  ctx.on('accounts:loaded', renderAll);

  delegate(el, 'click', '[data-prof]', (_e, b) => { profile = b.dataset.prof; renderAll(); });
  delegate(el, 'click', '#del-prof', async (e) => {
    e.preventDefault();
    if (!await confirmDialog('Eliminare questo profilo? Deve essere vuoto.', { danger: true, ok: 'Elimina' })) return;
    try { await api(`/api/profiles/${profile}`, { method: 'DELETE' }); await refreshAccounts(); profile = store.profiles[0]?.id; renderAll(); } catch (err) { toastErr(err); }
  });
  el.querySelector('#new-prof').onclick = () => modal({
    title: 'Nuovo profilo', body: '<p class="small muted" style="margin:0">Un profilo raggruppa account di un brand o di un cliente (es. "Studio", "Cliente Rossi"). Nell\'API si indica con il nome.</p><label class="field">Nome<input type="text" name="name"></label>',
    actions: [{ label: 'Annulla' }, { label: 'Crea', kind: 'primary', onClick: async ({ el: m }) => {
      const p = await api('/api/profiles', { method: 'POST', body: { name: m.querySelector('[name=name]').value } });
      await refreshAccounts(); profile = p.id; renderAll();
    } }],
  });
  const accId = (b) => b.closest('[data-id]').dataset.id;
  delegate(el, 'click', '[data-verify]', async (_e, b) => {
    const a = await api(`/api/accounts/${accId(b)}/verify`, { method: 'POST' });
    toast(a.status === 'ok' ? 'Connessione verificata' : `Errore: ${a.lastError}`, a.status === 'ok' ? 'ok' : 'err');
    await refreshAccounts(); renderAll();
  });
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    if (!await confirmDialog('L\'account verrà scollegato e i suoi token eliminati da questo server.', { title: 'Scollegare l\'account?', danger: true, ok: 'Scollega' })) return;
    await api(`/api/accounts/${accId(b)}`, { method: 'DELETE' });
    await refreshAccounts(); renderAll();
  });
  delegate(el, 'change', '[data-move]', async (_e, s) => {
    await api(`/api/accounts/${accId(s)}`, { method: 'PATCH', body: { profileId: s.value } });
    await refreshAccounts(); renderAll();
  });
  delegate(el, 'click', '[data-connect]', (_e, b) => connect(store.providers.find((p) => p.id === b.dataset.connect)));

  function connect(p) {
    if (p.auth === 'oauth') {
      if (p.oauthReady) { location.href = `/oauth/${p.id}/start?profileId=${encodeURIComponent(profile)}`; return; }
      modal({
        title: `Configura ${p.name}`,
        body: `<div class="callout">${icon('info')}<div>${esc(p.help)}</div></div>
          <p class="small" style="margin:0">Per ${esc(p.name)} serve una tua app sviluppatore gratuita (così non dipendi da nessun servizio esterno). Inserisci Client ID e Client Secret in <b>Impostazioni → App OAuth</b>, registrando questo URL di reindirizzamento:</p>
          <pre class="code">${esc(p.redirectUri)}</pre>`,
        actions: [{ label: 'Chiudi' }, { label: 'Vai alle Impostazioni', kind: 'primary', onClick: () => { location.hash = `#/settings?app=${p.oauthApp}`; } }],
      });
      return;
    }
    modal({
      title: `Collega ${p.name}`,
      body: `<div class="callout">${icon('info')}<div>${esc(p.help)}</div></div>
        ${p.fields.map((f) => f.choices
          ? `<label class="field">${esc(f.label)}<select name="${f.key}">${f.choices.map(([v, l]) => `<option value="${esc(v)}" ${v === f.default ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
          : `<label class="field">${esc(f.label)}<input type="${f.secret ? 'password' : 'text'}" name="${f.key}" value="${esc(f.default || '')}" autocomplete="off"></label>`).join('')}
        <p class="small faint" style="margin:0">Le credenziali vengono verificate subito e salvate cifrate (AES-256-GCM) sul tuo server.</p>`,
      actions: [{ label: 'Annulla' }, { label: 'Verifica e collega', kind: 'primary', onClick: async ({ el: m }) => {
        const a = await api('/api/accounts', { method: 'POST', body: { provider: p.id, profileId: profile, credentials: readForm(m) } });
        toast(`Collegato: ${a.name}`, 'ok');
        await refreshAccounts(); renderAll();
      } }],
    });
  }
}
