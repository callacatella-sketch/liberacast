// REST API. Every /api route accepts either the dashboard session cookie or an API key
// (Authorization: Bearer <key>), so everything the UI does can be automated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { db, deepMerge } from './db.js';
import { emit, getLogs, subscribe } from './events.js';
import { Router, fail, readJson, readMultipart, redirect, sendFile, sendJson, setCookie } from './http.js';
import { encrypt, decrypt, hashPassword, randomToken, sha256, signSession, verifyPassword } from './security.js';
import { PLATFORMS } from './media/platforms.js';
import { allStates, createStream, kickPublisher, publicState, removeDestination, streamKey, syncDestination } from './media/live.js';
import { createClip, deleteMedia, mediaFile, registerFile, thumbFile } from './media/library.js';
import { ffmpegVersion } from './media/ffmpeg.js';
import { cancelVod, startVod } from './media/vod.js';
import { chatStatus, getMessages, restartSource, sendYoutubeMessage, startChat, stopChat } from './chat.js';
import { buildAuthorizeUrl, getAccessToken, takePending } from './social/oauth.js';
import { camSettings, camStatus, regenerate, restartCam } from './cam/index.js';
import { openOnPhone } from './cam/adb.js';
import { startNative, stopNative } from './cam/native.js';
import {
  completeOAuth, connectManual, defaultProfileId, nextQueueSlot, oauthAppsMeta, providerById, providersMeta,
  publishPost, sanitizeAccount, verifyAccount,
} from './social/index.js';

export const router = new Router();
const pub = { public: true };

// ------------------------------------------------------------------ helpers
const must = (row, what = 'Elemento') => row || fail(404, `${what} non trovato`);
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

const streamOut = (s) => ({ ...s, key: streamKey(s), state: publicState(s.id) });
const destOut = (d) => ({ ...d, key: decrypt(d.key) || '' });

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
}

// ------------------------------------------------------------------ auth
router.get('/api/auth/status', (req, res) => sendJson(res, 200, { setup: !!db.data.auth.passwordHash, authed: !!req.user }), pub);

router.post('/api/auth/setup', async (req, res) => {
  if (db.data.auth.passwordHash) fail(409, 'Già configurato');
  const { password } = await readJson(req);
  if (!password || password.length < 8) fail(400, 'La password deve avere almeno 8 caratteri');
  db.data.auth.passwordHash = hashPassword(password);
  db.save();
  setCookie(res, 'lc_session', signSession({ u: 'admin' }), { maxAge: 2592000, secure: config.secureCookies });
  sendJson(res, 200, { ok: true });
}, pub);

const attempts = new Map();
router.post('/api/auth/login', async (req, res) => {
  const ip = req.socket.remoteAddress;
  const a = attempts.get(ip) || { n: 0, t: 0 };
  if (a.n >= 5 && Date.now() - a.t < 60000) fail(429, 'Troppi tentativi, riprova tra un minuto');
  const { password } = await readJson(req);
  if (!verifyPassword(password || '', db.data.auth.passwordHash)) {
    attempts.set(ip, { n: a.n + 1, t: Date.now() });
    fail(401, 'Password errata');
  }
  attempts.delete(ip);
  setCookie(res, 'lc_session', signSession({ u: 'admin' }), { maxAge: 2592000, secure: config.secureCookies });
  sendJson(res, 200, { ok: true });
}, pub);

router.post('/api/auth/logout', (req, res) => { setCookie(res, 'lc_session', '', { maxAge: 0 }); sendJson(res, 200, { ok: true }); });

