// LiberaCast Cam — native USB mode: no browser on the phone. LiberaCast copies a small program
// (vendor/liberacast-cam/liberacast-cam.jar, source in android/cam-server) to the phone with adb and runs it with
// `app_process`, like scrcpy does: nothing is installed. It films with the Android camera API and the hardware H.264
// encoder — up to 60 fps where the phone allows it (high-speed sensor mode), lower latency, cooler phone — and streams
// to this PC through an adb-forwarded socket. The phone then appears in the hub like any other, so OBS, the dashboard and
// the Studio use it unchanged (viewers decode it with WebCodecs).
//
// Socket framing, both ways: [1 byte type][4 bytes big-endian length][payload]; 1 = JSON, 2 = codec setup (SPS/PPS,
// Annex-B), 3 = video [8 bytes timestamp µs][1 byte flags, bit0 = keyframe][Annex-B access unit].
import { execFile, spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../events.js';
import { adbStatus, findAdb } from './adb.js';
import { addVirtualPhone, commandPhones, phonesByTransport } from './hub.js';
import { engineInfo, Matting } from './matting.js';

const JAR = path.join(config.root, 'vendor', 'liberacast-cam', 'liberacast-cam.jar');
const REMOTE_JAR = '/data/local/tmp/liberacast-cam.jar';
const SOCKET = 'liberacast-cam';
const MAIN_CLASS = 'com.liberacast.cam.Server';

const sessions = new Map(); // serial -> session
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adbPath() { return adbStatus().path || findAdb(); }
const adb = (args, timeout = 15000) => new Promise((resolve, reject) => {
  const exe = adbPath();
  if (!exe) return reject(new Error('adb non trovato: installa gli strumenti Android (platform-tools)'));
  execFile(exe, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || err.message).trim().split('\n')[0]));
    else resolve(stdout.trim());
  });
});

function frame(type, payload) {
  const b = Buffer.alloc(5 + payload.length);
  b[0] = type;
  b.writeUInt32BE(payload.length, 1);
  payload.copy(b, 5);
  return b;
}
const json = (o) => frame(1, Buffer.from(JSON.stringify(o)));

// Options a session remembers between restarts (camera switch, frame rate…).
const DEFAULTS = { camera: 'back', fps: 60, res: 1080, rotate: null, mirror: false, bitrate: 0, torch: false, zoom: 1 };
const SIZES = { 720: [1280, 720], 1080: [1920, 1080] };

class Session {
  constructor(serial, model, opts) {
    this.serial = serial;
    this.model = model || serial;
    this.opts = { ...DEFAULTS, ...opts };
    this.state = 'starting';
    this.error = null;
    this.hello = null;
    this.started = null;
    this.status = {};
    this.setup = null; // last SPS/PPS frame (type 2) for viewers joining later
    this.child = null;
    this.sock = null;
    this.port = null;
    this.phone = null;
    this.buf = Buffer.alloc(0);
    this.lastKeyAsk = 0;
    this.stopping = false;
    this.matting = null; // background mattes computed on this PC, while some viewer wants them
  }

  cameraId() {
    const cams = this.hello?.cameras || [];
    const facing = this.opts.camera === 'front' ? 'front' : 'back';
    // The main lens of that side: the lowest camera id (secondary lenses come after it on Android).
    const pick = cams.filter((c) => c.facing === facing).sort((a, b) => Number(a.id) - Number(b.id))[0];
    return pick?.id ?? (facing === 'front' ? '1' : '0');
  }

