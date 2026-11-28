// Discord channel via webhook. Docs: https://discord.com/developers/docs/resources/webhook#execute-webhook
import { fileBlob, httpJson, truncate } from '../util.js';

export default {
  id: 'discord',
  name: 'Discord',
  color: '#5865f2',
  supports: { video: true, image: true, text: true },
  limits: { caption: 2000 },
  fields: [{ key: 'webhookUrl', label: 'URL del webhook', secret: true }],
  help: 'Impostazioni del canale → Integrazioni → Webhook → Nuovo webhook → Copia URL. Limite allegati senza boost: 10 MB.',
  options: [],

  async profile({ creds }) {
    const r = await httpJson(creds.webhookUrl);
    return { remoteId: r.id, name: r.name, meta: { guildId: r.guild_id, channelId: r.channel_id } };
  },

  async publish({ creds, account, media, caption }) {
    const fd = new FormData();
    fd.append('payload_json', JSON.stringify({ content: truncate(caption, 2000) }));
    const item = media.find((m) => m.type === 'video') || media.find((m) => m.type === 'image');
    if (item) {
      if (item.size > 10 * 1024 * 1024) throw new Error('Discord: allegato oltre 10 MB (limite webhook senza boost)');
      fd.append('files[0]', await fileBlob(item), item.file);
    }
    const sep = creds.webhookUrl.includes('?') ? '&' : '?';
    const r = await httpJson(`${creds.webhookUrl}${sep}wait=true`, { method: 'POST', body: fd });
    const g = account.meta?.guildId;
    return { remoteId: r.id, url: g ? `https://discord.com/channels/${g}/${r.channel_id}/${r.id}` : null };
  },
};
