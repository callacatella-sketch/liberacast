// Server-Sent Events hub: the dashboard (and the OBS chat overlay) subscribe here
// to receive live status, job progress and chat messages without polling.
const clients = new Set();

export function subscribe(req, res, { filter } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const client = { res, filter };
  clients.add(client);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(client); });
}

export function emit(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (c.filter && !c.filter(type)) continue;
    c.res.write(payload);
  }
}

// Ring-buffered application log, visible in the UI ("Registro").
const logs = [];
export function log(level, scope, message) {
  const entry = { t: new Date().toISOString(), level, scope, message: String(message).slice(0, 2000) };
  logs.push(entry);
  if (logs.length > 500) logs.shift();
  const line = `[${entry.t.slice(11, 19)}] ${level.toUpperCase().padEnd(5)} ${scope}: ${entry.message}`;
  (level === 'error' ? console.error : console.log)(line);
  emit('log', entry);
}
export const getLogs = () => logs.slice(-300);
