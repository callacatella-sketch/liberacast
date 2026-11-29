// LiberaCast Cam over USB: uses Google's free `adb` (Android platform-tools) to tunnel the phone's localhost:<port> to this
// PC's dashboard port ("adb reverse"). The phone then opens http://localhost:<port>/c/<code>, which browsers treat as a
// secure context (camera allowed, no certificate warning), and its video travels over the cable instead of Wi-Fi.
// Requirements on the phone: Developer options -> USB debugging, and accepting the "Allow USB debugging?" prompt once.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../events.js';

const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';

// Common install places: PATH, ADB_PATH, Android Studio SDK, `winget install Google.PlatformTools`, Homebrew, Linux.
function candidates() {
  const out = [process.env.ADB_PATH];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) out.push(path.join(dir, exe));
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  out.push(path.join(local, 'Android', 'Sdk', 'platform-tools', exe), 'C:\\platform-tools\\adb.exe',
    path.join(home, 'platform-tools', exe), path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', exe),
    '/opt/homebrew/bin/adb', '/usr/local/bin/adb', '/usr/bin/adb');
  const winget = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const d of fs.readdirSync(winget)) if (/^Google\.PlatformTools/i.test(d)) out.push(path.join(winget, d, 'platform-tools', exe));
  } catch { /* no winget packages */ }
  return out.filter(Boolean);
}

export function findAdb() {
  return candidates().find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

const state = { found: false, path: null, devices: [], error: null, checkedAt: null };
let timer = null;
let busy = false;
const reversed = new Map(); // serial -> port already reversed

const run = (args, timeout = 8000) => new Promise((resolve, reject) => {
  execFile(state.path, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || err.message).trim().split('\n')[0]));
    else resolve(stdout);
  });
});

async function poll(port) {
  if (busy) return;
  busy = true;
  try {
    state.path = state.path && fs.existsSync(state.path) ? state.path : findAdb();
    state.found = !!state.path;
    state.checkedAt = new Date().toISOString();
    if (!state.found) { state.devices = []; return; }
    const out = await run(['devices', '-l']);
    const devices = [];
    for (const line of out.split(/\r?\n/).slice(1)) {
      const m = line.trim().match(/^(\S+)\s+(device|unauthorized|offline|no permissions|authorizing)\b(.*)$/);
      if (!m) continue;
      const model = (m[3].match(/model:(\S+)/) || [])[1]?.replace(/_/g, ' ') || null;
      const dev = { serial: m[1], state: m[2], model, reversed: false, error: null };
      if (dev.state === 'device') {
        try {
          if (reversed.get(dev.serial) !== port) {
            await run(['-s', dev.serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
            reversed.set(dev.serial, port);
            log('info', 'cam', `USB: tunnel attivo per ${model || dev.serial} (localhost:${port})`);
          }
          dev.reversed = true;
        } catch (e) { dev.error = e.message; reversed.delete(dev.serial); }
      } else reversed.delete(dev.serial);
      devices.push(dev);
    }
    for (const serial of reversed.keys()) if (!devices.some((d) => d.serial === serial)) reversed.delete(serial);
    state.devices = devices;
    state.error = null;
  } catch (e) {
    state.error = e.message;
  } finally { busy = false; }
}

export function startAdb(port) {
  if (timer) return;
  poll(port);
  timer = setInterval(() => poll(port), 4000);
  timer.unref?.();
}

export function stopAdb() {
  clearInterval(timer);
  timer = null;
  reversed.clear();
}

export const adbStatus = () => ({ ...state, devices: state.devices.map((d) => ({ ...d })) });

// Opens the camera page in the phone's browser (Chrome or the default one).
export async function openOnPhone(serial, url) {
  if (!state.path) throw new Error('adb non trovato');
  await run(['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`]);
}
