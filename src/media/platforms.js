// Live-streaming destination presets. `url` is pre-filled when the platform uses a fixed
// ingest server; otherwise the user pastes the per-account/per-event URL shown by the platform.
export const PLATFORMS = [
  { id: 'youtube', name: 'YouTube', color: '#ff0033', url: 'rtmp://a.rtmp.youtube.com/live2',
    alt: ['rtmps://a.rtmps.youtube.com/live2'], hint: 'YouTube Studio → Vai in diretta → Chiave stream.' },
  { id: 'twitch', name: 'Twitch', color: '#9146ff', url: 'rtmp://live.twitch.tv/app',
    hint: 'Dashboard creator → Impostazioni → Stream → Chiave stream principale.' },
  { id: 'kick', name: 'Kick', color: '#53fc18', url: '',
    hint: 'Dashboard Kick → Settings → Stream URL e Stream Key (URL rtmps personale).' },
  { id: 'facebook', name: 'Facebook Live', color: '#1877f2', url: 'rtmps://live-api-s.facebook.com:443/rtmp/',
    hint: 'Live Producer → Software di streaming → Chiave stream (usa la chiave persistente).' },
  { id: 'instagram', name: 'Instagram Live', color: '#e1306c', url: '',
    hint: 'Instagram da desktop → Crea → Diretta: copia URL e chiave (cambiano a ogni diretta).' },
  { id: 'tiktok', name: 'TikTok LIVE', color: '#ff0050', url: '',
    hint: 'Richiede accesso a LIVE Producer: copia Server URL e Stream Key.' },
  { id: 'x', name: 'X (Twitter)', color: '#e7e9ea', url: '',
    hint: 'Media Studio → Producer → crea una sorgente RTMP: copia URL e chiave.' },
  { id: 'linkedin', name: 'LinkedIn Live', color: '#0a66c2', url: '',
    hint: 'Crea un evento LinkedIn Live → Stream URL e Stream key.' },
  { id: 'steam', name: 'Steam', color: '#66c0f4', url: 'rtmp://ingest-rtmp.broadcast.steamcontent.com/app',
    hint: 'Steamworks → Broadcast → RTMP: verifica URL e token nel pannello Steam.' },
  { id: 'rumble', name: 'Rumble', color: '#85c742', url: '', hint: 'Rumble → Go Live → copia Stream URL e Stream key.' },
  { id: 'trovo', name: 'Trovo', color: '#19d66b', url: 'rtmp://livepush.trovo.live/live/', hint: 'Trovo Studio → Stream key.' },
  { id: 'dlive', name: 'DLive', color: '#ffd300', url: 'rtmp://stream.dlive.tv/live', hint: 'DLive → Go Live → Stream key.' },
  { id: 'owncast', name: 'Owncast', color: '#7871ff', url: '', hint: 'Il tuo server Owncast: rtmp://tuo-server:1935/live + chiave.' },
  { id: 'peertube', name: 'PeerTube', color: '#f1680d', url: '', hint: 'PeerTube → Pubblica → Vai in diretta: URL RTMP e chiave.' },
  { id: 'custom', name: 'RTMP / RTMPS / SRT personalizzato', color: '#8b93a7', url: '',
    hint: 'Qualsiasi server: rtmp://, rtmps:// oppure srt://host:porta?streamid=… (lascia vuota la chiave per SRT).' },
];

export const platformById = (id) => PLATFORMS.find((p) => p.id === id) || PLATFORMS.at(-1);

// Builds the final output URL and the ffmpeg muxer for a destination.
export function outputTarget(dest, key) {
  const base = (dest.url || '').trim();
  if (/^srt:\/\//i.test(base)) return { url: base, format: 'mpegts' };
  if (!key) return { url: base, format: 'flv' };
  return { url: base.replace(/\/+$/, '') + '/' + key.trim(), format: 'flv' };
}
