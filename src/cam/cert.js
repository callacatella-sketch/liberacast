// Self-signed TLS certificate for the LAN HTTPS listener used by the phone camera page.
// Browsers only expose getUserMedia in secure contexts, so the phone opens
// https://<PC-LAN-IP>:8443/... and the user accepts the certificate warning once.
// Dependency-free: the X.509 v3 certificate is assembled with a minimal DER encoder below
// and signed with ECDSA P-256 / SHA-256 through node:crypto.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const DAY = 86400e3;
const VALID_DAYS = 397; // under the 398-day maximum browsers apply to public certificates
const RENEW_DAYS = 30; // regenerate when this many days (or fewer) remain
const KEY_FILE = 'cam-key.pem';
const CERT_FILE = 'cam-cert.pem';

// ---------- Minimal DER encoder (only what an X.509 certificate needs) ----------
function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  const len = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) len.unshift(n % 256);
  const header = body.length < 0x80 ? [tag, body.length] : [tag, 0x80 | len.length, ...len];
  return Buffer.concat([Buffer.from(header), body]);
}
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const explicit = (n, ...parts) => tlv(0xa0 | n, ...parts); // [n] EXPLICIT (context, constructed)
const octets = (buf) => tlv(0x04, buf);
const bitString = (buf, unusedBits = 0) => tlv(0x03, Buffer.from([unusedBits]), buf);
const utf8 = (str) => tlv(0x0c, Buffer.from(str, 'utf8'));
const TRUE = tlv(0x01, Buffer.from([0xff])); // DER: TRUE is 0xFF; FALSE defaults are omitted

// INTEGER from an unsigned big-endian Buffer: minimal length, 0x00 prefix keeps it positive.
function integer(buf) {
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  const b = buf.subarray(i);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}

// OBJECT IDENTIFIER: first two arcs packed in one byte, then base-128 with continuation bits.
function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a + b];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

// UTCTime (YYMMDDHHMMSSZ) for 1950-2049 as RFC 5280 requires, GeneralizedTime after that.
function time(ms) {
  const digits = new Date(ms).toISOString().slice(0, 19).replace(/\D/g, ''); // YYYYMMDDHHMMSS
  const year = Number(digits.slice(0, 4));
  return year < 2050 ? tlv(0x17, Buffer.from(`${digits.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${digits}Z`));
}

