import { api, confirmDialog, copyText, delegate, esc, fmt, icon, modal, store } from '../core.js';

export const title = 'API e automazioni';

export async function render(el) {
  let keys = await api('/api/apikeys');
  const base = location.origin;
  const firstAcc = store.accounts[0];
  const ex = {
    upload: `curl -X POST ${base}/api/v1/upload \\
  -H "Authorization: Bearer $LIBERACAST_API_KEY" \\
  -F "file=@/percorso/video.mp4" \\
  -F "title=Il mio video" \\
  -F "caption=Nuovo devlog! #indiedev" \\
  -F "platforms[]=youtube" -F "platforms[]=tiktok" -F "platforms[]=bluesky" \\
  -F "profile=Principale" \\
  -F "scheduled_at=2026-12-01T18:00:00+01:00"`,
    post: `curl -X POST ${base}/api/posts \\
  -H "Authorization: Bearer $LIBERACAST_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"caption":"Solo testo su più social","targets":[{"accountId":"${firstAcc?.id || 'ID_ACCOUNT'}"}],"queue":true}'`,
    live: `# Stato delle dirette
curl -H "Authorization: Bearer $LIBERACAST_API_KEY" ${base}/api/live

# Spegnere/accendere una destinazione durante la diretta
curl -X PATCH ${base}/api/destinations/ID_DESTINAZIONE \\
  -H "Authorization: Bearer $LIBERACAST_API_KEY" -H "Content-Type: application/json" \\
  -d '{"enabled":false}'

# Mandare in onda un video della libreria (Upload & Stream)
curl -X POST ${base}/api/vod -H "Authorization: Bearer $LIBERACAST_API_KEY" -H "Content-Type: application/json" \\
  -d '{"mediaId":"ID_VIDEO","streamId":"${store.streams[0]?.id || 'ID_STREAM'}","startAt":"2026-12-01T18:00:00+01:00"}'`,
  };

  el.innerHTML = `
    <div class="page-head"><div><h1>API e automazioni</h1><p>Tutto ciò che fai dalla dashboard si può automatizzare: n8n, Make, Zapier, script o il tuo gestionale.</p></div>
      <div class="actions"><button class="btn primary" id="new-key">${icon('plus', 15)} Nuova chiave API</button></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h2>${icon('key', 16)} Chiavi API</h2></div><div id="keys"></div></div>
    <div class="grid g2" style="align-items:start">
      ${[['Carica e pubblica un video (stile Upload-Post)', ex.upload], ['Post JSON con coda automatica', ex.post], ['Controllo della diretta', ex.live]].map(([t, c]) => `
        <div class="card"><div class="card-head"><h3>${t}</h3><div class="actions"><button class="btn sm ghost" data-copy="${esc(c)}">${icon('copy', 14)} Copia</button></div></div><pre class="code">${esc(c)}</pre></div>`).join('')}
      <div class="card"><div class="card-head"><h3>Endpoint principali</h3></div><table class="table small"><tbody>
        ${[['GET', '/api/accounts', 'Account collegati'], ['GET', '/api/posts', 'Post e stato per piattaforma'], ['POST', '/api/posts', 'Crea/programma un post'], ['POST', '/api/v1/upload', 'Upload multipart + pubblicazione'],
          ['GET', '/api/media', 'Libreria'], ['POST', '/api/media/:id/clip', 'Crea clip (mode: original | crop916 | blur916)'], ['GET', '/api/live', 'Stato dirette e destinazioni'],
          ['POST', '/api/vod', 'Programma un video in diretta'], ['GET', '/api/events', 'Stream SSE di tutti gli eventi']]
          .map(([m, p, d]) => `<tr><td><span class="badge ${m === 'GET' ? 'ok' : 'accent'}">${m}</span></td><td class="mono">${p}</td><td class="muted">${d}</td></tr>`).join('')}
      </tbody></table><p class="small faint" style="margin:10px 0 0">Autenticazione: header <span class="mono">Authorization: Bearer &lt;chiave&gt;</span> (accettato anche <span class="mono">Apikey &lt;chiave&gt;</span>).</p></div>
    </div>`;

  const renderKeys = () => {
    el.querySelector('#keys').innerHTML = keys.length ? `<table class="table"><thead><tr><th>Nome</th><th>Prefisso</th><th>Creata</th><th>Ultimo uso</th><th></th></tr></thead><tbody>
      ${keys.map((k) => `<tr><td>${esc(k.name)}</td><td class="mono">${esc(k.prefix)}…</td><td>${fmt.dt(k.createdAt)}</td><td>${k.lastUsedAt ? fmt.ago(k.lastUsedAt) : 'mai'}</td>
        <td style="text-align:right"><button class="btn sm ghost icon" data-del="${k.id}">${icon('trash', 15)}</button></td></tr>`).join('')}</tbody></table>`
      : '<p class="muted small" style="margin:0">Nessuna chiave. Creane una per usare l\'API da script o da n8n/Make.</p>';
  };
  renderKeys();

  delegate(el, 'click', '[data-copy]', (_e, b) => copyText(b.dataset.copy));
  delegate(el, 'click', '[data-del]', async (_e, b) => {
    if (!await confirmDialog('Gli script che usano questa chiave smetteranno di funzionare.', { title: 'Revocare la chiave?', danger: true, ok: 'Revoca' })) return;
    await api(`/api/apikeys/${b.dataset.del}`, { method: 'DELETE' });
    keys = await api('/api/apikeys');
    renderKeys();
  });
  el.querySelector('#new-key').onclick = () => modal({
    title: 'Nuova chiave API', body: '<label class="field">Nome<input type="text" name="name" placeholder="Es. n8n"></label>',
    actions: [{ label: 'Annulla' }, { label: 'Crea', kind: 'primary', onClick: async ({ el: m }) => {
      const k = await api('/api/apikeys', { method: 'POST', body: { name: m.querySelector('[name=name]').value } });
      keys = await api('/api/apikeys');
      renderKeys();
      modal({
        title: 'Copia la chiave adesso',
        body: `<div class="callout warn">${icon('alert')}<div>Per sicurezza la chiave viene mostrata una sola volta.</div></div>
          <div class="input-group"><input type="text" readonly value="${esc(k.key)}"><button class="btn" id="cp">${icon('copy', 15)} Copia</button></div>`,
      }).el.querySelector('#cp').onclick = () => copyText(k.key);
    } }],
  });
}