  async start() {
    try {
      // The browser page (USB) must let go of the camera first: Android gives this program the lowest priority.
      if (commandPhones('ws', { release: true })) await sleep(800);
      await adb(['-s', this.serial, 'push', JAR, REMOTE_JAR], 30000);
      await adb(['-s', this.serial, 'shell', 'pkill', '-f', 'liberacast-cam.jar']).catch(() => {});
      this.child = spawn(adbPath(), ['-s', this.serial, 'shell', `CLASSPATH=${REMOTE_JAR}`, 'app_process', '/', MAIN_CLASS], { windowsHide: true });
      this.child.stderr.on('data', (d) => {
        for (const line of String(d).split(/\r?\n/).filter(Boolean)) log(line.startsWith('I/') ? 'info' : 'warn', 'cam', `USB nativo: ${line.slice(0, 300)}`);
      });
      // The program prints LIBERACAST_CAM_READY once its socket listens.
      const ready = new Promise((resolve) => {
        const t = setTimeout(resolve, 10000);
        this.child.stdout.on('data', (d) => {
          const text = String(d);
          if (text.includes('LIBERACAST_CAM_READY')) { clearTimeout(t); resolve(); }
          const err = text.match(/LIBERACAST_CAM_ERROR (.*)/);
          if (err) log('warn', 'cam', `USB nativo: ${err[1].slice(0, 300)}`);
        });
      });
      this.child.on('exit', (code) => { if (!this.stopping) this.fail(`il programma sul telefono si è chiuso (codice ${code})`); });
      this.port = Number(await adb(['-s', this.serial, 'forward', 'tcp:0', `localabstract:${SOCKET}`]));
      if (!this.port) throw new Error('adb forward non riuscito');
      await ready;
      // The server needs a moment to open its socket.
      for (let i = 0; i < 40 && !this.sock && !this.stopping; i++) {
        await sleep(250);
        this.sock = await new Promise((resolve) => {
          const s = net.connect(this.port, '127.0.0.1');
          s.once('connect', () => resolve(s));
          s.once('error', () => resolve(null));
        });
        // adb accepts the local connection even before the phone side listens; a real server answers with hello quickly.
        if (this.sock && !(await this.waitHello())) { this.sock.destroy(); this.sock = null; }
      }
      if (!this.sock) throw new Error('il telefono non risponde');
      this.sock.on('close', () => { if (!this.stopping) this.fail('collegamento con il telefono interrotto'); });
      this.sock.on('error', () => {});
      this.phone = addVirtualPhone({ id: `native-${this.serial}`.replace(/[^\w-]/g, ''), name: `${this.model} (USB nativo)`, onMessage: (m) => this.onHub(m) });
      this.capture();
    } catch (e) {
      this.fail(e.message);
    }
  }

