// Bluesky (AT Protocol): text, up to 4 images, or one video (via the official video service).
// Docs: https://docs.bsky.app/docs/advanced-guides/posts , https://docs.bsky.app/docs/tutorials/video
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { mediaFile } from '../../media/library.js';
import { runToCompletion } from '../../media/ffmpeg.js';
import { bearer, fileBlob, httpJson, poll, truncate } from '../util.js';

async function session(creds) {
  const service = (creds.service || 'https://bsky.social').replace(/\/+$/, '');
  const s = await httpJson(`${service}/xrpc/com.atproto.server.createSession`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: creds.handle, password: creds.appPassword }),
  });
  const pds = s.didDoc?.service?.find((x) => x.id === '#atproto_pds')?.serviceEndpoint || service;
  return { ...s, pds: pds.replace(/\/+$/, '') };
}

// Rich-text facets for links and #hashtags (byte offsets in UTF-8).
function facets(text) {
  const enc = new TextEncoder();
  const out = [];
  const at = (i) => enc.encode(text.slice(0, i)).length;
  for (const m of text.matchAll(/https?:\/\/[^\s)]+/g)) {
    out.push({ index: { byteStart: at(m.index), byteEnd: at(m.index + m[0].length) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  for (const m of text.matchAll(/(^|\s)#([^\s#.,!?;:()]+)/g)) {
    const start = m.index + m[1].length;
    out.push({ index: { byteStart: at(start), byteEnd: at(start + 1 + m[2].length) }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[2] }] });
  }
  return out;
}

async function uploadBlob(s, body, mime) {
  const r = await httpJson(`${s.pds}/xrpc/com.atproto.repo.uploadBlob`, {
    method: 'POST', headers: bearer(s.accessJwt, { 'Content-Type': mime }), body,
  });
  return r.blob;
}

async function uploadVideo(s, video) {
  const mime = video.mime || 'video/mp4';
  let up;
  try {
    // Service auth: aud = did:web of the user's PDS host, lxm = com.atproto.repo.uploadBlob (docs.bsky.app/docs/tutorials/video).
    const aud = `did:web:${new URL(s.pds).host}`;
    const exp = Math.floor(Date.now() / 1000) + 1800;
    const { token } = await httpJson(`${s.pds}/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(aud)}&lxm=com.atproto.repo.uploadBlob&exp=${exp}`, {
      headers: bearer(s.accessJwt),
    });
    up = await httpJson(`https://video.bsky.app/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(s.did)}&name=${encodeURIComponent(video.file)}`, {
      method: 'POST', headers: bearer(token, { 'Content-Type': mime }), body: await fileBlob(video),
    });
  } catch (e) {
    // Same file already processed: the service answers with an error that still carries the job.
    if (e.body?.jobId) up = e.body;
    // Fallback: direct blob upload to the PDS when the video service is unreachable.
    else return uploadBlob(s, await fileBlob(video), mime);
  }
  // uploadVideo returns an app.bsky.video.defs#jobStatus (jobId, state, blob?).
  const first = up.jobStatus || up;
  if (first.blob) return first.blob;
  const done = await poll(async () => {
    const st = await httpJson(`https://video.bsky.app/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(first.jobId)}`);
    const j = st.jobStatus || {};
    if (j.state === 'JOB_STATE_FAILED') throw new Error(`Bluesky video: ${j.error || j.message || 'elaborazione fallita'}`);
    return j.blob ? j : null;
  }, { every: 3000, label: 'l\'elaborazione video Bluesky' });
  return done.blob;
}

// Bluesky caps image blobs at ~1 MB: re-encode bigger images.
async function imageBytes(item) {
  if (item.size <= 950 * 1024) return { body: await fileBlob(item), mime: item.mime || 'image/jpeg' };
  const out = path.join(config.tmpDir, `bsky_${item.id}.jpg`);
  await runToCompletion(['-i', mediaFile(item), '-vf', "scale='min(2000,iw)':-2", '-q:v', '5', out]);
  const buf = fs.readFileSync(out);
  fs.rm(out, { force: true }, () => {});
  return { body: buf, mime: 'image/jpeg' };
}

export default {
  id: 'bluesky',
  name: 'Bluesky',
  color: '#1185fe',
  supports: { video: true, image: true, text: true },
  limits: { caption: 300 },
  fields: [
    { key: 'handle', label: 'Handle (es. nome.bsky.social)' },
    { key: 'appPassword', label: 'App password', secret: true },
    { key: 'service', label: 'Server PDS', default: 'https://bsky.social' },
  ],
  help: 'Bluesky → Impostazioni → Privacy e sicurezza → Password per app → crea una nuova password. Non usare la password principale.',
  options: [],

  async profile({ creds }) {
    const s = await session(creds);
    const p = await httpJson(`${s.pds}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(s.did)}`, { headers: bearer(s.accessJwt) }).catch(() => ({}));
    return { remoteId: s.did, name: p.displayName || s.handle, handle: s.handle, avatar: p.avatar };
  },

  async publish({ creds, media, caption }) {
    const s = await session(creds);
    const text = truncate(caption, 300);
    const record = { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString(), facets: facets(text) };
    const video = media.find((m) => m.type === 'video');
    const images = media.filter((m) => m.type === 'image').slice(0, 4);
    if (video) {
      record.embed = { $type: 'app.bsky.embed.video', video: await uploadVideo(s, video),
        ...(video.width ? { aspectRatio: { width: video.width, height: video.height } } : {}) };
    } else if (images.length) {
      const list = [];
      for (const img of images) {
        const { body, mime } = await imageBytes(img);
        list.push({ alt: img.title || '', image: await uploadBlob(s, body, mime),
          ...(img.width ? { aspectRatio: { width: img.width, height: img.height } } : {}) });
      }
      record.embed = { $type: 'app.bsky.embed.images', images: list };
    }
    const r = await httpJson(`${s.pds}/xrpc/com.atproto.repo.createRecord`, {
      method: 'POST', headers: bearer(s.accessJwt, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', record }),
    });
    const rkey = r.uri.split('/').pop();
    return { remoteId: r.uri, url: `https://bsky.app/profile/${s.handle}/post/${rkey}` };
  },
};
