import { api, copyText, delegate, esc, fmt, icon, loadBase, store, toast, toastErr } from '../core.js';

export const title = 'Impostazioni';

export async function render(el, ctx) {
  const { settings, oauthApps } = await api('/api/settings');
  const logs = await api('/api/logs');
  let slots = [...(settings.queueSlots || [])];
  const zones = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [settings.timezone];

  el.innerHTML = `
    <div class="page-head"><div><h1>Impostazioni</h1><p>Configurazione di questa istanza di LiberaCast.</p></div></div>
    <div class="grid g2" style="align-items:start">
      <form class="card stack" id="general"><div class="card-head"><h2>${icon('sliders', 16)} Generale</h2></div>
        <label class="field">URL pubblico dell'istanza <span class="hint">Es. https://live.tuodominio.it. Serve per OAuth da remoto e per Instagram/Threads, che scaricano i media dal tuo server. Lascia vuoto se usi solo localhost.</span>
          <input type="url" name="publicUrl" value="${esc(settings.publicUrl)}" placeholder="https://…"></label>
        <label class="field">Fuso orario per la coda<select name="timezone">${zones.map((z) => `<option ${z === settings.timezone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
        <div class="field"><span>Slot della coda <span class="hint">"Aggiungi alla coda" usa il primo orario libero</span></span>
          <div class="chips" id="slots"></div>
          <div class="input-group" style="max-width:240px"><input type="time" id="slot-in"><button class="btn" type="button" id="slot-add">${icon('plus', 15)}</button></div></div>
        <label class="field">Percorso FFmpeg <span class="hint">Rilevato: ${esc(store.system.ffmpeg || 'NON TROVATO')}</span><input type="text" name="ffmpegPath" value="${esc(settings.ffmpegPath)}" placeholder="ffmpeg (dal PATH)"></label>
        <label class="check"><input type="checkbox" name="chatAutoStart" ${settings.chatAutoStart !== false ? 'checked' : ''}> Avvia la chat unificata automaticamente quando vai in diretta</label>
        <div class="grid g2">
          <label class="field">Versione Graph API (Meta)<input type="text" name="graphVersion" value="${esc(settings.graphVersion)}"></label>
          <label class="field">Versione API LinkedIn<input type="text" name="linkedinVersion" value="${esc(settings.linkedinVersion)}"></label>
        </div>
        <button class="btn primary" type="submit">Salva</button>
      </form>

      <div class="stack">
        <div class="card"><div class="card-head"><h2>${icon('key', 16)} App OAuth</h2></div>
          <p class="small muted" style="margin:0 0 12px">Per YouTube, TikTok, X e LinkedIn crei una <b>tua</b> app sviluppatore gratuita: nessun intermediario, nessun limite imposto da terzi. Copia l'URL di reindirizzamento nella console della piattaforma.</p>
          ${oauthApps.map((a) => `<details class="opts" data-app="${a.id}" ${ctx.params.app === a.id ? 'open' : ''}><summary>${a.configured ? `<span class="badge ok">${icon('check', 12)}</span>` : '<span class="badge">○</span>'} ${esc(a.label)}<a class="right small" href="${esc(a.console)}" target="_blank" rel="noopener">Console ${icon('external', 12)}</a></summary><div>
            ${a.redirectUris.map((u) => `<label class="field">URL di reindirizzamento<div class="input-group"><input type="text" readonly value="${esc(u)}"><button class="btn icon" type="button" data-copy="${esc(u)}">${icon('copy', 15)}</button></div></label>`).join('')}
            <label class="field">Client ID${a.id === 'tiktok' ? ' (Client key)' : ''}<input type="text" name="clientId" value="${esc(settings.oauth?.[a.id]?.clientId || '')}" autocomplete="off"></label>
            <label class="field">Client Secret<input type="password" name="clientSecret" value="${esc(settings.oauth?.[a.id]?.clientSecret || '')}" autocomplete="off"></label>
            <span class="small faint">Permessi richiesti: <span class="mono">${esc(a.scopes.join(' '))}</span></span>
            <button class="btn sm primary" type="button" data-save-app>Salva ${esc(a.label)}</button>
          </div></details>`).join('')}
        </div>
        <form class="card stack" id="pw"><div class="card-head"><h2>${icon('shield', 16)} Password</h2></div>
          <label class="field">Password attuale<input type="password" name="current" autocomplete="current-password"></label>
          <label class="field">Nuova password<input type="password" name="next" minlength="8" autocomplete="new-password"></label>
          <button class="btn" type="submit">Cambia password</button></form>
      </div>
    </div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h2>${icon('list', 16)} Registro</h2><span class="small muted right">ultimi ${logs.length} eventi</span></div>
      <pre class="code" id="logs" style="max-height:360px;overflow:auto;white-space:pre-wrap">${logs.slice().reverse().map((l) => `${fmt.dt(l.t)}  ${l.level.toUpperCase().padEnd(5)} ${esc(l.scope)}: ${esc(l.message)}`).join('\n') || 'Nessun evento.'}</pre></div>`;

  const renderSlots = () => {
    el.querySelector('#slots').innerHTML = slots.length
      ? slots.sort().map((s) => `<span class="badge">${icon('clock', 12)} ${esc(s)} <a href="#" data-rm-slot="${esc(s)}" style="color:inherit">${icon('x', 12)}</a></span>`).join('')
      : '<span class="small muted">Nessuno slot</span>';
  };
  renderSlots();
  el.querySelector('#slot-add').onclick = () => {
    const v = el.querySelector('#slot-in').value;
    if (v && !slots.includes(v)) { slots.push(v); renderSlots(); }
  };
  delegate(el, 'click', '[data-rm-slot]', (e, a) => { e.preventDefault(); slots = slots.filter((s) => s !== a.dataset.rmSlot); renderSlots(); });
  delegate(el, 'click', '[data-copy]', (_e, b) => copyText(b.dataset.copy));

  el.querySelector('#general').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/settings', { method: 'PATCH', body: {
        publicUrl: f.publicUrl.value, timezone: f.timezone.value, ffmpegPath: f.ffmpegPath.value.trim(),
        chatAutoStart: f.chatAutoStart.checked, queueSlots: slots, graphVersion: f.graphVersion.value.trim(), linkedinVersion: f.linkedinVersion.value.trim(),
      } });
      await loadBase();
      toast('Impostazioni salvate', 'ok');
    } catch (err) { toastErr(err); }
  };
  delegate(el, 'click', '[data-save-app]', async (_e, b) => {
    const box = b.closest('[data-app]');
    try {
      await api('/api/settings', { method: 'PATCH', body: { oauth: { [box.dataset.app]: {
        clientId: box.querySelector('[name=clientId]').value, clientSecret: box.querySelector('[name=clientSecret]').value,
      } } } });
      await loadBase();
      toast('App OAuth salvata: ora puoi collegare gli account', 'ok');
    } catch (err) { toastErr(err); }
  });
  el.querySelector('#pw').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/password', { method: 'POST', body: { current: e.target.current.value, next: e.target.next.value } });
      e.target.reset();
      toast('Password aggiornata', 'ok');
    } catch (err) { toastErr(err); }
  };
}
