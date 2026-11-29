// LiberaCast Cam — turns a phone into a webcam for OBS, the dashboard and the browser Studio, for free.
//
// Two transports, chosen by how the phone opened the page:
//  - Wi-Fi ("webrtc"): the phone opens https://<PC-LAN-IP>:<camPort>/cam/<code> and sends its camera with WebRTC straight
//    to each viewer on this PC (low latency, peer to peer). The hub only relays the handshake (offer / answer / ICE).
//  - USB ("ws"): LiberaCast runs `adb reverse`, the phone opens http://localhost:<port>/cam/<code> through the cable and
//    sends MediaRecorder WebM chunks over this WebSocket; the hub forwards them to the viewers, which play them with
//    Media Source Extensions. No Wi-Fi needed, no certificate warning (localhost is a secure context).
//
// Protocol (JSON text frames; media chunks are binary frames from phone to hub to viewers):
//   phone  -> hub  {type:'hello', id, name, transport}   hub -> phone  {type:'welcome', id}
//   viewer -> hub  {type:'watch', phone:'any'|id, label}
//   hub    -> phone {type:'viewer-join', vid, label}     {type:'viewer-leave', vid}
//   webrtc: both -> hub {type:'signal', to, data}        hub -> other {type:'signal', from, data}
//   ws:     phone -> hub {type:'media-start', mime}       hub -> viewers {type:'media-start', from, mime} then binary chunks
//   phone  -> hub  {type:'status', ...}                  hub -> viewers {type:'phones', list}
//   viewer -> hub  {type:'command', phone, cmd}          hub -> phone  {type:'command', cmd}
//
// A third transport, "native" (USB without a browser, see native.js), is a phone driven by LiberaCast itself through
// addVirtualPhone(): it receives the same messages as a function call and sends H.264 to the viewers with sendMedia().
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { emit, log } from '../events.js';

export const camWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

const MAX_PHONES = 6;
// Changes every time LiberaCast starts: viewers that ask for it (the OBS source) reload themselves after an update.
const BUILD = Date.now().toString(36);
const MAX_VIEWERS = 24;
const phones = new Map(); // id -> { ws, id, name, transport, status, connectedAt, ip, mediaStart }
const viewers = new Map(); // vid -> { ws, vid, want, label, attached, needKey, wantMatte }

const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const cleanId = (v, max = 40) => String(v || '').replace(/[^\w-]/g, '').slice(0, max);
const cleanText = (v, max = 60) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

// The phone a viewer is attached to: its explicit choice, or the first phone connected ("any").
function target(v) {
  if (v.want && v.want !== 'any') return phones.has(v.want) ? v.want : null;
  // "any": a native-mode phone first (started on purpose from the PC), then the first one connected.
  for (const p of phones.values()) if (p.transport === 'native') return p.id;
  return phones.keys().next().value || null;
}

export function phoneList() {
  return [...phones.values()].map((p) => ({
    id: p.id, name: p.name, transport: p.transport, status: p.status, connectedAt: p.connectedAt,
    viewers: [...viewers.values()].filter((v) => v.attached === p.id).length,
  }));
}

function broadcastPhones() {
  const list = phoneList();
  for (const v of viewers.values()) send(v.ws, { type: 'phones', list });
  emit('cam', { phones: list });
}

// (Re)attach a viewer to its phone. The phone then opens a peer connection towards it (Wi-Fi) or restarts its recorder
// so every viewer gets a fresh WebM header and starts on a keyframe (USB).
function attach(v) {
  const id = target(v);
  if (v.attached && v.attached !== id) {
    const old = phones.get(v.attached);
    if (old) send(old.ws, { type: 'viewer-leave', vid: v.vid });
  }
  v.attached = id;
  v.needKey = true; // native transport: a new viewer starts on a keyframe
  const p = id && phones.get(id);
  if (p) send(p.ws, { type: 'viewer-join', vid: v.vid, label: v.label, transport: p.transport });
  send(v.ws, { type: 'attached', phone: p ? { id: p.id, name: p.name, transport: p.transport } : null });
}

