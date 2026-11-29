// Shared UI toolkit: API client, live store (SSE), formatting, icons, modals, toasts.

// ------------------------------------------------------------------ DOM / text
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function delegate(root, event, selector, fn) {
  root.addEventListener(event, (e) => {
    const t = e.target.closest(selector);
    if (t && root.contains(t)) fn(e, t);
  });
}

// ------------------------------------------------------------------ API
export class ApiError extends Error {}
export async function api(path, { method = 'GET', body, raw } = {}) {
  const init = { method, headers: {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(path, init);
  if (res.status === 401 && !path.startsWith('/api/auth')) { location.hash = '#/login'; location.reload(); }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `Errore ${res.status}`);
  return data;
}

// Upload with progress (fetch has no upload progress events).
export function upload(path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      xhr.status < 300 ? resolve(data) : reject(new ApiError(data.error || `Errore ${xhr.status}`));
    };
    xhr.onerror = () => reject(new ApiError('Errore di rete durante l\'upload'));
    xhr.send(formData);
  });
}

// ------------------------------------------------------------------ store + realtime
export const bus = new EventTarget();
export const store = { system: null, streams: [], live: {}, platforms: [], providers: [], accounts: [], profiles: [] };

export async function loadBase() {
  const [system, streams, platforms, providers, accounts, profiles] = await Promise.all([
    api('/api/system'), api('/api/streams'), api('/api/platforms'), api('/api/providers'), api('/api/accounts'), api('/api/profiles'),
  ]);
  Object.assign(store, { system, streams, platforms, providers, accounts, profiles });
  for (const s of streams) store.live[s.id] = s.state;
}

export async function refreshAccounts() {
  [store.accounts, store.profiles, store.providers] = await Promise.all([api('/api/accounts'), api('/api/profiles'), api('/api/providers')]);
}

export function connectEvents() {
  const es = new EventSource('/api/events');
  for (const type of ['live', 'media', 'media:deleted', 'post', 'post:deleted', 'vod', 'chat', 'chat:status', 'accounts', 'log', 'cam']) {
    es.addEventListener(type, (e) => {
      const detail = JSON.parse(e.data);
      if (type === 'live') store.live[detail.streamId] = detail;
      if (type === 'accounts') refreshAccounts().then(() => bus.dispatchEvent(new CustomEvent('accounts:loaded')));
      bus.dispatchEvent(new CustomEvent(type, { detail }));
    });
  }
  return es;
}

export const anyLive = () => Object.values(store.live).find((s) => s && s.status !== 'offline');

