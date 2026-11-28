// Mastodon (and compatible Fediverse servers). Docs: https://docs.joinmastodon.org/methods/statuses/
import { bearer, fileBlob, httpJson, poll, truncate } from '../util.js';

const base = (creds) => creds.instance.replace(/\/+$/, '').replace(/^(?!https?:\/\/)/, 'https://');

export default {
  id: 'mastodon',
  name: 'Mastodon',
  color: '#6364ff',
  supports: { video: true, image: true, text: true },
  limits: { caption: 500 },
  fields: [
    { key: 'instance', label: 'Istanza (es. mastodon.uno)' },
    { key: 'accessToken', label: 'Access token', secret: true },
  ],
  help: 'Sulla tua istanza: Preferenze → Sviluppo → Nuova applicazione, con permessi write:statuses e write:media. Copia "Il tuo token di accesso".',
  options: [
    { key: 'visibility', label: 'Visibilità', type: 'select', default: 'public',
      choices: [['public', 'Pubblico'], ['unlisted', 'Non in elenco'], ['private', 'Solo follower']] },
  ],

  async profile({ creds }) {
    const r = await httpJson(`${base(creds)}/api/v1/accounts/verify_credentials`, { headers: bearer(creds.accessToken) });
    return { remoteId: r.id, name: r.display_name || r.username, handle: r.acct, avatar: r.avatar };
  },

  async publish({ creds, media, caption, options }) {
    const b = base(creds);
    const ids = [];
    const items = media.filter((m) => m.type === 'video').slice(0, 1);
    if (!items.length) items.push(...media.filter((m) => m.type === 'image').slice(0, 4));
    for (const m of items) {
      const fd = new FormData();
      fd.append('file', await fileBlob(m), m.file);
      if (m.title) fd.append('description', m.title);
      const r = await httpJson(`${b}/api/v2/media`, { method: 'POST', headers: bearer(creds.accessToken), body: fd });
      if (!r.url) {
        await poll(async () => {
          const s = await httpJson(`${b}/api/v1/media/${r.id}`, { headers: bearer(creds.accessToken) });
          return s.url ? s : null;
        }, { every: 3000, label: 'l\'elaborazione Mastodon' });
      }
      ids.push(r.id);
    }
    const st = await httpJson(`${b}/api/v1/statuses`, {
      method: 'POST', headers: bearer(creds.accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status: truncate(caption, 500), media_ids: ids, visibility: options.visibility || 'public' }),
    });
    return { remoteId: st.id, url: st.url };
  },
};
