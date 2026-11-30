#!/usr/bin/env node
'use strict';
// Process-level smoke test. Pass an official Linux Tailcat executable for a real encrypted test.
// With no argument, use a local transport stand-in (not a WireGuard/Android verification).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const helper = path.resolve(__dirname, '../shelly-tailcat.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-smoke-'));
const fake = path.join(scratch, 'tailcat');
fs.writeFileSync(fake, `#!${process.execPath}
const net = require('node:net');
const args = process.argv.slice(2).filter(arg => arg !== '--key=new');
if (args[0] === 'serve') {
  const port = Number(args[1].split(':').pop());
  const server = net.createServer({allowHalfOpen:true}, socket => {
    const upstream = net.connect({port,host:'127.0.0.1',allowHalfOpen:true});
    socket.on('error',()=>upstream.destroy()); upstream.on('error',()=>socket.destroy());
    socket.pipe(upstream); upstream.pipe(socket);
  });
  server.listen(0,'127.0.0.1',()=>process.stderr.write('Server listening with new address: tc' + 'a'.repeat(24) + '_' + server.address().port + '\\n'));
} else {
  const port = Number(args[0].split('_').pop());
  const socket = net.connect({port,host:'127.0.0.1',allowHalfOpen:true});
  process.stdin.pipe(socket); socket.pipe(process.stdout);
  socket.on('error',()=>process.exit(1));
  socket.on('end',()=>{process.stdin.destroy();socket.destroy();});
}
`, { mode: 0o700 });
const bin = process.argv[2] ? path.resolve(process.argv[2]) : fake;
function env(home) {
  return { ...process.env, HOME: home, SHELLY_LIB_DIR: '', SHELLY_TAILCAT_BINARY: bin };
}
function call(home, command, value) {
  return JSON.parse(execFileSync(process.execPath, [helper, command, ...(value ? [typeof value === 'string' ? value : JSON.stringify(value)] : [])], { env: env(home), encoding: 'utf8', timeout: 15000 }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function wait(home, id, predicate) {
  for (let i = 0; i < 120; i++) {
    const status = call(home, 'status', id);
    if (predicate(status)) return status;
    if (['error','expired','stopped'].includes(status.phase)) throw new Error('Unexpected terminal state: ' + status.phase);
    await sleep(250);
  }
  throw new Error('Timed out');
}
const receiver = path.join(scratch, 'receiver');
const sender = path.join(scratch, 'sender');
fs.mkdirSync(receiver); fs.mkdirSync(sender);
const sessions = [];
(async () => {
  try {
    const receive = call(receiver, 'start', { mode: 'receive' }); sessions.push([receiver, receive.id]);
    const ready = await wait(receiver, receive.id, s => !!s.address);
    const source = path.join(sender, "日本語 ' dollar$ file.bin");
    const data = crypto.randomBytes(1024 * 1024);
    fs.writeFileSync(source, data);
    const send = call(sender, 'start', { mode: 'send', source, address: ready.address }); sessions.push([sender, send.id]);
    const sent = await wait(sender, send.id, s => s.phase === 'complete');
    const received = await wait(receiver, receive.id, s => s.phase === 'complete');
    assert.deepEqual(fs.readFileSync(received.file), data);
    assert.equal(sent.address, undefined); assert.equal(received.address, undefined);
    assert.equal(fs.statSync(received.file).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(receiver, '.shelly','tailcat',receive.id,'request.json')), false);
    console.log('PASS: 1 MiB binary transfer, receiver digest receipt, private file, and credential cleanup');
    const cancel = call(receiver, 'start', { mode: 'receive' }); sessions.push([receiver, cancel.id]);
    await wait(receiver, cancel.id, s => !!s.address);
    call(receiver, 'stop', cancel.id);
    const stopped = await wait(receiver, cancel.id, s => s.phase === 'stopped');
    assert.equal(stopped.address, undefined);
    assert.deepEqual(fs.readdirSync(stopped.directory), []);
    console.log('PASS: cancellation while waiting, no received files, capability removed');
    console.log(process.argv[2] ? 'Transport: official Tailcat (Linux)' : 'Transport: local TCP stand-in; not an encryption or Android test');
  } catch (error) {
    for (const [home, id] of sessions) {
      try { const status = call(home, 'status', id); console.error('State:', status.mode, status.phase, status.error || ''); } catch {}
    }
    throw error;
  } finally {
    for (const [home, id] of sessions) { try { call(home, 'stop', id); } catch {} }
    // Workers have up to 1.5 s to terminate children and a 5 s drain after success.
    await sleep(6000);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})().catch(() => { console.error('FAIL: Tailcat process smoke test'); process.exitCode = 1; });
