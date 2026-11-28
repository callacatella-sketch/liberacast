// X (Twitter) API v2: chunked media upload + post. Requires OAuth 2.0 user context
// with the media.write scope. Docs: https://docs.x.com/x-api/media/quickstart/media-upload-chunked
import { bearer, http, httpJson, poll, readChunk, truncate } from '../util.js';

const API = 'https://api.x.com/2';
const CHUNK = 4 * 1024 * 1024;

async function uploadMedia(token, item) {
  const category = item.type === 'video' ? 'tweet_video' : item.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image';
  const init = await httpJson(`${API}/media/upload/initialize`, {
    method: 'POST',
    headers: bearer(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ media_type: item.mime || 'video/mp4', total_bytes: item.size, media_category: category }),
  });
  const id = init.data?.id;
  if (!id) throw new Error('X non ha restituito un media id');
  for (let i = 0, off = 0; off < item.size; i++, off += CHUNK) {
    const fd = new FormData();
    fd.append('segment_index', String(i));
    fd.append('media', new Blob([await readChunk(item, off, Math.min(item.size, off + CHUNK) - 1)]), 'chunk');
    await http(`${API}/media/upload/${id}/append`, { method: 'POST', headers: bearer(token), body: fd });
  }
  const fin = await httpJson(`${API}/media/upload/${id}/finalize`, { method: 'POST', headers: bearer(token) });
  if (fin.data?.processing_info) {
    await poll(async () => {
      const s = await httpJson(`${API}/media/upload?command=STATUS&media_id=${id}`, { headers: bearer(token) });
      const st = s.data?.processing_info?.state;
      if (st === 'failed') throw new Error(`X: ${s.data.processing_info.error?.message || 'elaborazione media fallita'}`);
      return st === 'succeeded' || !st ? s : null;
    }, { every: 3000, label: 'l\'elaborazione X' });
  }
  return id;
}

export default {
  id: 'x',
  name: 'X (Twitter)',
  color: '#e7e9ea',
  oauth: 'x',
  supports: { video: true, image: true, text: true },
  limits: { caption: 280 },
  help: 'Crea un progetto su developer.x.com, attiva "User authentication" OAuth 2.0 come Web App (tipo Confidential) '
    + 'e incolla Client ID e Client Secret. L\'API X è a consumo: servono crediti prepagati nella Developer Console (ogni post ha un costo).',
  options: [],

  async profile({ token }) {
    const r = await httpJson(`${API}/users/me?user.fields=profile_image_url,username,name`, { headers: bearer(token) });
    return { remoteId: r.data.id, name: r.data.name, handle: r.data.username, avatar: r.data.profile_image_url };
  },

  async publish({ token, account, media, caption, firstComment }) {
    const items = media.filter((m) => m.type === 'video').slice(0, 1);
    if (!items.length) items.push(...media.filter((m) => m.type === 'image').slice(0, 4));
    const mediaIds = [];
    for (const m of items) mediaIds.push(await uploadMedia(token, m));
    const body = { text: truncate(caption, 280) };
    if (mediaIds.length) body.media = { media_ids: mediaIds };
    const r = await httpJson(`${API}/tweets`, { method: 'POST', headers: bearer(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
    const id = r.data.id;
    if (firstComment) {
      await http(`${API}/tweets`, {
        method: 'POST', headers: bearer(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text: truncate(firstComment, 280), reply: { in_reply_to_tweet_id: id } }),
      }).catch(() => {});
    }
    return { remoteId: id, url: `https://x.com/${account.handle || 'i'}/status/${id}` };
  },
};
