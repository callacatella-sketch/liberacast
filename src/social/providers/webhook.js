// Generic webhook: hands the post to n8n, Make, Zapier, Node-RED or your own code.
import crypto from 'node:crypto';
import { http } from '../util.js';

export default {
  id: 'webhook',
  name: 'Webhook (n8n / Make / Zapier)',
  color: '#ff6d5a',
  supports: { video: true, image: true, text: true },
  limits: {},
  fields: [
    { key: 'url', label: 'URL del webhook' },
    { key: 'secret', label: 'Segreto per la firma HMAC (opzionale)', secret: true, optional: true },
  ],
  help: 'Riceve un POST JSON con testo, opzioni e link ai media. Se imposti un segreto, l\'header X-LiberaCast-Signature contiene l\'HMAC-SHA256 del body.',
  options: [],

  async profile({ creds }) {
    return { remoteId: creds.url, name: new URL(creds.url).host };
  },

  async publish({ creds, post, media, caption, title, options, publicUrl, mediaUrl }) {
    const body = JSON.stringify({
      event: 'post.publish', postId: post.id, title, caption, options,
      media: media.map((m) => ({ id: m.id, type: m.type, title: m.title, mime: m.mime, size: m.size, duration: m.duration, width: m.width, height: m.height, url: publicUrl(m) || mediaUrl(m) })),
      sentAt: new Date().toISOString(),
    });
    const headers = { 'Content-Type': 'application/json' };
    if (creds.secret) headers['X-LiberaCast-Signature'] = crypto.createHmac('sha256', creds.secret).update(body).digest('hex');
    const { json } = await http(creds.url, { method: 'POST', headers, body });
    return { remoteId: json?.id || null, url: json?.url || null };
  },
};
