// Media library: uploaded files, live recordings and generated clips.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db.js';
import { emit, log } from '../events.js';
import { randomToken } from '../security.js';
import { probe, thumbnail, runToCompletion } from './ffmpeg.js';

const thumbsDir = path.join(config.mediaDir, 'thumbs');
fs.mkdirSync(thumbsDir, { recursive: true });

export const mediaFile = (item) => path.join(config.mediaDir, item.file);
export const thumbFile = (item) => path.join(thumbsDir, `${item.id}.jpg`);

const IMAGE_RE = /\.(jpe?g|png|webp|gif)$/i;

export function publicMediaUrl(item) {
  const base = (db.settings.publicUrl || config.publicUrl || '').replace(/\/+$/, '');
  return base ? `${base}/m/${item.publicToken}/${encodeURIComponent(item.file)}` : null;
}

export async function registerFile(filePath, { title, source = 'upload', mime = '', parentId = null } = {}) {
  const stat = fs.statSync(filePath);
  const isImage = mime.startsWith('image/') || IMAGE_RE.test(filePath);
  const info = await probe(filePath);
  const type = isImage ? 'image' : info?.vcodec ? 'video' : info?.acodec ? 'audio' : 'file';
  const item = db.insert('media', {
    title: title || path.basename(filePath).replace(/^\d+_[a-z0-9]+_/, ''),
    type, source, parentId,
    file: path.basename(filePath),
    size: stat.size,
    mime: mime || (isImage ? 'image/jpeg' : 'video/mp4'),
    duration: info?.duration || 0,
    width: info?.width || 0,
    height: info?.height || 0,
    vcodec: info?.vcodec || null,
    acodec: info?.acodec || null,
    publicToken: randomToken(18),
    status: 'ready',
  });
  if (type === 'video') {
    await thumbnail(filePath, thumbFile(item), Math.min(3, (item.duration || 2) / 2)).catch(() => {});
  } else if (type === 'image') {
    await runToCompletion(['-i', filePath, '-vf', 'scale=480:-2', '-q:v', '4', thumbFile(item)]).catch(() => {});
  }
  item.hasThumb = fs.existsSync(thumbFile(item));
  db.save();
  emit('media', item);
  return item;
}

export function deleteMedia(item) {
  for (const f of [mediaFile(item), thumbFile(item)]) fs.rm(f, { force: true }, () => {});
  db.remove('media', item.id);
  emit('media:deleted', { id: item.id });
}

// Remux a live recording (.mkv, crash-safe) into a web-friendly .mp4 and add it to the library.
export async function finalizeRecording(mkvPath, title) {
  if (!fs.existsSync(mkvPath) || fs.statSync(mkvPath).size < 50 * 1024) {
    fs.rm(mkvPath, { force: true }, () => {});
    return null;
  }
  const mp4 = mkvPath.replace(/\.mkv$/, '.mp4');
  try {
    await runToCompletion(['-i', mkvPath, '-map', '0', '-c', 'copy', '-movflags', '+faststart', mp4]);
    fs.rm(mkvPath, { force: true }, () => {});
    return await registerFile(mp4, { title, source: 'recording', mime: 'video/mp4' });
  } catch (e) {
    log('warn', 'recording', `Remux fallito, tengo il file .mkv: ${e.message}`);
    return registerFile(mkvPath, { title, source: 'recording', mime: 'video/x-matroska' });
  }
}

// Clip / vertical-crop generator (the "Clips" feature).
// mode: original | crop916 (center crop to 9:16) | blur916 (fit inside 9:16 over a blurred fill)
export function createClip(src, { start = 0, end = 0, mode = 'original', title } = {}) {
  const duration = Math.max(0.5, (Number(end) || src.duration) - Number(start || 0));
  const out = path.join(config.mediaDir, `${Date.now()}_clip_${src.id}.mp4`);
  const item = db.insert('media', {
    title: title || `${src.title} (clip)`, type: 'video', source: 'clip', parentId: src.id,
    file: path.basename(out), size: 0, mime: 'video/mp4', duration, publicToken: randomToken(18),
    status: 'processing', progress: 0, clip: { start: Number(start) || 0, end: Number(end) || 0, mode },
  });
  emit('media', item);

  const args = ['-ss', String(Number(start) || 0), '-t', String(duration), '-i', mediaFile(src)];
  if (mode === 'crop916') {
    args.push('-vf', "crop='min(iw,ih*9/16)':ih,scale=1080:1920,setsar=1", '-map', '0:v:0', '-map', '0:a:0?');
  } else if (mode === 'blur916') {
    args.push('-filter_complex',
      '[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:2[bg];' +
      '[b]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]', '-map', '[v]', '-map', '0:a:0?');
  } else {
    args.push('-map', '0:v:0', '-map', '0:a:0?');
  }
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out);

  runToCompletion(args, {
    onProgress: (p) => {
      item.progress = Math.min(99, Math.round((p.timeSec / duration) * 100));
      emit('media', item);
    },
  }).then(async () => {
    const info = await probe(out);
    Object.assign(item, {
      status: 'ready', progress: 100, size: fs.statSync(out).size,
      duration: info?.duration || duration, width: info?.width || 0, height: info?.height || 0,
      vcodec: info?.vcodec, acodec: info?.acodec,
    });
    await thumbnail(out, thumbFile(item), Math.min(2, item.duration / 2)).catch(() => {});
    item.hasThumb = fs.existsSync(thumbFile(item));
    db.save();
    emit('media', item);
    log('info', 'clips', `Clip pronta: ${item.title}`);
  }).catch((e) => {
    Object.assign(item, { status: 'error', error: e.message });
    db.save();
    emit('media', item);
    log('error', 'clips', e.message);
  });
  return item;
}
