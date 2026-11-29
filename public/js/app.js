// App shell: authentication screens, sidebar, top bar and hash router.
import { $, api, anyLive, bus, connectEvents, esc, fmt, icon, loadBase, store, toastErr } from './core.js';

const NAV = [
  ['Live', [
    ['', 'home', 'Panoramica'],
    ['live', 'radio', 'Diretta e destinazioni'],
    ['studio', 'video', 'Studio nel browser'],
    ['phonecam', 'phone', 'Fotocamera telefono'],
    ['chat', 'chat', 'Chat unificata'],
    ['vod', 'clock', 'Video programmati'],
  ]],
  ['Pubblicazione', [
    ['compose', 'pen', 'Crea post'],
    ['calendar', 'calendar', 'Calendario'],
    ['history', 'history', 'Cronologia'],
  ]],
  ['Contenuti', [['library', 'folder', 'Libreria e clip']]],
  ['Configurazione', [
    ['accounts', 'users', 'Account social'],
    ['settings', 'sliders', 'Impostazioni'],
    ['api', 'code', 'API e automazioni'],
  ]],
];

const root = $('#root');

// ------------------------------------------------------------------ auth screens
function authScreen(setup) {
  root.innerHTML = `<div class="auth"><form class="card stack" id="auth">
    <div class="brand" style="padding:0 0 6px"><span class="brand-mark">${icon('radio', 18)}</span><div>LiberaCast<small>Multistream &amp; multi-post open source</small></div></div>
    <h1>${setup ? 'Benvenuto 👋' : 'Accedi'}</h1>
    <p class="muted" style="margin:0">${setup ? 'Scegli la password di amministrazione di questa istanza. Ti servirà per entrare nella dashboard.' : 'Inserisci la password di questa istanza.'}</p>
    <label class="field">Password<input type="password" name="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required minlength="${setup ? 8 : 1}" autofocus></label>
    ${setup ? '<label class="field">Ripeti password<input type="password" name="password2" autocomplete="new-password" required minlength="8"></label>' : ''}
    <button class="btn primary lg" type="submit">${setup ? 'Crea e accedi' : 'Accedi'}</button>
    <p class="small faint center" style="margin:0">Gratis per sempre · I tuoi dati restano sul tuo server</p>
  </form></div>`;
  $('#auth').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (setup && f.password.value !== f.password2.value) return toastErr(new Error('Le password non coincidono'));
    try {
      await api(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body: { password: f.password.value } });
      location.hash = '#/';
      boot();
    } catch (err) { toastErr(err); }
  };
}

// ------------------------------------------------------------------ shell
function shell() {
  root.innerHTML = `<div class="app">
    <aside class="sidebar" id="sidebar">
      <div class="brand"><span class="brand-mark">${icon('radio', 18)}</span><div>LiberaCast<small>v${esc(store.system.version)} · open source</small></div></div>
      <nav class="nav">${NAV.map(([section, items]) => `<div class="nav-section">${section}</div>${items.map(([path, ic, label]) => `<a href="#/${path}" data-path="${path}">${icon(ic, 17)}<span>${label}</span>${path === 'live' ? '<span class="badge live badge-live hidden" id="nav-live">LIVE</span>' : ''}</a>`).join('')}`).join('')}</nav>
      <div class="sidebar-foot">Fatto per chi non può permettersi abbonamenti costosi. Software libero <a href="https://github.com/callacatella-sketch/liberacast" target="_blank" rel="noopener">AGPL-3.0 · codice sorgente</a>.</div>
    </aside>
    <div class="main">
      <header class="topbar">
        <button class="btn ghost icon menu-btn" id="menu" aria-label="Menu">${icon('menu')}</button>
        <div id="live-pill"></div>
        <div class="spacer"></div>
        <button class="btn ghost icon" id="theme" title="Tema chiaro/scuro">${icon(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun')}</button>
        <button class="btn ghost sm" id="logout">${icon('logout', 16)} Esci</button>
      </header>
      <main class="page" id="page"></main>
    </div>
  </div>`;
  $('#menu').onclick = () => $('#sidebar').classList.toggle('open');
  $('#theme').onclick = () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('lc-theme', next); } catch { /* storage disabled */ }
    $('#theme').innerHTML = icon(next === 'light' ? 'moon' : 'sun');
  };
  $('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); };
  renderLivePill();
  bus.addEventListener('live', renderLivePill);
  setInterval(renderLivePill, 1000);
}

function renderLivePill() {
  const el = $('#live-pill');
  if (!el) return;
  const live = anyLive();
  $('#nav-live')?.classList.toggle('hidden', !live);
  if (!live) { el.innerHTML = '<span class="badge"><span class="dot"></span> Offline</span>'; return; }
  const n = Object.values(live.outputs || {}).filter((o) => o.status === 'live').length;
  const total = Object.keys(live.outputs || {}).length;
  const label = live.status === 'reconnecting' ? '<span class="badge warn"><span class="dot warn"></span> Riconnessione…</span>' : '<span class="badge live">● LIVE</span>';
  el.innerHTML = `<a href="#/live" class="row" style="text-decoration:none;color:inherit">${label}<span class="small muted mono">${fmt.dur((Date.now() - new Date(live.startedAt)) / 1000)}</span><span class="small muted">${n}/${total} destinazioni</span></a>`;
}

// ------------------------------------------------------------------ router
let cleanup = [];
async function route() {
  const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const name = path.split('/')[0];
  const known = NAV.flatMap(([, items]) => items.map(([p]) => p));
  const page = known.includes(name) ? (name || 'dashboard') : 'dashboard';
  for (const fn of cleanup) { try { fn(); } catch { /* ignore */ } }
  cleanup = [];
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.path === (known.includes(name) ? name : '')));
  $('#sidebar')?.classList.remove('open');
  // Fresh container per page so delegated listeners never pile up across navigations.
  const old = $('#page');
  const el = old.cloneNode(false);
  old.replaceWith(el);
  const ctx = {
    params: Object.fromEntries(new URLSearchParams(qs || '')),
    on(type, fn) {
      const h = (e) => fn(e.detail);
      bus.addEventListener(type, h);
      cleanup.push(() => bus.removeEventListener(type, h));
    },
    onCleanup(fn) { cleanup.push(fn); },
  };
  try {
    const mod = await import(`./pages/${page}.js`);
    document.title = `${mod.title || 'LiberaCast'} · LiberaCast`;
    await mod.render(el, ctx);
  } catch (e) {
    console.error(e);
    el.innerHTML = `<div class="callout err">${icon('alert')}<div>Errore nel caricamento della pagina: ${esc(e.message)}</div></div>`;
  }
  window.scrollTo(0, 0);
}

async function boot() {
  const status = await api('/api/auth/status');
  if (!status.setup) return authScreen(true);
  if (!status.authed) return authScreen(false);
  await loadBase();
  shell();
  connectEvents();
  window.addEventListener('hashchange', route);
  if (location.hash === '#/login') location.hash = '#/';
  route();
}

boot().catch((e) => { root.innerHTML = `<div class="auth"><div class="card">${esc(e.message)}</div></div>`; });
