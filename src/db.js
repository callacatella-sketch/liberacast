// Tiny JSON document store. Single-process, single-file, atomic writes.
// It is deliberately dependency-free: a self-hosted instance manages at most
// thousands of records, which a JSON file handles comfortably.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const COLLECTIONS = [
  'streams', 'destinations', 'streamSessions', 'media', 'vod',
  'profiles', 'accounts', 'posts', 'apiKeys', 'chatSources',
];

const DEFAULT_SETTINGS = {
  publicUrl: '',
  ffmpegPath: '',
  timezone: 'Europe/Rome',
  queueSlots: ['09:00', '13:00', '18:30'],
  graphVersion: 'v23.0',
  linkedinVersion: '202606',
  oauth: {
    google: { clientId: '', clientSecret: '' },
    tiktok: { clientId: '', clientSecret: '' },
    x: { clientId: '', clientSecret: '' },
    linkedin: { clientId: '', clientSecret: '' },
  },
};

export const newId = (prefix = '') => prefix + crypto.randomBytes(8).toString('hex');

class Store {
  constructor(file) {
    this.file = file;
    this.timer = null;
    this.data = { settings: structuredClone(DEFAULT_SETTINGS), auth: {} };
    for (const c of COLLECTIONS) this.data[c] = [];
    if (fs.existsSync(file)) {
      const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
      Object.assign(this.data, loaded);
      this.data.settings = deepMerge(structuredClone(DEFAULT_SETTINGS), loaded.settings || {});
      for (const c of COLLECTIONS) this.data[c] ||= [];
    }
  }

  get settings() { return this.data.settings; }

  list(col, filter) {
    const rows = this.data[col];
    return filter ? rows.filter(filter) : rows.slice();
  }

  get(col, id) { return this.data[col].find((r) => r.id === id) || null; }

  find(col, pred) { return this.data[col].find(pred) || null; }

  insert(col, obj) {
    const row = { id: obj.id || newId(), createdAt: new Date().toISOString(), ...obj };
    this.data[col].push(row);
    this.save();
    return row;
  }

  update(col, id, patch) {
    const row = this.get(col, id);
    if (!row) return null;
    Object.assign(row, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return row;
  }

  remove(col, id) {
    const i = this.data[col].findIndex((r) => r.id === id);
    if (i < 0) return false;
    this.data[col].splice(i, 1);
    this.save();
    return true;
  }

  // Debounced atomic write: write to temp file then rename.
  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 150);
  }

  flush() {
    clearTimeout(this.timer);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }
}

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      base[k] = deepMerge(base[k], v);
    } else base[k] = v;
  }
  return base;
}

export const db = new Store(path.join(config.dataDir, 'db.json'));
export { deepMerge };

for (const sig of ['exit', 'SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { db.flush(); } catch { /* ignore */ }
    if (sig !== 'exit') process.exit(0);
  });
}
