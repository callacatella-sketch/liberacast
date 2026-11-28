// Multi-post engine: provider registry, account connection, publishing jobs, scheduling and queue slots.
import { config } from '../config.js';
import { db } from '../db.js';
import { emit, log } from '../events.js';
import { decrypt, encrypt } from '../security.js';
import { publicMediaUrl } from '../media/library.js';
import { appCreds, baseUrl, exchangeCode, getAccessToken, redirectUri, OAUTH_APPS } from './oauth.js';

import youtube from './providers/youtube.js';
import tiktok from './providers/tiktok.js';
import instagram from './providers/instagram.js';
import facebook from './providers/facebook.js';
import threads from './providers/threads.js';
import x from './providers/x.js';
import linkedin from './providers/linkedin.js';
import bluesky from './providers/bluesky.js';
import mastodon from './providers/mastodon.js';
import telegram from './providers/telegram.js';
import discord from './providers/discord.js';
import webhook from './providers/webhook.js';

export const PROVIDERS = [youtube, tiktok, instagram, facebook, threads, x, linkedin, bluesky, mastodon, telegram, discord, webhook];
export const providerById = (id) => PROVIDERS.find((p) => p.id === id);

export function providersMeta() {
  return PROVIDERS.map((p) => ({
    id: p.id, name: p.name, color: p.color, supports: p.supports, limits: p.limits, help: p.help,
    options: p.options || [],
    customOptions: !!p.customOptions,
    auth: p.oauth ? 'oauth' : 'manual',
    oauthApp: p.oauth || null,
    oauthReady: p.oauth ? !!appCreds(p.oauth).clientId : null,
    redirectUri: p.oauth ? redirectUri(p.id) : null,
    fields: (p.fields || []).map((f) => ({ ...f })),
  }));
}

export const oauthAppsMeta = () => Object.entries(OAUTH_APPS).map(([id, a]) => ({
  id, label: a.label, console: a.console, scopes: a.scopes,
  configured: !!appCreds(id).clientId,
  redirectUris: PROVIDERS.filter((p) => p.oauth === id).map((p) => redirectUri(p.id)),
}));

export function sanitizeAccount(a) {
  const { credentials, tokens, ...rest } = a;
  return rest;
}

function upsertAccount(provider, profileId, profile, auth) {
  const existing = db.find('accounts', (a) => a.provider === provider && a.remoteId && a.remoteId === profile.remoteId);
  const row = {
    provider, profileId: profileId || existing?.profileId || defaultProfileId(),
    remoteId: profile.remoteId, name: profile.name || provider, handle: profile.handle || null,
    avatar: profile.avatar || null, meta: profile.meta || {}, status: 'ok', lastError: null, ...auth,
  };
  const acc = existing ? db.update('accounts', existing.id, row) : db.insert('accounts', row);
  log('info', 'accounts', `Account ${provider} collegato: ${acc.name}`);
  emit('accounts', {});
  return acc;
}

export function defaultProfileId() {
  let p = db.list('profiles')[0];
  if (!p) p = db.insert('profiles', { name: 'Principale', color: '#7c5cff' });
  return p.id;
}

export async function connectManual({ provider, credentials = {}, profileId }) {
  const p = providerById(provider);
  if (!p || p.oauth) throw new Error('Provider non valido per la connessione manuale');
  const creds = {};
  for (const f of p.fields || []) {
    const v = (credentials[f.key] ?? '').toString().trim() || f.default || '';
    if (!v && !f.optional) throw new Error(`Campo obbligatorio: ${f.label}`);
    creds[f.key] = v;
  }
  const profile = await p.profile({ creds });
  return upsertAccount(provider, profileId, profile, { auth: 'manual', credentials: encrypt(creds) });
}

export async function completeOAuth(entry, code) {
  const tokens = await exchangeCode(entry, code);
  const p = providerById(entry.provider);
  const profile = await p.profile({ token: tokens.access_token });
  return upsertAccount(entry.provider, entry.profileId, profile, { auth: 'oauth', oauthApp: entry.appId, tokens: encrypt(tokens) });
}

export async function verifyAccount(acc) {
  const p = providerById(acc.provider);
  try {
    const ctx = acc.auth === 'oauth' ? { token: await getAccessToken(acc) } : { creds: decrypt(acc.credentials) };
    const profile = await p.profile(ctx);
    db.update('accounts', acc.id, { name: profile.name || acc.name, avatar: profile.avatar || acc.avatar, meta: { ...acc.meta, ...profile.meta }, status: 'ok', lastError: null });
  } catch (e) {
    db.update('accounts', acc.id, { status: 'error', lastError: e.message });
  }
  return db.get('accounts', acc.id);
}

// ------------------------------------------------------------------ publishing
const running = new Set();

const isPublicBase = () => {
  const u = db.settings.publicUrl || config.publicUrl || '';
  return /^https?:\/\//.test(u) && !/localhost|127\.0\.0\.1|192\.168\.|\.local\b|10\.\d+\./.test(u);
};
const publicUrlFn = (item) => (isPublicBase() ? publicMediaUrl(item) : null);

function emitPost(post) { db.save(); emit('post', post); }

