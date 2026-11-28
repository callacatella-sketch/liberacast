// Helpers shared by social providers.
import fs from 'node:fs';
import { mediaFile } from '../media/library.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ApiError extends Error {
  constructor(message, { status, body } = {}) { super(message); this.status = status; this.body = body; }
}

function extractError(json, text) {
  if (!json) return text?.slice(0, 300);
  const e = json.error;
  if (typeof e === 'string') return json.error_description || json.message || e;
  const code = e?.code && e.code !== 'ok' ? `${e.code}: ` : '';
  return code + (e?.message || e?.error_user_msg || '') || json.detail || json.message || json.title
    || json.errors?.[0]?.message || json.errors?.[0]?.detail || JSON.stringify(json).slice(0, 300);
}

const bodySize = (b) => (b == null || typeof b === 'string' ? (b?.length || 0) : b.byteLength ?? b.size ?? 0);

// fetch + JSON parsing + readable error messages from any API.
// Every request has a time limit, so a connection that hangs fails (and can be retried) instead of blocking the post
// forever: 2 minutes for API calls, 30 minutes for uploads larger than 5 MB. init.timeout overrides it.
export async function http(url, init = {}) {
  const ms = init.timeout ?? (bodySize(init.body) > 5 * 1024 * 1024 ? 30 * 60 * 1000 : 2 * 60 * 1000);
  let res;
  let text;
  try {
    res = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) });
    text = await res.text();
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new ApiError(`Nessuna risposta da ${new URL(url).host} entro ${Math.round(ms / 1000)} s`, { status: 0 });
    }
    throw e;
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok || (json && json.error && json.error.code && json.error.code !== 'ok')) {
    throw new ApiError(`HTTP ${res.status}: ${extractError(json, text)}`, { status: res.status, body: json || text });
  }
  return { json: json ?? {}, res, text };
}
export const httpJson = async (url, init) => (await http(url, init)).json;

export const bearer = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, ...extra });
export const jsonBody = (obj) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
export const form = (obj) => new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));

export const fileBlob = (item) => fs.openAsBlob(mediaFile(item), { type: item.mime || 'application/octet-stream' });

export async function readChunk(item, start, endInclusive) {
  const fh = await fs.promises.open(mediaFile(item), 'r');
  try {
    const len = endInclusive - start + 1;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    return buf;
  } finally { await fh.close(); }
}

const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function truncate(text = '', max) {
  if (!max) return text;
  const g = [...seg.segment(text)];
  return g.length <= max ? text : g.slice(0, max - 1).map((s) => s.segment).join('') + '…';
}

export async function poll(fn, { every = 4000, timeout = 10 * 60 * 1000, label = 'elaborazione' } = {}) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const r = await fn();
    if (r) return r;
    await sleep(every);
  }
  throw new Error(`Timeout durante ${label}`);
}

export const firstOf = (media, type) => media.find((m) => m.type === type);

import { db } from '../db.js';
export const graphVer = () => db.settings.graphVersion || 'v23.0';
