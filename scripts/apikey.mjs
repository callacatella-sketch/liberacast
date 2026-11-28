// Creates an API key for scripts and automations (n8n, Make, Upload-Post–compatible scripts) without opening the dashboard.
// Usage (with LiberaCast stopped, because the server keeps the database in memory):
//   node scripts/apikey.mjs "Clip automatiche"        → prints the new key once, on stdout
// The dashboard (Impostazioni → API) does the same while the server is running.
import { config } from '../src/config.js';
import { db } from '../src/db.js';
import { randomToken, sha256 } from '../src/security.js';

const running = await fetch(`http://127.0.0.1:${config.port}/api/auth/status`).then(() => true, () => false);
if (running) {
  console.error(`LiberaCast è in esecuzione sulla porta ${config.port}: crea la chiave da Impostazioni → API, oppure ferma il server e riprova.`);
  process.exit(1);
}
const name = process.argv[2] || 'Chiave API';
const key = `lc_${randomToken(24)}`;
db.insert('apiKeys', { name, hash: sha256(key), prefix: key.slice(0, 7), lastUsedAt: null });
db.flush();
process.stdout.write(`${key}\n`);
