// Browser Studio: the page composes camera/screen/overlays on a <canvas>, records it with
// MediaRecorder and sends WebM chunks over a WebSocket. FFmpeg encodes them to H.264/AAC
// and publishes into our own ingest, so the normal multistream pipeline takes over.
import { WebSocketServer } from 'ws';
import { db } from '../db.js';
import { log } from '../events.js';
import { runFfmpeg } from './ffmpeg.js';
import { ingestUrlFor, isLive, kickPublisher, redact, streamKey } from './live.js';

export const studioWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

studioWss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const stream = db.get('streams', url.searchParams.get('streamId'));
  const kbps = Math.min(12000, Math.max(500, Number(url.searchParams.get('kbps')) || 4500));
  const send = (o) => { try { ws.send(JSON.stringify(o)); } catch { /* closed */ } };
  if (!stream) { send({ type: 'error', message: 'Stream non trovato' }); return ws.close(); }
  if (isLive(stream.id)) { send({ type: 'error', message: 'Questo stream è già in diretta da un\'altra sorgente' }); return ws.close(); }

  log('info', 'studio', `Studio browser collegato a "${stream.name}" (${kbps} kbps)`);
  const proc = runFfmpeg([
    '-fflags', '+genpts', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
    '-r', '30', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
    '-c:a', 'aac', '-b:a', '160k', '-ar', '44100',
    '-f', 'flv', '-flvflags', 'no_duration_filesize', `${ingestUrlFor(stream)}?src=studio`,
  ], {
    label: 'studio',
    onProgress: (p) => send({ type: 'progress', ...p }),
    onExit: (code, _s, tail) => {
      send({ type: code === 0 ? 'ended' : 'error', message: redact(tail, streamKey(stream)) });
      try { ws.close(); } catch { /* ignore */ }
    },
  });

  let stopRequested = false;
  proc.on('close', () => {
    // An explicit "Termina" skips the disconnect-protection grace period.
    if (stopRequested) setTimeout(() => kickPublisher(stream.id), 500);
  });
  ws.on('message', (data, isBinary) => {
    if (isBinary) { if (proc.exitCode === null) proc.stdin.write(data); return; }
    if (String(data) === 'stop') stopRequested = true;
  });
  ws.on('close', () => {
    log('info', 'studio', 'Studio browser disconnesso');
    // stdin carries the media itself: closing it (EOF) lets ffmpeg flush and exit cleanly.
    try { proc.stdin.end(); } catch { /* ignore */ }
    setTimeout(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); }, 5000);
  });
  send({ type: 'ready' });
});
