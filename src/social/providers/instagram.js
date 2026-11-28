// Instagram Graph API (Reels, Stories, image posts). Video goes up via resumable upload,
// so it works even without a public URL; images need the instance's public URL.
// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing
import { fileBlob, firstOf, form, graphVer, http, httpJson, poll, readChunk, sleep, truncate } from '../util.js';

// Upload to rupload.facebook.com. Observed behaviour (Nov 2026): the first POST of a multi-MB video often
// fails with 400 "Request processing failed" / FILE_NOT_FOUND and an identical retry succeeds. So: retry,
// trust the container's video_status over the HTTP answer, resume from bytes_transferred when partial.
async function resumableUpload(base, container, token, video) {
  const uri = container.uri || `https://rupload.facebook.com/ig-api-upload/${graphVer()}/${container.id}`;
  const status = async () => (await httpJson(`${base}/${container.id}?fields=video_status&access_token=${encodeURIComponent(token)}`)).video_status?.uploading_phase || {};
  let offset = 0;
  let lastError = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const body = offset ? await readChunk(video, offset, video.size - 1) : await fileBlob(video);
    const res = await fetch(uri, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, offset: String(offset), file_size: String(video.size), 'Content-Type': 'application/octet-stream' },
      body,
    });
    const text = await res.text();
    if (res.ok && /"success"\s*:\s*true/.test(text)) return;
    lastError = text.slice(0, 300);
    await sleep(3000);
    const up = await status().catch(() => ({}));
    if (up.status === 'complete') return;
    if (up.errors?.[0]?.message) lastError = up.errors[0].message;
    offset = up.status === 'in_progress' ? Number(up.bytes_transferred) || 0 : 0;
  }
  throw new Error(`Instagram upload non completato: ${lastError}`);
}

