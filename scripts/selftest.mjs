// End-to-end self test (no real platforms needed):
//   1. starts a throwaway LiberaCast instance on alternative ports with a temp data dir
//   2. starts two fake "platforms" (ffmpeg RTMP listeners)
//   3. publishes a 1080p test pattern like OBS would
//   4. checks: wrong key rejected, both platforms received video (one copy, one transcoded 720p),
//      recording landed in the library, session history written.
// Usage: npm run selftest   (FFMPEG_PATH env var if ffmpeg is not on PATH)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = ffmpeg === 'ffmpeg' ? 'ffprobe' : ffmpeg.replace(/ffmpeg(\.exe)?$/i, (_, e) => `ffprobe${e || ''}`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liberacast-selftest-'));
const HTTP = 18080; const RTMP = 19350; const A = 19401; const B = 19402;
const base = `http://127.0.0.1:${HTTP}`;
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
let failures = 0;

function check(ok, label) {
  console.log(`${ok ? '✔' : '✘'} ${label}`);
  if (!ok) failures++;
}
function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true, ...opts });
  procs.push(p);
  return p;
}
async function api(p, { method = 'GET', body } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return res.json();
}
const publish = (key, seconds) => run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '4000k',
  '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-f', 'flv', `rtmp://127.0.0.1:${RTMP}/live/${key}`]);
const listen = (port, out) => run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/app/KEY`, '-c', 'copy', '-f', 'flv', '-y', out]);
const probe = (file) => {
  try { return execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim(); } catch { return ''; }
};

try {
  console.log(`Self test in ${tmp}`);
  run(process.execPath, [path.join(root, 'src/server.js')], {
    env: { ...process.env, PORT: String(HTTP), RTMP_PORT: String(RTMP), DATA_DIR: tmp, FFMPEG_PATH: ffmpeg, HOST: '127.0.0.1' },
  });
  for (let i = 0; i < 40; i++) { try { await fetch(`${base}/api/auth/status`); break; } catch { await sleep(250); } }
  await api('/api/auth/setup', { method: 'POST', body: { password: 'selftest-password' } });
  const [stream] = await api('/api/streams');
  check(!!stream?.key, 'istanza avviata e stream di ingest creato');

  const outA = path.join(tmp, 'platformA.flv');
  const outB = path.join(tmp, 'platformB.flv');
  listen(A, outA);
  listen(B, outB);
  await api('/api/destinations', { method: 'POST', body: { platform: 'twitch', name: 'Fake A (copy)', url: `rtmp://127.0.0.1:${A}/app`, key: 'KEY', streamId: stream.id } });
  await api('/api/destinations', { method: 'POST', body: { platform: 'youtube', name: 'Fake B (720p)', url: `rtmp://127.0.0.1:${B}/app`, key: 'KEY', streamId: stream.id,
    transcode: { mode: 'custom', resolution: 720, videoKbps: 2000, fps: 30 } } });
  await api(`/api/streams/${stream.id}`, { method: 'PATCH', body: { graceSeconds: 0 } });

  const wrong = publish('WRONG_KEY', 2);
  await new Promise((r) => wrong.on('close', r));
  const afterWrong = await api('/api/live');
  check(afterWrong[0].status === 'offline', 'chiave sbagliata rifiutata');

  const pub = publish(stream.key, 12);
  await sleep(8000);
  const live = (await api('/api/live'))[0];
  check(live.status === 'live', `ingest in diretta (${live.ingest?.video || '?'})`);
  check(Object.values(live.outputs).filter((o) => o.status === 'live').length === 2, 'entrambe le destinazioni in onda');
  await new Promise((r) => pub.on('close', r));
  await sleep(6000);

  check(fs.existsSync(outA) && fs.statSync(outA).size > 500000 && probe(outA) === '1080', 'piattaforma A: ricevuto 1080p in copia');
  check(fs.existsSync(outB) && fs.statSync(outB).size > 300000 && probe(outB) === '720', 'piattaforma B: ricevuto 720p ricodificato');
  const media = await api('/api/media');
  check(media.some((m) => m.source === 'recording' && m.status === 'ready' && m.duration > 5), 'registrazione salvata in libreria');
  const hist = await api('/api/history/streams');
  check(hist.length === 1 && hist[0].endedAt && hist[0].destinations.every((d) => d.reached), 'cronologia della diretta scritta');
} catch (e) {
  console.error(e);
  failures++;
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* files may still be locked on Windows */ }
  console.log(failures ? `\n${failures} controlli falliti` : '\nTutti i controlli superati ✔');
  process.exit(failures ? 1 : 0);
}
