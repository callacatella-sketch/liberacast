// Facebook Pages: videos, Reels, photos and text posts via the Graph API.
// Docs: https://developers.facebook.com/docs/video-api/guides/publishing , .../video-api/guides/reels-publishing
import { fileBlob, firstOf, form, graphVer, http, httpJson, truncate } from '../util.js';

export default {
  id: 'facebook',
  name: 'Facebook (Pagina)',
  color: '#1877f2',
  supports: { video: true, image: true, text: true },
  limits: { caption: 63206 },
  fields: [
    { key: 'pageId', label: 'ID della Pagina' },
    { key: 'accessToken', label: 'Page access token', secret: true },
  ],
  help: 'Usa un Page Access Token con permessi pages_manage_posts e pages_read_engagement (Graph API Explorer → token della Pagina, poi estendilo a lunga durata).',
  options: [
    { key: 'reel', label: 'Pubblica il video come Reel', type: 'checkbox', default: false },
  ],

  async profile({ creds }) {
    const r = await httpJson(`https://graph.facebook.com/${graphVer()}/${creds.pageId}?fields=name,username,picture{url}&access_token=${encodeURIComponent(creds.accessToken)}`);
    return { remoteId: creds.pageId, name: r.name, handle: r.username, avatar: r.picture?.data?.url };
  },

  async publish({ creds, media, caption, title, options, firstComment }) {
    const v = graphVer();
    const token = creds.accessToken;
    const video = firstOf(media, 'video');
    const image = firstOf(media, 'image');
    let id;
    let url;

    if (video && options.reel) {
      const start = await httpJson(`https://graph.facebook.com/${v}/${creds.pageId}/video_reels`, {
        method: 'POST', body: form({ upload_phase: 'start', access_token: token }),
      });
      await http(start.upload_url || `https://rupload.facebook.com/video-upload/${v}/${start.video_id}`, {
        method: 'POST',
        headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(video.size) },
        body: await fileBlob(video),
      });
      await httpJson(`https://graph.facebook.com/${v}/${creds.pageId}/video_reels`, {
        method: 'POST',
        body: form({ upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description: truncate(caption, 2200), title: title || undefined, access_token: token }),
      });
      id = start.video_id;
      url = `https://www.facebook.com/reel/${id}`;
    } else if (video) {
      const fd = new FormData();
      fd.append('access_token', token);
      fd.append('description', caption);
      if (title) fd.append('title', title);
      fd.append('source', await fileBlob(video), video.file);
      const r = await httpJson(`https://graph-video.facebook.com/${v}/${creds.pageId}/videos`, { method: 'POST', body: fd });
      id = r.id;
      url = `https://www.facebook.com/${creds.pageId}/videos/${id}`;
    } else if (image) {
      const fd = new FormData();
      fd.append('access_token', token);
      fd.append('message', caption);
      fd.append('source', await fileBlob(image), image.file);
      const r = await httpJson(`https://graph.facebook.com/${v}/${creds.pageId}/photos`, { method: 'POST', body: fd });
      id = r.post_id || r.id;
      url = `https://www.facebook.com/${id}`;
    } else {
      const r = await httpJson(`https://graph.facebook.com/${v}/${creds.pageId}/feed`, {
        method: 'POST', body: form({ message: caption, access_token: token }),
      });
      id = r.id;
      url = `https://www.facebook.com/${id}`;
    }
    if (firstComment) {
      await http(`https://graph.facebook.com/${v}/${id}/comments`, { method: 'POST', body: form({ message: firstComment, access_token: token }) }).catch(() => {});
    }
    return { remoteId: id, url };
  },
};
