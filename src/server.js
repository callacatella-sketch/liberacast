// LiberaCast — free & open-source multistreaming + multi-platform publishing.
import http from 'node:http';
import path from 'node:path';
import { config } from './config.js';
import { db } from './db.js';
import { log } from './events.js';
import { HttpError, parseCookies, sendFile, sendJson, serveStatic } from './http.js';
import { randomToken, sha256, verifySession } from './security.js';
import { router } from './routes.js';
import { createStream, startIngest } from './media/live.js';
import { studioWss } from './media/studio.js';
import { vodTick } from './media/vod.js';
import { postsTick, recoverPosts } from './social/index.js';
import './chat.js';
import { phonePage, startCam, upgradePhone, upgradeViewer } from './cam/index.js';
import { ensureRvm } from './cam/models.js';

function authenticate(req) {
  if (verifySession(parseCookies(req).lc_session)) return { type: 'session' };
  const m = (req.headers.authorization || '').match(/^(?:Bearer|Apikey)\s+(\S+)/i);
  if (m) {
    const key = db.find('apiKeys', (k) => k.hash === sha256(m[1]));
    if (key) {
      key.lastUsedAt = new Date().toISOString();
      db.save();
      return { type: 'apikey', keyId: key.id };
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  req.user = authenticate(req);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const route = router.match(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
    if (route) {
      if (!route.opts.public && !req.user) {
        if (url.pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'Non autenticato' });
        res.writeHead(302, { Location: '/#/login' });
        return res.end();
      }
      req.params = route.params;
      return await route.handler(req, res);
    }
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Endpoint non trovato' });
    if (url.pathname === '/') return sendFile(req, res, path.join(config.publicDir, 'index.html'));
    if (url.pathname === '/overlay/chat') return sendFile(req, res, path.join(config.publicDir, 'overlay-chat.html'));
    // LiberaCast Cam: the phone page, reached through the USB tunnel (http://localhost:<port>/c/<code>).
    if (/^\/c\/[\w-]{4,40}\/?$/.test(url.pathname)) {
      res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');
      res.setHeader('Cache-Control', 'no-store');
      return sendFile(req, res, phonePage);
    }
    // MediaPipe (Apache-2.0), used by the phone camera background removal: served from node_modules, works offline.
    const mp = url.pathname.match(/^\/vendor\/mediapipe\/(vision_bundle\.mjs|wasm\/vision_wasm(?:_module)?_internal\.(?:js|wasm))$/);
    if (mp) return sendFile(req, res, path.join(config.root, 'node_modules', '@mediapipe', 'tasks-vision', mp[1]));
    // ONNX Runtime Web (MIT) runs the Robust Video Matting model on the GPU (WebGPU) for the best background removal;
    // the model itself is downloaded once into data/models (see cam/models.js).
    const ort = url.pathname.match(/^\/vendor\/ort\/(ort\.webgpu\.bundle\.min\.mjs|ort-wasm-simd-threaded\.jsep\.(?:mjs|wasm))$/);
    if (ort) return sendFile(req, res, path.join(config.root, 'node_modules', 'onnxruntime-web', 'dist', ort[1]));
    if (url.pathname === '/vendor/rvm/rvm.onnx') {
      try { return sendFile(req, res, await ensureRvm()); } catch (e) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(`Modello non disponibile: ${e.message}`);
      }
    }
    return serveStatic(req, res, config.publicDir, url.pathname);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    log('error', 'http', `${req.method} ${url.pathname}: ${e.stack || e.message}`);
    sendJson(res, 500, { error: e.message });
  }
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/ws/cam') {
    // Phones through the USB tunnel send media over this socket; viewers are the dashboard (session) or OBS (token).
    if (url.searchParams.get('role') === 'phone') return upgradePhone(req, socket, head, 'ws');
    return upgradeViewer(req, socket, head, !!authenticate(req));
  }
  if (url.pathname !== '/ws/studio' || !authenticate(req)) return socket.destroy();
  studioWss.handleUpgrade(req, socket, head, (ws) => studioWss.emit('connection', ws, req));
});

// ---------------------------------------------------------------- boot
if (!db.list('streams').length) createStream();
if (!db.settings.overlayToken) db.settings.overlayToken = randomToken(18);
for (const v of db.list('vod', (x) => x.status === 'running')) Object.assign(v, { status: 'error', error: 'Interrotto da un riavvio del server' });
recoverPosts();
db.save();

startIngest();
startCam().catch((e) => log('error', 'cam', e.message));
setInterval(() => { postsTick(); vodTick(); }, 10000);

server.listen(config.port, config.host, () => {
  log('info', 'server', `LiberaCast ${config.version} → dashboard http://localhost:${config.port}  ·  RTMP rtmp://localhost:${config.rtmpPort}/live`);
});
