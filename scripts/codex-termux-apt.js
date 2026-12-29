#!/usr/bin/env node
// CI only. Takes Codex from Termux's official `codex` package and proves where
// it came from through apt's own chain, so no URL is trusted:
//
//   pinned key -> signed InRelease -> hash of Packages.gz -> hash of the .deb
//
// The keyring is checked in (scripts/termux-autobuilds.gpg) and the signer must
// also match TERMUX_SIGNING_FINGERPRINTS, so a mirror cannot swap either.
//
// There are two pins, and they answer to different people:
//   .ci-versions/codex-termux-channel.json  what the runtime channel offers. The
//     Bump job moves it, for people using the TUI, after verifying the candidate.
//   .ci-versions/codex-termux-deb.json + codex.txt  what the APK bundles, which is
//     what agent workers run. Only a reviewed change moves these (`promote`).
//
// Codex now links OpenSSL 4 while the APK ships OpenSSL 3 (node, git, curl and ssh
// use it). So a channel pin also names Termux's `openssl` package from the same
// signed index, and the payload carries its two libraries next to codex_tui. The
// APK does not bundle OpenSSL 4 yet, so `promote` and `check-pin` refuse such a pin.
//
// apt's index lists only the newest version, so a pin keeps the hash the chain
// proved. A later build trusts that committed hash, and can read the .deb from
// Shelly's own release if the pool has dropped it.
//
//   check-pin  --pin P --codex-txt T
//   bump       --pin CHANNEL --candidate F [--github-output F]
//   fetch      --pin P --out-dir D [--archive-base URL] [--keep-deb F]
//   manifest   --pin P --asset NAME --url URL --sha256 HEX --out F
//   published  --manifest F --pin P        prints "current" or "behind"
//   promote    --channel CHANNEL --pin P --codex-txt T
//
// Exit 0 = done, 1 = failure. Everything is fail closed: a key, hash, shape or
// library surprise stops the job instead of shipping.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const MIRRORS = [
  'https://packages-cf.termux.dev/apt/termux-main',
  'https://packages.termux.dev/apt/termux-main',
];
const SUITE = 'stable';
const PACKAGES_PATH = 'main/binary-aarch64/Packages.gz';
const PACKAGE_NAME = 'codex';
const OPENSSL_PACKAGE = 'openssl';
const DEB_PREFIX = 'data/data/com.termux/files/usr';
// `termux-autobuilds.gpg` from packages/termux-keyring in termux/termux-packages.
// It is the key that signs termux-main. A rotation turns the job red on purpose:
// someone has to look at the new key and add it here and to the keyring file.
const TERMUX_SIGNING_FINGERPRINTS = ['CC72CF8BA7DBFA0182877D045A897D96E57CF20C'];
const KEYRING = path.join(__dirname, 'termux-autobuilds.gpg');
// There is no Valid-Until in Termux's InRelease, so a replayed old index would
// otherwise look fine forever.
const MAX_INDEX_AGE_DAYS = 14;
const MAX_INDEX_FUTURE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 60 * 1000;

const DT_RUNPATH = 29;
const DT_VERDEF = 0x6ffffffc;
const DT_VERDEFNUM = 0x6ffffffd;
const DT_VERNEED = 0x6ffffffe;
const DT_VERNEEDNUM = 0x6fffffff;
const VER_FLG_BASE = 1;

// What the Android linker can resolve on a Shelly device: the bionic system
// libraries, plus what LibExtractor.kt puts in $SHELLY_LIB_DIR. A package that
// starts needing anything else would only fail on the device, so stop here.
const ALLOWED_NEEDED = new Set([
  'libc.so',
  'libdl.so',
  'libm.so',
  'liblog.so',
  'libc++_shared.so',
  'libssl.so.3',
  'libcrypto.so.3',
]);
const ANDROID_LINKER = '/system/bin/linker64';
// Libraries whose symbol versions we can check, because Shelly ships them. A
// binary built against a newer OPENSSL_3.x loads fine by name and dies at start,
// and the APK-bundled route has no device probe in front of it.
const JNI_LIBS = path.join(__dirname, '..', 'modules/terminal-emulator/android/src/main/jniLibs/arm64-v8a');
const BUNDLED_VERSIONED_LIBS = { 'libssl.so.3': 'libssl3.so', 'libcrypto.so.3': 'libcrypto3.so' };

