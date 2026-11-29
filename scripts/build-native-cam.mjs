#!/usr/bin/env node
// Builds the LiberaCast Cam native USB server (android/cam-server) into
// vendor/liberacast-cam/liberacast-cam.jar: a jar holding classes.dex that the PC pushes to the
// phone and runs with app_process (no APK). Needs a JDK (11+) and an Android SDK with
// build-tools (d8) and a platform (android.jar). No Gradle.
//
//   node scripts/build-native-cam.mjs [--out path.jar]
//
// JDK:  JAVA_HOME, else %LOCALAPPDATA%\Programs\jdk-* (newest), else javac on PATH.
// SDK:  ANDROID_HOME / ANDROID_SDK_ROOT, else %LOCALAPPDATA%\Android\Sdk (or ~/Android/Sdk,
//       ~/Library/Android/sdk); newest build-tools with lib/d8.jar and newest platform.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'android', 'cam-server', 'src', 'main', 'java');
const MIN_API = 31;
const EXE = process.platform === 'win32' ? '.exe' : '';

const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const OUT = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(ROOT, 'vendor', 'liberacast-cam', 'liberacast-cam.jar');

function die(msg) {
  console.error(`build-native-cam: ${msg}`);
  process.exit(1);
}

function versionKey(name) {
  return (name.match(/\d+/g) || []).map(Number);
}

function compareVersionsDesc(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (kb[i] ?? -1) - (ka[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

function subdirs(dir, filter = () => true) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && filter(d.name))
      .map((d) => d.name)
      .sort(compareVersionsDesc);
  } catch {
    return [];
  }
}

function isJdk(home) {
  return home && fs.existsSync(path.join(home, 'bin', `javac${EXE}`)) && fs.existsSync(path.join(home, 'bin', `java${EXE}`));
}

function findJdk() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);
  if (process.env.LOCALAPPDATA) {
    const programs = path.join(process.env.LOCALAPPDATA, 'Programs');
    for (const d of subdirs(programs, (n) => /^jdk/i.test(n))) candidates.push(path.join(programs, d));
  }
  for (const c of candidates) {
    if (isJdk(c)) return { javac: path.join(c, 'bin', `javac${EXE}`), java: path.join(c, 'bin', `java${EXE}`), home: c };
  }
  const probe = spawnSync(`javac${EXE}`, ['-version'], { encoding: 'utf8' });
  if (probe.status === 0) return { javac: `javac${EXE}`, java: `java${EXE}`, home: '(PATH)' };
  die('no JDK found (set JAVA_HOME or install a JDK under %LOCALAPPDATA%\\Programs\\jdk-*)');
}

function findSdk() {
  const candidates = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT];
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  candidates.push(path.join(os.homedir(), 'Android', 'Sdk'), path.join(os.homedir(), 'Library', 'Android', 'sdk'));
  for (const sdk of candidates.filter(Boolean)) {
    const btRoot = path.join(sdk, 'build-tools');
    const bt = subdirs(btRoot).find((v) => fs.existsSync(path.join(btRoot, v, 'lib', 'd8.jar')));
    const plRoot = path.join(sdk, 'platforms');
    const pl = subdirs(plRoot, (n) => n.startsWith('android-')).find((v) => fs.existsSync(path.join(plRoot, v, 'android.jar')));
    if (bt && pl) {
      return {
        sdk,
        buildTools: bt,
        platform: pl,
        d8Jar: path.join(btRoot, bt, 'lib', 'd8.jar'),
        androidJar: path.join(plRoot, pl, 'android.jar'),
      };
    }
  }
  die('no Android SDK with build-tools (lib/d8.jar) and a platform found (set ANDROID_HOME)');
}

function listJava(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJava(p));
    else if (e.name.endsWith('.java')) out.push(p);
  }
  return out;
}

function listClasses(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listClasses(p));
    else if (e.name.endsWith('.class')) out.push(p);
  }
  return out;
}

function run(cmd, args, label) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.error) die(`${label}: ${r.error.message}`);
  if (r.status !== 0) die(`${label} failed (exit ${r.status})`);
}

const jdk = findJdk();
const sdk = findSdk();
console.log(`JDK:         ${jdk.home}`);
console.log(`SDK:         ${sdk.sdk}`);
console.log(`build-tools: ${sdk.buildTools}, platform: ${sdk.platform}, min-api ${MIN_API}`);

const sources = listJava(SRC);
if (!sources.length) die(`no sources in ${SRC}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liberacast-cam-build-'));
try {
  const classesDir = path.join(tmp, 'classes');
  fs.mkdirSync(classesDir);
  // Java 8 language level against android.jar as boot classpath: only Android APIs are visible.
  run(jdk.javac, [
    '-source', '8', '-target', '8', '-Xlint:-options', '-encoding', 'UTF-8',
    '-bootclasspath', sdk.androidJar,
    '-d', classesDir,
    ...sources,
  ], 'javac');

  const classes = listClasses(classesDir);
  const dexJar = path.join(tmp, 'liberacast-cam.jar');
  run(jdk.java, [
    '-cp', sdk.d8Jar, 'com.android.tools.r8.D8',
    '--release', '--min-api', String(MIN_API),
    '--lib', sdk.androidJar,
    '--output', dexJar,
    ...classes,
  ], 'd8');

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.copyFileSync(dexJar, OUT);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const data = fs.readFileSync(OUT);
const sha = crypto.createHash('sha256').update(data).digest('hex');
console.log(`wrote ${path.relative(ROOT, OUT)}: ${data.length} bytes, sha256 ${sha}`);
