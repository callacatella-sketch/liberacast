// FFmpeg process helpers: spawn with progress parsing, graceful stop, probe, thumbnails.
import { spawn, execFile } from 'node:child_process';
import { config } from '../config.js';
import { db } from '../db.js';

export const ffmpegPath = () => db.settings.ffmpegPath || config.ffmpegPath || 'ffmpeg';
export const ffprobePath = () => {
  const ff = ffmpegPath();
  return ff === 'ffmpeg' ? 'ffprobe' : ff.replace(/ffmpeg(\.exe)?$/i, (_, ext) => `ffprobe${ext || ''}`);
};

/**
 * Spawns ffmpeg with `-progress pipe:1` and reports parsed progress blocks.
 * Returns the ChildProcess, augmented with `.stderrTail` (last lines, for error messages).
 */
export function runFfmpeg(args, { onProgress, onExit, label = 'ffmpeg' } = {}) {
  const full = ['-hide_banner', '-nostats', '-loglevel', 'warning', '-progress', 'pipe:1', ...args];
  const child = spawn(ffmpegPath(), full, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.label = label;
  child.stderrTail = [];
  let buf = '';
  let block = {};
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const k = line.slice(0, eq);
      const v = line.slice(eq + 1);
      block[k] = v;
      if (k === 'progress') {
        onProgress?.({
          timeSec: Number(block.out_time_us || block.out_time_ms || 0) / 1e6,
          bitrateKbps: parseFloat(block.bitrate) || 0,
          fps: parseFloat(block.fps) || 0,
          speed: parseFloat(block.speed) || 0,
          totalSize: Number(block.total_size) || 0,
          ended: v === 'end',
        });
        block = {};
      }
    }
  });
  child.stderr.on('data', (d) => {
    for (const line of d.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      child.stderrTail.push(line.trim());
      if (child.stderrTail.length > 15) child.stderrTail.shift();
    }
  });
  child.stdin.on('error', () => {});
  child.on('error', (err) => {
    child.stderrTail.push(err.code === 'ENOENT' ? `FFmpeg non trovato (${ffmpegPath()}). Configuralo in Impostazioni.` : err.message);
  });
  child.on('close', (code, signal) => onExit?.(code, signal, child.stderrTail.slice(-4).join(' | ')));
  return child;
}

// Ask ffmpeg to finish cleanly ("q" on stdin) so files get a proper trailer; force-kill after a timeout.
export function stopFfmpeg(child, timeoutMs = 6000) {
  if (!child || child.exitCode !== null || child.killed) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, timeoutMs);
    child.once('close', () => { clearTimeout(t); resolve(); });
    try { child.stdin.write('q'); child.stdin.end(); } catch { child.kill('SIGTERM'); }
  });
}

export function runToCompletion(args, opts = {}) {
  return new Promise((resolve, reject) => {
    runFfmpeg(['-y', ...args], {
      ...opts,
      onExit: (code, _sig, tail) => (code === 0 ? resolve() : reject(new Error(tail || `ffmpeg exit ${code}`))),
    });
  });
}

export function probe(file) {
  return new Promise((resolve) => {
    execFile(ffprobePath(), ['-v', 'error', '-show_entries',
      'format=duration,format_name:stream=codec_type,codec_name,width,height,r_frame_rate',
      '-of', 'json', file], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(stdout);
        const v = j.streams?.find((s) => s.codec_type === 'video');
        const a = j.streams?.find((s) => s.codec_type === 'audio');
        const [n, d] = (v?.r_frame_rate || '0/1').split('/').map(Number);
        resolve({
          duration: Number(j.format?.duration) || 0,
          format: j.format?.format_name || '',
          width: v?.width || 0,
          height: v?.height || 0,
          fps: d ? Math.round((n / d) * 100) / 100 : 0,
          vcodec: v?.codec_name || null,
          acodec: a?.codec_name || null,
        });
      } catch { resolve(null); }
    });
  });
}

export async function thumbnail(file, out, atSec = 1) {
  await runToCompletion(['-ss', String(atSec), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out])
    .catch(() => runToCompletion(['-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out]));
}

export function ffmpegVersion() {
  return new Promise((resolve) => {
    execFile(ffmpegPath(), ['-version'], { windowsHide: true }, (err, stdout) => {
      resolve(err ? null : (stdout.split('\n')[0] || '').replace('ffmpeg version ', '').trim());
    });
  });
}
