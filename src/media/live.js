// Live engine: RTMP ingest (node-media-server) + one FFmpeg relay per destination.
//
//   OBS / Studio / VOD ──RTMP──▶ ingest :1935/live/<key> ──┬─▶ ffmpeg ─▶ YouTube
//                                                          ├─▶ ffmpeg ─▶ Twitch
//                                                          ├─▶ ffmpeg ─▶ … (copy or transcode)
//                                                          ├─▶ recorder (.mkv → .mp4 in library)
//                                                          └─▶ HLS preview for the dashboard
//
// Each destination is an independent process: one failing platform never affects the
// others, and it reconnects on its own with exponential backoff.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import NodeMediaServer from 'node-media-server';
import { config } from '../config.js';
import { db } from '../db.js';
import { emit, log } from '../events.js';
import { decrypt, encrypt, randomToken } from '../security.js';
import { runFfmpeg, stopFfmpeg } from './ffmpeg.js';
import { outputTarget, platformById } from './platforms.js';
import { finalizeRecording } from './library.js';

export const bus = new EventEmitter();
const states = new Map(); // streamId -> runtime state
let nms;

export const streamKey = (stream) => decrypt(stream.key);

// Masks secrets (stream keys, query tokens) inside free text such as FFmpeg error lines.
export function redact(text, ...secrets) {
  let out = String(text);
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('***');
  return out.replace(/(rtmps?:\/\/[^\s|]+\/)[^\s/|]{12,}/gi, '$1***');
}
const localInput = (stream) => `rtmp://127.0.0.1:${config.rtmpPort}/live/${streamKey(stream)}`;
export const ingestUrlFor = (stream) => localInput(stream);

function findStreamByKey(key) {
  return db.list('streams').find((s) => streamKey(s) === key) || null;
}

export function createStream(name = 'Diretta principale') {
  return db.insert('streams', {
    name, key: encrypt(`lc_${randomToken(18)}`), record: true, preview: true, graceSeconds: 30,
  });
}

function stateOf(streamId) {
  if (!states.has(streamId)) {
    states.set(streamId, { status: 'offline', outputs: new Map(), source: null, info: {} });
  }
  return states.get(streamId);
}

// ---------------------------------------------------------------- serialization
export function publicState(streamId) {
  const st = stateOf(streamId);
  const session = st.publisherId ? nms?.getSession(st.publisherId) : null;
  const outputs = {};
  for (const [destId, o] of st.outputs) {
    outputs[destId] = {
      status: o.status, startedAt: o.startedAt, lastError: o.lastError, retries: o.retries,
      bitrateKbps: Math.round(o.bitrateKbps || 0),
    };
  }
  return {
    streamId,
    status: st.status,
    source: st.source,
    startedAt: st.startedAt || null,
    recording: !!(st.recorder && st.recorder.exitCode === null),
    preview: !!(st.preview && st.preview.exitCode === null),
    previewUrl: st.preview ? `/hls/${streamId}/index.m3u8` : null,
    ingest: session ? {
      bitrateKbps: session.bitrate || 0,
      video: session.videoCodecName ? `${session.videoCodecName} ${session.videoWidth}x${session.videoHeight} @${session.videoFps}fps` : null,
      audio: session.audioCodecName ? `${session.audioCodecName} ${session.audioSamplerate}Hz` : null,
      ip: session.ip,
    } : null,
    outputs,
  };
}

export const allStates = () => db.list('streams').map((s) => publicState(s.id));
const broadcast = (streamId) => emit('live', publicState(streamId));

// ---------------------------------------------------------------- outputs
function wantsOutput(st, dest) {
  return dest.enabled && (st.status === 'live' || st.status === 'reconnecting');
}

function buildOutputArgs(stream, dest) {
  const { url, format } = outputTarget(dest, decrypt(dest.key));
  const t = dest.transcode || { mode: 'copy' };
  const args = ['-rw_timeout', '15000000', '-i', localInput(stream)];
  if (!t.mode || t.mode === 'copy') {
    args.push('-map', '0:v?', '-map', '0:a?', '-c', 'copy');
  } else {
    const fps = Number(t.fps) || 30;
    const vk = Number(t.videoKbps) || 3500;
    const h = Number(t.resolution) || 720;
    const vf = t.mode === 'vertical'
      ? `crop='min(iw,ih*9/16)':ih,scale=${Math.round((h * 9) / 16 / 2) * 2}:${h}`
      : `scale=-2:${h}`;
    args.push('-map', '0:v?', '-map', '0:a?', '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
      '-b:v', `${vk}k`, '-maxrate', `${vk}k`, '-bufsize', `${vk * 2}k`,
      '-r', String(fps), '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', `${Number(t.audioKbps) || 128}k`, '-ar', '44100');
  }
  args.push('-f', format);
  if (format === 'flv') args.push('-flvflags', 'no_duration_filesize');
  args.push(url);
  return args;
}

