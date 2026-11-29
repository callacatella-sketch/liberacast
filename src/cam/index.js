// LiberaCast Cam manager: settings, the LAN HTTPS listener for phones on Wi-Fi, the USB tunnel and the status for the UI.
// The LAN listener serves ONLY the phone page and the phone WebSocket (guarded by the pairing code); the dashboard, the
// API and the OBS viewer stay on the main server, which can remain bound to 127.0.0.1.
import crypto from 'node:crypto';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db.js';
import { log } from '../events.js';
import { sendFile } from '../http.js';
import { randomToken } from '../security.js';
import { adbStatus, startAdb, stopAdb } from './adb.js';
import { ensureCert } from './cert.js';
import { camWss, disconnectAll, handlePhone, handleViewer, phoneList } from './hub.js';
import { nativeStatus, stopAllNative } from './native.js';

const CODE_CHARS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/l/I
const randomCode = (n = 8) => Array.from(crypto.randomBytes(n), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

export function camSettings() {
  db.settings.phoneCam ||= {};
  const s = db.settings.phoneCam;
  let changed = false;
  if (!s.code) { s.code = randomCode(); changed = true; }
  if (!s.viewerToken) { s.viewerToken = randomToken(18); changed = true; }
  if (!s.port) { s.port = Number(process.env.CAM_PORT) || 8443; changed = true; }
  if (typeof s.enabled !== 'boolean') { s.enabled = false; changed = true; }
  if (changed) db.save();
  return s;
}

// Private home/office network addresses only (10/8, 172.16/12, 192.168/16), so VPNs and other public interfaces stay
// out of the certificate. Virtual adapters (WSL, Hyper-V, Docker) are skipped by name to keep the certificate stable.
const VIRTUAL = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker|br-|veth|Loopback/i;
export function lanAddresses() {
  const isPrivate = (a) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, list]) => list || [])
    .filter((i) => i.family === 'IPv4' && !i.internal && isPrivate(i.address))
    .map((i) => i.address);
}

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Brute-force guard for the pairing code: 20 wrong attempts per IP block it for 10 minutes.
const failures = new Map();
function codeOk(req, code) {
  const ip = req.socket.remoteAddress || '?';
  const f = failures.get(ip);
  if (f && f.blockedUntil > Date.now()) return false;
  if (same(code, camSettings().code)) { failures.delete(ip); return true; }
  const n = (f?.n || 0) + 1;
  failures.set(ip, { n, blockedUntil: n >= 20 ? Date.now() + 10 * 60 * 1000 : 0 });
  return false;
}

const phonePage = path.join(config.publicDir, 'cam', 'phone.html');
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'Permissions-Policy': 'camera=(self), microphone=(self)',
};

// ---------------------------------------------------------------- LAN HTTPS listener (Wi-Fi phones)
let lan = null;
let lanError = null;
let certInfo = null;

function lanHandler(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const { pathname } = new URL(req.url, 'https://x');
  if (pathname === '/' || /^\/c\/[\w-]{4,40}\/?$/.test(pathname)) return sendFile(req, res, phonePage);
  const asset = pathname.match(/^\/cam\/(phone\.js|phone\.css|client\.js)$/);
  if (asset) return sendFile(req, res, path.join(config.publicDir, 'cam', asset[1]));
  if (pathname === '/favicon.svg') return sendFile(req, res, path.join(config.publicDir, 'favicon.svg'));
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Non trovato');
}

// Phones connect here (Wi-Fi) or to the main server through the USB tunnel; both check the pairing code.
export function upgradePhone(req, socket, head, transport) {
  const code = new URL(req.url, 'http://x').searchParams.get('code') || '';
  if (!camSettings().enabled || !codeOk(req, code)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  camWss.handleUpgrade(req, socket, head, (ws) => handlePhone(ws, req, transport));
}

export function upgradeViewer(req, socket, head, authed) {
  const token = new URL(req.url, 'http://x').searchParams.get('token') || '';
  if (!authed && !same(token, camSettings().viewerToken)) return socket.destroy();
  camWss.handleUpgrade(req, socket, head, (ws) => handleViewer(ws));
}

async function startLan() {
  const s = camSettings();
  const cert = ensureCert(config.dataDir, { ips: lanAddresses(), dns: ['localhost'] });
  certInfo = { fingerprint256: cert.fingerprint256, notAfter: cert.notAfter };
  lan = https.createServer({ key: cert.key, cert: cert.cert }, lanHandler);
  lan.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'https://x').pathname === '/ws/cam') upgradePhone(req, socket, head, 'webrtc');
    else socket.destroy();
  });
  await new Promise((resolve) => {
    lan.once('error', (e) => {
      lanError = e.code === 'EADDRINUSE' ? `La porta ${s.port} è già in uso: scegline un'altra` : e.message;
      log('error', 'cam', `Fotocamera telefono: ${lanError}`);
      lan = null;
      resolve();
    });
    lan.listen(s.port, '0.0.0.0', () => {
      lanError = null;
      log('info', 'cam', `Fotocamera telefono: in ascolto su https://<IP del PC>:${s.port} (Wi-Fi) e via USB`);
      resolve();
    });
  });
}

export async function startCam() {
  const s = camSettings();
  if (!s.enabled) return;
  if (!lan) await startLan().catch((e) => { lanError = e.message; log('error', 'cam', e.message); });
  startAdb(config.port);
}

export async function stopCam() {
  await stopAllNative();
  stopAdb();
  disconnectAll({ phonesOnly: true });
  if (lan) await new Promise((r) => lan.close(() => r()));
  lan = null;
}

export async function restartCam() { await stopCam(); await startCam(); }

export function camStatus() {
  const s = camSettings();
  const ips = lanAddresses();
  return {
    enabled: s.enabled,
    port: s.port,
    running: !!lan,
    error: lanError,
    code: s.code,
    viewerToken: s.viewerToken,
    wifiUrls: ips.map((ip) => `https://${ip}:${s.port}/c/${s.code}`),
    usbUrl: `http://localhost:${config.port}/c/${s.code}`,
    obsUrl: `http://localhost:${config.port}/cam/view.html?token=${s.viewerToken}`,
    phones: phoneList(),
    adb: adbStatus(),
    native: nativeStatus(),
    cert: certInfo,
  };
}

export function regenerate(what) {
  const s = camSettings();
  if (what === 'token') { s.viewerToken = randomToken(18); disconnectAll(); } else { s.code = randomCode(); disconnectAll({ phonesOnly: true }); }
  db.save();
}

export { phonePage };
