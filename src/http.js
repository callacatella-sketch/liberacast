// Minimal HTTP toolkit: router with :params, JSON helpers, cookies, static files, multipart.
import fs from 'node:fs';
import path from 'node:path';
import Busboy from 'busboy';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };

export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler, opts = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/:(\w+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '/?$');
    this.routes.push({ method, re, keys, handler, opts });
  }
  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }
  patch(p, h, o) { this.add('PATCH', p, h, o); }
  put(p, h, o) { this.add('PUT', p, h, o); }
  delete(p, h, o) { this.add('DELETE', p, h, o); }
  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = pathname.match(r.re);
      if (m) return { ...r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    return null;
  }
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

export function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

export async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) fail(413, 'Body troppo grande');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { fail(400, 'JSON non valido'); }
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookie(res, name, value, { maxAge, secure } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAge != null) parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf', '.woff2': 'font/woff2',
  '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.tflite': 'application/octet-stream',
};
export const mimeOf = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

// Serves a file with HTTP Range support (needed for <video> seeking and platform fetchers).
export function sendFile(req, res, file, { cache = 'no-cache', download } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'Not found' }); }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'Not found' });
  const headers = { 'Content-Type': mimeOf(file), 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
  if (download) headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(download)}"`;
  const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

export function serveStatic(req, res, baseDir, pathname) {
  const rel = path.normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const file = path.join(baseDir, rel);
  if (!file.startsWith(baseDir)) return sendJson(res, 403, { error: 'Forbidden' });
  return sendFile(req, res, file);
}

// Streams multipart uploads straight to disk. Returns { fields, files:[{field, filename, mime, path, size}] }
export function readMultipart(req, destDir, { maxFileSize = 8 * 1024 ** 3, maxFiles = 20 } = {}) {
  return new Promise((resolve, reject) => {
    let bb;
    try { bb = Busboy({ headers: req.headers, limits: { fileSize: maxFileSize, files: maxFiles } }); } catch (e) {
      return reject(new HttpError(400, 'Atteso multipart/form-data'));
    }
    const fields = {};
    const files = [];
    const writes = [];
    bb.on('field', (name, val) => {
      const key = name.replace(/\[\]$/, '');
      if (name.endsWith('[]') || key in fields) fields[key] = [].concat(fields[key] ?? [], val);
      else fields[key] = val;
    });
    bb.on('file', (field, stream, info) => {
      const safe = (info.filename || 'file').replace(/[^\w.\-]+/g, '_').slice(-120);
      const target = path.join(destDir, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safe}`);
      const out = fs.createWriteStream(target);
      let size = 0;
      stream.on('data', (d) => { size += d.length; });
      stream.on('limit', () => reject(new HttpError(413, 'File troppo grande')));
      writes.push(new Promise((ok, ko) => {
        out.on('finish', () => { files.push({ field, filename: info.filename, mime: info.mimeType, path: target, size }); ok(); });
        out.on('error', ko);
      }));
      stream.pipe(out);
    });
    bb.on('error', reject);
    bb.on('close', () => Promise.all(writes).then(() => resolve({ fields, files }), reject));
    req.pipe(bb);
  });
}
