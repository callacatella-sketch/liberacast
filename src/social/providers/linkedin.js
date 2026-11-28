// LinkedIn Posts API (versioned REST): text, image and video posts for a member or a Page.
// Docs: https://learn.microsoft.com/linkedin/marketing/community-management/shares/posts-api
import { db } from '../../db.js';
import { bearer, fileBlob, firstOf, http, httpJson, poll, readChunk, truncate } from '../util.js';

const API = 'https://api.linkedin.com/rest';
const headers = (token) => bearer(token, {
  'LinkedIn-Version': db.settings.linkedinVersion || '202606',
  'X-Restli-Protocol-Version': '2.0.0',
  'Content-Type': 'application/json',
});

// LinkedIn "little text" format: reserved characters must be backslash-escaped, except "#word"
// which is a valid HashtagElement (learn.microsoft.com/linkedin/.../little-text-format).
const escapeLittle = (s) => s.replace(/[\\|{}@[\]()<>*_~]|#(?![\p{L}\p{N}])/gu, (c) => `\\${c}`);

export default {
  id: 'linkedin',
  name: 'LinkedIn',
  color: '#0a66c2',
  oauth: 'linkedin',
  supports: { video: true, image: true, text: true },
  limits: { caption: 3000 },
  help: 'Crea un\'app su linkedin.com/developers, aggiungi i prodotti "Sign In with LinkedIn using OpenID Connect" e "Share on LinkedIn". '
    + 'Per pubblicare su una Pagina aziendale serve anche "Community Management API" (w_organization_social).',
  options: [
    { key: 'visibility', label: 'Visibilità', type: 'select', default: 'PUBLIC', choices: [['PUBLIC', 'Pubblico'], ['CONNECTIONS', 'Solo collegamenti']] },
    { key: 'authorUrn', label: 'Pubblica come Pagina (urn:li:organization:ID, opzionale)', type: 'text' },
  ],

  async profile({ token }) {
    const r = await httpJson('https://api.linkedin.com/v2/userinfo', { headers: bearer(token) });
    return { remoteId: r.sub, name: r.name, avatar: r.picture, meta: { authorUrn: `urn:li:person:${r.sub}` } };
  },

  async publish({ token, account, media, caption, title, options }) {
    const author = options.authorUrn?.trim() || account.meta?.authorUrn;
    const video = firstOf(media, 'video');
    const image = firstOf(media, 'image');
    let mediaUrn = null;

    if (video) {
      const init = await httpJson(`${API}/videos?action=initializeUpload`, {
        method: 'POST', headers: headers(token),
        body: JSON.stringify({ initializeUploadRequest: { owner: author, fileSizeBytes: video.size, uploadCaptions: false, uploadThumbnail: false } }),
      });
      const { video: urn, uploadInstructions, uploadToken } = init.value;
      const etags = [];
      for (const ins of uploadInstructions) {
        const { res } = await http(ins.uploadUrl, {
          method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' },
          body: await readChunk(video, ins.firstByte, ins.lastByte),
        });
        etags.push(res.headers.get('etag'));
      }
      await http(`${API}/videos?action=finalizeUpload`, {
        method: 'POST', headers: headers(token),
        body: JSON.stringify({ finalizeUploadRequest: { video: urn, uploadToken: uploadToken || '', uploadedPartIds: etags } }),
      });
      await poll(async () => {
        const s = await httpJson(`${API}/videos/${encodeURIComponent(urn)}`, { headers: headers(token) });
        if (s.status === 'PROCESSING_FAILED') throw new Error('LinkedIn: elaborazione video fallita');
        return s.status === 'AVAILABLE' ? s : null;
      }, { every: 5000, timeout: 5 * 60 * 1000, label: 'l\'elaborazione LinkedIn' });
      mediaUrn = urn;
    } else if (image) {
      const init = await httpJson(`${API}/images?action=initializeUpload`, {
        method: 'POST', headers: headers(token), body: JSON.stringify({ initializeUploadRequest: { owner: author } }),
      });
      await http(init.value.uploadUrl, { method: 'PUT', headers: bearer(token), body: await fileBlob(image) });
      mediaUrn = init.value.image;
    }

    const post = {
      author,
      commentary: escapeLittle(truncate(caption, 3000)),
      visibility: options.visibility || 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    if (mediaUrn) post.content = { media: { id: mediaUrn, ...(title ? { title } : {}) } };
    const { res } = await http(`${API}/posts`, { method: 'POST', headers: headers(token), body: JSON.stringify(post) });
    const urn = res.headers.get('x-restli-id');
    return { remoteId: urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : null };
  },
};
