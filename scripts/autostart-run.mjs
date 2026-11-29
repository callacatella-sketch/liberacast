// Background supervisor used by the Windows autostart task (see scripts/windows-autostart.ps1).
// Runs src/server.js with stdout/stderr appended to <DATA_DIR>/liberacast.log, writes a timestamped
// line on every start/stop, rotates the log past 10 MB (one old copy: liberacast.log.1) and restarts
// the server whenever it exits, with a growing delay (20 s ... 5 min; 10 s after a run longer than a
// minute). It waits instead of starting while the ports are taken (e.g. LiberaCast opened by hand),
// and stops the server when the scheduled task is ended (its parent conhost.exe exits).
// Usage: node scripts/autostart-run.mjs [--task <scheduled task name>]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';

const argv = process.argv.slice(2);
const at = argv.indexOf('--task');
const task = (at >= 0 && argv[at + 1]) || 'LiberaCast';
// Marker on the server's command line, so windows-autostart.ps1 can find and stop exactly the
// instance started by this task (even if the supervisor itself is gone) and never a manual one.
const marker = `--title=liberacast-autostart:${task.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
const logFile = path.join(config.dataDir, 'liberacast.log');
const MAX_LOG_BYTES = 10 * 1024 * 1024;

function note(message) {
  // UTC, like the server's own log lines.
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  try { fs.appendFileSync(logFile, `[${stamp} UTC] autoavvio: ${message}\n`); } catch { /* nowhere else to write */ }
}

function rotateLog() {
  try {
    if (fs.statSync(logFile).size > MAX_LOG_BYTES) fs.renameSync(logFile, `${logFile}.1`);
  } catch { /* missing or locked: keep appending */ }
}

// Windows lets different processes bind 0.0.0.0, :: and 127.0.0.1 on the same port, so a second
// LiberaCast (e.g. one opened by hand) could start next to this one on the same data folder.
// Try every local address: if any of them is taken, the port counts as in use.
async function portInUse(port) {
  const hosts = new Set([config.host, '0.0.0.0', '::']);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) hosts.add(i.address);
  for (const host of hosts) {
    const busy = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', (e) => resolve(e.code === 'EADDRINUSE'));
      probe.listen({ port, host }, () => probe.close(() => resolve(false)));
    });
    if (busy) return true;
  }
  return false;
}

let delay = 10;
let child = null;
let waiting = false;

function stopAndExit(code) {
  if (child && child.exitCode === null) child.kill();
  process.exit(code);
}

async function start() {
  const busy = [];
  for (const port of [config.port, config.rtmpPort]) if (await portInUse(port)) busy.push(port);
  if (busy.length) {
    if (!waiting) note(`porta ${busy.join(' e ')} già in uso (LiberaCast aperto a mano?): parto appena si libera`);
    waiting = true;
    setTimeout(start, 30_000);
    return;
  }
  waiting = false;
  rotateLog();
  note(`avvio di LiberaCast (attività "${task}", Node ${process.version}, cartella ${config.root})`);
  const startedAt = Date.now();
  const out = fs.openSync(logFile, 'a');
  child = spawn(process.execPath, [marker, path.join(config.root, 'src', 'server.js')], {
    cwd: config.root,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  fs.closeSync(out); // the child keeps its own copy of the handle
  let handled = false;
  const finished = (what) => {
    if (handled) return;
    handled = true;
    delay = Date.now() - startedAt > 60_000 ? 10 : Math.min(delay * 2, 300);
    note(`LiberaCast ${what}: nuovo tentativo tra ${delay} s`);
    setTimeout(start, delay * 1000);
  };
  child.on('error', (e) => finished(`non si è avviato (${e.message})`));
  child.on('exit', (code, signal) => finished(`si è chiuso (codice ${code ?? signal})`));
}

process.on('uncaughtException', (e) => {
  note(`errore del supervisore: ${e.stack || e.message}`);
  stopAndExit(1);
});

// Ending the task from Task Scheduler (or Stop-ScheduledTask) terminates only our parent,
// conhost.exe: follow it, so the server does not keep running orphaned.
const parentPid = process.ppid;
setInterval(() => {
  try { process.kill(parentPid, 0); } catch (e) {
    if (e.code !== 'ESRCH') return;
    note('attività pianificata terminata: fermo LiberaCast');
    stopAndExit(0);
  }
}, 3000).unref();

start();
