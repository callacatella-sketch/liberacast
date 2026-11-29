// Tests for src/cam/cert.js (self-signed certificate for the LAN camera HTTPS listener).
// Usage: node scripts/test-cert.mjs   (uses port 18443 on 127.0.0.1 and a temp dir; exits 1 on failure)
// Set OPENSSL=<path> to pick a specific openssl binary for the optional openssl check.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { ensureCert } from '../src/cam/cert.js';

const PORT = 18443;
const DAY = 86400e3;
const LAN_IP = '192.168.1.50';
const LAN_IP6 = 'fe80::1234:5678:9abc';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liberacast-cert-'));
let failures = 0;

function check(ok, label, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures++;
}
const skip = (label, why) => console.log(`SKIP ${label} (${why})`);
const near = (a, b, toleranceMs = 5 * 60e3) => Math.abs(a - b) <= toleranceMs;

// Resolves with { authorized, error, protocol, cipher, peer } for one TLS handshake.
function handshake(opts) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: '127.0.0.1', port: PORT, ...opts }, () => {
      const out = { authorized: sock.authorized, error: sock.authorizationError, protocol: sock.getProtocol(),
        cipher: sock.getCipher().name, peer: sock.getPeerCertificate() };
      sock.end();
      resolve(out);
    });
    sock.on('error', (error) => resolve({ authorized: false, error }));
  });
}

function httpsGet(ca) {
  return new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: PORT, path: '/ping', ca }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function findOpenssl() {
  const candidates = [process.env.OPENSSL, 'openssl', '/usr/bin/openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'];
  for (const bin of candidates.filter(Boolean)) {
    try { execFileSync(bin, ['version'], { stdio: 'pipe', windowsHide: true }); return bin; } catch { /* next */ }
  }
  return null;
}

