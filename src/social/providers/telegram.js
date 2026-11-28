// Telegram channels/groups through a bot. Docs: https://core.telegram.org/bots/api
import { fileBlob, httpJson, truncate } from '../util.js';

const api = (creds, method) => `https://api.telegram.org/bot${creds.botToken}/${method}`;

export default {
  id: 'telegram',
  name: 'Telegram',
  color: '#26a5e4',
  supports: { video: true, image: true, text: true },
  limits: { caption: 1024 },
  fields: [
    { key: 'botToken', label: 'Token del bot (da @BotFather)', secret: true },
    { key: 'chatId', label: 'Canale o chat (es. @miocanale o -100123…)' },
  ],
  help: 'Crea un bot con @BotFather, aggiungilo come amministratore del canale e indica qui @nomecanale. Limite upload bot: 50 MB.',
  options: [],

  async profile({ creds }) {
    const chat = await httpJson(api(creds, 'getChat') + `?chat_id=${encodeURIComponent(creds.chatId)}`);
    const c = chat.result;
    return { remoteId: String(c.id), name: c.title || c.username || c.first_name, handle: c.username };
  },

  async publish({ creds, account, media, caption }) {
    const video = media.find((m) => m.type === 'video');
    const image = media.find((m) => m.type === 'image');
    let r;
    if (video || image) {
      const item = video || image;
      if (item.size > 50 * 1024 * 1024) throw new Error('Telegram: i bot possono inviare file fino a 50 MB');
      if (!video && item.size > 10 * 1024 * 1024) throw new Error('Telegram: le foto inviate dai bot non possono superare 10 MB');
      const fd = new FormData();
      fd.append('chat_id', creds.chatId);
      fd.append('caption', truncate(caption, 1024));
      if (video) fd.append('supports_streaming', 'true');
      fd.append(video ? 'video' : 'photo', await fileBlob(item), item.file);
      r = await httpJson(api(creds, video ? 'sendVideo' : 'sendPhoto'), { method: 'POST', body: fd });
    } else {
      r = await httpJson(api(creds, 'sendMessage'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: creds.chatId, text: truncate(caption, 4096) }),
      });
    }
    const id = r.result.message_id;
    const username = r.result.chat?.username || account.handle;
    return { remoteId: String(id), url: username ? `https://t.me/${username}/${id}` : null };
  },
};