export default {
  id: 'instagram',
  name: 'Instagram',
  color: '#e1306c',
  supports: { video: true, image: true, text: false },
  limits: { caption: 2200 },
  fields: [
    { key: 'accessToken', label: 'Token utente di lunga durata (Graph API Explorer → Estendi)', secret: true },
    { key: 'igUserId', label: 'Instagram User ID (facoltativo: lo trovo io dalla Pagina Facebook)', optional: true },
    { key: 'apiHost', label: 'Host API', type: 'select', default: 'graph.facebook.com',
      choices: [['graph.facebook.com', 'graph.facebook.com (Login con Facebook)'], ['graph.instagram.com', 'graph.instagram.com (Login con Instagram)']] },
  ],
  help: 'Serve un account Instagram professionale collegato a una Pagina Facebook e un\'app Meta (modalità sviluppo) con i permessi '
    + 'instagram_basic, instagram_content_publish, pages_show_list, pages_read_engagement, business_management. Incolla il token UTENTE '
    + 'esteso (Graph API Explorer → token utente → Debugger → Estendi): LiberaCast trova da solo l\'account Instagram. Il token dura circa '
    + '60 giorni: la scadenza è mostrata qui sotto, rinnovalo prima. Reel e Storie non richiedono URL pubblico.',
  options: [
    { key: 'kind', label: 'Formato video', type: 'select', default: 'REELS', choices: [['REELS', 'Reel'], ['STORIES', 'Storia']] },
    { key: 'shareToFeed', label: 'Mostra il Reel anche nel feed', type: 'checkbox', default: true },
  ],

  async profile({ creds }) {
    const host = creds.apiHost || 'graph.facebook.com';
    if (!creds.igUserId) {
      if (host !== 'graph.facebook.com') throw new Error('Con "Login con Instagram" indica l\'Instagram User ID');
      // Discover the Instagram professional account linked to the user's Pages. The USER token is kept:
      // the resumable upload on rupload.facebook.com refuses Page tokens ("unknown error").
      const pages = await httpJson(`https://graph.facebook.com/${graphVer()}/me/accounts?fields=name,instagram_business_account{id,username}&limit=100&access_token=${encodeURIComponent(creds.accessToken)}`);
      const list = pages.data || [];
      const withIg = list.filter((p) => p.instagram_business_account);
      if (!withIg.length) {
        throw new Error(list.length
          ? `Nessun account Instagram professionale collegato alle Pagine (${list.map((p) => p.name).join(', ')}): collegalo dalle impostazioni della Pagina Facebook`
          : 'Il token non vede nessuna Pagina Facebook: usa un token UTENTE (non della Pagina) con i permessi pages_show_list e business_management');
      }
      creds.igUserId = withIg[0].instagram_business_account.id;
      creds.pageName = withIg[0].name;
    }
    const r = await httpJson(`https://${host}/${graphVer()}/${creds.igUserId}?fields=username,profile_picture_url&access_token=${encodeURIComponent(creds.accessToken)}`);
    // Token expiry (long-lived user tokens last ~60 days): shown in the UI so the automation never fails silently.
    const dbg = host === 'graph.facebook.com'
      ? await httpJson(`https://graph.facebook.com/${graphVer()}/debug_token?input_token=${encodeURIComponent(creds.accessToken)}&access_token=${encodeURIComponent(creds.accessToken)}`).catch(() => null)
      : null;
    if (dbg?.data?.type === 'PAGE') throw new Error('Questo è un token della Pagina: per caricare video Instagram serve il token UTENTE esteso (Graph API Explorer → token utente → Estendi)');
    // expires_at = 0 means the token itself never expires; data access still needs a refresh every ~90 days.
    const ends = [dbg?.data?.expires_at, dbg?.data?.data_access_expires_at].filter((t) => t > 0);
    return {
      remoteId: creds.igUserId, name: r.username, handle: r.username, avatar: r.profile_picture_url,
      meta: { tokenExpiresAt: ends.length ? new Date(Math.min(...ends) * 1000).toISOString() : null, page: creds.pageName || null },
    };
  },

  async publish({ creds, media, caption, options, firstComment, publicUrl }) {
    const host = creds.apiHost || 'graph.facebook.com';
    const base = `https://${host}/${graphVer()}`;
    const token = creds.accessToken;
    const video = firstOf(media, 'video');
    const image = firstOf(media, 'image');
    let containerId;

    if (video) {
      const params = { media_type: options.kind || 'REELS', access_token: token };
      if (params.media_type === 'REELS') { params.caption = truncate(caption, 2200); params.share_to_feed = options.shareToFeed !== false; }
      const url = publicUrl(video);
      // upload_type=resumable (rupload.facebook.com) is documented only for Facebook Login for Business apps.
      if (!url && host === 'graph.instagram.com') {
        throw new Error('Con "Login con Instagram" i video richiedono un URL pubblico dell\'istanza (Impostazioni → URL pubblico), oppure usa l\'host graph.facebook.com');
      }
      if (url) params.video_url = url; else params.upload_type = 'resumable';
      const c = await httpJson(`${base}/${creds.igUserId}/media`, { method: 'POST', body: form(params) });
      containerId = c.id;
      if (!url) await resumableUpload(base, c, token, video);
    } else if (image) {
      const url = publicUrl(image);
      if (!url) throw new Error('Per le immagini Instagram serve un URL pubblico dell\'istanza (Impostazioni → URL pubblico)');
      if (image.mime && !/^image\/jpe?g$/.test(image.mime)) throw new Error('Instagram accetta solo immagini JPEG');
      const c = await httpJson(`${base}/${creds.igUserId}/media`, {
        method: 'POST', body: form({ image_url: url, caption: truncate(caption, 2200), access_token: token }),
      });
      containerId = c.id;
    } else throw new Error('Instagram richiede un video o un\'immagine');

    await poll(async () => {
      const s = await httpJson(`${base}/${containerId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram: ${s.status || s.status_code}`);
      return s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED' ? s : null;
    }, { every: 10000, label: 'l\'elaborazione Instagram' });

    const pub = await httpJson(`${base}/${creds.igUserId}/media_publish`, { method: 'POST', body: form({ creation_id: containerId, access_token: token }) });
    if (firstComment) {
      await http(`${base}/${pub.id}/comments`, { method: 'POST', body: form({ message: firstComment, access_token: token }) }).catch(() => {});
    }
    const info = await httpJson(`${base}/${pub.id}?fields=permalink&access_token=${encodeURIComponent(token)}`).catch(() => ({}));
    return { remoteId: pub.id, url: info.permalink || null };
  },
};
