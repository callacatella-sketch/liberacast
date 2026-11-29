// Tests the PC matting (src/cam/matting.js) without a phone: a portrait clip is turned sideways like a phone sensor
// films it, encoded as H.264 the way the phone sends it (Annex-B, no B-frames, access unit delimiters), fed access unit
// by access unit with timestamps, and the mattes that come back are checked: one per timestamp sent, the person found
// where they are in the upright picture. Usage: node scripts/test-matting.mjs <portrait clip.mp4>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const clip = process.argv[2];
if (!clip) { console.error('usage: node scripts/test-matting.mjs <portrait clip>'); process.exit(2); }
const { Matting, engineInfo } = await import('../src/cam/matting.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-matting-'));
const h264 = path.join(tmp, 'sensor.h264');
// Portrait clip → sideways 1920×1080 (as a back camera with sensorOrientation 90 delivers it), 6 s, Annex-B.
execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '4', '-t', '6', '-i', clip, '-vf', 'transpose=2,scale=1920:1080', '-an', '-c:v', 'libx264', '-preset', 'veryfast',
  '-bf', '0', '-g', '60', '-x264-params', 'aud=1', '-f', 'h264', h264]);
const data = fs.readFileSync(h264);
// Split on access unit delimiters (NAL type 9); the first AU carries SPS/PPS.
const starts = [];
for (let i = 0; i + 4 < data.length; i++) if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 0x1f) === 9) starts.push(i > 0 && data[i - 1] === 0 ? i - 1 : i);
const aus = starts.map((s, k) => data.subarray(s, starts[k + 1] ?? data.length));
const isKey = (au) => { for (let i = 0; i + 3 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && (au[i + 3] & 0x1f) === 5) return true; return false; };
console.log(`access units: ${aus.length}, keyframes: ${aus.filter(isKey).length}`);

const mattes = [];
const m = new Matting({ name: 'test', onMatte: (pts, w, h, alpha) => mattes.push({ pts, w, h, alpha }) });
const FPS = Number(process.env.FPS) || 30; // FPS=60 checks that every frame of a 60 fps stream gets its matte
m.setMeta({ width: 1920, height: 1080, rotate: 90, mirror: false, fps: FPS });
m.setup(Buffer.alloc(0));
// wait for the engine
for (let i = 0; i < 600 && engineInfo.state !== 'ready'; i++) await new Promise((r) => setTimeout(r, 200));
console.log('engine', engineInfo);
const sent = [];
for (let k = 0; k < aus.length; k++) {
  const pts = 1_000_000n + BigInt(k) * BigInt(Math.round(1e6 / FPS));
  sent.push(pts);
  m.video(pts, isKey(aus[k]), aus[k]);
  await new Promise((r) => setTimeout(r, 1000 / FPS));
}
await new Promise((r) => setTimeout(r, 1500));
m.stop();

let ok = true;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); if (!cond) ok = false; };
check('mattes produced', mattes.length > aus.length * (process.env.FPS ? 0.9 : 0.25), `${mattes.length} mattes for ${aus.length} frames`);
check('every matte carries a timestamp that was sent', mattes.every((x) => sent.includes(x.pts)));
const last = mattes.at(-1);
check('upright portrait size', last && last.w < last.h, last && `${last.w}×${last.h}`);
if (last) {
  let sum = 0; let cy = 0; let cx = 0;
  for (let y = 0; y < last.h; y++) for (let x = 0; x < last.w; x++) { const a = last.alpha[y * last.w + x] / 255; sum += a; cy += a * y; cx += a * x; }
  const cov = sum / (last.w * last.h);
  check('person found (coverage like the clip)', cov > 0.25 && cov < 0.6, cov.toFixed(3));
  check('person in the lower half, upright', cy / sum / last.h > 0.5, `centre y ${(cy / sum / last.h).toFixed(2)}, x ${(cx / sum / last.w).toFixed(2)}`);
  // Save the matte as a PGM for a visual check.
  const pgm = path.join(tmp, 'matte.pgm');
  fs.writeFileSync(pgm, Buffer.concat([Buffer.from(`P5 ${last.w} ${last.h} 255\n`), Buffer.from(last.alpha)]));
  console.log('matte image:', pgm);
}
console.log(ok ? 'ALL PASS' : 'SOME FAILURES');
process.exit(ok ? 0 : 1);
