// "Upload & Stream": a pre-recorded video goes live by itself at a given time, on every
// destination of the chosen stream (Restream sells this as a $79/month add-on).
import { db } from '../db.js';
import { emit, log } from '../events.js';
import { runFfmpeg, stopFfmpeg } from './ffmpeg.js';
import { ingestUrlFor, isLive, redact, streamKey } from './live.js';
import { mediaFile } from './library.js';

const running = new Map(); // vodId -> ChildProcess

function setStatus(v, patch) {
  Object.assign(v, patch);
  db.save();
  emit('vod', v);
  if (['done', 'error'].includes(v.status) && v.repeat && v.repeat !== 'none' && !v.nextId) scheduleNext(v);
}

// Recurring replays: when an occurrence ends, queue the next one (daily / weekly).
function scheduleNext(v) {
  const step = v.repeat === 'weekly' ? 7 : 1;
  let next = new Date(v.startAt);
  do next = new Date(next.getTime() + step * 86400000); while (next.getTime() < Date.now());
  const n = db.insert('vod', {
    mediaId: v.mediaId, streamId: v.streamId, title: v.title, loop: v.loop, repeat: v.repeat,
    startAt: next.toISOString(), status: 'scheduled',
  });
  v.nextId = n.id;
  db.save();
  emit('vod', n);
  log('info', 'vod', `Prossima replica di "${v.title}": ${next.toISOString()}`);
}

export function startVod(v) {
  const stream = db.get('streams', v.streamId);
  const media = db.get('media', v.mediaId);
  if (!stream || !media) return setStatus(v, { status: 'error', error: 'Stream o video non trovato' });
  if (isLive(stream.id)) return setStatus(v, { status: 'error', error: 'La diretta è già attiva su questo stream' });
  const canCopy = media.vcodec === 'h264' && ['aac', 'mp3', null].includes(media.acodec);
  const args = ['-re'];
  if (v.loop) args.push('-stream_loop', '-1');
  args.push('-i', mediaFile(media));
  if (canCopy) args.push('-c', 'copy');
  else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
      '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100');
  }
  args.push('-f', 'flv', '-flvflags', 'no_duration_filesize', `${ingestUrlFor(stream)}?src=vod`);
  setStatus(v, { status: 'running', startedAt: new Date().toISOString(), error: null, mode: canCopy ? 'copy' : 'transcode' });
  log('info', 'vod', `Avvio video programmato "${v.title || media.title}" su "${stream.name}"`);
  const proc = runFfmpeg(args, {
    label: 'vod',
    onProgress: (p) => { v.positionSec = Math.round(p.timeSec); },
    onExit: (code, _s, tail) => {
      running.delete(v.id);
      if (v.status === 'cancelled') return setStatus(v, { endedAt: new Date().toISOString() });
      if (code === 0) setStatus(v, { status: 'done', endedAt: new Date().toISOString() });
      else setStatus(v, { status: 'error', error: redact(tail || `ffmpeg exit ${code}`, streamKey(stream)), endedAt: new Date().toISOString() });
    },
  });
  running.set(v.id, proc);
}

export async function cancelVod(v) {
  if (v.status === 'running') {
    setStatus(v, { status: 'cancelled' });
    await stopFfmpeg(running.get(v.id));
  } else if (v.status === 'scheduled') setStatus(v, { status: 'cancelled' });
}

export function vodTick() {
  const now = Date.now();
  for (const v of db.list('vod', (x) => x.status === 'scheduled')) {
    if (new Date(v.startAt).getTime() <= now) startVod(v);
  }
}