// The two binaries, under the names the Shelly launchers and installers expect.
// `codex_tui` is not a Termux name: every launcher, the APK's libcodex_tui.so
// mapping and the `current/codex_tui` health check use it, and devices already
// hold that layout.
const PAYLOAD_BINARIES = [
  { from: `${DEB_PREFIX}/bin/codex`, to: 'codex_tui' },
  { from: `${DEB_PREFIX}/bin/codex-code-mode-host`, to: 'codex-code-mode-host' },
];
const PAYLOAD_NOTICES = [
  { from: `${DEB_PREFIX}/share/doc/codex/LICENSE`, to: 'LICENSE' },
  { from: `${DEB_PREFIX}/share/doc/codex/NOTICE`, to: 'NOTICE' },
];
// Taken from the pinned `openssl` package, and only when a binary asks for them.
const PAYLOAD_LIBRARIES = ['libssl.so.4', 'libcrypto.so.4'];
const TERMUX_RUNPATH = `/${DEB_PREFIX}/lib`;

class TrustError extends Error {}
// The signature itself failed. Nothing built on that index can be believed, so
// unlike staleness this stops every command.
class SignatureError extends TrustError {}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Termux versions look like 0.167.0 or, with a packaging revision, 0.167.0-1.
function parseDebVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/.exec(String(text));
  if (!m) return null;
  return {
    text: String(text),
    upstream: `${m[1]}.${m[2]}.${m[3]}`,
    parts: [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)],
  };
}

function compareDebVersions(a, b) {
  for (let i = 0; i < a.parts.length; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] - b.parts[i];
  }
  return 0;
}

// openssl carries an epoch (1:4.1.1), which outranks everything after it.
function parsePackageVersion(name, text) {
  if (name !== OPENSSL_PACKAGE) return parseDebVersion(text);
  const m = /^(?:(\d+):)?(.+)$/.exec(String(text));
  const version = m && parseDebVersion(m[2]);
  return version && { ...version, text: String(text), parts: [Number(m[1] || 0), ...version.parts] };
}