async function main() {
  // ---- 1. Certificate contents ----
  const dir1 = path.join(tmp, 'one');
  const t0 = Date.now();
  const res = ensureCert(dir1, { ips: [LAN_IP, LAN_IP6], dns: ['localhost', 'liberacast.local'] });
  check(res.created === true, '1. first call generates a new pair (created=true)');
  check(fs.existsSync(path.join(dir1, 'cam-key.pem')) && fs.existsSync(path.join(dir1, 'cam-cert.pem')), '1. cam-key.pem and cam-cert.pem written');
  check(res.key.includes('BEGIN PRIVATE KEY') && res.cert.includes('BEGIN CERTIFICATE'), '1. key/cert returned as PEM strings');
  if (process.platform === 'win32') skip('1. key file mode 0600', 'POSIX permissions not supported on Windows');
  else check((fs.statSync(path.join(dir1, 'cam-key.pem')).mode & 0o777) === 0o600, '1. key file mode 0600');

  const x509 = new crypto.X509Certificate(res.cert);
  check(true, '1. X509Certificate parses the certificate');
  const san = x509.subjectAltName || '';
  for (const entry of ['DNS:localhost', 'DNS:liberacast.local', 'IP Address:127.0.0.1', `IP Address:${LAN_IP}`]) {
    check(san.includes(entry), `1. subjectAltName lists ${entry}`, san);
  }
  check(san.includes('IP Address:FE80:0:0:0:0:1234:5678:9ABC'), `1. subjectAltName lists IPv6 ${LAN_IP6} (16 bytes)`, san);
  check(x509.checkIP('127.0.0.1') === '127.0.0.1', "1. checkIP('127.0.0.1')");
  check(x509.checkIP(LAN_IP) === LAN_IP, `1. checkIP('${LAN_IP}')`);
  check(Boolean(x509.checkIP(LAN_IP6)), `1. checkIP('${LAN_IP6}')`);
  check(x509.checkHost('localhost') === 'localhost', "1. checkHost('localhost')");
  check(x509.checkHost('liberacast.local') === 'liberacast.local', "1. checkHost('liberacast.local')");
  check(x509.checkIP('192.168.1.51') === undefined && x509.checkHost('evil.example') === undefined, '1. names not requested are rejected');
  check(x509.verify(x509.publicKey) === true, '1. self-signature verifies with its own public key');
  check(x509.checkPrivateKey(crypto.createPrivateKey(res.key)) === true, '1. private key matches the certificate');
  check(x509.publicKey.asymmetricKeyType === 'ec' && x509.publicKey.asymmetricKeyDetails?.namedCurve === 'prime256v1', '1. key is EC P-256');
  check(x509.subject === x509.issuer && /CN=LiberaCast/.test(x509.subject) && /O=LiberaCast/.test(x509.subject), '1. issuer = subject = O=LiberaCast, CN=LiberaCast', x509.subject);
  check(/^[0-9A-F]{32}$/i.test(x509.serialNumber) && parseInt(x509.serialNumber[0], 16) < 8, '1. serial is 16 bytes and positive', x509.serialNumber);
  check(x509.ca === false, '1. basicConstraints CA:FALSE');
  check(Array.isArray(x509.keyUsage) && x509.keyUsage.includes('1.3.6.1.5.5.7.3.1'), '1. extendedKeyUsage serverAuth', String(x509.keyUsage));
  const from = new Date(x509.validFrom).getTime();
  const to = new Date(x509.validTo).getTime();
  check(near(from, t0 - DAY), '1. notBefore = now - 1 day', x509.validFrom);
  check(near(to, t0 + 397 * DAY), '1. notAfter = now + 397 days', x509.validTo);
  check(res.notAfter instanceof Date && res.notAfter.getTime() === to, '1. returned notAfter matches the certificate');
  check(res.fingerprint256 === x509.fingerprint256, '1. returned fingerprint256 matches the certificate');

  // ---- 2. Real TLS handshakes against an HTTPS server ----
  const server = https.createServer({ key: res.key, cert: res.cert }, (req, rsp) => {
    rsp.writeHead(200, { 'Content-Type': 'text/plain' });
    rsp.end('pong');
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(PORT, '127.0.0.1', resolve));
  try {
    const byName = await handshake({ ca: res.cert, servername: 'localhost' });
    check(byName.authorized === true, "2. TLS to 127.0.0.1 with ca=cert, servername='localhost' is authorized", byName.error);

    let identity = null;
    const byIp = await handshake({
      ca: res.cert,
      checkServerIdentity: (host, peer) => { identity = { host, err: tls.checkServerIdentity(host, peer) }; return identity.err; },
    });
    check(byIp.authorized === true, '2. TLS to 127.0.0.1 with ca=cert and no servername is authorized', byIp.error);
    check(identity?.host === '127.0.0.1' && identity.err === undefined, '2. checkServerIdentity validated the IP 127.0.0.1', JSON.stringify(identity));
    check(byIp.peer && tls.checkServerIdentity(LAN_IP, byIp.peer) === undefined, `2. checkServerIdentity accepts the LAN IP ${LAN_IP}`);
    check(byIp.peer && tls.checkServerIdentity('192.168.1.51', byIp.peer)?.code === 'ERR_TLS_CERT_ALTNAME_INVALID', '2. checkServerIdentity rejects an IP not in the SAN');
    check(byIp.protocol === 'TLSv1.3', '2. negotiates TLS 1.3', byIp.protocol);

    const tls12 = await handshake({ ca: res.cert, servername: 'localhost', maxVersion: 'TLSv1.2' });
    check(tls12.authorized === true && /^ECDHE-ECDSA-/.test(tls12.cipher), '2. TLS 1.2 fallback uses an ECDHE-ECDSA suite', `${tls12.cipher} ${tls12.error}`);

    const wrongName = await handshake({ ca: res.cert, servername: 'not-in-cert.example' });
    check(wrongName.authorized === false && wrongName.error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID', '2. a name outside the SAN is refused', wrongName.error?.code);
    const noCa = await handshake({ servername: 'localhost' });
    check(noCa.authorized === false && /SELF_SIGNED|DEPTH_ZERO/.test(String(noCa.error?.code ?? noCa.error)), '2. without ca the self-signed cert is untrusted', noCa.error?.code);

    const get = await httpsGet(res.cert);
    check(get.status === 200 && get.body === 'pong', '2. HTTPS GET with ca=cert returns 200', `${get.status} ${get.body}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // ---- 3. Reuse and regeneration ----
  const dir3 = path.join(tmp, 'three');
  const opts = { ips: [LAN_IP], dns: ['localhost'] };
  const a = ensureCert(dir3, opts);
  const b = ensureCert(dir3, opts);
  check(a.created === true && b.created === false && a.fingerprint256 === b.fingerprint256 && a.key === b.key, '3. second call with the same args reuses the files (created=false)');
  const c = ensureCert(dir3, { ips: [LAN_IP, '10.0.0.7'], dns: ['localhost'] });
  check(c.created === true && c.fingerprint256 !== a.fingerprint256 && new crypto.X509Certificate(c.cert).checkIP('10.0.0.7') === '10.0.0.7', '3. a new IP regenerates the certificate');
  const d = ensureCert(dir3, { ips: ['10.0.0.7'] });
  check(d.created === false && d.fingerprint256 === c.fingerprint256, '3. a subset of the SAN names reuses the certificate');
  const e = ensureCert(dir3, { ips: ['10.0.0.7'], dns: ['localhost', 'pc.lan'] });
  check(e.created === true && new crypto.X509Certificate(e.cert).checkHost('pc.lan') === 'pc.lan', '3. a new DNS name regenerates the certificate');

  fs.writeFileSync(path.join(dir3, 'cam-key.pem'), crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  check(ensureCert(dir3, opts).created === true, '3. a private key that does not match the certificate forces regeneration');
  fs.writeFileSync(path.join(dir3, 'cam-cert.pem'), 'not a certificate');
  check(ensureCert(dir3, opts).created === true, '3. an unparsable certificate forces regeneration');

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 360 * DAY; // 37 days left: still reused
    check(ensureCert(dir3, opts).created === false, '3. reused while more than 30 days remain');
    Date.now = () => realNow() + 368 * DAY; // 29 days left: renewed
    const renewed = ensureCert(dir3, opts);
    check(renewed.created === true && near(renewed.notAfter.getTime(), realNow() + (368 + 397) * DAY), '3. renewed when 30 days or fewer remain');
  } finally {
    Date.now = realNow;
  }

  const viaDns = ensureCert(path.join(tmp, 'dnsip'), { dns: ['192.168.1.9', 'localhost'] });
  check(new crypto.X509Certificate(viaDns.cert).checkIP('192.168.1.9') === '192.168.1.9', '3. an IP passed in dns becomes an iPAddress SAN entry');
  let threw = false;
  try { ensureCert(path.join(tmp, 'bad'), { ips: ['300.1.1.1'] }); } catch (err) { threw = err instanceof TypeError; }
  check(threw, '3. an invalid IP throws a TypeError');

  // ---- 4. Optional: openssl parses the certificate too ----
  const openssl = findOpenssl();
  if (!openssl) {
    skip('4. openssl x509 -text', 'openssl not found');
  } else {
    let text = '';
    try {
      text = execFileSync(openssl, ['x509', '-in', path.join(dir1, 'cam-cert.pem'), '-noout', '-text'], { encoding: 'utf8', windowsHide: true });
    } catch (err) {
      text = '';
      check(false, '4. openssl x509 parses cam-cert.pem', err.message);
    }
    if (text) {
      check(/Version: 3 \(0x2\)/.test(text), '4. openssl: Version 3');
      check(/Signature Algorithm: ecdsa-with-SHA256/.test(text), '4. openssl: ecdsa-with-SHA256');
      check(/X509v3 Subject Alternative Name:\s*\n\s*DNS:localhost, DNS:liberacast\.local, IP Address:127\.0\.0\.1, IP Address:192\.168\.1\.50, IP Address:FE80/.test(text), '4. openssl: SAN shows DNS and IP entries');
      check(/X509v3 Basic Constraints: critical\s*\n\s*CA:FALSE/.test(text), '4. openssl: Basic Constraints critical CA:FALSE');
      check(/X509v3 Key Usage: critical\s*\n\s*Digital Signature\s*\n/.test(text), '4. openssl: Key Usage critical Digital Signature');
      check(/X509v3 Extended Key Usage:\s*\n\s*TLS Web Server Authentication/.test(text), '4. openssl: Extended Key Usage serverAuth');
      check(/X509v3 Subject Key Identifier:/.test(text), '4. openssl: Subject Key Identifier present');
    }
  }
}

try {
  await main();
} catch (err) {
  check(false, 'unexpected error', err.stack);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll certificate checks passed');
process.exit(failures ? 1 : 0);