export function handlePhone(ws, req, transport) {
  let me = null;
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      // USB transport: forward the media chunk as is to every viewer attached to this phone.
      if (!me || !me.mediaStart) return;
      for (const v of viewers.values()) if (v.attached === me.id && v.ws.readyState === 1 && v.ws.bufferedAmount < 16 * 1024 * 1024) v.ws.send(raw, { binary: true });
      return;
    }
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello') {
      if (me) return;
      const id = cleanId(m.id) || crypto.randomBytes(6).toString('hex');
      const prev = phones.get(id);
      if (prev) prev.ws.close(4000, 'replaced'); // same phone reconnecting (page reloaded)
      else if (phones.size >= MAX_PHONES) { send(ws, { type: 'error', message: 'Troppi telefoni collegati' }); return ws.close(); }
      me = { ws, id, name: cleanText(m.name) || 'Telefono', transport, status: {}, connectedAt: new Date().toISOString(), ip: req.socket.remoteAddress, mediaStart: null };
      phones.set(id, me);
      send(ws, { type: 'welcome', id, transport });
      log('info', 'cam', `Telefono collegato: ${me.name} (${transport === 'ws' ? 'USB' : `Wi-Fi ${me.ip}`})`);
      broadcastPhones();
      for (const v of viewers.values()) if (target(v) === id) attach(v);
      return;
    }
    if (!me) return;
    if (m.type === 'signal') {
      const v = viewers.get(cleanId(m.to));
      if (v) send(v.ws, { type: 'signal', from: me.id, data: m.data });
    } else if (m.type === 'native-command') {
      // The browser page of a phone in native mode: its buttons drive the native session (same phone, other program).
      if (m.cmd && typeof m.cmd === 'object') for (const p of phones.values()) if (p.transport === 'native') send(p.ws, { type: 'command', cmd: m.cmd });
    } else if (m.type === 'media-start') {
      me.mediaStart = { mime: cleanText(m.mime, 120) };
      for (const v of viewers.values()) if (v.attached === me.id) send(v.ws, { type: 'media-start', from: me.id, mime: me.mediaStart.mime });
    } else if (m.type === 'status') {
      const { type, name, ...status } = m;
      me.status = status;
      if (name) me.name = cleanText(name) || me.name;
      broadcastPhones();
    }
  });
  ws.on('close', () => removePhone(me));
}

function removePhone(me) {
  if (!me || phones.get(me.id) !== me) return;
  phones.delete(me.id);
  log('info', 'cam', `Telefono scollegato: ${me.name}`);
  for (const v of viewers.values()) {
    if (v.attached === me.id) { v.attached = null; send(v.ws, { type: 'phone-left', id: me.id }); attach(v); }
  }
  broadcastPhones();
}

// Viewers on "any" move to the phone that target() now prefers (e.g. when native mode starts).
function retarget() {
  for (const v of viewers.values()) if (target(v) !== v.attached) attach(v);
}

