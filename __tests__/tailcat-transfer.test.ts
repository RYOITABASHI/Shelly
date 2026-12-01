import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { PassThrough, Readable } from 'stream';
import { TailcatTransferClient, validTailcatAddress } from '@/lib/tailcat-transfer';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { receive, validateHeader } = require('../scripts/shelly-tailcat.js');

function header(name: string, bytes: Buffer) {
  return JSON.stringify({ protocol: 'SHELLY-FILE-1', name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }) + '\n';
}
describe('Tailcat receive protocol', () => {
  it('receives fragmented metadata and binary content, checks the digest, and saves it privately', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    const data = crypto.randomBytes(256 * 1024);
    const wire = Buffer.concat([Buffer.from(header('日本語 file.bin', data)), data]);
    const chunks = [];
    for (let i = 0; i < wire.length; i += 137) chunks.push(wire.subarray(i, i + 137));
    const result = await receive(Readable.from(chunks), dir, () => {});
    expect(fs.readFileSync(result)).toEqual(data);
    // Windows has no POSIX permission bits; Linux CI and Android check this.
    if (process.platform !== 'win32') expect(fs.statSync(result).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['日本語 file.bin']);
  });
  it('completes at the declared size without waiting for EOF and leaves the stream open for the receipt', async () => {
    // Tailcat can drop the stream when the sender closes stdin, so the sender
    // keeps it open until our receipt; receive() must not wait for EOF.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    const data = crypto.randomBytes(4096);
    const input = new PassThrough();
    input.write(Buffer.concat([Buffer.from(header('open.bin', data)), data]));
    const result = await receive(input, dir, () => {});
    expect(fs.readFileSync(result)).toEqual(data);
    expect(input.destroyed).toBe(false);
    input.end();
  });
  it('refuses a name equal to its own temporary file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    const data = Buffer.from('x');
    await expect(receive(Readable.from([Buffer.concat([Buffer.from(header('.incoming', data)), data])]), dir, () => {})).rejects.toThrow('invalid-file');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it.each(['../escape', '/absolute', '..', 'a\\b', 'x:y', 'bad\nname'])('rejects unsafe filename %j before creating a file', async (name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    await expect(receive(Readable.from([Buffer.from(header(name, Buffer.alloc(0)))]), dir, () => {})).rejects.toThrow('invalid-file');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it.each(['truncated', 'extra', 'corrupt', 'oversized-header'])('cleans up %s input', async (kind) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    let wire = Buffer.from(header('file', Buffer.from('abc')) + 'abc');
    if (kind === 'truncated') wire = wire.subarray(0, wire.length - 1);
    if (kind === 'extra') wire = Buffer.concat([wire, Buffer.from('x')]);
    if (kind === 'corrupt') wire[wire.length - 1] = 0;
    if (kind === 'oversized-header') wire = Buffer.alloc(4097, 65);
    await expect(receive(Readable.from([wire]), dir, () => {})).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('does not overwrite an existing destination', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    fs.writeFileSync(path.join(dir, 'file'), 'keep');
    const data = Buffer.from('new');
    await expect(receive(Readable.from([Buffer.concat([Buffer.from(header('file', data)), data])]), dir, () => {})).rejects.toThrow();
    expect(fs.readFileSync(path.join(dir, 'file'), 'utf8')).toBe('keep');
    expect(fs.readdirSync(dir)).toEqual(['file']);
  });
  it('cleans up when a stream disconnects mid-file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    async function* interrupted() { yield Buffer.from(header('file', Buffer.from('abc')) + 'a'); throw new Error('disconnected'); }
    await expect(receive(Readable.from(interrupted()), dir, () => {})).rejects.toThrow('disconnected');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('accepts empty files and rejects oversized sizes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-tailcat-'));
    await receive(Readable.from([Buffer.from(header('empty', Buffer.alloc(0)))]), dir, () => {});
    expect(fs.statSync(path.join(dir, 'empty')).size).toBe(0);
    expect(() => validateHeader(JSON.stringify({ protocol: 'SHELLY-FILE-1', name: 'file', size: 2 ** 40, sha256: 'a'.repeat(64) }))).toThrow();
  });
});

describe('Tailcat UI lifecycle', () => {
  const addr = 'tc' + 'a'.repeat(40);
  const status = { id: 'a'.repeat(32), mode: 'receive', phase: 'starting', bytes: 0, total: 0, expiresAt: Date.now() + 600000 };
  it('quotes filenames and credentials without allowing shell interpolation', async () => {
    const exec = jest.fn(async (_command: string) => ({ stdout: JSON.stringify(status), stderr: '', exitCode: 0 }));
    await new TailcatTransferClient(exec).start('send', "/tmp/a'$(touch bad).txt", addr, "写真 'x'.jpg");
    expect(exec.mock.calls[0][0]).toContain("写真 '\\''x'\\''.jpg");
    expect(exec.mock.calls[0][0]).toContain("'\\''");
    expect(exec.mock.calls[0][0]).toContain('SHELLY_LIB_DIR="$LD_LIBRARY_PATH" /system/bin/linker64 "$LD_LIBRARY_PATH/node" "$HOME/.shelly-tailcat.js"');
  });
  it('stops a session even when the sheet closes before startup returns', async () => {
    let release!: (value: any) => void;
    const exec = jest.fn((cmd: string) => cmd.includes("'start'") ? new Promise<any>((r) => { release = r; }) : Promise.resolve({ stdout: JSON.stringify({ ...status, phase: 'stopping' }), stderr: '', exitCode: 0 }));
    const client = new TailcatTransferClient(exec);
    const pending = client.start('receive');
    await client.stop();
    release({ stdout: JSON.stringify(status), stderr: '', exitCode: 0 });
    expect((await pending).phase).toBe('stopping');
    expect(exec.mock.calls[1][0]).toContain("'stop'");
  });
  it('rejects concurrent starts and malformed connection strings', async () => {
    const exec = jest.fn(async (_command: string) => ({ stdout: JSON.stringify(status), stderr: '', exitCode: 0 }));
    const client = new TailcatTransferClient(exec);
    await client.start('receive');
    await expect(client.start('receive')).rejects.toThrow('transfer-busy');
    expect(validTailcatAddress(addr)).toBe(true);
    expect(validTailcatAddress(addr + '; command')).toBe(false);
    expect(validTailcatAddress('tc-short')).toBe(false);
  });
  it('does not leak raw CLI errors or credentials', async () => {
    const exec = jest.fn(async (_command: string) => ({ stdout: addr, stderr: addr, exitCode: 1 }));
    await expect(new TailcatTransferClient(exec).start('receive')).rejects.toThrow('tailcat-unavailable');
  });
});
