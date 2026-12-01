#!/usr/bin/env node
'use strict';
// Single-file Shelly protocol over Tailcat's encrypted stdio stream. No shell or SSH service.
// State is app-private; connection credentials are returned only to the transfer UI.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const net = require('node:net');
const TUNNEL_PORT = '43819';
const MAX_BYTES = 1024 * 1024 * 1024;
const TTL_MS = 10 * 60 * 1000;
const IDLE_MS = 30 * 1000;
// After the last byte is handed to Tailcat, its buffers and a slow relay can
// still hold data; wait this long for the receipt instead of the idle limit.
const RECEIPT_MS = 3 * 60 * 1000;
// A worker killed outright (low-memory killer, force-stop) runs no cleanup.
const STALE_MS = 60 * 1000;
const MAGIC = 'SHELLY-FILE-1';
const ACTIVE = new Set(['starting', 'waiting', 'transferring', 'stopping']);
const ID_RE = /^[a-f0-9]{32}$/;
const ADDR_RE = /^tc[A-Za-z0-9_-]{20,4096}$/;

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error('unsafe-directory');
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
}
function rootDir() {
  return privateDir(path.join(process.env.HOME, '.shelly', 'tailcat'));
}
function runDir(id) {
  if (!ID_RE.test(id)) throw new Error('invalid-session');
  const dir = path.join(rootDir(), id);
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('unsafe-directory');
  return dir;
}
function save(dir, value) {
  const target = path.join(dir, 'status.json');
  fs.writeFileSync(target + '.tmp', JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(target + '.tmp', target);
}
function read(dir) { return JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')); }
function binary() {
  const base = process.env.SHELLY_LIB_DIR;
  if (base) {
    const bin = path.join(base, 'packs', 'tailcat', 'tailcat');
    if (!fs.existsSync(bin)) throw new Error('not-installed');
    return bin;
  }
  // Desktop companion: provide the absolute path to an installed official Tailcat binary.
  const bin = process.env.SHELLY_TAILCAT_BINARY;
  if (!bin || !path.isAbsolute(bin) || !fs.statSync(bin).isFile()) throw new Error('not-installed');
  return bin;
}
function launch(bin, args, opts) {
  const android = fs.existsSync('/system/bin/linker64');
  return spawn(android ? '/system/bin/linker64' : bin, android ? [bin, ...args] : args, opts);
}
// Android forbids exec from app data, so the official Go binary runs through
// linker64, which inserts its own path as os.Args[1]. Tailcat drops it only
// when TERMUX_VERSION is set and argv[0] names the binary
// (cmd/tailcat/argvfix_termux.go, v0.8.0). Verified on device 2026-12-01.
function launchTailcat(bin, args, opts) {
  if (!fs.existsSync('/system/bin/linker64')) return spawn(bin, args, opts);
  return spawn('/system/bin/linker64', [bin, ...args], {
    ...opts, argv0: bin, env: { ...(opts.env || process.env), TERMUX_VERSION: 'shelly' },
  });
}
function validateName(name) {
  if (typeof name !== 'string' || name.length < 1 || Buffer.byteLength(name) > 240 ||
      name === '.' || name === '..' || /[\x00-\x1f\x7f/\\:]/.test(name)) throw new Error('invalid-file');
  return name;
}
function validateHeader(line) {
  let h;
  try { h = JSON.parse(line); } catch { throw new Error('invalid-file'); }
  if (h.protocol !== MAGIC || !Number.isSafeInteger(h.size) || h.size < 0 || h.size > MAX_BYTES ||
      !/^[a-f0-9]{64}$/.test(h.sha256)) throw new Error('invalid-file');
  validateName(h.name);
  return h;
}
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function receive(input, dir, progress) {
  let header = Buffer.alloc(0), info, fd, received = 0;
  const temp = path.join(dir, '.incoming');
  const hash = crypto.createHash('sha256');
  try {
    // Stop at the declared size instead of waiting for the sender's EOF: Tailcat
    // can tear the stream down on stdin EOF before the last bytes arrive, so the
    // sender keeps its side open until our receipt. Leave the socket open for it.
    const chunks = typeof input.iterator === 'function' ? input.iterator({ destroyOnReturn: false }) : input;
    for await (const part of chunks) {
      let chunk = Buffer.from(part);
      if (!info) {
        const nl = chunk.indexOf(10);
        const segment = nl < 0 ? chunk : chunk.subarray(0, nl);
        if (header.length + segment.length > 4096) throw new Error('invalid-file');
        header = Buffer.concat([header, segment]);
        if (nl < 0) continue;
        info = validateHeader(header.toString('utf8'));
        fd = fs.openSync(temp, 'wx', 0o600);
        chunk = chunk.subarray(nl + 1);
      }
      if (received + chunk.length > info.size) throw new Error('invalid-file');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) offset += fs.writeSync(fd, chunk, offset, chunk.length - offset);
      received += chunk.length;
      progress(received, info.size);
      if (received === info.size) break;
    }
    if (!info || received !== info.size || hash.digest('hex') !== info.sha256) throw new Error('incomplete-file');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    const dest = path.join(dir, info.name);
    // Android's SELinux policy denies hard links in app data (EACCES on device,
    // 2026-12-01), so no link()-based exclusive publish. The receive directory
    // is new, 0700 and written only by this worker; refusing any existing entry
    // (including the temp name itself) before rename keeps existing files intact.
    let exists = true;
    try { fs.lstatSync(dest); } catch (error) { if (error.code === 'ENOENT') exists = false; else throw error; }
    if (exists) throw new Error('invalid-file');
    fs.renameSync(temp, dest);
    return dest;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch { /* no partial file survives */ }
  }
}
// Clean up after workers that died without their finally block: drop the
// credential from status.json, delete partial files, mark the session expired.
function sweepStale() {
  let root;
  try { root = rootDir(); } catch { return; }
  for (const id of fs.readdirSync(root)) {
    if (!ID_RE.test(id)) continue;
    try {
      const dir = path.join(root, id);
      const status = read(dir);
      if (!ACTIVE.has(status.phase) || Date.now() < status.expiresAt + STALE_MS) continue;
      try { fs.unlinkSync(path.join(dir, 'request.json')); } catch { /* consumed */ }
      if (status.directory && path.dirname(status.directory) === path.join(process.env.HOME, 'tailcat-inbox')) {
        try { fs.unlinkSync(path.join(status.directory, '.incoming')); } catch { /* none */ }
      }
      save(dir, { ...status, phase: 'expired', address: undefined });
    } catch { /* unreadable session: leave it */ }
  }
}
async function start(request) {
  sweepStale();
  binary();
  if (!request || !['send', 'receive'].includes(request.mode)) throw new Error('invalid-request');
  if (request.mode === 'send') {
    if (!ADDR_RE.test(request.address || '') || typeof request.source !== 'string' || !path.isAbsolute(request.source)) throw new Error('invalid-request');
    const stat = fs.lstatSync(request.source);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('invalid-file');
    if (request.name !== undefined) validateName(request.name);
    else validateName(path.basename(request.source));
  }
  const id = crypto.randomBytes(16).toString('hex');
  const dir = privateDir(runDir(id));
  const state = { id, mode: request.mode, phase: 'starting', bytes: 0, total: 0, expiresAt: Date.now() + TTL_MS };
  fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify(request), { mode: 0o600 });
  save(dir, state);
  const worker = launch(process.env.SHELLY_LIB_DIR ? path.join(process.env.SHELLY_LIB_DIR, 'node') : process.execPath, [__filename, '--worker', id], {
    detached: true, stdio: 'ignore', env: process.env,
  });
  await new Promise((resolve, reject) => { worker.once('spawn', resolve); worker.once('error', reject); });
  worker.unref();
  return state;
}
async function worker(id) {
  const dir = runDir(id);
  const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
  fs.unlinkSync(path.join(dir, 'request.json'));
  if (fs.existsSync(path.join(dir, 'stop'))) {
    save(dir, { ...read(dir), phase: 'stopped', address: undefined });
    return;
  }
  let state = read(dir), child, listener, socket, stopped = false, expired = false, done = false, timer, forceTimer;
  let lastWrite = 0;
  // Killing Tailcat on one side sends the peer nothing, so a stalled stream
  // would otherwise hang (and keep a partial file) until the 10-minute lease.
  // Armed while a connection is live; any received/sent byte re-arms it.
  let lastActivity = 0;
  function update(patch) { state = { ...state, ...patch }; save(dir, state); }
  function progress(bytes, total) {
    lastActivity = Date.now();
    if (stopped || done) return; // Never move 'stopping'/'complete' back to 'transferring'.
    if (Date.now() - lastWrite < 250 && bytes !== total) return;
    lastWrite = Date.now(); update({ phase: 'transferring', bytes, total });
  }
  function halt() {
    listener?.close(); socket?.destroy();
    if (!child) return;
    child.kill('SIGTERM');
    forceTimer = setTimeout(() => child.kill('SIGKILL'), 1500);
    forceTimer.unref();
  }
  // Closing the UI sets stop; the lease also expires if Android kills the app's UI process.
  timer = setInterval(() => {
    // Once complete, a late stop or the lease must not relabel the result.
    if (done) return;
    if (!stopped && (fs.existsSync(path.join(dir, 'stop')) || Date.now() >= state.expiresAt)) {
      stopped = true; expired = Date.now() >= state.expiresAt;
      update({ phase: 'stopping', address: undefined }); halt();
    } else if (!stopped && lastActivity && Date.now() - lastActivity > IDLE_MS) {
      lastActivity = 0; halt(); // Surfaces as transfer-failed through the catch below.
    }
  }, 250);
  process.once('SIGTERM', () => { stopped = true; halt(); });
  try {
    let args = ['--key=new', request.address, TUNNEL_PORT];
    let incoming;
    if (request.mode === 'receive') {
      const inbox = privateDir(path.join(process.env.HOME, 'tailcat-inbox'));
      state.directory = privateDir(path.join(inbox, id));
      save(dir, state);
      listener = net.createServer({ allowHalfOpen: true });
      incoming = new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.once('connection', (connection) => {
          socket = connection;
          listener.close(); // One connection per capability, even if it sends invalid data.
          lastActivity = Date.now();
          if (!stopped) update({ phase: 'transferring', address: undefined });
          resolve(connection);
        });
      });
      incoming.catch(() => {});
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      args = ['--key=new', 'serve', TUNNEL_PORT + ':127.0.0.1:' + listener.address().port];
    }
    let sendFd, sendStat, sendHeader;
    if (request.mode === 'send') {
      // Open the selected file once. Replacement/symlink swaps cannot change this descriptor.
      // Hash before connecting so a large file cannot idle out the receiver.
      sendFd = fs.openSync(request.source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      sendStat = fs.fstatSync(sendFd);
      if (!sendStat.isFile() || sendStat.size > MAX_BYTES) { fs.closeSync(sendFd); throw new Error('invalid-file'); }
      const digest = crypto.createHash('sha256');
      for await (const part of fs.createReadStream('', { fd: sendFd, autoClose: false, start: 0 })) digest.update(part);
      sendHeader = { protocol: MAGIC, name: validateName(request.name !== undefined ? request.name : path.basename(request.source)), size: sendStat.size, sha256: digest.digest('hex') };
      if (stopped) { fs.closeSync(sendFd); throw new Error('stopped'); }
    }
    child = launchTailcat(binary(), args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LD_PRELOAD: '', TAILCAT_ADDR_FILE: '', TAILCAT_STATUS_LOOP: '' } });
    const closed = new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('launch-failed')));
      child.once('close', (code) => resolve(code));
    });
    closed.catch(() => {});
    // Do not persist raw CLI output: it can contain the connection credential.
    // Publish the address once: later stderr lines must not move a live
    // transfer back to 'waiting' or re-expose a consumed credential.
    let stderr = '', announced = false;
    child.stderr.on('data', (chunk) => {
      if (announced || request.mode !== 'receive') return;
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
      const match = stderr.match(/Server listening with new address: (tc[A-Za-z0-9_-]+)/);
      if (!match) return;
      announced = true; stderr = '';
      if (!stopped && !socket) update({ address: match[1], phase: 'waiting' });
    });
    // Absorb EPIPE when cancellation/network failure closes stdin mid-write.
    child.stdin.on('error', () => {});
    if (request.mode === 'send') {
      const fd = sendFd, stat = sendStat;
      lastActivity = Date.now();
      child.stdin.write(JSON.stringify(sendHeader) + '\n');
      let sent = 0;
      const source = fs.createReadStream('', { fd, autoClose: true, start: 0 });
      source.on('data', (part) => { sent += part.length; progress(sent, stat.size); });
      const reply = [];
      let replySize = 0;
      const receipt = new Promise((resolve) => {
        child.stdout.on('data', (part) => {
          lastActivity = Date.now();
          replySize += part.length;
          if (replySize > 128) { halt(); resolve(false); return; }
          reply.push(part);
          if (Buffer.concat(reply).toString() === 'SHELLY-OK\n') resolve(true);
        });
      });
      // Keep stdin open after the payload: closing it lets Tailcat drop the
      // connection before the receiver has read everything (seen on device).
      await pipeline(source, child.stdin, { end: false });
      lastActivity = 0;
      let receiptTimer;
      const ok = await Promise.race([receipt, closed.then(() => false),
        new Promise((resolve) => { receiptTimer = setTimeout(() => resolve(false), RECEIPT_MS); })]);
      clearTimeout(receiptTimer);
      if (!ok) throw new Error('transfer-failed');
      if (!stopped) { done = true; update({ phase: 'complete', address: undefined }); }
      child.stdin.end();
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000))]);
    } else {
      child.stdout.resume();
      const connection = await Promise.race([
        incoming,
        closed.then(() => { throw new Error('launch-failed'); }),
      ]);
      const file = await receive(connection, state.directory, progress);
      lastActivity = 0;
      connection.end('SHELLY-OK\n');
      // The file is verified and saved; the receipt is sent. Report success
      // before waiting for the peer to close, which it may never do cleanly.
      if (!stopped) { done = true; update({ phase: 'complete', file, address: undefined }); }
      await Promise.race([once(connection, 'close').catch(() => {}), new Promise((resolve) => setTimeout(resolve, 10000))]);
      // Tailcat owns the userspace TCP stack; give its final packets time to drain.
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  } catch (error) {
    halt();
    if (!stopped) update({ phase: 'error', address: undefined, error: ['invalid-file', 'incomplete-file', 'not-installed', 'launch-failed'].includes(error.message) ? error.message : 'transfer-failed' });
  } finally {
    clearInterval(timer);
    listener?.close(); socket?.destroy();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close').catch(() => {});
    }
    clearTimeout(forceTimer);
    if (stopped && !done) update({ phase: expired ? 'expired' : 'stopped', address: undefined });
    // Remove capability strings and request paths as soon as the session terminates.
    try { fs.unlinkSync(path.join(dir, 'request.json')); } catch { /* already consumed */ }
  }
}
async function main(args) {
  const [command, value] = args;
  if (command === '--worker') return worker(value);
  let result;
  if (command === 'available') result = { available: !!binary() };
  else if (command === 'start') result = await start(JSON.parse(value));
  else if (command === 'status' || command === 'stop') {
    const dir = runDir(value);
    result = read(dir);
    if (command === 'stop' && ACTIVE.has(result.phase)) {
      fs.writeFileSync(path.join(dir, 'stop'), '', { mode: 0o600 });
      result = { ...result, phase: 'stopping', address: undefined };
    }
    // A killed worker never leaves a usable credential in the UI past its lease.
    if (ACTIVE.has(result.phase) && Date.now() > result.expiresAt + 2000) result = { ...result, phase: 'expired', address: undefined };
  } else throw new Error('invalid-request');
  process.stdout.write(JSON.stringify(result) + '\n');
}
module.exports = { validateName, validateHeader, receive, hashFile, MAX_BYTES, ADDR_RE, main };
if (require.main === module) main(process.argv.slice(2)).catch(() => {
  // Never echo caller input, paths, or Tailcat credentials on errors.
  process.stdout.write(JSON.stringify({ error: 'tailcat-unavailable' }) + '\n'); process.exitCode = 1;
});
