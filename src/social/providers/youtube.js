// YouTube Data API v3 — resumable upload. Docs: https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
import { bearer, fileBlob, firstOf, http, httpJson, truncate } from '../util.js';

// snippet.title (100 chars) and snippet.description (5000 bytes) may not contain "<" or ">".
const clean = (s = '') => s.replace(/[<>]/g, '');
const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function truncateBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = '';
  let bytes = 3; // room for the trailing "…" (3 bytes in UTF-8)
  for (const { segment } of seg.segment(text)) {
    const b = Buffer.byteLength(segment);
    if (bytes + b > maxBytes) break;
    out += segment;
    bytes += b;
  }
  return out + '…';
}
// snippet.tags: 500 characters in total, commas between tags included.
function limitTags(list) {
  const out = [];
  let len = 0;
  for (const t of list) {
    const cost = t.length + (t.includes(' ') ? 2 : 0) + (out.length ? 1 : 0);
    if (len + cost > 500) break;
    out.push(t);
    len += cost;
  }
  return out;
}

export default {
  id: 'youtube',
  name: 'YouTube',
  color: '#ff0033',
  oauth: 'google',
  supports: { video: true, image: false, text: false },
  limits: { caption: 5000, title: 100 },
  help: 'Crea un progetto su Google Cloud, abilita "YouTube Data API v3" e crea un client OAuth di tipo "Applicazione web". '
    + 'Nota: la quota giornaliera dell\'API limita il numero di upload al giorno (aumentabile su richiesta a Google).',
  options: [
    { key: 'privacy', label: 'Visibilità', type: 'select', default: 'public',
      choices: [['public', 'Pubblico'], ['unlisted', 'Non in elenco'], ['private', 'Privato']] },
    { key: 'categoryId', label: 'Categoria', type: 'select', default: '20',
      choices: [['20', 'Giochi'], ['22', 'Persone e blog'], ['24', 'Intrattenimento'], ['28', 'Scienza e tecnologia'], ['10', 'Musica'], ['27', 'Istruzione']] },
    { key: 'tags', label: 'Tag (separati da virgola)', type: 'text' },
    { key: 'madeForKids', label: 'Destinato ai bambini', type: 'checkbox', default: false },
  ],

  async profile({ token }) {
    const r = await httpJson('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: bearer(token) });
    const ch = r.items?.[0];
    if (!ch) throw new Error('Questo account Google non ha un canale YouTube');
    return { remoteId: ch.id, name: ch.snippet.title, handle: ch.snippet.customUrl, avatar: ch.snippet.thumbnails?.default?.url };
  },

  async publish({ token, media, caption, title, options, firstComment }) {
    const video = firstOf(media, 'video');
    if (!video) throw new Error('YouTube accetta solo video');
    const meta = {
      snippet: {
        title: truncate(clean(title || caption.split('\n')[0] || video.title).trim() || 'Video', 100),
        description: truncateBytes(clean(caption), 5000),
        tags: limitTags((options.tags || '').split(',').map((t) => clean(t).trim()).filter(Boolean)),
        categoryId: options.categoryId || '20',
      },
      status: { privacyStatus: options.privacy || 'public', selfDeclaredMadeForKids: !!options.madeForKids },
    };
    const { res } = await http('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: bearer(token, {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(video.size),
        'X-Upload-Content-Type': video.mime || 'video/mp4',
      }),
      body: JSON.stringify(meta),
    });
    const uploadUrl = res.headers.get('location');
    if (!uploadUrl) throw new Error('YouTube non ha restituito l\'URL di upload');
    const { json } = await http(uploadUrl, {
      method: 'PUT', headers: bearer(token, { 'Content-Type': video.mime || 'video/mp4' }), body: await fileBlob(video),
    });
    if (firstComment) {
      await http('https://www.googleapis.com/youtube/v3/commentThreads?part=snippet', {
        method: 'POST', headers: bearer(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ snippet: { videoId: json.id, topLevelComment: { snippet: { textOriginal: firstComment } } } }),
      }).catch(() => {});
    }
    const isShort = video.height > video.width && video.duration <= 180;
    return { remoteId: json.id, url: isShort ? `https://youtube.com/shorts/${json.id}` : `https://youtu.be/${json.id}` };
  },
};