// A phone driven by LiberaCast itself (native USB mode). onMessage receives what a phone's WebSocket would: viewer-join,
// viewer-leave, command. Returns the controls to publish its status and media.
export function addVirtualPhone({ id, name, transport = 'native', onMessage }) {
  const fake = { readyState: 1, send(text) { try { onMessage(JSON.parse(text)); } catch (e) { log('warn', 'cam', e.message); } }, close() {} };
  const prev = phones.get(id);
  if (prev) prev.ws.close(4000, 'replaced');
  const me = { ws: fake, id, name: cleanText(name) || 'Telefono', transport, status: {}, connectedAt: new Date().toISOString(), ip: 'usb', mediaStart: null };
  phones.set(id, me);
  log('info', 'cam', `Telefono collegato: ${me.name} (USB nativo)`);
  broadcastPhones();
  retarget();
  const attachedViewers = () => [...viewers.values()].filter((v) => v.attached === id && v.ws.readyState === 1);
  return {
    get viewers() { return attachedViewers().length; },
    setStatus(status) { me.status = status; broadcastPhones(); },
    // Tells viewers (all, or one that just joined) what is coming: {codec setup comes as media}.
    mediaStart(native, vid = null) {
      me.mediaStart = { native };
      for (const v of attachedViewers()) if (!vid || v.vid === vid) { v.needKey = true; send(v.ws, { type: 'media-start', from: id, mime: 'video/h264;native', native }); }
    },
    mediaMeta(native) { for (const v of attachedViewers()) send(v.ws, { type: 'media-meta', from: id, native }); },
    // Sends one binary message to the attached viewers. A viewer that cannot keep up skips to the next keyframe instead of
    // piling up delay. Returns true when some viewer is waiting for a keyframe.
    sendMedia(buf, { key = false, setup = false, vid = null } = {}) {
      let wantKey = false;
      for (const v of attachedViewers()) {
        if (vid && v.vid !== vid) continue;
        if (setup) { v.ws.send(buf, { binary: true }); continue; }
        if (v.ws.bufferedAmount > 4 * 1024 * 1024) { v.needKey = true; wantKey = true; continue; }
        if (v.needKey && !key) { wantKey = true; continue; }
        if (key) v.needKey = false;
        v.ws.send(buf, { binary: true });
      }
      return wantKey;
    },
    get matteViewers() { return attachedViewers().filter((v) => v.wantMatte).length; },
    // Mattes computed on the PC go only to the viewers that asked for them; a slow one skips some.
    sendMatte(buf) {
      for (const v of attachedViewers()) if (v.wantMatte && v.ws.bufferedAmount < 2 * 1024 * 1024) v.ws.send(buf, { binary: true });
    },
    rename(n) { me.name = cleanText(n) || me.name; broadcastPhones(); },
    close() { fake.readyState = 3; removePhone(me); },
  };
}

export function handleViewer(ws) {
  if (viewers.size >= MAX_VIEWERS) { send(ws, { type: 'error', message: 'Troppe sorgenti collegate' }); return ws.close(); }
  const v = { ws, vid: crypto.randomBytes(6).toString('hex'), want: 'any', label: 'Viewer', attached: null };
  viewers.set(v.vid, v);
  send(ws, { type: 'hello', vid: v.vid, phones: phoneList(), build: BUILD });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'watch') {
      v.want = m.phone === 'any' || !m.phone ? 'any' : cleanId(m.phone);
      v.label = cleanText(m.label) || 'Viewer';
      attach(v);
      broadcastPhones();
    } else if (m.type === 'signal') {
      const p = phones.get(cleanId(m.to));
      if (p && v.attached === p.id) send(p.ws, { type: 'signal', from: v.vid, data: m.data });
    } else if (m.type === 'want-matte') {
      // This viewer removes the background and would use mattes computed on the PC (native phones).
      v.wantMatte = !!m.on;
      const p = v.attached && phones.get(v.attached);
      if (p) send(p.ws, { type: 'matte-viewers' });
    } else if (m.type === 'diag') {
      // Errors and a startup report from viewers such as the OBS browser source, which has no visible console.
      const now = Date.now();
      if (now - (v.lastDiag || 0) < 2000) return;
      v.lastDiag = now;
      log('info', 'cam', `${v.label}: ${JSON.stringify(m.data ?? null).slice(0, 600)}`);
    } else if (m.type === 'command') {
      const p = phones.get(cleanId(m.phone));
      if (p && m.cmd && typeof m.cmd === 'object') send(p.ws, { type: 'command', cmd: m.cmd });
    }
  });
  ws.on('close', () => {
    viewers.delete(v.vid);
    const p = v.attached && phones.get(v.attached);
    if (p) send(p.ws, { type: 'viewer-leave', vid: v.vid });
    broadcastPhones();
  });
}

// Sends a command to every browser phone on one transport (e.g. 'ws' = USB pages): used by native mode to make the page
// let go of the camera, and take it back afterwards.
export function commandPhones(transport, cmd) {
  let n = 0;
  for (const p of phones.values()) if (p.transport === transport) { send(p.ws, { type: 'command', cmd }); n++; }
  return n;
}
export const phonesByTransport = (transport) => [...phones.values()].filter((p) => p.transport === transport).map((p) => ({ id: p.id, name: p.name, status: p.status }));

// Used when the pairing code is regenerated or the feature is turned off.
export function disconnectAll({ phonesOnly = false } = {}) {
  for (const p of phones.values()) p.ws.close(4001, 'reset');
  if (!phonesOnly) for (const v of viewers.values()) v.ws.close(4001, 'reset');
}