const OID = {
  ecdsaWithSHA256: '1.2.840.10045.4.3.2',
  organizationName: '2.5.4.10',
  commonName: '2.5.4.3',
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

// Extension ::= SEQUENCE { extnID, critical BOOLEAN DEFAULT FALSE, extnValue OCTET STRING }
const extension = (id, critical, value) => seq(oid(id), ...(critical ? [TRUE] : []), octets(value));

// ---------- Names for the subjectAltName ----------
// IPv4 -> 4 bytes, IPv6 -> 16 bytes (handles "::" compression and an embedded IPv4 tail).
function ipBytes(ip) {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  let s = ip;
  const v4 = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [, a, b, c, d] = v4.map(Number);
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

// Validate, normalise and de-duplicate; 127.0.0.1 and localhost are always present.
// An IP literal passed in `dns` is moved to the IP list (browsers ignore IPs in dNSName).
function normaliseNames(ips, dns) {
  const ipMap = new Map(); // canonical bytes (hex) -> textual form
  const dnsSet = new Set();
  const addIp = (raw) => {
    const ip = String(raw).trim().replace(/^\[|\]$/g, '').replace(/%.*$/, ''); // drop [] and %zone
    if (!net.isIP(ip)) throw new TypeError(`ensureCert: invalid IP address "${raw}"`);
    const bytes = ipBytes(ip);
    if (!ipMap.has(bytes.toString('hex'))) ipMap.set(bytes.toString('hex'), { text: ip, bytes });
  };
  ['127.0.0.1', ...ips].forEach(addIp);
  for (const raw of ['localhost', ...dns]) {
    const name = String(raw).trim().toLowerCase().replace(/\.$/, '');
    if (net.isIP(name.replace(/^\[|\]$/g, '').replace(/%.*$/, ''))) { addIp(name); continue; }
    if (!/^(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)) throw new TypeError(`ensureCert: invalid DNS name "${raw}"`);
    dnsSet.add(name);
  }
  return { ips: [...ipMap.values()], dns: [...dnsSet] };
}

// ---------- Certificate generation ----------
function generate({ ips, dns }, commonName) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const now = Date.now();

  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive and always exactly 16 bytes
  const sigAlg = seq(oid(OID.ecdsaWithSHA256)); // parameters MUST be absent for ECDSA
  const name = seq(
    set(seq(oid(OID.organizationName), utf8('LiberaCast'))),
    set(seq(oid(OID.commonName), utf8(commonName))),
  );
  // subjectKeyIdentifier (RFC 5280 method 1): SHA-1 of the uncompressed EC point 04||X||Y.
  const jwk = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  const ski = crypto.createHash('sha1').update(point).digest();

  const san = seq(
    ...dns.map((d) => tlv(0x82, Buffer.from(d, 'ascii'))), // [2] dNSName (IA5String)
    ...ips.map((ip) => tlv(0x87, ip.bytes)), // [7] iPAddress (OCTET STRING)
  );
  const extensions = seq(
    extension(OID.basicConstraints, true, seq()), // empty SEQUENCE = CA:FALSE, no pathLen
    extension(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)), // digitalSignature only
    extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
    extension(OID.subjectAltName, false, san),
    extension(OID.subjectKeyIdentifier, false, octets(ski)),
  );
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))), // version v3
    integer(serial),
    sigAlg,
    name, // issuer (self-signed: identical to subject)
    seq(time(now - DAY), time(now + VALID_DAYS * DAY)), // validity
    name, // subject
    spki,
    explicit(3, extensions),
  );
  const signature = crypto.sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  const der = seq(tbs, sigAlg, bitString(signature));
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert };
}

// ---------- Reuse check ----------
function describe(x509) {
  const notBefore = x509.validFromDate ?? new Date(x509.validFrom);
  const notAfter = x509.validToDate ?? new Date(x509.validTo);
  return { fingerprint256: x509.fingerprint256, notBefore, notAfter };
}

// Returns the stored pair if it is still good for the requested names, otherwise null.
function loadUsable(keyFile, certFile, names) {
  try {
    const key = fs.readFileSync(keyFile, 'utf8');
    const cert = fs.readFileSync(certFile, 'utf8');
    const x509 = new crypto.X509Certificate(cert);
    if (!x509.checkPrivateKey(crypto.createPrivateKey(key))) return null;
    if (!names.ips.every((ip) => x509.checkIP(ip.text))) return null;
    if (!names.dns.every((d) => x509.checkHost(d, { subject: 'never', wildcards: false }))) return null;
    const { fingerprint256, notBefore, notAfter } = describe(x509);
    const now = Date.now();
    if (notBefore.getTime() > now || notAfter.getTime() - now <= RENEW_DAYS * DAY) return null;
    return { key, cert, fingerprint256, notAfter };
  } catch {
    return null; // missing, unreadable or unparsable files: generate a new pair
  }
}

/**
 * Make sure `dir` holds a usable self-signed certificate for the LAN HTTPS listener.
 * @param {string} dir directory for cam-key.pem / cam-cert.pem (created if missing)
 * @param {{ips?: string[], dns?: string[], commonName?: string}} [opts]
 * @returns {{key: string, cert: string, fingerprint256: string, notAfter: Date, created: boolean}}
 */
export function ensureCert(dir, { ips = [], dns = ['localhost'], commonName = 'LiberaCast' } = {}) {
  const names = normaliseNames(ips, dns);
  const keyFile = path.join(dir, KEY_FILE);
  const certFile = path.join(dir, CERT_FILE);
  const existing = loadUsable(keyFile, certFile, names);
  if (existing) return { ...existing, created: false };

  const { key, cert } = generate(names, commonName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch { /* mode only applies on creation; best effort */ }
  fs.writeFileSync(certFile, cert);
  const { fingerprint256, notAfter } = describe(new crypto.X509Certificate(cert));
  return { key, cert, fingerprint256, notAfter, created: true };
}
