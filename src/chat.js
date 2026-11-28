// Unified live chat: Twitch (anonymous IRC over WebSocket, no keys needed) and
// YouTube (Data API via the connected Google account). Messages are pushed to the
// dashboard and to the OBS overlay (/overlay/chat) through SSE.
import { db } from './db.js';
import { emit, log } from './events.js';
import { bus } from './media/live.js';
import { getAccessToken } from './social/oauth.js';

const messages = [];
const runners = new Map(); // sourceId -> { stop() }
export const getMessages = () => messages.slice(-200);

function push(msg) {
  messages.push(msg);
  if (messages.length > 500) messages.shift();
  emit('chat', msg);
}

// ------------------------------------------------------------------ Twitch
function twitchRunner(src) {
  const channel = src.channel.replace(/^#/, '').toLowerCase();
  let ws;
  let stopped = false;
  let retry = 0;
  const connect = () => {
    ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    ws.onopen = () => {
      retry = 0;
      ws.send('CAP REQ :twitch.tv/tags');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${channel}`);
      log('info', 'chat', `Twitch #${channel} collegato`);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) { ws.send('PONG :tmi.twitch.tv'); continue; }
        const m = line.match(/^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #\S+ :(.*)$/);
        if (!m) continue;
        const tags = Object.fromEntries((m[1] || '').split(';').map((kv) => kv.split('=')));
        push({
          id: tags.id || `${Date.now()}${Math.random()}`, platform: 'twitch', sourceId: src.id, channel,
          author: tags['display-name'] || m[2], color: tags.color || null, text: m[3],
          badges: (tags.badges || '').split(',').filter(Boolean).map((b) => b.split('/')[0]),
          at: new Date().toISOString(),
        });
      }
    };
    ws.onclose = () => {
      if (stopped) return;
      retry += 1;
      setTimeout(connect, Math.min(30000, 1000 * 2 ** retry));
    };
    ws.onerror = () => {};
  };
  connect();
  return { stop() { stopped = true; try { ws.close(); } catch { /* ignore */ } } };
}

// ------------------------------------------------------------------ YouTube
async function ytFetch(account, url, init = {}) {
  const token = await getAccessToken(account);
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error?.message || `YouTube HTTP ${res.status}`);
  return json;
}

function youtubeRunner(src) {
  let stopped = false;
  let timer;
  let liveChatId = null;
  let pageToken = '';
  const account = () => db.get('accounts', src.accountId);
  const loop = async () => {
    if (stopped) return;
    let wait = 10000;
    try {
      const acc = account();
      if (!acc) throw new Error('Account YouTube non trovato');
      if (!liveChatId) {
        const r = await ytFetch(acc, 'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all');
        liveChatId = r.items?.[0]?.snippet?.liveChatId || null;
        src.liveChatId = liveChatId;
        if (!liveChatId) wait = 20000; else log('info', 'chat', 'YouTube: chat della diretta trovata');
      }
      if (liveChatId) {
        const r = await ytFetch(acc, `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${liveChatId}&part=snippet,authorDetails${pageToken ? `&pageToken=${pageToken}` : ''}`);
        const first = !pageToken;
        pageToken = r.nextPageToken || pageToken;
        if (!first) {
          for (const it of r.items || []) {
            push({
              id: it.id, platform: 'youtube', sourceId: src.id,
              author: it.authorDetails?.displayName, avatar: it.authorDetails?.profileImageUrl,
              text: it.snippet?.displayMessage || '', at: it.snippet?.publishedAt,
              badges: [it.authorDetails?.isChatOwner && 'owner', it.authorDetails?.isChatModerator && 'moderator', it.authorDetails?.isChatSponsor && 'member'].filter(Boolean),
            });
          }
        }
        wait = Math.max(5000, Number(r.pollingIntervalMillis) || 5000);
      }
    } catch (e) {
      log('warn', 'chat', `YouTube: ${e.message}`);
      if (/liveChatEnded|not found|disabled/i.test(e.message)) { liveChatId = null; pageToken = ''; }
      wait = 30000;
    }
    timer = setTimeout(loop, wait);
  };
  loop();
  return { stop() { stopped = true; clearTimeout(timer); }, src };
}

// ------------------------------------------------------------------ control
export function startChat() {
  for (const src of db.list('chatSources', (s) => s.enabled !== false)) {
    if (runners.has(src.id)) continue;
    if (src.platform === 'twitch') runners.set(src.id, twitchRunner(src));
    if (src.platform === 'youtube') runners.set(src.id, youtubeRunner(src));
  }
  emit('chat:status', chatStatus());
}

export function stopChat() {
  for (const r of runners.values()) r.stop();
  runners.clear();
  emit('chat:status', chatStatus());
}

export function restartSource(id) {
  runners.get(id)?.stop();
  runners.delete(id);
  if (runners.size || db.get('chatSources', id)) startChat();
}

export const chatStatus = () => ({ running: runners.size > 0, sources: [...runners.keys()] });

// Reply into YouTube chat (Twitch sending requires a user OAuth token: not supported yet).
export async function sendYoutubeMessage(text) {
  const src = db.list('chatSources', (s) => s.platform === 'youtube' && s.liveChatId)[0];
  if (!src) throw new Error('Nessuna chat YouTube attiva');
  const acc = db.get('accounts', src.accountId);
  await ytFetch(acc, 'https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet', {
    method: 'POST',
    body: JSON.stringify({ snippet: { liveChatId: src.liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } }),
  });
}

// Auto start/stop with the live.
let stopTimer;
bus.on('live', () => { clearTimeout(stopTimer); if (db.settings.chatAutoStart !== false) startChat(); });
bus.on('offline', () => { stopTimer = setTimeout(stopChat, 5 * 60 * 1000); });
