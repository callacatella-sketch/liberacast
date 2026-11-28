// Runtime configuration. Everything can be overridden with environment variables
// (see .env.example). Values that users usually change from the UI live in the DB settings.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader (no dependency): KEY=VALUE lines, # comments.
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const env = process.env;
const dataDir = path.resolve(root, env.DATA_DIR || 'data');

export const config = {
  root,
  version: '0.1.0',
  host: env.HOST || '0.0.0.0',
  port: Number(env.PORT || 8080),
  rtmpPort: Number(env.RTMP_PORT || 1935),
  dataDir,
  mediaDir: path.join(dataDir, 'media'),
  hlsDir: path.join(dataDir, 'hls'),
  tmpDir: path.join(dataDir, 'tmp'),
  publicDir: path.join(root, 'public'),
  // Optional: forced values (otherwise taken from settings in the UI)
  ffmpegPath: env.FFMPEG_PATH || '',
  publicUrl: env.PUBLIC_URL || '',
  appSecret: env.APP_SECRET || '',
  // Set to 1 behind a TLS reverse proxy so session cookies get the Secure flag
  secureCookies: env.SECURE_COOKIES === '1',
};

for (const dir of [config.dataDir, config.mediaDir, config.hlsDir, config.tmpDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