async function runTarget(post, target) {
  target.status = 'running';
  target.error = null;
  target.startedAt = new Date().toISOString();
  emitPost(post);
  const account = db.get('accounts', target.accountId);
  try {
    if (!account) throw new Error('Account non più collegato');
    const p = providerById(account.provider);
    const media = (post.mediaIds || []).map((id) => db.get('media', id)).filter(Boolean);
    if (media.some((m) => m.status !== 'ready')) throw new Error('Un media non è ancora pronto');
    const hasVideo = media.some((m) => m.type === 'video');
    const hasImage = media.some((m) => m.type === 'image');
    if (hasVideo && !p.supports.video && !hasImage) throw new Error(`${p.name} non supporta i video`);
    if (!hasVideo && hasImage && !p.supports.image) throw new Error(`${p.name} non supporta le immagini`);
    if (!media.length && !p.supports.text) throw new Error(`${p.name} richiede un media`);
    const options = Object.fromEntries((p.options || []).map((o) => [o.key, o.default]));
    Object.assign(options, target.options || {});
    const ctx = {
      account, post, target, media, options,
      creds: account.auth === 'manual' ? decrypt(account.credentials) : null,
      token: account.auth === 'oauth' ? await getAccessToken(account) : null,
      caption: (target.caption ?? '') || post.caption || '',
      title: (target.title ?? '') || post.title || '',
      firstComment: post.firstComment || '',
      publicUrl: publicUrlFn,
      // Always-available link (local base URL when no public URL is set): fine for n8n/Make on your network.
      mediaUrl: (item) => `${baseUrl()}/m/${item.publicToken}/${encodeURIComponent(item.file)}`,
    };
    log('info', 'publish', `${p.name} · ${account.name}: pubblicazione in corso…`);
    const r = await p.publish(ctx);
    Object.assign(target, { status: 'done', url: r.url || null, remoteId: r.remoteId || null, note: r.note || null, publishedAt: new Date().toISOString() });
    log('info', 'publish', `${p.name} · ${account.name}: pubblicato ${r.url || ''}`);
  } catch (e) {
    // Expired/revoked authorizations (e.g. Google apps in "Testing" expire after 7 days): flag the account
    // so the dashboard shows "reconnect" instead of the automation failing silently.
    const authProblem = /invalid_grant|expired|revoked|scadut|ricollega|Error validating access token|OAuthException|code\W+190/i.test(e.message);
    const msg = authProblem ? `Autorizzazione scaduta o revocata: ricollega l'account (${e.message.slice(0, 160)})` : e.message;
    Object.assign(target, { status: 'error', error: msg });
    if (authProblem && account) { db.update('accounts', account.id, { status: 'error', lastError: msg }); emit('accounts', {}); }
    log('error', 'publish', `${account?.provider || '?'} · ${account?.name || target.accountId}: ${msg}`);
  }
  emitPost(post);
}

export async function publishPost(post) {
  if (running.has(post.id)) return;
  running.add(post.id);
  post.status = 'publishing';
  emitPost(post);
  try {
    const todo = post.targets.filter((t) => t.status !== 'done');
    const queue = [...todo];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) await runTarget(post, queue.shift());
    });
    await Promise.all(workers);
  } finally {
    running.delete(post.id);
    const done = post.targets.filter((t) => t.status === 'done').length;
    post.status = done === post.targets.length ? 'done' : done ? 'partial' : 'error';
    post.publishedAt = new Date().toISOString();
    emitPost(post);
  }
}

export function postsTick() {
  const now = Date.now();
  for (const post of db.list('posts', (p) => p.status === 'scheduled')) {
    if (new Date(post.scheduledAt).getTime() <= now) publishPost(post);
  }
}

// Resume jobs interrupted by a restart.
export function recoverPosts() {
  for (const post of db.list('posts', (p) => p.status === 'publishing')) {
    for (const t of post.targets) if (t.status === 'running') { t.status = 'error'; t.error = 'Interrotto da un riavvio del server'; }
    post.status = post.targets.some((t) => t.status === 'done') ? 'partial' : 'error';
  }
  db.save();
}

// ------------------------------------------------------------------ queue slots (timezone aware)
function tzOffsetMs(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - date.getTime();
}

export function zonedToUtc(y, m, d, hh, mm, timeZone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off = tzOffsetMs(new Date(guess), timeZone);
  return new Date(guess - off);
}

export function nextQueueSlot() {
  const tz = db.settings.timezone || 'UTC';
  const slots = (db.settings.queueSlots || []).map((s) => s.split(':').map(Number)).filter(([h, m]) => h >= 0 && m >= 0).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!slots.length) return null;
  const taken = new Set(db.list('posts', (p) => p.status === 'scheduled').map((p) => new Date(p.scheduledAt).toISOString().slice(0, 16)));
  const now = new Date();
  for (let day = 0; day < 60; day++) {
    const ref = new Date(now.getTime() + day * 86400000);
    const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ref).split('-').map(Number);
    for (const [hh, mm] of slots) {
      const at = zonedToUtc(y, m, d, hh, mm, tz);
      if (at.getTime() > now.getTime() + 60000 && !taken.has(at.toISOString().slice(0, 16))) return at.toISOString();
    }
  }
  return null;
}