  waitHello() {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.sock.removeAllListeners('data'); resolve(false); }, 1500);
      this.sock.on('data', (d) => this.onData(d));
      this.onHello = () => { clearTimeout(t); resolve(true); };
      this.sock.once('close', () => { clearTimeout(t); resolve(false); });
    });
  }

  send(o) { if (this.sock && !this.sock.destroyed) this.sock.write(json(o)); }

  // Frame rate actually captured. While the PC computes background mattes, 30 fps unless the user picked 60 with the
  // background removal on: then every frame gets its own matte (exact outline, no lag) and, in a dim room, the sensor
  // gets twice the light per frame.
  captureFps() {
    if (this.matting && this.opts.matteFps) return this.opts.matteFps;
    if (this.matting) return 30;
    return Number(this.opts.fps) >= 50 ? 60 : 30;
  }

  capture() {
    const [w, h] = SIZES[this.opts.res] || SIZES[1080];
    const fps = this.captureFps();
    const bitrate = this.opts.bitrate || (fps === 60 ? 12_000_000 : 8_000_000);
    this.setup = null;
    this.send({ cmd: 'start', camera: this.cameraId(), w, h, fps, bitrate });
  }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(1);
      if (len > 16 * 1024 * 1024) { this.fail('dati non validi dal telefono'); return; }
      if (this.buf.length < 5 + len) break;
      const type = this.buf[0];
      const payload = this.buf.subarray(5, 5 + len);
      const whole = this.buf.subarray(0, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (type === 1) { try { this.onJson(JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ } }
      else if (type === 2) this.onSetup(payload);
      else if (type === 3) this.onVideo(payload, whole);
    }
    if (!this.buf.length) this.buf = Buffer.alloc(0);
  }

  // Viewer messages: [2][setup] and [3][timestamp][flags][data] — the socket frame without the 4-byte length.
  onSetup(payload) {
    this.matting?.setup(payload);
    this.setup = Buffer.concat([Buffer.from([2]), payload]);
    this.phone?.sendMedia(this.setup, { setup: true });
  }

  onVideo(payload) {
    if (this.matting && this.matting.video(payload.readBigUInt64BE(0), (payload[8] & 1) === 1, payload.subarray(9))) this.askKey();
    if (!this.phone || !this.phone.viewers) return;
    const key = (payload[8] & 1) === 1;
    const msg = Buffer.concat([Buffer.from([3]), payload]);
    const wantKey = this.phone.sendMedia(msg, { key });
    if (wantKey) this.askKey();
  }

  // Raw stream geometry for the PC matting (it turns the picture upright like the viewers do).
  rawMeta() {
    const st = this.started || {};
    return { width: st.w, height: st.h, rotate: this.rotation(), mirror: !!this.opts.mirror, fps: st.fps };
  }

  updateMatting() {
    const want = !!(this.phone && this.started && this.phone.matteViewers > 0 && !this.stopping);
    if (want && !this.matting) {
      this.matting = new Matting({
        name: this.model,
        onMatte: (pts, w, h, alpha) => {
          const buf = Buffer.alloc(13 + alpha.length);
          buf[0] = 4;
          buf.writeBigUInt64BE(BigInt(pts), 1);
          buf.writeUInt16BE(w, 9);
          buf.writeUInt16BE(h, 11);
          buf.set(alpha, 13);
          this.phone?.sendMatte(buf);
        },
      });
      this.matting.setMeta(this.rawMeta());
      if (this.setup) this.matting.setup(this.setup.subarray(1));
      this.askKey();
      if (this.started && this.started.fps !== this.captureFps()) this.capture();
    } else if (!want && this.matting) {
      this.matting.stop();
      this.matting = null;
      if (this.started && this.started.fps !== this.captureFps()) this.capture();
    }
    this.publish();
  }

  askKey() {
    const now = Date.now();
    if (now - this.lastKeyAsk < 700) return;
    this.lastKeyAsk = now;
    this.send({ cmd: 'keyframe' });
  }

  // Camera sensors film sideways: by default the picture is turned as for a phone held upright (like the browser page);
  // a phone lying on its side for 16:9 just needs one press of Ruota.
  rotation() { return this.opts.rotate ?? (Number(this.started?.sensorOrientation) || 0); }

  meta() {
    const st = this.started || {};
    return { width: st.w, height: st.h, rotate: this.rotation(), mirror: !!this.opts.mirror, fps: st.fps };
  }

  onJson(m) {
    if (m.type === 'hello') { this.hello = m; this.onHello?.(); this.onHello = null; return; }
    if (m.type === 'started') {
      this.started = m;
      this.state = 'running';
      this.retries = 0;
      this.error = null;
      log('info', 'cam', `USB nativo: ${this.model} ${m.w}×${m.h} a ${m.fps} fps${m.highSpeed ? ' (sensore ad alta velocità)' : ''}`);
      this.phone?.mediaStart(this.meta());
      if (this.setup) this.phone?.sendMedia(this.setup, { setup: true });
      this.matting?.setMeta(this.rawMeta());
      setTimeout(() => this.updateMatting(), 0);
      if (this.opts.torch) this.send({ cmd: 'torch', on: true });
      if (this.opts.zoom > 1) this.send({ cmd: 'zoom', ratio: this.opts.zoom });
      this.publish();
      return;
    }
    if (m.type === 'status') { this.status = m; this.publish(); return; }
    if (m.type === 'stopped' && m.reason && !this.stopping) {
      // The camera was taken by another app (e.g. the browser page) or the encoder failed: try again shortly.
      this.error = m.reason === 'camera-lost' ? 'fotocamera occupata da un’altra app: chiudi la pagina LiberaCast Cam nel browser del telefono' : `il telefono si è fermato (${m.reason})`;
      this.state = 'starting';
      this.publish();
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => { if (!this.stopping) this.capture(); }, 2500);
      return;
    }
    if (m.type === 'error') {
      log('warn', 'cam', `USB nativo: ${m.message}`);
      this.error = m.message;
      // Capture did not start (e.g. the camera was still busy): try again a few times.
      if (m.fatal && this.state !== 'running' && (this.retries = (this.retries || 0) + 1) <= 4) {
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { if (!this.stopping) this.capture(); }, 1500);
      }
      this.publish();
    }
  }

  // Status in the same shape as the browser phones, so the dashboard shows it with the same controls.
  publish() {
    const st = this.started || {};
    const cam = (this.hello?.cameras || []).find((c) => c.id === st.camera) || {};
    const rot = this.rotation() % 180;
    const w = rot ? st.h : st.w; const h = rot ? st.w : st.h;
    this.phone?.setStatus({
      running: this.state === 'running', camera: st.facing === 'front' ? 'front' : 'back', width: w || null, height: h || null,
      rotate: this.rotation(), fps: st.fps || null, fpsMax: 60, fpsReal: this.status.fpsOut != null ? Math.round(this.status.fpsOut) : null,
      res: this.opts.res, codec: 'h264', native: true, highSpeed: !!st.highSpeed, fpsCamera: this.status.fpsCamera ?? null,
      orientation: w && h ? (w >= h ? 'landscape' : 'portrait') : null, mic: false,
      torch: !!this.status.torch, torchAvailable: !!cam.torch, lightKind: cam.torch ? 'led' : null,
      zoom: this.opts.zoom, zoomMin: cam.zoom?.[0] ?? null, zoomMax: cam.zoom?.[1] ?? null,
      lens: 0, lenses: 1, battery: null, charging: null, viewers: this.phone?.viewers ?? 0, error: this.error,
      matte: this.matting ? { engine: engineInfo.state, device: engineInfo.device, warmMs: engineInfo.ms, ...this.matting.stats } : null,
    });
  }

  // Commands from the dashboard / OBS viewers (same names as the browser phone page).
  onHub(m) {
    if (m.type === 'viewer-join') {
      if (this.started) {
        this.phone?.mediaStart(this.meta(), m.vid);
        if (this.setup) this.phone?.sendMedia(this.setup, { setup: true, vid: m.vid });
        this.askKey();
      }
      setTimeout(() => this.updateMatting(), 50);
      return;
    }
    if (m.type === 'viewer-leave' || m.type === 'matte-viewers') { setTimeout(() => this.updateMatting(), 50); return; }
    if (m.type !== 'command' || !m.cmd) return;
    const c = m.cmd;
    let restart = false;
    if (c.keyframe) this.askKey();
    if (c.camera) { this.opts.camera = c.camera === 'toggle' ? (this.opts.camera === 'front' ? 'back' : 'front') : c.camera === 'front' ? 'front' : 'back'; this.opts.rotate = null; restart = true; }
    if (c.res && SIZES[c.res]) { this.opts.res = Number(c.res); restart = true; }
    if (c.fps) {
      const f = Number(c.fps) >= 50 ? 60 : 30;
      if (this.matting) this.opts.matteFps = f; else this.opts.fps = f; // with mattes on, remember it apart
      restart = true;
    }
    if ('torch' in c) { this.opts.torch = !!c.torch; this.send({ cmd: 'torch', on: !!c.torch }); }
    if ('zoom' in c) { this.opts.zoom = Number(c.zoom) || 1; this.send({ cmd: 'zoom', ratio: this.opts.zoom }); }
    if ('ev' in c) this.send({ cmd: 'ev', value: Number(c.ev) || 0 });
    if ('rotate' in c) {
      this.opts.rotate = c.rotate === 'next' ? (this.rotation() + 90) % 360 : ((Number(c.rotate) % 360) + 360) % 360;
      this.phone?.mediaMeta(this.meta());
      this.matting?.setMeta(this.rawMeta());
      this.askKey();
      this.publish();
    }
    if ('mirror' in c) { this.opts.mirror = !!c.mirror; this.phone?.mediaMeta(this.meta()); this.matting?.setMeta(this.rawMeta()); this.askKey(); }
    if (restart) { this.opts.torch = false; this.capture(); }
  }

  fail(message) {
    if (this.stopping) return;
    this.state = 'error';
    this.error = message;
    log('error', 'cam', `USB nativo (${this.model}): ${message}`);
    this.stop(true);
  }

  async stop(keepError = false) {
    this.stopping = true;
    if (!keepError) this.state = 'stopped';
    try { this.send({ cmd: 'stop' }); } catch { /* ignore */ }
    this.matting?.stop();
    this.matting = null;
    this.sock?.destroy();
    this.phone?.close();
    this.phone = null;
    try { this.child?.kill(); } catch { /* ignore */ }
    if (this.port) await adb(['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {});
    await adb(['-s', this.serial, 'shell', 'pkill', '-f', 'liberacast-cam.jar']).catch(() => {});
    commandPhones('ws', { resume: true }); // the browser page takes the camera back
    if (!keepError) sessions.delete(this.serial);
  }
}

export async function startNative(serial, opts = {}) {
  const dev = adbStatus().devices.find((d) => d.serial === serial && d.state === 'device');
  if (!dev) throw new Error('Telefono non trovato via USB (controlla il cavo e il debug USB)');
  const old = sessions.get(serial);
  if (old) await old.stop();
  // Same side as the browser page was using, unless asked otherwise.
  const page = phonesByTransport('ws')[0];
  const s = new Session(serial, dev.model, { camera: page?.status?.camera === 'front' ? 'front' : 'back', ...opts });
  sessions.set(serial, s);
  await s.start();
  return nativeStatus();
}

export async function stopNative(serial) {
  const s = sessions.get(serial);
  if (s) await s.stop();
  sessions.delete(serial);
  return nativeStatus();
}

export async function stopAllNative() { for (const s of [...sessions.values()]) await s.stop(); sessions.clear(); }

export function nativeStatus() {
  return [...sessions.values()].map((s) => ({
    serial: s.serial, model: s.model, state: s.state, error: s.error, opts: { camera: s.opts.camera, fps: s.opts.fps, res: s.opts.res },
    started: s.started && { w: s.started.w, h: s.started.h, fps: s.started.fps, highSpeed: !!s.started.highSpeed },
    fpsOut: s.status.fpsOut ?? null,
  }));
}
