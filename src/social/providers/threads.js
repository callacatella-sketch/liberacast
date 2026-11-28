// Threads API: text, image and video posts. Media must be reachable at a public URL.
// Docs: https://developers.facebook.com/docs/threads/posts
import { firstOf, form, httpJson, poll, sleep, truncate } from '../util.js';

const API = 'https://graph.threads.net/v1.0';

export default {
  id: 'threads',
  name: 'Threads',
  color: '#a0a0a0',
  supports: { video: true, image: true, text: true },
  limits: { caption: 500 },
  fields: [
    { key: 'userId', label: 'Threads User ID' },
    { key: 'accessToken', label: 'Access token (lunga durata)', secret: true },
  ],
  help: 'Crea un\'app Meta con il caso d\'uso "Accesso all\'API Threads" (permessi threads_basic e threads_content_publish). '
    + 'Foto e video richiedono che l\'istanza sia raggiungibile da Internet (URL pubblico).',
  options: [],

  async profile({ creds }) {
    const r = await httpJson(`${API}/me?fields=id,username,threads_profile_picture_url&access_token=${encodeURIComponent(creds.accessToken)}`);
    return { remoteId: r.id, name: r.username, handle: r.username, avatar: r.threads_profile_picture_url };
  },

  async publish({ creds, media, caption, firstComment, publicUrl }) {
    const token = creds.accessToken;
    const video = firstOf(media, 'video');
    const image = firstOf(media, 'image');
    const params = { text: truncate(caption, 500), access_token: token };
    if (video || image) {
      const url = publicUrl(video || image);
      if (!url) throw new Error('Threads richiede un URL pubblico per foto e video (Impostazioni → URL pubblico)');
      Object.assign(params, video ? { media_type: 'VIDEO', video_url: url } : { media_type: 'IMAGE', image_url: url });
    } else params.media_type = 'TEXT';

    const create = async (p) => {
      const c = await httpJson(`${API}/${creds.userId}/threads`, { method: 'POST', body: form(p) });
      await poll(async () => {
        const s = await httpJson(`${API}/${c.id}?fields=status,error_message&access_token=${encodeURIComponent(token)}`);
        if (s.status === 'ERROR') throw new Error(`Threads: ${s.error_message || 'errore elaborazione'}`);
        return s.status === 'FINISHED' ? s : null;
      }, { every: 4000, label: 'l\'elaborazione Threads' });
      const pub = await httpJson(`${API}/${creds.userId}/threads_publish`, { method: 'POST', body: form({ creation_id: c.id, access_token: token }) });
      return pub.id;
    };

    const id = await create(params);
    if (firstComment) {
      await sleep(2000);
      await create({ media_type: 'TEXT', text: truncate(firstComment, 500), reply_to_id: id, access_token: token }).catch(() => {});
    }
    const info = await httpJson(`${API}/${id}?fields=permalink&access_token=${encodeURIComponent(token)}`).catch(() => ({}));
    return { remoteId: id, url: info.permalink || null };
  },
};