router.post('/api/auth/password', async (req, res) => {
  const { current, next } = await readJson(req);
  if (!verifyPassword(current || '', db.data.auth.passwordHash)) fail(401, 'Password attuale errata');
  if (!next || next.length < 8) fail(400, 'La nuova password deve avere almeno 8 caratteri');
  db.data.auth.passwordHash = hashPassword(next);
  db.save();
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------------------ system
router.get('/api/system', async (req, res) => {
  sendJson(res, 200, {
    version: config.version,
    ffmpeg: await ffmpegVersion(),
    rtmpPort: config.rtmpPort,
    httpPort: config.port,
    lan: lanAddresses(),
    publicUrl: db.settings.publicUrl || config.publicUrl || '',
    overlayToken: db.settings.overlayToken,
  });
});
router.get('/api/events', (req, res) => subscribe(req, res));
router.get('/api/logs', (req, res) => sendJson(res, 200, getLogs()));

router.get('/api/stats', (req, res) => {
  const posts = db.list('posts');
  const sessions = db.list('streamSessions');
  const since = Date.now() - 30 * 86400000;
  const recent = sessions.filter((s) => new Date(s.startedAt).getTime() > since);
  const targets = posts.flatMap((p) => p.targets);
  sendJson(res, 200, {
    streams30d: recent.length,
    hoursLive30d: Math.round(recent.reduce((a, s) => a + (s.durationSec || 0), 0) / 360) / 10,
    postsPublished: targets.filter((t) => t.status === 'done').length,
    postsFailed: targets.filter((t) => t.status === 'error').length,
    scheduled: posts.filter((p) => p.status === 'scheduled').length,
    accounts: db.list('accounts').length,
    destinations: db.list('destinations').length,
    mediaCount: db.list('media').length,
    mediaBytes: db.list('media').reduce((a, m) => a + (m.size || 0), 0),
  });
});

// ------------------------------------------------------------------ streams (ingest)
router.get('/api/platforms', (req, res) => sendJson(res, 200, PLATFORMS));
router.get('/api/streams', (req, res) => sendJson(res, 200, db.list('streams').map(streamOut)));
router.get('/api/live', (req, res) => sendJson(res, 200, allStates()));

router.post('/api/streams', async (req, res) => {
  const { name } = await readJson(req);
  sendJson(res, 201, streamOut(createStream(name || 'Nuova diretta')));
});

router.patch('/api/streams/:id', async (req, res) => {
  const s = must(db.get('streams', req.params.id), 'Stream');
  const body = await readJson(req);
  sendJson(res, 200, streamOut(db.update('streams', s.id, pick(body, ['name', 'record', 'preview', 'graceSeconds']))));
});

router.post('/api/streams/:id/regenerate-key', (req, res) => {
  const s = must(db.get('streams', req.params.id), 'Stream');
  sendJson(res, 200, streamOut(db.update('streams', s.id, { key: encrypt(`lc_${randomToken(18)}`) })));
});

router.post('/api/streams/:id/stop', (req, res) => {
  kickPublisher(must(db.get('streams', req.params.id), 'Stream').id);
  sendJson(res, 200, { ok: true });
});

router.delete('/api/streams/:id', async (req, res) => {
  const s = must(db.get('streams', req.params.id), 'Stream');
  if (db.list('streams').length <= 1) fail(400, 'Deve rimanere almeno uno stream');
  kickPublisher(s.id);
  for (const d of db.list('destinations', (x) => x.streamId === s.id)) { await removeDestination(d); db.remove('destinations', d.id); }
  db.remove('streams', s.id);
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------------------ destinations
router.get('/api/destinations', (req, res) => sendJson(res, 200, db.list('destinations').map(destOut)));

const DEST_FIELDS = ['name', 'platform', 'url', 'enabled', 'transcode', 'streamId'];
function validateDest(d) {
  if (!d.url || !/^(rtmps?|srt):\/\//i.test(d.url.trim())) fail(400, 'URL non valido: deve iniziare con rtmp://, rtmps:// o srt://');
  if (!db.get('streams', d.streamId)) fail(400, 'Stream di ingest non valido');
}

router.post('/api/destinations', async (req, res) => {
  const body = await readJson(req);
  const d = { enabled: true, transcode: { mode: 'copy' }, ...pick(body, DEST_FIELDS) };
  d.streamId ||= db.list('streams')[0]?.id;
  d.name ||= PLATFORMS.find((p) => p.id === d.platform)?.name || 'Destinazione';
  validateDest(d);
  const row = db.insert('destinations', { ...d, url: d.url.trim(), key: encrypt((body.key || '').trim()) });
  await syncDestination(row.id);
  sendJson(res, 201, destOut(row));
});

router.patch('/api/destinations/:id', async (req, res) => {
  const d = must(db.get('destinations', req.params.id), 'Destinazione');
  const body = await readJson(req);
  const patch = pick(body, DEST_FIELDS);
  if (body.key !== undefined) patch.key = encrypt(String(body.key).trim());
  validateDest({ ...d, ...patch });
  const row = db.update('destinations', d.id, patch);
  await syncDestination(row.id);
  sendJson(res, 200, destOut(row));
});

router.delete('/api/destinations/:id', async (req, res) => {
  const d = must(db.get('destinations', req.params.id), 'Destinazione');
  await removeDestination(d);
  db.remove('destinations', d.id);
  sendJson(res, 200, { ok: true });
});

router.get('/api/history/streams', (req, res) => {
  sendJson(res, 200, db.list('streamSessions').sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 200));
});

// ------------------------------------------------------------------ media library
router.get('/api/media', (req, res) => {
  sendJson(res, 200, db.list('media').sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});

router.post('/api/media/upload', async (req, res) => {
  const { files, fields } = await readMultipart(req, config.mediaDir);
  if (!files.length) fail(400, 'Nessun file ricevuto');
  const items = [];
  for (const f of files) items.push(await registerFile(f.path, { title: fields.title || f.filename, mime: f.mime }));
  sendJson(res, 201, items);
});

router.patch('/api/media/:id', async (req, res) => {
  const m = must(db.get('media', req.params.id), 'Media');
  sendJson(res, 200, db.update('media', m.id, pick(await readJson(req), ['title'])));
});

router.delete('/api/media/:id', (req, res) => {
  deleteMedia(must(db.get('media', req.params.id), 'Media'));
  sendJson(res, 200, { ok: true });
});

router.post('/api/media/:id/clip', async (req, res) => {
  const m = must(db.get('media', req.params.id), 'Media');
  if (m.type !== 'video') fail(400, 'Le clip si creano solo da video');
  const body = await readJson(req);
  if (!['original', 'crop916', 'blur916'].includes(body.mode || 'original')) fail(400, 'Modalità non valida');
  sendJson(res, 201, createClip(m, body));
});

router.get('/media/:id/file', (req, res) => {
  const m = must(db.get('media', req.params.id), 'Media');
  sendFile(req, res, mediaFile(m), { download: new URL(req.url, 'http://x').searchParams.has('dl') ? m.file : undefined });
});
router.get('/media/:id/thumb', (req, res) => {
  sendFile(req, res, thumbFile(must(db.get('media', req.params.id), 'Media')), { cache: 'max-age=3600' });
});

// Unguessable public links (needed by Instagram/Threads to fetch media from your server).
router.get('/m/:token/:name', (req, res) => {
  const m = must(db.find('media', (x) => x.publicToken === req.params.token), 'Media');
  sendFile(req, res, mediaFile(m));
}, pub);

// ------------------------------------------------------------------ VOD (Upload & Stream)
router.get('/api/vod', (req, res) => sendJson(res, 200, db.list('vod').sort((a, b) => b.startAt.localeCompare(a.startAt))));

router.post('/api/vod', async (req, res) => {
  const body = await readJson(req);
  const media = must(db.get('media', body.mediaId), 'Video');
  if (media.type !== 'video') fail(400, 'Serve un video');
  must(db.get('streams', body.streamId), 'Stream');
  const startAt = body.startAt ? new Date(body.startAt) : new Date();
  if (Number.isNaN(startAt.getTime())) fail(400, 'Data non valida');
  const v = db.insert('vod', {
    mediaId: media.id, streamId: body.streamId, title: body.title || media.title,
    startAt: startAt.toISOString(), loop: !!body.loop, status: 'scheduled',
    repeat: ['daily', 'weekly'].includes(body.repeat) ? body.repeat : 'none',
  });
  if (!body.startAt) startVod(v);
  emit('vod', v);
  sendJson(res, 201, v);
});

router.post('/api/vod/:id/cancel', async (req, res) => {
  const v = must(db.get('vod', req.params.id), 'Programmazione');
  await cancelVod(v);
  sendJson(res, 200, v);
});

router.delete('/api/vod/:id', async (req, res) => {
  const v = must(db.get('vod', req.params.id), 'Programmazione');
  await cancelVod(v);
  db.remove('vod', v.id);
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------------------ profiles & accounts
router.get('/api/profiles', (req, res) => { defaultProfileId(); sendJson(res, 200, db.list('profiles')); });
router.post('/api/profiles', async (req, res) => {
  const { name, color } = await readJson(req);
  if (!name) fail(400, 'Nome obbligatorio');
  sendJson(res, 201, db.insert('profiles', { name, color: color || '#7c5cff' }));
});
router.patch('/api/profiles/:id', async (req, res) => {
  const p = must(db.get('profiles', req.params.id), 'Profilo');
  sendJson(res, 200, db.update('profiles', p.id, pick(await readJson(req), ['name', 'color'])));
});
router.delete('/api/profiles/:id', (req, res) => {
  const p = must(db.get('profiles', req.params.id), 'Profilo');
  if (db.list('accounts', (a) => a.profileId === p.id).length) fail(400, 'Sposta o scollega prima gli account di questo profilo');
  db.remove('profiles', p.id);
  sendJson(res, 200, { ok: true });
});

router.get('/api/providers', (req, res) => sendJson(res, 200, providersMeta()));
router.get('/api/accounts', (req, res) => sendJson(res, 200, db.list('accounts').map(sanitizeAccount)));

router.post('/api/accounts', async (req, res) => {
  const body = await readJson(req);
  try {
    sendJson(res, 201, sanitizeAccount(await connectManual(body)));
  } catch (e) { fail(400, e.message); }
});

router.patch('/api/accounts/:id', async (req, res) => {
  const a = must(db.get('accounts', req.params.id), 'Account');
  sendJson(res, 200, sanitizeAccount(db.update('accounts', a.id, pick(await readJson(req), ['profileId', 'name']))));
});

// Latest publishing settings of the creator (TikTok creator_info), read fresh every time the composer shows the account.
router.get('/api/accounts/:id/creator-info', async (req, res) => {
  const a = must(db.get('accounts', req.params.id), 'Account');
  const p = providerById(a.provider);
  if (!p?.creatorInfo) fail(404, 'Informazioni creator non disponibili per questa piattaforma');
  let info;
  try { info = await p.creatorInfo({ token: await getAccessToken(a) }); } catch (e) { fail(502, e.message); }
  sendJson(res, 200, info);
});

router.post('/api/accounts/:id/verify', async (req, res) => {
  sendJson(res, 200, sanitizeAccount(await verifyAccount(must(db.get('accounts', req.params.id), 'Account'))));
});

router.delete('/api/accounts/:id', (req, res) => {
  const a = must(db.get('accounts', req.params.id), 'Account');
  db.remove('accounts', a.id);
  emit('accounts', {});
  sendJson(res, 200, { ok: true });
});

router.get('/oauth/:provider/start', (req, res) => {
  const p = must(providerById(req.params.provider), 'Provider');
  const profileId = new URL(req.url, 'http://x').searchParams.get('profileId');
  try {
    redirect(res, buildAuthorizeUrl(p.id, p.oauth, profileId));
  } catch (e) { redirect(res, `/#/accounts?error=${encodeURIComponent(e.message)}`); }
});

router.get('/oauth/:provider/callback', async (req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const entry = takePending(q.get('state'));
  try {
    if (q.get('error')) throw new Error(q.get('error_description') || q.get('error'));
    if (!entry || entry.provider !== req.params.provider) throw new Error('Sessione OAuth scaduta o non valida: riprova');
    const acc = await completeOAuth(entry, q.get('code'));
    redirect(res, `/#/accounts?connected=${encodeURIComponent(acc.name)}`);
  } catch (e) {
    redirect(res, `/#/accounts?error=${encodeURIComponent(e.message)}`);
  }
});

// ------------------------------------------------------------------ posts
router.get('/api/posts', (req, res) => {
  const status = new URL(req.url, 'http://x').searchParams.get('status');
  const rows = db.list('posts', status ? (p) => p.status === status : null);
  sendJson(res, 200, rows.sort((a, b) => (b.scheduledAt || b.createdAt).localeCompare(a.scheduledAt || a.createdAt)));
});

router.get('/api/posts/:id', (req, res) => sendJson(res, 200, must(db.get('posts', req.params.id), 'Post')));
router.get('/api/queue/next', (req, res) => sendJson(res, 200, { at: nextQueueSlot() }));

function buildPost(body, existing = {}) {
  const mediaIds = (body.mediaIds ?? existing.mediaIds ?? []).filter((id) => db.get('media', id));
  const targetsIn = body.targets ?? existing.targets ?? [];
  if (!targetsIn.length) fail(400, 'Seleziona almeno un account');
  const targets = targetsIn.map((t) => {
    const acc = must(db.get('accounts', t.accountId), 'Account');
    return { accountId: acc.id, provider: acc.provider, options: t.options || {}, caption: t.caption || '', title: t.title || '', status: 'pending' };
  });
  const caption = body.caption ?? existing.caption ?? '';
  if (!caption.trim() && !mediaIds.length) fail(400, 'Scrivi un testo o allega un media');
  let scheduledAt = null;
  if (body.queue) {
    scheduledAt = nextQueueSlot();
    if (!scheduledAt) fail(400, 'Nessuno slot di coda configurato (Impostazioni)');
  } else if (body.scheduledAt) {
    const d = new Date(body.scheduledAt);
    if (Number.isNaN(d.getTime())) fail(400, 'Data di programmazione non valida');
    scheduledAt = d.toISOString();
  }
  return {
    caption, title: body.title ?? existing.title ?? '', firstComment: body.firstComment ?? existing.firstComment ?? '',
    mediaIds, targets, scheduledAt, status: body.draft ? 'draft' : scheduledAt ? 'scheduled' : 'publishing',
  };
}

router.post('/api/posts', async (req, res) => {
  const post = db.insert('posts', buildPost(await readJson(req)));
  emit('post', post);
  if (post.status === 'publishing') publishPost(post);
  sendJson(res, 201, post);
});

router.patch('/api/posts/:id', async (req, res) => {
  const p = must(db.get('posts', req.params.id), 'Post');
  if (!['scheduled', 'draft'].includes(p.status)) fail(400, 'Si possono modificare solo post programmati o bozze');
  const updated = db.update('posts', p.id, buildPost(await readJson(req), p));
  emit('post', updated);
  if (updated.status === 'publishing') publishPost(updated);
  sendJson(res, 200, updated);
});

router.post('/api/posts/:id/publish', (req, res) => {
  const p = must(db.get('posts', req.params.id), 'Post');
  if (p.status === 'publishing') fail(409, 'Pubblicazione già in corso');
  publishPost(p);
  sendJson(res, 200, p);
});

router.delete('/api/posts/:id', (req, res) => {
  const p = must(db.get('posts', req.params.id), 'Post');
  if (p.status === 'publishing') fail(409, 'Pubblicazione in corso');
  db.remove('posts', p.id);
  emit('post:deleted', { id: p.id });
  sendJson(res, 200, { ok: true });
});

// One-shot multipart upload + publish. Also a drop-in for the Upload-Post API (POST /api/upload,
// "Authorization: Apikey <key>", fields video / user / platform[] / title / description / <platform>_title ...),
// so existing Upload-Post scripts work by only changing the base URL and the key.
// curl -H "Authorization: Bearer KEY" -F "video=@clip.mp4" -F "title=Ciao #indiedev" -F "platform[]=tiktok" -F "platform[]=instagram" http://host:8080/api/upload
const compatStatus = (s) => ({ done: 'completed', partial: 'completed', error: 'failed', scheduled: 'scheduled', draft: 'draft' }[s] || 'in_progress');
function uploadReply(post) {
  return { success: true, request_id: post.id, status: compatStatus(post.status), message: 'Upload ricevuto', post };
}

async function compatUpload(req, res) {
  const idem = req.headers['idempotency-key'];
  const previous = idem && db.find('posts', (p) => p.idempotencyKey === idem);
  if (previous) { req.resume(); return sendJson(res, 200, uploadReply(previous)); }

  const { files, fields } = await readMultipart(req, config.mediaDir);
  const platforms = [].concat(fields.platforms ?? fields.platform ?? []).map((p) => String(p).toLowerCase().replace(/^twitter$/, 'x'));
  const accountIds = [].concat(fields.accounts ?? []);
  const profileName = fields.profile || fields.user;
  const profile = profileName
    ? db.find('profiles', (p) => p.id === profileName || p.name.toLowerCase() === String(profileName).toLowerCase()) : null;
  if (profileName && !profile) fail(404, `Profilo "${profileName}" non trovato in LiberaCast`);
  const accounts = db.list('accounts', (a) => accountIds.includes(a.id)
    || (platforms.includes(a.provider) && (!profile || a.profileId === profile.id)));
  const missing = platforms.filter((p) => !accounts.some((a) => a.provider === p));
  if (!accounts.length || missing.length) fail(400, `Nessun account collegato per: ${(missing.length ? missing : platforms).join(', ') || '(nessuna piattaforma indicata)'}`);
  let options = {};
  try { options = fields.options ? JSON.parse(fields.options) : {}; } catch { fail(400, 'options deve essere JSON'); }

  const mediaIds = [];
  for (const f of files) mediaIds.push((await registerFile(f.path, { title: fields.title || f.filename, mime: f.mime })).id);

  // Upload-Post semantics: "title" is the caption on TikTok/Instagram/X…, and the video title on YouTube.
  const title = fields.title || '';
  const caption = fields.caption || fields.description || title;
  const targets = accounts.map((a) => {
    const p = a.provider;
    const opt = { ...(options[p] || {}) };
    if (p === 'youtube') {
      if (fields.privacyStatus) opt.privacy = fields.privacyStatus;
      if (fields.categoryId) opt.categoryId = fields.categoryId;
      if (fields.tags) opt.tags = [].concat(fields.tags).join(',');
    }
    if (p === 'tiktok') {
      // TikTok requires the creator to choose the privacy: LiberaCast never picks one on their behalf. Without an
      // explicit privacy_level the video goes to the creator's TikTok inbox as a draft, to be finished in the app.
      if (fields.privacy_level) opt.privacy = fields.privacy_level;
      if (!opt.privacy) opt.mode ??= 'draft';
      // Upload-Post field names. TikTok wants every interaction off unless the creator turns it on, so an interaction
      // is allowed only when the request says so explicitly (disable_comment=false, disable_duet=false, …).
      for (const [f, k] of [['disable_comment', 'allowComments'], ['disable_duet', 'allowDuet'], ['disable_stitch', 'allowStitch']]) {
        opt[k] ??= String(fields[f]) === 'false';
      }
      const organic = String(fields.brand_organic_toggle) === 'true';
      const branded = String(fields.brand_content_toggle) === 'true';
      if (organic || branded) Object.assign(opt, { commercial: true, yourBrand: organic, brandedContent: branded });
    }
    if (p === 'instagram' && fields.media_type) opt.kind = fields.media_type === 'STORIES' ? 'STORIES' : 'REELS';
    if (p === 'instagram' && fields.share_to_feed) opt.shareToFeed = fields.share_to_feed !== 'false';
    return {
      accountId: a.id, options: opt,
      title: p === 'youtube' ? (fields.youtube_title || '') : '',
      caption: p === 'youtube' ? (fields.youtube_description || fields.description || '') : (fields[`${p}_description`] || fields[`${p}_title`] || ''),
    };
  });
  const post = db.insert('posts', {
    ...buildPost({
      caption, title, firstComment: fields.first_comment || '', mediaIds, targets,
      scheduledAt: fields.scheduled_at || fields.scheduled_date, queue: fields.queue === 'true' || fields.add_to_queue === 'true',
    }),
    idempotencyKey: idem || null, source: 'api',
  });
  emit('post', post);
  if (post.status === 'publishing') publishPost(post);
  sendJson(res, 200, uploadReply(post));
}
router.post('/api/v1/upload', compatUpload);
router.post('/api/upload', compatUpload);

// Upload-Post compatible status check: GET /api/uploadposts/status?request_id=<post id>
router.get('/api/uploadposts/status', (req, res) => {
  const id = new URL(req.url, 'http://x').searchParams.get('request_id');
  const post = must(db.get('posts', id), 'Richiesta');
  const status = compatStatus(post.status);
  const out = { success: true, request_id: post.id, status };
  if (['completed', 'failed'].includes(status)) {
    out.results = post.targets.map((t) => ({
      platform: t.provider, success: t.status === 'done', status: t.status, url: t.url || null, error: t.error || null, note: t.note || null,
    }));
  }
  sendJson(res, 200, out);
});

// ------------------------------------------------------------------ chat
router.get('/api/chat', (req, res) => sendJson(res, 200, { messages: getMessages(), status: chatStatus(), sources: db.list('chatSources') }));
router.post('/api/chat/sources', async (req, res) => {
  const b = await readJson(req);
  if (b.platform === 'twitch' && !b.channel) fail(400, 'Indica il canale Twitch');
  if (b.platform === 'youtube' && !db.get('accounts', b.accountId)) fail(400, 'Collega un account YouTube');
  if (!['twitch', 'youtube'].includes(b.platform)) fail(400, 'Piattaforma chat non supportata');
  const src = db.insert('chatSources', { platform: b.platform, channel: b.channel || null, accountId: b.accountId || null, enabled: true });
  if (chatStatus().running) restartSource(src.id);
  sendJson(res, 201, src);
});
router.delete('/api/chat/sources/:id', (req, res) => {
  const s = must(db.get('chatSources', req.params.id), 'Sorgente');
  db.remove('chatSources', s.id);
  restartSource(s.id);
  sendJson(res, 200, { ok: true });
});
router.post('/api/chat/start', (req, res) => { startChat(); sendJson(res, 200, chatStatus()); });
router.post('/api/chat/stop', (req, res) => { stopChat(); sendJson(res, 200, chatStatus()); });
router.post('/api/chat/send', async (req, res) => {
  const { text } = await readJson(req);
  if (!text?.trim()) fail(400, 'Messaggio vuoto');
  try { await sendYoutubeMessage(text.trim()); } catch (e) { fail(400, e.message); }
  sendJson(res, 200, { ok: true });
});

// OBS overlay: token in the URL because browser sources have no session cookie.
router.get('/api/overlay/chat', (req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const token = q.get('token');
  if (!token || token !== db.settings.overlayToken) fail(403, 'Token overlay non valido');
  subscribe(req, res, { filter: (t) => t === 'chat' });
  // OBS dock mode: replay recent messages so the panel is not empty after a reload.
  if (q.get('history')) for (const m of getMessages().slice(-50)) res.write(`event: chat\ndata: ${JSON.stringify(m)}\n\n`);
}, pub);

// ------------------------------------------------------------------ LiberaCast Cam (phone as webcam, Wi-Fi or USB)
router.get('/api/cam', (req, res) => sendJson(res, 200, camStatus()));
router.patch('/api/cam', async (req, res) => {
  const body = await readJson(req);
  const s = camSettings();
  if (body.port !== undefined) {
    const p = Number(body.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535 || p === config.port || p === config.rtmpPort) fail(400, 'Porta non valida (1024–65535, diversa da dashboard e RTMP)');
    s.port = p;
  }
  if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
  db.save();
  await restartCam();
  sendJson(res, 200, camStatus());
});
router.post('/api/cam/regenerate', async (req, res) => {
  const { what } = await readJson(req);
  regenerate(what === 'token' ? 'token' : 'code');
  sendJson(res, 200, camStatus());
});
router.post('/api/cam/open-on-phone', async (req, res) => {
  const { serial } = await readJson(req);
  try { await openOnPhone(String(serial || ''), camStatus().usbUrl); } catch (e) { fail(400, e.message); }
  sendJson(res, 200, { ok: true });
});

// Native USB mode: LiberaCast runs its own camera program on the phone (no browser, up to 60 fps).
router.post('/api/cam/native', async (req, res) => {
  const { serial, action, camera, fps, res: resolution } = await readJson(req);
  if (!camSettings().enabled) fail(400, 'Attiva prima la fotocamera del telefono');
  try {
    if (action === 'stop') await stopNative(String(serial || ''));
    else await startNative(String(serial || ''), { ...(camera ? { camera: camera === 'front' ? 'front' : 'back' } : {}), fps: Number(fps) >= 50 ? 60 : 30, res: Number(resolution) === 720 ? 720 : 1080 });
  } catch (e) { fail(400, e.message); }
  sendJson(res, 200, camStatus());
});

// ------------------------------------------------------------------ settings & API keys
const SECRET_PATHS = ['clientSecret'];
router.get('/api/settings', (req, res) => {
  const s = structuredClone(db.settings);
  for (const app of Object.values(s.oauth || {})) for (const k of SECRET_PATHS) if (app[k]) app[k] = '••••••••';
  sendJson(res, 200, { settings: s, oauthApps: oauthAppsMeta() });
});

router.patch('/api/settings', async (req, res) => {
  const body = await readJson(req);
  const allowed = pick(body, ['publicUrl', 'ffmpegPath', 'timezone', 'queueSlots', 'graphVersion', 'linkedinVersion', 'chatAutoStart', 'oauth']);
  if (allowed.oauth) {
    for (const [id, app] of Object.entries(allowed.oauth)) {
      if (!(id in db.settings.oauth)) { delete allowed.oauth[id]; continue; }
      if (app.clientSecret === '••••••••' || app.clientSecret === undefined) delete app.clientSecret;
      else app.clientSecret = encrypt(app.clientSecret);
      if (typeof app.clientId === 'string') app.clientId = app.clientId.trim();
    }
  }
  if (allowed.publicUrl) allowed.publicUrl = allowed.publicUrl.trim().replace(/\/+$/, '');
  if (allowed.timezone) {
    try { new Intl.DateTimeFormat('en', { timeZone: allowed.timezone }); } catch { fail(400, 'Fuso orario non valido'); }
  }
  if (allowed.queueSlots) allowed.queueSlots = allowed.queueSlots.filter((s) => /^\d{1,2}:\d{2}$/.test(s));
  deepMerge(db.settings, allowed);
  db.save();
  sendJson(res, 200, { ok: true });
});

router.post('/api/settings/overlay-token', (req, res) => {
  db.settings.overlayToken = randomToken(18);
  db.save();
  sendJson(res, 200, { overlayToken: db.settings.overlayToken });
});

router.get('/api/apikeys', (req, res) => sendJson(res, 200, db.list('apiKeys').map(({ hash, ...k }) => k)));
router.post('/api/apikeys', async (req, res) => {
  const { name } = await readJson(req);
  const key = `lc_${randomToken(24)}`;
  const row = db.insert('apiKeys', { name: name || 'Chiave API', hash: sha256(key), prefix: key.slice(0, 7), lastUsedAt: null });
  sendJson(res, 201, { id: row.id, name: row.name, prefix: row.prefix, key });
});
router.delete('/api/apikeys/:id', (req, res) => {
  db.remove('apiKeys', must(db.get('apiKeys', req.params.id), 'Chiave').id);
  sendJson(res, 200, { ok: true });
});

// HLS preview segments (dashboard only, cookie-authenticated)
router.get('/hls/:stream/:file', (req, res) => {
  const file = path.join(config.hlsDir, req.params.stream, path.basename(req.params.file));
  if (!fs.existsSync(file)) fail(404, 'Anteprima non disponibile');
  sendFile(req, res, file, { cache: 'no-store' });
});