function startOutput(stream, dest) {
  const st = stateOf(stream.id);
  let o = st.outputs.get(dest.id);
  if (o?.proc && o.proc.exitCode === null) return;
  if (!o) { o = { retries: 0 }; st.outputs.set(dest.id, o); }
  clearTimeout(o.timer);
  o.status = 'connecting';
  o.manualStop = false;
  o.spawnedAt = Date.now();
  const label = `${platformById(dest.platform).name} · ${dest.name}`;
  o.proc = runFfmpeg(buildOutputArgs(stream, dest), {
    label,
    onProgress: (p) => {
      o.bitrateKbps = p.bitrateKbps;
      if (o.status !== 'live' && p.timeSec > 0) {
        o.status = 'live';
        o.startedAt ||= new Date().toISOString();
        log('info', 'relay', `${label}: in onda`);
        broadcast(stream.id);
      }
      if (o.retries && Date.now() - o.spawnedAt > 60000) o.retries = 0;
    },
    onExit: (code, _sig, tail) => {
      o.proc = null;
      const current = db.get('destinations', dest.id);
      if (o.manualStop || !current || !wantsOutput(st, current)) {
        o.status = current?.enabled ? 'idle' : 'off';
        broadcast(stream.id);
        return;
      }
      o.retries += 1;
      // FFmpeg errors quote the full input/output URLs: never let stream keys reach logs or the UI.
      o.lastError = code === 0 ? 'Segnale di ingresso interrotto' : redact(tail || `uscita ${code}`, streamKey(stream), decrypt(dest.key));
      o.status = 'reconnecting';
      const delay = Math.min(30000, 1000 * 2 ** Math.min(o.retries, 5));
      log('warn', 'relay', `${label}: disconnesso (${o.lastError}). Riprovo tra ${delay / 1000}s`);
      o.timer = setTimeout(() => {
        const d = db.get('destinations', dest.id);
        const s = db.get('streams', stream.id);
        if (d && s && wantsOutput(st, d)) startOutput(s, d);
      }, delay);
      broadcast(stream.id);
    },
  });
  broadcast(stream.id);
}

async function stopOutput(streamId, destId) {
  const st = stateOf(streamId);
  const o = st.outputs.get(destId);
  if (!o) return;
  o.manualStop = true;
  clearTimeout(o.timer);
  await stopFfmpeg(o.proc, 3000);
  o.status = 'off';
  o.bitrateKbps = 0;
  broadcast(streamId);
}

// Called by the API when a destination is created/edited/toggled.
export async function syncDestination(destId) {
  const dest = db.get('destinations', destId);
  if (!dest) return;
  const stream = db.get('streams', dest.streamId);
  if (!stream) return;
  const st = stateOf(stream.id);
  if (st.status !== 'live') return;
  await stopOutput(stream.id, dest.id);
  if (dest.enabled) startOutput(stream, dest);
}

export async function removeDestination(dest) {
  await stopOutput(dest.streamId, dest.id);
  stateOf(dest.streamId).outputs.delete(dest.id);
}

