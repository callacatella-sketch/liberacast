// Composer: one post → many platforms, with per-platform overrides and scheduling.
import {
  api, copyText, delegate, esc, fmt, icon, modal, optionControl, pf, store, toast, toastErr, upload,
} from '../core.js';

export const title = 'Crea post';

export async function render(el, ctx) {
  let media = await api('/api/media');
  const editing = ctx.params.edit ? await api(`/api/posts/${ctx.params.edit}`).catch(() => null) : null;
  const queueNext = (await api('/api/queue/next')).at;
  const st = {
    mediaIds: editing?.mediaIds || (ctx.params.media ? [ctx.params.media] : []),
    caption: editing?.caption || '', title: editing?.title || '', firstComment: editing?.firstComment || '',
    targets: Object.fromEntries((editing?.targets || []).map((t) => [t.accountId, { options: t.options || {}, caption: t.caption || '', title: t.title || '' }])),
    when: editing?.scheduledAt ? 'at' : 'now',
    at: editing?.scheduledAt ? fmt.localInput(editing.scheduledAt) : fmt.localInput(new Date(Date.now() + 3600000)),
    profile: 'all', uploading: null,
    creator: {}, // TikTok creator_info per account id: { loading } | { info } | { error }
  };
  const prov = (id) => store.providers.find((p) => p.id === id);
  const selMedia = () => st.mediaIds.map((id) => media.find((m) => m.id === id)).filter(Boolean);
  const compatible = (acc) => {
    const p = prov(acc.provider);
    const ms = selMedia();
    if (!ms.length) return p.supports.text;
    if (ms.some((m) => m.type === 'video')) return p.supports.video;
    return p.supports.image;
  };

  el.innerHTML = `
    <div class="page-head"><div><h1>${editing ? 'Modifica post programmato' : 'Crea post'}</h1><p>Scrivi una volta, pubblica ovunque. Ogni piattaforma riceve il formato giusto tramite le sue API ufficiali.</p></div></div>
    <div class="split">
      <div class="stack">
        <div class="card"><div class="card-head"><h2>1 · Contenuto</h2></div><div class="stack">
          <div id="media-box"></div>
          <label class="field">Titolo <span class="hint">Usato da YouTube e come titolo dei video. Se vuoto, si usa la prima riga del testo.</span><input type="text" id="f-title" maxlength="100" value="${esc(st.title)}"></label>
          <label class="field">Testo / descrizione<textarea id="f-caption" rows="7" placeholder="Scrivi il testo del post… #hashtag e link vengono riconosciuti dove supportato.">${esc(st.caption)}</textarea></label>
          <div id="counters" class="chips"></div>
          <label class="field">Primo commento <span class="hint">Pubblicato subito dopo il post su YouTube, Instagram, Facebook, Threads e X. Ottimo per i link.</span><input type="text" id="f-comment" value="${esc(st.firstComment)}"></label>
        </div></div>
        <div class="card"><div class="card-head"><h2>2 · Dove pubblicare</h2><div class="actions" id="prof-tabs"></div></div><div id="accounts"></div></div>
        <div class="card" id="opts-card"><div class="card-head"><h2>3 · Opzioni per piattaforma</h2></div><div id="opts"></div></div>
        <div class="card"><div class="card-head"><h2>4 · Quando</h2></div>
          <div class="radio-cards">
            <label><input type="radio" name="when" value="now" ${st.when === 'now' ? 'checked' : ''}><div><b>Subito</b><small>Pubblica ora</small></div></label>
            <label><input type="radio" name="when" value="at" ${st.when === 'at' ? 'checked' : ''}><div><b>Programma</b><small>Scegli data e ora</small></div></label>
            <label><input type="radio" name="when" value="queue"><div><b>In coda</b><small>${queueNext ? `Prossimo slot: ${fmt.dt(queueNext)}` : 'Configura gli slot in Impostazioni'}</small></div></label>
            <label><input type="radio" name="when" value="draft"><div><b>Bozza</b><small>Salva senza pubblicare</small></div></label>
          </div>
          <label class="field" id="at-field" style="margin-top:12px" ${st.when === 'at' ? '' : 'hidden'}>Data e ora (${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)})<input type="datetime-local" id="f-at" value="${st.at}"></label>
        </div>
      </div>
      <div class="stack" style="position:sticky;top:76px">
        <div class="card"><div class="card-head"><h2>Anteprima</h2></div><div class="post-preview"><div class="pp-head" id="pp-head"></div><div id="pp-media"></div><div id="pp-rest"></div></div></div>
        <div id="tt-declare" class="small muted tt-declare" hidden></div>
        <span id="submit-wrap" style="display:block"><button class="btn primary lg block" id="submit">${icon('send', 18)} Pubblica</button></span>
        <div id="tt-issues" class="small tt-issues"></div>
        <details class="opts"><summary>${icon('code', 16)} Equivalente API (cURL)</summary><div><pre class="code" id="curl"></pre><button class="btn sm" id="copy-curl">${icon('copy', 14)} Copia</button></div></details>
      </div>
    </div>`;

  // ---------------------------------------------------------------- media
  function renderMedia() {
    const box = el.querySelector('#media-box');
    const ms = selMedia();
    box.innerHTML = `<div class="chips">${ms.map((m) => `<div class="media-chip">${m.hasThumb ? `<img src="/media/${m.id}/thumb" alt="">` : `<span class="ph">${icon(m.type === 'image' ? 'image' : 'film', 16)}</span>`}
        <div class="ellipsis small"><b class="ellipsis" style="display:block">${esc(m.title)}</b><span class="muted">${m.type === 'video' ? fmt.dur(m.duration) : m.type} · ${fmt.bytes(m.size)}${m.status !== 'ready' ? ` · ${m.status === 'processing' ? `elaborazione ${m.progress || 0}%` : 'errore'}` : ''}</span></div>
        <button class="btn sm ghost icon" data-unpick="${m.id}">${icon('x', 14)}</button></div>`).join('')}</div>
      ${st.uploading !== null ? `<div class="progress" style="margin-top:8px"><i style="width:${Math.round(st.uploading * 100)}%"></i></div>` : ''}
      <div class="dropzone" id="drop" style="margin-top:${ms.length ? 10 : 0}px">${icon('upload', 22)}<div><b>Trascina qui video o immagini</b> oppure <a href="#" id="pick-file">sfoglia</a> · <a href="#" id="pick-lib">scegli dalla libreria</a></div>
        <div class="small faint">Nessun media = post solo testo (X, Threads, Bluesky, LinkedIn, Facebook, Mastodon, Telegram, Discord)</div></div>
      <input type="file" id="file" multiple accept="video/*,image/*" hidden>`;
    const drop = box.querySelector('#drop');
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('drag'); };
    drop.ondragleave = () => drop.classList.remove('drag');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('drag'); doUpload(e.dataTransfer.files); };
    box.querySelector('#pick-file').onclick = (e) => { e.preventDefault(); box.querySelector('#file').click(); };
    box.querySelector('#file').onchange = (e) => doUpload(e.target.files);
    box.querySelector('#pick-lib').onclick = (e) => { e.preventDefault(); pickFromLibrary(); };
  }

  async function doUpload(files) {
    if (!files?.length) return;
    const fd = new FormData();
    for (const f of files) fd.append('file', f, f.name);
    st.uploading = 0;
    renderMedia();
    try {
      const items = await upload('/api/media/upload', fd, (p) => { st.uploading = p; const bar = el.querySelector('.progress i'); if (bar) bar.style.width = `${Math.round(p * 100)}%`; });
      media = [...items, ...media];
      st.mediaIds.push(...items.map((m) => m.id));
      toast(`${items.length} file caricati`, 'ok');
    } catch (e) { toastErr(e); }
    st.uploading = null;
    renderAll();
  }

  function pickFromLibrary() {
    const ready = media.filter((m) => m.status === 'ready' && ['video', 'image'].includes(m.type));
    const picked = new Set(st.mediaIds);
    const m = modal({
      title: 'Scegli dalla libreria', wide: true,
      body: ready.length ? `<div class="media-grid">${ready.map((x) => `<div class="media-card ${picked.has(x.id) ? 'selected' : ''}" data-pick="${x.id}">
          <div class="thumb" style="${x.hasThumb ? `background-image:url('/media/${x.id}/thumb')` : ''}">${x.hasThumb ? '' : icon('film', 28)}<span class="br chip">${x.type === 'video' ? fmt.dur(x.duration) : 'IMG'}</span></div>
          <div class="body"><b class="ellipsis small">${esc(x.title)}</b></div></div>`).join('')}</div>` : '<p class="muted">La libreria è vuota.</p>',
      actions: [{ label: 'Annulla' }, { label: 'Usa selezionati', kind: 'primary', onClick: () => { st.mediaIds = [...picked]; renderAll(); } }],
    });
    m.el.querySelectorAll('[data-pick]').forEach((c) => {
      c.onclick = () => { const id = c.dataset.pick; picked.has(id) ? picked.delete(id) : picked.add(id); c.classList.toggle('selected'); };
    });
  }

  // ---------------------------------------------------------------- accounts
  function renderAccounts() {
    el.querySelector('#prof-tabs').innerHTML = store.profiles.length > 1
      ? `<div class="tabs"><button data-prof="all" class="${st.profile === 'all' ? 'active' : ''}">Tutti</button>${store.profiles.map((p) => `<button data-prof="${p.id}" class="${st.profile === p.id ? 'active' : ''}">${esc(p.name)}</button>`).join('')}</div>` : '';
    const box = el.querySelector('#accounts');
    const accs = store.accounts.filter((a) => st.profile === 'all' || a.profileId === st.profile);
    if (!store.accounts.length) {
      box.innerHTML = `<div class="empty">${icon('users', 32)}<h3>Nessun account collegato</h3><p class="small">Collega YouTube, TikTok, Instagram, X, Bluesky e altri.</p><a class="btn primary" href="#/accounts">${icon('plus', 15)} Collega account</a></div>`;
      return;
    }
    box.innerHTML = `<div class="acc-pick">${accs.map((a) => {
      const ok = compatible(a);
      const on = !!st.targets[a.id];
      return `<div class="acc-opt ${on ? 'on' : ''} ${ok ? '' : 'disabled'}" data-acc="${a.id}" title="${ok ? '' : 'Non compatibile con il tipo di contenuto selezionato'}">
        <div class="avatar-wrap">${a.avatar ? `<img class="avatar" src="${esc(a.avatar)}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar" style="display:grid;place-items:center">${icon('users', 16)}</span>`}${pf(a.provider, 'sm')}</div>
        <div class="meta ellipsis"><b class="ellipsis" style="display:block">${esc(a.name)}</b><span class="small muted">${esc(prov(a.provider)?.name || a.provider)}</span></div>
        ${on ? `<span class="right" style="color:var(--accent)">${icon('check', 16)}</span>` : ''}</div>`;
    }).join('')}</div>
      <div class="row" style="margin-top:10px"><button class="btn sm ghost" id="sel-all">Seleziona tutti i compatibili</button><button class="btn sm ghost" id="sel-none">Nessuno</button></div>`;
  }

  function targetBody(id) {
    const a = store.accounts.find((x) => x.id === id);
    const p = prov(a.provider);
    const t = st.targets[id];
    if (a.provider === 'tiktok') return tiktokBody(a, t);
    return `${(p.options || []).map((o) => optionControl(o, t.options[o.key], `opt.${id}`)).join('')}
        <label class="field">Testo personalizzato per ${esc(p.name)} <span class="hint">Lascia vuoto per usare il testo principale</span><textarea rows="3" name="cap.${id}">${esc(t.caption)}</textarea></label>
        ${p.supports.video && p.limits?.title ? `<label class="field">Titolo personalizzato<input type="text" name="tit.${id}" value="${esc(t.title)}"></label>` : ''}`;
  }

  function renderOptions() {
    const ids = Object.keys(st.targets);
    const wasOpen = new Set([...el.querySelectorAll('#opts details[open]')].map((d) => d.dataset.target));
    el.querySelector('#opts-card').hidden = !ids.length;
    el.querySelector('#opts').innerHTML = ids.map((id) => {
      const a = store.accounts.find((x) => x.id === id);
      if (!a) return '';
      const p = prov(a.provider);
      const open = wasOpen.has(id) || a.provider === 'tiktok';
      return `<details class="opts" data-target="${id}" ${open ? 'open' : ''}><summary>${pf(a.provider, 'sm')} ${esc(p.name)} · ${esc(a.name)}<span class="right faint small">${p.limits?.caption ? `max ${p.limits.caption} caratteri` : ''}</span></summary><div data-body="${id}">
        ${targetBody(id)}
      </div></details>`;
    }).join('');
  }
  const renderBody = (id) => { const b = el.querySelector(`[data-body="${id}"]`); if (b) b.innerHTML = targetBody(id); };

  // ---------------------------------------------------------------- TikTok (Content Sharing Guidelines)
  // https://developers.tiktok.com/doc/content-sharing-guidelines — the creator's latest settings are read every time
  // the account is selected; nothing is preselected (privacy, interactions, commercial content) and publishing stays
  // disabled until the choices are complete. TikTok's mandatory sentences are shown in English too, as TikTok words them.
  const TT_LEGAL = {
    music: 'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en',
    branded: 'https://www.tiktok.com/legal/page/global/bc-policy/en',
  };
  const isTikTok = (id) => store.accounts.find((x) => x.id === id)?.provider === 'tiktok';
  const ttTargets = () => Object.keys(st.targets).filter(isTikTok);
  function ttState(id) {
    const o = st.targets[id]?.options || {};
    const commercial = !!o.commercial;
    return { o, mode: o.mode || 'direct', privacy: o.privacy || '', commercial, yourBrand: commercial && !!o.yourBrand, branded: commercial && !!o.brandedContent };
  }

  const creatorReq = {};
  async function loadCreator(id) {
    const req = (creatorReq[id] || 0) + 1;
    creatorReq[id] = req;
    st.creator[id] = { loading: true };
    renderBody(id); renderPreview();
    let next;
    try { next = { info: await api(`/api/accounts/${id}/creator-info`) }; } catch (e) { next = { error: e.message }; }
    if (creatorReq[id] !== req) return; // a newer request is in flight: keep only the latest answer
    st.creator[id] = next;
    if (st.targets[id]) { renderBody(id); renderPreview(); }
  }

  function tiktokBody(a, t) {
    const id = a.id;
    const c = st.creator[id] || { loading: true };
    const info = c.info;
    const s = ttState(id);
    const n = (k) => `opt.${id}.${k}`;
    const labels = Object.fromEntries(prov('tiktok').options.find((o) => o.key === 'privacy').choices);
    const video = selMedia().find((m) => m.type === 'video');
    let head;
    if (c.loading) head = `<div class="tt-creator small muted">${icon('refresh', 14)} Lettura delle impostazioni dell'account TikTok…</div>`;
    else if (c.error) head = `<div class="callout err">${icon('alert', 16)}<div>Impossibile leggere l'account TikTok: ${esc(c.error)} <button class="btn sm" type="button" data-tt-reload="${id}">Riprova</button></div></div>`;
    else if (!info.canPost) head = `<div class="callout err">${icon('alert', 16)}<div><b>${esc(info.reason)}</b><div class="small">This TikTok account cannot make more posts right now. Please try again later.</div> <button class="btn sm" type="button" data-tt-reload="${id}">Riprova</button></div></div>`;
    else {
      head = `<div class="tt-creator">${info.avatar ? `<img class="avatar" src="${esc(info.avatar)}" alt="" referrerpolicy="no-referrer">` : ''}
        <div class="ellipsis"><div class="small muted">Pubblichi sull'account TikTok · Posting to</div><b>${esc(info.nickname || a.name)}</b>${info.username ? ` <span class="muted">@${esc(info.username)}</span>` : ''}</div>
        <button class="btn sm ghost icon right" type="button" data-tt-reload="${id}" title="Aggiorna">${icon('refresh', 14)}</button></div>`;
    }
    const tooLong = info?.maxDuration && video?.duration > info.maxDuration + 0.5;
    const dur = tooLong ? `<div class="callout err">${icon('alert', 16)}<div>Il video dura ${Math.round(video.duration)} s: questo account TikTok accetta video fino a ${info.maxDuration} s. · The video exceeds the maximum duration allowed for this account.</div></div>` : '';
    const mode = `<div class="radio-cards">
        <label><input type="radio" name="${n('mode')}" value="direct" ${s.mode === 'direct' ? 'checked' : ''}><div><b>Pubblica su TikTok</b><small>Direct Post: va subito sul tuo profilo</small></div></label>
        <label><input type="radio" name="${n('mode')}" value="draft" ${s.mode === 'draft' ? 'checked' : ''}><div><b>Invia come bozza</b><small>Lo finisci e pubblichi nell'app TikTok</small></div></label></div>`;
    const title = `<label class="field">Titolo TikTok · Title <span class="hint">Puoi modificarlo liberamente. Se vuoto si usa il testo principale.</span><textarea rows="3" maxlength="2200" name="cap.${id}" placeholder="${esc(st.caption.slice(0, 150))}">${esc(t.caption)}</textarea></label>`;
    if (s.mode === 'draft') {
      return `<div class="stack tt">${head}${dur}${mode}${title}<div class="callout">${icon('info', 16)}<div>Il video arriva nelle notifiche dell'app TikTok: lì scegli privacy e impostazioni e lo pubblichi. · The video goes to your TikTok inbox, where you finish and post it.</div></div></div>`;
    }
    const opts = info?.privacyOptions || [];
    // A saved choice the account no longer offers (e.g. it became private) must not look preselected: clear it.
    if (opts.length && s.privacy && !opts.includes(s.privacy)) { st.targets[id].options.privacy = ''; s.privacy = ''; }
    const privacy = `<label class="field">Chi può vedere questo video · Who can view this video
        <select name="${n('privacy')}" ${opts.length ? '' : 'disabled'}>
          <option value="" disabled ${s.privacy ? '' : 'selected'}>Scegli… · Select</option>
          ${opts.map((v) => {
            const off = v === 'SELF_ONLY' && s.branded;
            return `<option value="${esc(v)}" ${s.privacy === v ? 'selected' : ''} ${off ? 'disabled title="Branded content visibility cannot be set to private."' : ''}>${esc(labels[v] || v)}${off ? ' · non disponibile per contenuti brandizzati' : ''}</option>`;
          }).join('')}
        </select>
        ${s.branded ? '<span class="hint">«Solo io» non è disponibile: Branded content visibility cannot be set to private.</span>' : ''}</label>`;
    const inter = [['allowComments', 'Consenti commenti · Allow comment', info?.commentDisabled],
      ['allowDuet', 'Consenti Duetti · Allow Duet', info?.duetDisabled],
      ['allowStitch', 'Consenti Stitch · Allow Stitch', info?.stitchDisabled]]
      .map(([k, l, off]) => `<label class="check" ${off ? 'title="Disattivato nelle impostazioni del tuo account TikTok · Disabled in your TikTok app settings"' : ''}><input type="checkbox" name="${n(k)}" ${s.o[k] && !off ? 'checked' : ''} ${off ? 'disabled' : ''}> ${l}</label>`).join('');
    const tag = s.branded ? 'Il tuo video sarà etichettato come «Partnership retribuita». · Your video will be labeled as "Paid partnership".'
      : s.yourBrand ? 'Il tuo video sarà etichettato come «Contenuto promozionale». · Your video will be labeled as "Promotional content".' : '';
    const privateOnly = s.privacy === 'SELF_ONLY';
    const commercial = `<div class="tt-box">
        <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px">
          <div><b>Rivela contenuto commerciale · Disclose video content</b><div class="small muted">Attivalo se il video promuove te stesso, un brand, un prodotto o un servizio. · Indicate whether this content promotes yourself, a brand, product or service.</div></div>
          <label class="switch" title="Contenuto commerciale"><input type="checkbox" name="${n('commercial')}" ${s.commercial ? 'checked' : ''}><span></span></label>
        </div>
        ${s.commercial ? `<div class="stack" style="gap:4px;margin-top:12px">
          <label class="check"><input type="checkbox" name="${n('yourBrand')}" ${s.yourBrand ? 'checked' : ''}> Il tuo brand · Your brand</label>
          <div class="small muted tt-sub">Promuovi te stesso o la tua attività. · You are promoting yourself or your own business.</div>
          <label class="check" ${privateOnly ? 'title="Branded content visibility cannot be set to private."' : ''}><input type="checkbox" name="${n('brandedContent')}" ${s.branded ? 'checked' : ''} ${privateOnly ? 'disabled' : ''}> Contenuto brandizzato · Branded content</label>
          <div class="small muted tt-sub">Promuovi un altro brand o terzi. · You are promoting another brand or a third party.${privateOnly ? '<br><b>Non disponibile con «Solo io»: Branded content visibility cannot be set to private.</b>' : ''}</div>
          ${tag ? `<div class="callout">${icon('info', 16)}<div>${tag}</div></div>`
            : `<div class="callout warn">${icon('alert', 16)}<div>Indica se il contenuto promuove te stesso, terzi o entrambi. · You need to indicate if your content promotes yourself, a third party, or both.</div></div>`}
        </div>` : ''}
      </div>`;
    return `<div class="stack tt">${head}${dur}${mode}${title}${privacy}
      <div class="field"><span>Interazioni · Interaction ability</span><div class="row" style="flex-wrap:wrap;gap:16px">${inter}</div></div>
      ${commercial}
      <div class="small muted">${icon('clock', 13)} Dopo la pubblicazione TikTok può impiegare qualche minuto per elaborare il video e mostrarlo sul tuo profilo. · After publishing, it may take a few minutes for your content to process and be visible on your profile.</div></div>`;
  }

  // What still blocks publishing to TikTok (empty = ready). Mirrors directPostInfo() on the server.
  function tiktokIssues() {
    if (el.querySelector('input[name=when]:checked')?.value === 'draft') return [];
    const out = [];
    const video = selMedia().find((m) => m.type === 'video');
    for (const id of ttTargets()) {
      const c = st.creator[id] || { loading: true };
      const s = ttState(id);
      if (c.loading) { out.push('TikTok: lettura delle impostazioni dell\'account…'); continue; }
      if (c.error) { out.push(`TikTok: ${c.error}`); continue; }
      if (!c.info.canPost) { out.push(`TikTok: ${c.info.reason}`); continue; }
      if (c.info.maxDuration && video?.duration > c.info.maxDuration + 0.5) out.push(`TikTok: il video supera la durata massima (${c.info.maxDuration} s)`);
      if (s.mode === 'draft') continue;
      if (!s.privacy) out.push('TikTok: scegli chi può vedere il video');
      else if (c.info.privacyOptions.length && !c.info.privacyOptions.includes(s.privacy)) out.push('TikTok: questa privacy non è disponibile per l\'account');
      if (s.commercial && !s.yourBrand && !s.branded) out.push('TikTok: You need to indicate if your content promotes yourself, a third party, or both.');
      if (s.branded && s.privacy === 'SELF_ONLY') out.push('TikTok: Branded content visibility cannot be set to private.');
    }
    return out;
  }

  function renderCounters() {
    const used = [...new Set(Object.keys(st.targets).map((id) => store.accounts.find((a) => a.id === id)?.provider).filter(Boolean))];
    el.querySelector('#counters').innerHTML = used.map((pid) => {
      const lim = prov(pid)?.limits?.caption;
      if (!lim) return '';
      const n = [...new Intl.Segmenter().segment(st.caption)].length;
      return `<span class="badge ${n > lim ? 'err' : ''}">${pf(pid, 'sm')} ${n}/${lim}${n > lim ? ' · verrà accorciato' : ''}</span>`;
    }).join('');
  }

  // The media part is drawn only when the selection changes, so the video player does not restart while typing.
  let previewMediaKey = null;
  function renderPreviewMedia() {
    const first = selMedia()[0];
    const key = first ? `${first.id}:${first.status}` : '';
    if (key === previewMediaKey) return;
    previewMediaKey = key;
    const box = el.querySelector('#pp-media');
    if (!first) { box.innerHTML = ''; return; }
    box.innerHTML = first.type === 'video' && first.status === 'ready'
      ? `<video class="pp-video" src="/media/${first.id}/file" ${first.hasThumb ? `poster="/media/${first.id}/thumb"` : ''} controls muted playsinline preload="metadata"></video>`
      : first.type === 'image'
        ? `<img class="pp-video" src="/media/${first.id}/file" alt="">`
        : `<div class="pp-media" style="${first.hasThumb ? `background-image:url('/media/${first.id}/thumb')` : ''}">${first.hasThumb ? '' : icon('film', 28)}</div>`;
  }

  function renderPreview() {
    const accs = Object.keys(st.targets).map((id) => store.accounts.find((a) => a.id === id)).filter(Boolean);
    el.querySelector('#pp-head').innerHTML = `${accs.slice(0, 6).map((a) => pf(a.provider, 'sm')).join('') || '<span class="muted small">Nessun account selezionato</span>'}${accs.length > 6 ? `<span class="small muted">+${accs.length - 6}</span>` : ''}`;
    renderPreviewMedia();
    el.querySelector('#pp-rest').innerHTML = `
      ${st.title ? `<div class="pp-text" style="padding-bottom:0"><b>${esc(st.title)}</b></div>` : ''}
      <div class="pp-text">${esc(st.caption) || '<span class="faint">Il testo del post apparirà qui…</span>'}</div>
      ${st.firstComment ? `<div class="pp-text small muted" style="border-top:1px solid var(--border)">💬 ${esc(st.firstComment)}</div>` : ''}`;
    const when = el.querySelector('input[name=when]:checked').value;
    const btn = el.querySelector('#submit');
    btn.innerHTML = `${icon(when === 'now' ? 'send' : when === 'draft' ? 'edit' : 'clock', 18)} ${{ now: `Pubblica su ${accs.length} account`, at: 'Programma', queue: 'Aggiungi alla coda', draft: 'Salva bozza' }[when]}`;
    // TikTok: consent declaration right before the publish button, and publishing blocked until the choices are complete.
    const tts = ttTargets();
    const branded = tts.some((id) => { const s = ttState(id); return s.mode === 'direct' && s.branded; });
    const declare = el.querySelector('#tt-declare');
    declare.hidden = !tts.length;
    declare.innerHTML = !tts.length ? '' : branded
      ? `${pf('tiktok', 'sm')} Pubblicando accetti la <a href="${TT_LEGAL.branded}" target="_blank" rel="noopener">Branded Content Policy</a> e la <a href="${TT_LEGAL.music}" target="_blank" rel="noopener">Music Usage Confirmation</a> di TikTok.<br><span class="faint">By posting, you agree to TikTok's Branded Content Policy and Music Usage Confirmation.</span>`
      : `${pf('tiktok', 'sm')} Pubblicando accetti la <a href="${TT_LEGAL.music}" target="_blank" rel="noopener">Music Usage Confirmation</a> di TikTok.<br><span class="faint">By posting, you agree to TikTok's Music Usage Confirmation.</span>`;
    const issues = tiktokIssues();
    el.querySelector('#tt-issues').innerHTML = issues.map((i) => `<div>${icon('alert', 13)} ${esc(i)}</div>`).join('');
    el.querySelector('#submit-wrap').title = issues.join('\n');
    btn.disabled = !accs.length || st.uploading !== null || issues.length > 0;
    el.querySelector('#curl').textContent = `curl -X POST ${location.origin}/api/posts \\\n  -H "Authorization: Bearer $LIBERACAST_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(payload(), null, 2).replace(/'/g, "'\\''")}'`;
  }

  function payload() {
    const when = el.querySelector('input[name=when]:checked')?.value || 'now';
    return {
      caption: st.caption, title: st.title, firstComment: st.firstComment, mediaIds: st.mediaIds,
      targets: Object.entries(st.targets).map(([accountId, t]) => ({ accountId, options: t.options, caption: t.caption, title: t.title })),
      ...(when === 'at' ? { scheduledAt: new Date(el.querySelector('#f-at').value).toISOString() } : {}),
      ...(when === 'queue' ? { queue: true } : {}),
      ...(when === 'draft' ? { draft: true } : {}),
    };
  }

  function renderAll() { renderMedia(); renderAccounts(); renderOptions(); renderCounters(); renderPreview(); }
  renderAll();
  for (const id of ttTargets()) loadCreator(id);

  // ---------------------------------------------------------------- events
  el.querySelector('#f-caption').oninput = (e) => { st.caption = e.target.value; renderCounters(); renderPreview(); };
  el.querySelector('#f-title').oninput = (e) => { st.title = e.target.value; renderPreview(); };
  el.querySelector('#f-comment').oninput = (e) => { st.firstComment = e.target.value; renderPreview(); };
  el.querySelectorAll('input[name=when]').forEach((r) => { r.onchange = () => { el.querySelector('#at-field').hidden = r.value !== 'at' || !r.checked; renderPreview(); }; });
  delegate(el, 'click', '[data-unpick]', (_e, b) => { st.mediaIds = st.mediaIds.filter((id) => id !== b.dataset.unpick); renderAll(); });
  delegate(el, 'click', '[data-prof]', (_e, b) => { st.profile = b.dataset.prof; renderAccounts(); });
  delegate(el, 'click', '[data-acc]', (_e, b) => {
    if (b.classList.contains('disabled')) return;
    const id = b.dataset.acc;
    if (st.targets[id]) delete st.targets[id]; else st.targets[id] = { options: {}, caption: '', title: '' };
    renderAccounts(); renderOptions(); renderCounters(); renderPreview();
    if (st.targets[id] && isTikTok(id)) loadCreator(id);
  });
  delegate(el, 'click', '#sel-all', () => {
    const added = [];
    for (const a of store.accounts) {
      if (compatible(a) && (st.profile === 'all' || a.profileId === st.profile) && !st.targets[a.id]) {
        st.targets[a.id] = { options: {}, caption: '', title: '' };
        added.push(a.id);
      }
    }
    renderAccounts(); renderOptions(); renderCounters(); renderPreview();
    for (const id of added.filter(isTikTok)) loadCreator(id);
  });
  delegate(el, 'click', '[data-tt-reload]', (_e, b) => loadCreator(b.dataset.ttReload));
  delegate(el, 'click', '#sel-none', () => { st.targets = {}; renderAccounts(); renderOptions(); renderCounters(); renderPreview(); });
  const onOpt = (e) => {
    const name = e.target.name || '';
    const [kind, id, key] = name.split('.');
    if (!st.targets[id]) return;
    if (kind === 'opt') st.targets[id].options[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    // Turning commercial content off forgets "Your brand" / "Branded content", so they never come back hidden or stuck.
    if (kind === 'opt' && key === 'commercial' && !e.target.checked) {
      delete st.targets[id].options.yourBrand;
      delete st.targets[id].options.brandedContent;
    }
    if (kind === 'cap') st.targets[id].caption = e.target.value;
    if (kind === 'tit') st.targets[id].title = e.target.value;
    // The TikTok panel depends on its own choices (commercial content, privacy, mode): redraw it on change.
    if (kind === 'opt' && e.type === 'change' && isTikTok(id)) renderBody(id);
    renderPreview();
  };
  el.querySelector('#opts').addEventListener('input', onOpt);
  el.querySelector('#opts').addEventListener('change', onOpt);
  el.querySelector('#copy-curl').onclick = () => copyText(el.querySelector('#curl').textContent);
  ctx.on('media', (m) => {
    const i = media.findIndex((x) => x.id === m.id);
    if (i >= 0) media[i] = m; else media.unshift(m);
    if (st.mediaIds.includes(m.id)) { renderMedia(); renderPreview(); }
  });
  ctx.on('accounts:loaded', () => { renderAccounts(); });

  el.querySelector('#submit').onclick = async () => {
    const btn = el.querySelector('#submit');
    btn.disabled = true;
    try {
      const body = payload();
      const post = editing
        ? await api(`/api/posts/${editing.id}`, { method: 'PATCH', body })
        : await api('/api/posts', { method: 'POST', body });
      toast(post.status === 'publishing' ? 'Pubblicazione avviata: segui l\'avanzamento in Cronologia' : post.status === 'draft' ? 'Bozza salvata' : `Programmato per ${fmt.dt(post.scheduledAt)}`, 'ok', 5000);
      location.hash = `#/history?post=${post.id}`;
    } catch (e) { toastErr(e); btn.disabled = false; }
  };
}