// ------------------------------------------------------------------ formatting
export const fmt = {
  bytes(n = 0) {
    if (n < 1024) return `${n} B`;
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
  },
  dur(sec = 0) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  },
  date: (d) => new Date(d).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }),
  dt: (d) => new Date(d).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
  time: (d) => new Date(d).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }),
  ago(d) {
    const s = (Date.now() - new Date(d).getTime()) / 1000;
    const f = Math.abs(s);
    const rtf = new Intl.RelativeTimeFormat('it', { numeric: 'auto' });
    if (f < 60) return rtf.format(-Math.round(s), 'second');
    if (f < 3600) return rtf.format(-Math.round(s / 60), 'minute');
    if (f < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
    return rtf.format(-Math.round(s / 86400), 'day');
  },
  kbps: (k = 0) => (k >= 1000 ? `${(k / 1000).toFixed(1)} Mbps` : `${Math.round(k)} kbps`),
  localInput(d) { // ISO -> value for <input type=datetime-local>
    const x = new Date(d);
    return new Date(x.getTime() - x.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  },
};

// ------------------------------------------------------------------ platform badges (letters, not logos)
const PF = {
  youtube: ['YT', '#ff0033'], twitch: ['TW', '#9146ff'], kick: ['K', '#53fc18', '#0b0d12'], facebook: ['f', '#1877f2'],
  instagram: ['IG', '#e1306c'], tiktok: ['TT', '#ff0050'], x: ['X', '#2a2f3a'], linkedin: ['in', '#0a66c2'],
  steam: ['ST', '#1b2838'], rumble: ['R', '#85c742'], trovo: ['TR', '#19d66b'], dlive: ['DL', '#ffd300', '#0b0d12'],
  owncast: ['OC', '#7871ff'], peertube: ['PT', '#f1680d'], custom: ['RT', '#5d6578'], threads: ['@', '#2a2f3a'],
  bluesky: ['BS', '#1185fe'], mastodon: ['M', '#6364ff'], telegram: ['TG', '#26a5e4'], discord: ['DC', '#5865f2'],
  webhook: ['WH', '#ff6d5a'],
};
export function pf(id, size = '') {
  const [t, bg, fg] = PF[id] || ['?', '#5d6578'];
  return `<span class="pf ${size}" style="background:${bg};${fg ? `color:${fg};text-shadow:none` : ''}" title="${esc(id)}">${t}</span>`;
}
export const pfColor = (id) => (PF[id] || [, '#5d6578'])[1];

// ------------------------------------------------------------------ icons (lucide-style strokes)
const ICONS = {
  home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2z"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 16.24a6 6 0 0 1 0-8.49M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14"/>',
  video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m22 8-6 4 6 4z"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  history: '<path d="M3 3v5h5"/><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8"/><path d="M12 7v5l4 2"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M9.9 4.2A10 10 0 0 1 12 4c6.5 0 10 8 10 8a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3.5 8 10 8a9.7 9.7 0 0 0 5.4-1.6M2 2l20 20M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  play: '<path d="m6 4 14 8-14 8z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/>',
  external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  film: '<rect x="2" y="2" width="20" height="20" rx="2.2"/><path d="M7 2v20M17 2v20M2 12h20M2 7h5M2 17h5M17 17h5M17 7h5"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
  layers: '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z"/>',
  chevL: '<path d="m15 18-6-6 6-6"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
};
export const icon = (name, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

// ------------------------------------------------------------------ toasts & modals
export function toast(message, type = 'info', ms = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const ic = { ok: 'check', err: 'alert', warn: 'alert', info: 'info' }[type];
  el.innerHTML = `${icon(ic, 18)}<div>${esc(message)}</div>`;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}
export const toastErr = (e) => toast(e.message || String(e), 'err', 6500);

export function modal({ title, body = '', actions = [], wide = false, onClose } = {}) {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="btn ghost icon right" data-close aria-label="Chiudi">${icon('x')}</button></div>
    <div class="modal-body">${body}</div>
    ${actions.length ? `<div class="modal-foot">${actions.map((a, i) => `<button class="btn ${a.kind || ''}" data-act="${i}">${a.label}</button>`).join('')}</div>` : ''}
  </div>`;
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); onClose?.(); };
  const onKey = (e) => e.key === 'Escape' && close();
  document.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  back.querySelector('[data-close]').onclick = close;
  back.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = async () => {
      const a = actions[Number(b.dataset.act)];
      if (!a.onClick) return close();
      b.disabled = true;
      try { if ((await a.onClick({ el: back, close })) !== false) close(); } catch (e) { toastErr(e); } finally { b.disabled = false; }
    };
  });
  document.body.append(back);
  back.querySelector('input,select,textarea')?.focus();
  return { el: back, close };
}

export function confirmDialog(message, { title = 'Conferma', ok = 'Conferma', danger = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    modal({
      title, body: `<p style="margin:0">${esc(message)}</p>`,
      onClose: () => { if (!done) resolve(false); },
      actions: [{ label: 'Annulla' }, { label: ok, kind: danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); } }],
    });
  });
}

export async function copyText(text, label = 'Copiato negli appunti') {
  try { await navigator.clipboard.writeText(text); toast(label, 'ok', 2000); } catch { toast('Copia non riuscita', 'err'); }
}

// Form helper: read named inputs of a container into an object.
export function readForm(root) {
  const out = {};
  for (const el of root.querySelectorAll('[name]')) {
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value;
  }
  return out;
}

export function emptyState(ic, title, text = '', action = '') {
  return `<div class="empty">${icon(ic, 34)}<h3>${esc(title)}</h3>${text ? `<p class="small">${text}</p>` : ''}${action}</div>`;
}

// Build a provider option control (used by composer).
export function optionControl(opt, value, prefix) {
  const name = `${prefix}.${opt.key}`;
  const v = value ?? opt.default ?? '';
  if (opt.type === 'select') {
    return `<label class="field">${esc(opt.label)}<select name="${name}">${opt.choices.map(([val, l]) => `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  }
  if (opt.type === 'checkbox') return `<label class="check"><input type="checkbox" name="${name}" ${v ? 'checked' : ''}> ${esc(opt.label)}</label>`;
  return `<label class="field">${esc(opt.label)}<input type="text" name="${name}" value="${esc(v)}"></label>`;
}

// RTMP server URL for OBS, using the host the dashboard is being viewed from.
export const ingestServer = (host = location.hostname) => `rtmp://${host}:${store.system?.rtmpPort || 1935}/live`;