// gpgv writes the cleartext even when it cannot check the signature, so its
// output means nothing until both the exit code and VALIDSIG agree. The text
// handed on is gpgv's own, never the input: anything around the signed block of
// a clearsigned file is unsigned and could say whatever it likes.
function verifyInRelease(signedText, { keyring = KEYRING, fingerprints = TERMUX_SIGNING_FINGERPRINTS, gpgv = 'gpgv' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-apt-'));
  try {
    fs.writeFileSync(path.join(dir, 'InRelease'), signedText);
    fs.copyFileSync(keyring, path.join(dir, 'keyring.gpg'));
    const result = childProcess.spawnSync(
      gpgv,
      ['--keyring', './keyring.gpg', '--status-fd', '1', '--output', 'clear', 'InRelease'],
      { cwd: dir, encoding: 'utf8' },
    );
    if (result.error) throw new SignatureError(`cannot run gpgv: ${result.error.message}`);
    if (result.status !== 0) {
      throw new SignatureError(`InRelease signature did not verify (gpgv exit ${result.status})`);
    }
    const signers = [];
    for (const line of String(result.stdout).split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[0] === '[GNUPG:]' && fields[1] === 'VALIDSIG') {
        // Field 2 is the signing key, the last is its primary key.
        signers.push(fields[2], fields[fields.length - 1]);
      }
    }
    if (!signers.some((fingerprint) => fingerprints.includes(fingerprint))) {
      throw new SignatureError(`InRelease is not signed by a pinned key (saw ${signers.join(', ') || 'none'})`);
    }
    return fs.readFileSync(path.join(dir, 'clear'), 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function parseInRelease(text) {
  const fields = {};
  const sha256Files = new Map();
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^\s/.test(line)) {
      if (section === 'SHA256') {
        const [hash, size, name] = line.trim().split(/\s+/);
        if (hash && size && name) sha256Files.set(name, { sha256: hash, size: Number(size) });
      }
      continue;
    }
    const m = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (m) {
      section = m[1];
      fields[m[1]] = m[2];
    }
  }
  return { fields, sha256Files };
}

function checkReleaseFields(fields, now, maxAgeDays = MAX_INDEX_AGE_DAYS) {
  if (fields.Suite !== SUITE || fields.Codename !== SUITE) {
    throw new TrustError(`unexpected suite ${fields.Suite}/${fields.Codename}`);
  }
  if (!String(fields.Origin || '').startsWith('termux-main')) {
    throw new TrustError(`unexpected origin "${fields.Origin}"`);
  }
  const date = Date.parse(fields.Date);
  if (!Number.isFinite(date)) throw new TrustError(`cannot read InRelease date "${fields.Date}"`);
  if (date > now + MAX_INDEX_FUTURE_MS) throw new TrustError(`InRelease is dated in the future (${fields.Date})`);
  if (now - date > maxAgeDays * 24 * 60 * 60 * 1000) {
    throw new TrustError(`InRelease is older than ${maxAgeDays} days (${fields.Date})`);
  }
}

function parsePackages(text) {
  const stanzas = [];
  for (const block of text.split(/\n\n+/)) {
    const stanza = {};
    for (const line of block.split('\n')) {
      const m = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
      if (m) stanza[m[1]] = m[2];
    }
    if (stanza.Package) stanzas.push(stanza);
  }
  return stanzas;
}

function newestPackage(stanzas, name = PACKAGE_NAME) {
  let best = null;
  for (const stanza of stanzas) {
    if (stanza.Package !== name) continue;
    const version = parsePackageVersion(name, stanza.Version);
    if (!version) throw new TrustError(`unrecognized ${name} version "${stanza.Version}"`);
    if (stanza.Architecture !== 'aarch64') continue;
    if (!best || compareDebVersions(version, best.version) > 0) best = { stanza, version };
  }
  if (!best) throw new TrustError(`no aarch64 ${name} package in the index`);
  const { stanza, version } = best;
  const size = Number(stanza.Size);
  if (!/^[a-f0-9]{64}$/.test(String(stanza.SHA256)) || !Number.isSafeInteger(size) || size <= 0) {
    throw new TrustError(`${name} ${version.text} has no usable SHA256/Size`);
  }
  if (!/^pool\/main\/[a-z0-9]+\/[a-z0-9+.-]+\/[A-Za-z0-9+.:~_-]+\.deb$/.test(String(stanza.Filename))) {
    throw new TrustError(`${name} ${version.text} has an unexpected Filename "${stanza.Filename}"`);
  }
  return {
    package: name,
    version: version.text,
    upstreamVersion: version.upstream,
    filename: stanza.Filename,
    size,
    sha256: stanza.SHA256,
  };
}

// The codex entry, with the openssl package it was built against when it depends
// on one. Both come from the same signed index.
function newestCodex(stanzas) {
  const entry = newestPackage(stanzas);
  const { Depends } = stanzas.find((stanza) => stanza.Package === PACKAGE_NAME && stanza.Filename === entry.filename);
  const names = String(Depends || '').split(',').map((item) => item.trim().split(/[\s(]/)[0]);
  return names.includes(OPENSSL_PACKAGE)
    ? { ...entry, openssl: newestPackage(stanzas, OPENSSL_PACKAGE) }
    : entry;
}

// True when the pin moves, false when it stands. A new openssl alone moves it too,
// for new installs. Phones that already have this Codex are not offered it until
// the next Codex: the Builds screen compares Codex versions only (DEFERRED.md).
function decideBump(pin, entry) {
  const codexMoved = decideMove(pin, entry);
  if (!entry.openssl) return codexMoved;
  return (pin.openssl ? decideMove(pin.openssl, entry.openssl) : true) || codexMoved;
}

// Same version with another hash and a lower version are both attacks or
// accidents; neither is a bump.
function decideMove(pin, entry) {
  const pinned = parsePackageVersion(pin.package, pin.version);
  const latest = parsePackageVersion(entry.package, entry.version);
  if (!pinned || !latest) throw new TrustError(`bad versions: pin ${pin.version}, index ${entry.version}`);
  const order = compareDebVersions(latest, pinned);
  if (order < 0) throw new TrustError(`index version ${entry.version} is older than the pin ${pin.version}`);
  if (order === 0) {
    if (entry.sha256 !== pin.sha256) {
      throw new TrustError(`${entry.version} changed hash: pin ${pin.sha256}, index ${entry.sha256}`);
    }
    return false;
  }
  return true;
}

function validatePin(pin) {
  validatePinnedPackage(pin, PACKAGE_NAME, 'pool/main/c/codex/');
  if (pin.openssl !== undefined) validatePinnedPackage(pin.openssl, OPENSSL_PACKAGE, 'pool/main/o/openssl/');
  return pin;
}

function validatePinnedPackage(pin, name, pool) {
  const version = parsePackageVersion(name, pin && pin.version);
  if (!version) throw new Error(`pin has a bad version "${pin && pin.version}"`);
  if (pin.package !== name) throw new Error(`pin is for "${pin.package}"`);
  if (pin.upstreamVersion !== version.upstream) {
    throw new Error(`pin upstreamVersion ${pin.upstreamVersion} does not match ${pin.version}`);
  }
  if (!/^[a-f0-9]{64}$/.test(String(pin.sha256))) throw new Error('pin has a bad sha256');
  if (!Number.isSafeInteger(pin.size) || pin.size <= 0) throw new Error('pin has a bad size');
  if (!String(pin.filename).startsWith(pool) || !pin.filename.endsWith('.deb') || pin.filename.includes('..')) {
    throw new Error(`pin has an unexpected filename "${pin.filename}"`);
  }
}

// The APK build copies only the two binaries, and LibExtractor has no OpenSSL 4, so
// a bundled Codex that needs it would die at start with no device probe before it.
function refuseOpensslInBundledPin(pin) {
  if (pin.openssl) {
    throw new Error(`${pin.version} comes with ${OPENSSL_PACKAGE} ${pin.openssl.version}, which the APK does not bundle yet`);
  }
}

// Replaces the fork's "@openai/codex must match the tag" check: codex.txt is what
// the npm dispatcher, the freeze check and `codex_tui --version` agree on, and
// it is the upstream part of the Debian version, revision dropped.
function checkPinMatchesCodexTxt(pin, codexTxt) {
  refuseOpensslInBundledPin(validatePin(pin));
  const codex = String(codexTxt).trim();
  if (codex !== pin.upstreamVersion) {
    throw new Error(`.ci-versions/codex.txt says ${codex} but the Termux pin is ${pin.version} (upstream ${pin.upstreamVersion})`);
  }
}

function needsPublish(manifest, pin) {
  if (!manifest) return true;
  return !(manifest.source === 'termux-apt'
    && manifest.codexTermuxVersion === pin.version
    && manifest.debSha256 === pin.sha256
    && manifest.opensslDebSha256 === (pin.openssl && pin.openssl.sha256));
}

function runtimeManifest({ pin, assetName, tarballUrl, sha256: tarSha, gitSha, runId, runNumber, createdAt }) {
  return {
    schemaVersion: 2,
    channel: 'codex-runtime-latest',
    source: 'termux-apt',
    // Must equal what `codex_tui --version` prints: the installers refuse a
    // mismatch, and that is the upstream version, never a Debian revision.
    version: pin.upstreamVersion,
    codexVersion: pin.upstreamVersion,
    codexTermuxVersion: pin.version,
    debSha256: pin.sha256,
    ...(pin.openssl && { opensslTermuxVersion: pin.openssl.version, opensslDebSha256: pin.openssl.sha256 }),
    gitSha,
    runId,
    runNumber,
    createdAt,
    assetName,
    tarballUrl,
    sha256: tarSha,
  };
}

// ---- ELF ------------------------------------------------------------------

function readElfInfo(buffer) {
  if (buffer.length < 64 || buffer.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  if (buffer[4] !== 2 || buffer[5] !== 1) throw new Error('not a little-endian ELF64');
  const type = buffer.readUInt16LE(16);
  const machine = buffer.readUInt16LE(18);
  const phoff = Number(buffer.readBigUInt64LE(32));
  const phentsize = buffer.readUInt16LE(54);
  const phnum = buffer.readUInt16LE(56);
  const loads = [];
  let interp = null;
  let dynamic = null;
  for (let i = 0; i < phnum; i += 1) {
    const at = phoff + i * phentsize;
    const pType = buffer.readUInt32LE(at);
    const offset = Number(buffer.readBigUInt64LE(at + 8));
    const vaddr = Number(buffer.readBigUInt64LE(at + 16));
    const filesz = Number(buffer.readBigUInt64LE(at + 32));
    if (pType === 1) loads.push({ offset, vaddr, filesz });
    if (pType === 2) dynamic = { offset, filesz };
    if (pType === 3) interp = buffer.toString('latin1', offset, offset + filesz).replace(/\0+$/, '');
  }
  const toOffset = (vaddr) => {
    const load = loads.find((seg) => vaddr >= seg.vaddr && vaddr < seg.vaddr + seg.filesz);
    if (!load) throw new Error(`address 0x${vaddr.toString(16)} is not in a PT_LOAD segment`);
    return vaddr - load.vaddr + load.offset;
  };
  const neededOffsets = [];
  let runpathOffset = null;
  let strtab = null;
  let verneed = null;
  let verneedNum = 0;
  let verdef = null;
  let verdefNum = 0;
  if (dynamic) {
    for (let at = dynamic.offset; at < dynamic.offset + dynamic.filesz; at += 16) {
      const tag = Number(buffer.readBigInt64LE(at));
      const value = Number(buffer.readBigUInt64LE(at + 8));
      if (tag === 0) break;
      if (tag === 1) neededOffsets.push(value);
      if (tag === DT_RUNPATH) runpathOffset = value;
      if (tag === 5) strtab = toOffset(value);
      if (tag === DT_VERNEED) verneed = toOffset(value);
      if (tag === DT_VERNEEDNUM) verneedNum = value;
      if (tag === DT_VERDEF) verdef = toOffset(value);
      if (tag === DT_VERDEFNUM) verdefNum = value;
    }
  }
  const text = (offset) => {
    if (strtab === null) throw new Error('dynamic string reference without DT_STRTAB');
    const start = strtab + offset;
    return buffer.toString('latin1', start, buffer.indexOf(0, start));
  };
  const needed = neededOffsets.map(text);

  // .gnu.version_r: library -> version names this binary asks for.
  const requiredVersions = {};
  for (let i = 0, at = verneed; i < verneedNum; i += 1) {
    const library = text(buffer.readUInt32LE(at + 4));
    const names = requiredVersions[library] || (requiredVersions[library] = []);
    let aux = at + buffer.readUInt32LE(at + 8);
    for (let j = buffer.readUInt16LE(at + 2); j > 0; j -= 1) {
      names.push(text(buffer.readUInt32LE(aux + 8)));
      aux += buffer.readUInt32LE(aux + 12);
    }
    at += buffer.readUInt32LE(at + 12);
  }
  // .gnu.version_d: the version names this library defines. The BASE entry is
  // the library's own soname, not a version anything can require.
  const definedVersions = [];
  for (let i = 0, at = verdef; i < verdefNum; i += 1) {
    if ((buffer.readUInt16LE(at + 2) & VER_FLG_BASE) === 0) {
      definedVersions.push(text(buffer.readUInt32LE(at + buffer.readUInt32LE(at + 12))));
    }
    at += buffer.readUInt32LE(at + 16);
  }
  const runpath = runpathOffset === null ? null : { text: text(runpathOffset), offset: strtab + runpathOffset };
  return { type, machine, interp, needed, runpath, requiredVersions, definedVersions };
}

function bundledLibraryVersions(dir = JNI_LIBS) {
  const versions = {};
  for (const [soname, file] of Object.entries(BUNDLED_VERSIONED_LIBS)) {
    versions[soname] = readElfInfo(fs.readFileSync(path.join(dir, file))).definedVersions;
    if (versions[soname].length === 0) throw new Error(`${file} defines no symbol versions`);
  }
  return versions;
}

// `libraryVersions` maps each library whose symbol versions we can check to what it
// defines. `carried` are the ones the payload itself brings.
function linkProblems(info, libraryVersions, carried = []) {
  const problems = [];
  if (info.machine !== 183) problems.push(`machine ${info.machine} is not aarch64`);
  // ET_EXEC is exactly what bionic's linker refuses (`unexpected e_type: 2`).
  if (info.type !== 3) problems.push(`type ${info.type} is not PIE`);
  const unknown = info.needed.filter((name) => !ALLOWED_NEEDED.has(name) && !carried.includes(name));
  if (unknown.length > 0) problems.push(`needs libraries Shelly does not ship: ${unknown.join(', ')}`);
  for (const [library, defined] of Object.entries(libraryVersions)) {
    const missing = (info.requiredVersions[library] || []).filter((name) => !defined.includes(name));
    if (missing.length > 0) {
      problems.push(`needs ${missing.join(', ')} from ${library}, which Shelly's copy does not define (${defined.join(', ')})`);
    }
  }
  return problems;
}

function checkAndroidBinary(buffer, label, libraryVersions = bundledLibraryVersions(), carried = []) {
  const info = readElfInfo(buffer);
  const problems = linkProblems(info, libraryVersions, carried);
  if (info.interp !== ANDROID_LINKER) problems.push(`interpreter ${info.interp} is not ${ANDROID_LINKER}`);
  if (problems.length > 0) throw new Error(`${label}: ${problems.join('; ')}`);
  return info;
}

// The libraries the payload must carry, checked against each other: name -> body.
function selectLibraries(binaries, available) {
  const wanted = PAYLOAD_LIBRARIES.filter((name) => binaries.some((body) => readElfInfo(body).needed.includes(name)));
  if (wanted.length === 0) return {};
  // Each binary must name both itself: RUNPATH does not reach the libraries of a
  // library, so libssl alone could not find libcrypto next to it.
  if (wanted.length !== PAYLOAD_LIBRARIES.length || binaries.some((body) => {
    const count = PAYLOAD_LIBRARIES.filter((name) => readElfInfo(body).needed.includes(name)).length;
    return count > 0 && count < PAYLOAD_LIBRARIES.length;
  })) {
    throw new Error(`a binary needs only some of ${PAYLOAD_LIBRARIES.join(', ')}`);
  }
  const absent = PAYLOAD_LIBRARIES.filter((name) => !available[name]);
  if (absent.length > 0) throw new Error(`needs ${wanted.join(', ')}, but the pin has no package with ${absent.join(', ')}`);
  const infos = Object.fromEntries(PAYLOAD_LIBRARIES.map((name) => [name, readElfInfo(available[name])]));
  const versions = Object.fromEntries(PAYLOAD_LIBRARIES.map((name) => [name, infos[name].definedVersions]));
  for (const name of PAYLOAD_LIBRARIES) {
    const problems = linkProblems(infos[name], versions, PAYLOAD_LIBRARIES);
    if (versions[name].length === 0) problems.push('defines no symbol versions');
    if (problems.length > 0) throw new Error(`${name}: ${problems.join('; ')}`);
  }
  return Object.fromEntries(PAYLOAD_LIBRARIES.map((name) => [name, available[name]]));
}

// Makes a binary look for its libraries in its own directory. The launchers put
// that directory on LD_LIBRARY_PATH, but libexec_wrapper.so starts Codex's own
// file helper with only $SHELLY_LIB_DIR there, and that code is in every installed
// APK. Termux's RUNPATH points into another app's private directory, so nothing is
// lost. Only the start of the string is overwritten: its tail stays intact in case
// the linker shared it with a symbol name.
function pointRunpathAtOrigin(buffer, label) {
  const { runpath } = readElfInfo(buffer);
  if (!runpath || runpath.text !== TERMUX_RUNPATH) {
    throw new Error(`${label}: unexpected RUNPATH "${runpath && runpath.text}"`);
  }
  const patched = Buffer.from(buffer);
  patched.write('$ORIGIN\0', runpath.offset, 'latin1');
  return patched;
}

// ---- .deb -----------------------------------------------------------------

function arMembers(buffer) {
  if (buffer.toString('latin1', 0, 8) !== '!<arch>\n') throw new Error('not an ar archive');
  const members = new Map();
  let at = 8;
  while (at + 60 <= buffer.length) {
    const name = buffer.toString('latin1', at, at + 16).trim().replace(/\/$/, '');
    const size = Number(buffer.toString('latin1', at + 48, at + 58).trim());
    if (!Number.isSafeInteger(size) || size < 0 || at + 60 + size > buffer.length) {
      throw new Error(`bad ar member header for "${name}"`);
    }
    members.set(name, buffer.subarray(at + 60, at + 60 + size));
    at += 60 + size + (size % 2);
  }
  return members;
}

function regularFile(root, relative) {
  const file = path.join(root, ...relative.split('/'));
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) throw new Error(`${relative} is missing from the package, or not a regular file`);
  return file;
}

// Reads the named regular files out of a .deb: path -> body.
function readDebFiles(debBuffer, names) {
  const data = arMembers(debBuffer).get('data.tar.xz');
  if (!data) throw new Error('no data.tar.xz in the .deb');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-deb-'));
  try {
    fs.writeFileSync(path.join(work, 'data.tar.xz'), data);
    fs.mkdirSync(path.join(work, 'root'));
    // cwd + relative names: GNU tar reads "C:\..." as host:path.
    const result = childProcess.spawnSync('tar', ['-xJf', '../data.tar.xz', ...names.map((name) => `./${name}`)], {
      cwd: path.join(work, 'root'),
      encoding: 'utf8',
    });
    if (result.error || result.status !== 0) {
      throw new Error(`tar failed: ${result.error ? result.error.message : result.stderr}`);
    }
    return Object.fromEntries(names.map((name) => [name, fs.readFileSync(regularFile(path.join(work, 'root'), name))]));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function opensslNotice(version) {
  return [
    `libssl.so.4 and libcrypto.so.4 are OpenSSL ${version}, unmodified from Termux's openssl package.`,
    'Copyright The OpenSSL Project Authors. Licensed under the Apache License 2.0, whose text is in LICENSE.',
    '',
    "codex_tui and codex-code-mode-host are from Termux's codex package. Shelly changed one thing in",
    'them: the library search path (DT_RUNPATH) is $ORIGIN, so they load the two libraries above.',
    '',
  ].join('\n');
}

// Writes the runtime payload: the two binaries under Shelly's names, OpenSSL 4 when
// they need it, the license texts the redistribution needs, and files.sha256.json.
function extractPayload(debBuffer, outDir, { openssl = null } = {}) {
  const files = readDebFiles(debBuffer, [...PAYLOAD_BINARIES, ...PAYLOAD_NOTICES].map(({ from }) => from));
  const available = {};
  if (openssl) {
    const at = (name) => `${DEB_PREFIX}/lib/${name}`;
    const found = readDebFiles(openssl.deb, PAYLOAD_LIBRARIES.map(at));
    for (const name of PAYLOAD_LIBRARIES) available[name] = found[at(name)];
  }
  const libraries = selectLibraries(PAYLOAD_BINARIES.map(({ from }) => files[from]), available);
  const carried = Object.keys(libraries);
  const versions = bundledLibraryVersions();
  for (const name of carried) versions[name] = readElfInfo(libraries[name]).definedVersions;

  const payload = {};
  for (const { from, to } of PAYLOAD_BINARIES) {
    const info = checkAndroidBinary(files[from], from, versions, carried);
    console.log(`[codex-apt] ${to}: ${files[from].length} bytes, needs ${info.needed.join(', ') || 'nothing'}`);
    payload[to] = { body: carried.length > 0 ? pointRunpathAtOrigin(files[from], from) : files[from], mode: 0o755 };
  }
  for (const name of carried) payload[name] = { body: libraries[name], mode: 0o755 };
  for (const { from, to } of PAYLOAD_NOTICES) payload[to] = { body: files[from], mode: 0o644 };
  if (carried.length > 0) {
    payload['OPENSSL-NOTICE'] = { body: Buffer.from(opensslNotice(openssl.version)), mode: 0o644 };
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const hashes = {};
  for (const name of Object.keys(payload).sort((a, b) => a.localeCompare(b))) {
    fs.writeFileSync(path.join(outDir, name), payload[name].body, { mode: payload[name].mode });
    hashes[name] = sha256(payload[name].body);
  }
  fs.writeFileSync(path.join(outDir, 'files.sha256.json'), `${JSON.stringify(hashes, null, 2)}\n`);
}

// ---- network --------------------------------------------------------------

async function httpGet(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Shelly-CI' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

// Walks the chain on one mirror. TrustError means a mirror served something
// wrong and stops everything; a plain Error (network, 404) tries the next one.
async function resolveLatest({ mirrors = MIRRORS, now = Date.now(), get = httpGet, verify = verifyInRelease } = {}) {
  let lastError = null;
  for (const base of mirrors) {
    try {
      const inRelease = await get(`${base}/dists/${SUITE}/InRelease`);
      const { fields, sha256Files } = parseInRelease(verify(inRelease));
      checkReleaseFields(fields, now);
      const listed = sha256Files.get(PACKAGES_PATH);
      if (!listed) throw new TrustError(`${PACKAGES_PATH} is not in InRelease`);
      const packagesGz = await get(`${base}/dists/${SUITE}/${PACKAGES_PATH}`);
      if (packagesGz.length !== listed.size || sha256(packagesGz) !== listed.sha256) {
        throw new TrustError(`${PACKAGES_PATH} does not match InRelease`);
      }
      const entry = newestCodex(parsePackages(zlib.gunzipSync(packagesGz).toString('utf8')));
      console.log(`[codex-apt] ${base}: ${fields.Date}, ${entry.package} ${entry.version}${entry.openssl ? `, openssl ${entry.openssl.version}` : ''}`);
      return entry;
    } catch (error) {
      if (error instanceof TrustError) throw error;
      lastError = error;
      console.log(`[codex-apt] ${base}: ${error.message}`);
    }
  }
  throw lastError || new Error('no mirror configured');
}

async function fetchDeb(pin, { mirrors = MIRRORS, archiveBase = '', get = httpGet } = {}) {
  const sources = mirrors.map((base) => `${base}/${pin.filename}`);
  if (archiveBase) sources.push(`${archiveBase.replace(/\/$/, '')}/${path.posix.basename(pin.filename)}`);
  let lastError = null;
  for (const url of sources) {
    try {
      const body = await get(url);
      if (body.length === pin.size && sha256(body) === pin.sha256) {
        console.log(`[codex-apt] ${url}: size and SHA-256 match the pin`);
        return body;
      }
      // Not a TrustError: another source may hold the right file, and nothing
      // from this one is used.
      lastError = new Error(`${url}: does not match the pin`);
      console.log(`[codex-apt] ${lastError.message}`);
    } catch (error) {
      lastError = error;
      console.log(`[codex-apt] ${error.message}`);
    }
  }
  throw lastError || new Error('no .deb source configured');
}

// The pin came through the chain when it was written, and the .deb must match its
// hash whatever happens here, so this is a second opinion, not a gate. A build
// must not depend on Termux's index being fresh or still listing this version:
// only a failed signature stops it. The rest is worth seeing in the log.
async function confirmPinAgainstIndex(pin, options = {}) {
  let entry;
  try {
    entry = await resolveLatest(options);
    decideBump(pin, entry);
  } catch (error) {
    if (error instanceof SignatureError) throw error;
    console.log(`::warning title=Termux Codex::index not confirmed, relying on the committed hash: ${error.message}`);
    return 'unconfirmed';
  }
  if (entry.version === pin.version) {
    console.log(`[codex-apt] pin ${pin.version} confirmed by the signed index`);
    return 'confirmed';
  }
  console.log(`[codex-apt] index moved to ${entry.version}, relying on the committed hash of ${pin.version}`);
  return 'moved';
}

function npmHasCodex(version) {
  const result = childProcess.spawnSync('npm', ['view', `@openai/codex@${version}`, 'version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  return String(result.stdout || '').trim() === version;
}

// ---- commands -------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
  return args;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Moves nothing in the repository. The candidate goes to a file for the job to
// verify first; only then does it replace the channel pin.
async function runBump(args, { resolve = resolveLatest } = {}) {
  const pin = validatePin(readJson(args.pin));
  const entry = await resolve();
  const changed = decideBump(pin, entry);
  writeJson(args.candidate, changed ? { ...entry, verifiedAt: new Date().toISOString() } : pin);
  const lines = [`changed=${changed}`, `version=${entry.version}`];
  console.log(lines.join(' '));
  if (args['github-output']) fs.appendFileSync(args['github-output'], `${lines.join('\n')}\n`);
}

// The reviewed step that moves what agents run: run it, read the diff, open a PR.
// The APK also bundles the npm dispatcher of this version, so it must exist.
function runPromote(args, { hasNpm = npmHasCodex } = {}) {
  const channel = validatePin(readJson(args.channel));
  refuseOpensslInBundledPin(channel);
  if (!hasNpm(channel.upstreamVersion)) {
    throw new Error(`@openai/codex@${channel.upstreamVersion} is not on npm yet`);
  }
  writeJson(args.pin, channel);
  fs.writeFileSync(args['codex-txt'], `${channel.upstreamVersion}\n`);
  console.log(`bundled pin is now ${channel.version}`);
}

async function runFetch(args, options = {}) {
  const pin = validatePin(readJson(args.pin));
  await confirmPinAgainstIndex(pin, options);
  const deb = await fetchDeb(pin, { archiveBase: args['archive-base'], ...options });
  const openssl = pin.openssl
    ? { version: pin.openssl.version, deb: await fetchDeb(pin.openssl, options) }
    : null;
  extractPayload(deb, args['out-dir'], { openssl });
  if (args['keep-deb']) fs.writeFileSync(args['keep-deb'], deb);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case 'check-pin':
      checkPinMatchesCodexTxt(readJson(args.pin), fs.readFileSync(args['codex-txt'], 'utf8'));
      console.log('pin and codex.txt agree');
      return;
    case 'bump':
      await runBump(args);
      return;
    case 'fetch':
      await runFetch(args);
      return;
    case 'promote':
      runPromote(args);
      return;
    case 'manifest':
      writeJson(args.out, runtimeManifest({
        pin: validatePin(readJson(args.pin)),
        assetName: args.asset,
        tarballUrl: args.url,
        sha256: args.sha256,
        gitSha: process.env.GITHUB_SHA,
        runId: Number(process.env.GITHUB_RUN_ID),
        runNumber: Number(process.env.GITHUB_RUN_NUMBER),
        createdAt: new Date().toISOString(),
      }));
      return;
    case 'published': {
      const manifest = args.manifest && fs.existsSync(args.manifest) ? readJson(args.manifest) : null;
      console.log(needsPublish(manifest, validatePin(readJson(args.pin))) ? 'behind' : 'current');
      return;
    }
    default:
      throw new Error(`unknown command "${command}"`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.log(`::error title=Termux Codex::${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  ALLOWED_NEEDED,
  SignatureError,
  TERMUX_SIGNING_FINGERPRINTS,
  TrustError,
  arMembers,
  bundledLibraryVersions,
  checkAndroidBinary,
  checkPinMatchesCodexTxt,
  checkReleaseFields,
  compareDebVersions,
  confirmPinAgainstIndex,
  decideBump,
  extractPayload,
  fetchDeb,
  needsPublish,
  newestCodex,
  newestPackage,
  parseDebVersion,
  parseInRelease,
  parsePackages,
  pointRunpathAtOrigin,
  readElfInfo,
  resolveLatest,
  runBump,
  runFetch,
  runPromote,
  runtimeManifest,
  selectLibraries,
  sha256,
  validatePin,
  verifyInRelease,
};