// ---------------------------------------------------------------- recorder + preview
function startRecorder(stream) {
  const st = stateOf(stream.id);
  if (!stream.record || (st.recorder && st.recorder.exitCode === null)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(config.mediaDir, `${Date.now()}_rec_${stream.id}_${stamp}.mkv`);
  const title = `Registrazione · ${stream.name} · ${new Date().toLocaleString('it-IT')}`;
  st.recorder = runFfmpeg(['-rw_timeout', '15000000', '-i', localInput(stream), '-map', '0', '-c', 'copy', '-f', 'matroska', file], {
    label: 'recorder',
    onExit: () => { finalizeRecording(file, title).catch((e) => log('error', 'recording', e.message)); },
  });
}

function startPreview(stream) {
  const st = stateOf(stream.id);
  if (!stream.preview || (st.preview && st.preview.exitCode === null)) return;
  const dir = path.join(config.hlsDir, stream.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  st.preview = runFfmpeg(['-rw_timeout', '15000000', '-i', localInput(stream), '-map', '0:v?', '-map', '0:a?', '-c', 'copy',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_flags', 'delete_segments+independent_segments',
    path.join(dir, 'index.m3u8')], { label: 'preview' });
}

// ---------------------------------------------------------------- lifecycle
function onPublish(stream, publisherId, source) {
  const st = stateOf(stream.id);
  const resumed = st.status === 'reconnecting';
  clearTimeout(st.graceTimer);
  st.status = 'live';
  st.publisherId = publisherId;
  st.source = source;
  if (!resumed) {
    st.startedAt = new Date().toISOString();
    st.history = db.insert('streamSessions', {
      streamId: stream.id, name: stream.name, source, startedAt: st.startedAt, endedAt: null, durationSec: 0,
      destinations: [], interruptions: 0,
    });
    log('info', 'live', `"${stream.name}" è LIVE (sorgente: ${source})`);
    bus.emit('live', stream);
  } else {
    st.history.interruptions += 1;
    log('info', 'live', `"${stream.name}" ripresa dopo disconnessione`);
  }
  // Give the ingest a moment to receive codec headers before the relays attach.
  setTimeout(() => {
    if (st.status !== 'live') return;
    for (const dest of db.list('destinations', (d) => d.streamId === stream.id && d.enabled)) {
      const o = st.outputs.get(dest.id);
      if (o?.proc && o.proc.exitCode === null) continue;
      if (o) { clearTimeout(o.timer); o.retries = 0; }
      startOutput(stream, dest);
    }
    startRecorder(stream);
    startPreview(stream);
    broadcast(stream.id);
  }, 1500);
  broadcast(stream.id);
}

function onUnpublish(stream, publisherId) {
  const st = stateOf(stream.id);
  if (st.publisherId !== publisherId) return;
  st.publisherId = null;
  const grace = Number(stream.graceSeconds ?? 30);
  if (grace > 0 && st.source !== 'vod') {
    st.status = 'reconnecting';
    log('warn', 'live', `"${stream.name}": encoder disconnesso, attendo ${grace}s prima di chiudere`);
    st.graceTimer = setTimeout(() => finish(stream.id), grace * 1000);
    broadcast(stream.id);
  } else finish(stream.id);
}

async function finish(streamId) {
  const st = stateOf(streamId);
  st.status = 'offline';
  clearTimeout(st.graceTimer);
  const stream = db.get('streams', streamId);
  const outputs = [...st.outputs.entries()];
  await Promise.all(outputs.map(([destId]) => stopOutput(streamId, destId)));
  await Promise.all([stopFfmpeg(st.recorder), stopFfmpeg(st.preview)]);
  st.recorder = st.preview = null;
  fs.rm(path.join(config.hlsDir, streamId), { recursive: true, force: true }, () => {});
  if (st.history) {
    const ended = new Date();
    Object.assign(st.history, {
      endedAt: ended.toISOString(),
      durationSec: Math.round((ended - new Date(st.history.startedAt)) / 1000),
      destinations: outputs.map(([destId, o]) => {
        const d = db.get('destinations', destId);
        return { id: destId, name: d?.name, platform: d?.platform, reached: !!o.startedAt, lastError: o.lastError || null };
      }),
    });
    db.save();
    st.history = null;
  }
  st.outputs.clear();
  st.startedAt = null;
  st.source = null;
  log('info', 'live', `"${stream?.name}" terminata`);
  bus.emit('offline', stream);
  broadcast(streamId);
}

export function kickPublisher(streamId) {
  const st = stateOf(streamId);
  if (st.publisherId) nms.getSession(st.publisherId)?.reject();
  if (st.status === 'reconnecting') finish(streamId);
}

// Source hint: studio and VOD publishers set ?src=studio|vod on the stream name.
export function startIngest() {
  nms = new NodeMediaServer({
    logType: 1,
    rtmp: { port: config.rtmpPort, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 },
  });
  nms.on('prePublish', (id, streamPath, args) => {
    const session = nms.getSession(id);
    const [, app, key] = streamPath.split('/');
    const stream = app === 'live' ? findStreamByKey(key) : null;
    if (!stream) {
      log('warn', 'ingest', `Chiave stream non valida da ${session?.ip}: rifiutato`);
      return session?.reject();
    }
    const source = session?.isLocal && args?.src ? String(args.src) : 'encoder';
    session.lcStream = stream.id;
    session.lcSource = source;
  });
  nms.on('postPublish', (id) => {
    const session = nms.getSession(id);
    const stream = session && db.get('streams', session.lcStream);
    if (stream) onPublish(stream, id, session.lcSource);
  });
  nms.on('donePublish', (id) => {
    for (const s of db.list('streams')) {
      if (stateOf(s.id).publisherId === id) onUnpublish(s, id);
    }
  });
  // Only local processes (our relays) may pull the raw ingest.
  nms.on('prePlay', (id) => {
    const session = nms.getSession(id);
    if (!session?.isLocal) session?.reject();
  });
  nms.run();
  setInterval(() => {
    for (const s of db.list('streams')) if (stateOf(s.id).status !== 'offline') broadcast(s.id);
  }, 2000);
  log('info', 'ingest', `Server RTMP in ascolto su :${config.rtmpPort}`);
}

export const isLive = (streamId) => stateOf(streamId).status !== 'offline';
