const mockAppend = jest.fn();
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: { appendMcpIngressAudit: (...args: unknown[]) => mockAppend(...args) },
}));

import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import {
  __setWriteProvenanceRandomBytesForTests,
  newProvenanceInstanceId,
  pathProvenanceHash,
  recordWriteProvenance,
  writeProvenancePayload,
  WRITE_PROVENANCE_MAX_BYTES,
  type WriteProvenanceInput,
} from '@/lib/mcp-write-provenance';

const P = '0123456789abcdef0123456789abcdef';
const WP = `wp_${'d'.repeat(32)}`;
const SHA = 'a'.repeat(64);
const PATH_SHA = 'e'.repeat(64);

const fileInput = (): WriteProvenanceInput => ({
  principal: P, callId: 'call-1', op: 'put_file', instanceId: WP, state: 'unverifiable',
  targetKind: 'file', pathSha256: PATH_SHA, sha256: SHA, bytes: 42,
});

beforeEach(() => {
  mockAppend.mockReset();
  __setWriteProvenanceRandomBytesForTests((n) => new Uint8Array(nodeRandomBytes(n)));
});

describe('writeProvenancePayload', () => {
  it('builds the closed line body for each target', () => {
    expect(writeProvenancePayload(fileInput())).toEqual({
      kind: 'mcp_write_provenance', event: 'mcp_write_provenance', principal: P, callId: 'call-1',
      op: 'put_file', instanceId: WP, state: 'unverifiable', targetKind: 'file', pathSha256: PATH_SHA,
      sha256: SHA, bytes: 42,
    });
    expect(writeProvenancePayload({
      principal: P, op: 'put_agent_definition', instanceId: WP, state: 'unverifiable',
      targetKind: 'agent', agentId: 'daily', sha256: SHA, bytes: 0,
    })).toMatchObject({ targetKind: 'agent', agentId: 'daily', bytes: 0 });
    expect(writeProvenancePayload({
      principal: P, op: 'artifact_save', instanceId: WP, state: 'unverifiable',
      targetKind: 'artifact', artifactId: 'a_1-B', sha256: SHA, bytes: WRITE_PROVENANCE_MAX_BYTES,
    })).toMatchObject({ artifactId: 'a_1-B' });
    const withoutOptional = writeProvenancePayload({
      principal: P, callId: undefined, op: 'artifact_save', instanceId: WP, state: 'unverifiable',
      targetKind: 'artifact', artifactId: undefined, sha256: SHA, bytes: 1,
    });
    expect(withoutOptional).not.toBeNull();
    expect(withoutOptional).not.toHaveProperty('callId');
    expect(withoutOptional).not.toHaveProperty('artifactId');
  });

  const bad: Array<[string, Record<string, unknown>]> = [
    ['unknown key', { path: '/sdcard/a.txt' }],
    ['unknown key undefined', { path: undefined }],
    ['caller timestamp', { ts: '1999' }],
    ['kind override', { kind: 'mcp_stream_feed' }],
    ['state clean', { state: 'clean' }],
    ['state missing', { state: undefined }],
    ['op outside set', { op: 'put_secret' }],
    ['op/target mismatch', { op: 'put_agent_definition' }],
    ['prototype op', { op: 'constructor' }],
    ['targetKind outside set', { targetKind: 'dir' }],
    ['file without pathSha256', { pathSha256: undefined }],
    ['raw path as pathSha256', { pathSha256: '/sdcard/a.txt' }],
    ['agentId on a file', { agentId: 'daily' }],
    ['agentId undefined on a file', { agentId: undefined }],
    ['sha256 uppercase', { sha256: 'A'.repeat(64) }],
    ['sha256 short', { sha256: 'a'.repeat(63) }],
    ['bytes negative', { bytes: -1 }],
    ['bytes too big', { bytes: WRITE_PROVENANCE_MAX_BYTES + 1 }],
    ['bytes fractional', { bytes: 4.5 }],
    ['bytes string', { bytes: '42' }],
    ['principal bad', { principal: 'X' }],
    ['principal missing', { principal: undefined }],
    ['callId free text', { callId: 'free text' }],
    ['callId null', { callId: null }],
    ['instanceId other prefix', { instanceId: `ls_${'d'.repeat(32)}` }],
    ['instanceId uppercase', { instanceId: `wp_${'D'.repeat(32)}` }],
  ];
  it.each(bad)('refuses %s', (_name, patch) => {
    expect(writeProvenancePayload({ ...fileInput(), ...patch })).toBeNull();
  });

  it('refuses agent target without a valid agentId and artifact target with a bad id', () => {
    const agent = { principal: P, op: 'put_agent_definition', instanceId: WP, state: 'unverifiable', targetKind: 'agent', sha256: SHA, bytes: 1 };
    expect(writeProvenancePayload(agent)).toBeNull();
    expect(writeProvenancePayload({ ...agent, agentId: '../x' })).toBeNull();
    expect(writeProvenancePayload({ ...agent, agentId: 'daily', pathSha256: PATH_SHA })).toBeNull();
    const artifact = { principal: P, op: 'artifact_save', instanceId: WP, state: 'unverifiable', targetKind: 'artifact', sha256: SHA, bytes: 1 };
    expect(writeProvenancePayload({ ...artifact, artifactId: 'a b' })).toBeNull();
    expect(writeProvenancePayload({ ...artifact, artifactId: null })).toBeNull();
    expect(writeProvenancePayload({ ...artifact, artifactId: 'x'.repeat(129) })).toBeNull();
  });

  it('refuses non-objects', () => {
    expect(writeProvenancePayload(null)).toBeNull();
    expect(writeProvenancePayload('x')).toBeNull();
    expect(writeProvenancePayload([fileInput()])).toBeNull();
  });
});

describe('recordWriteProvenance', () => {
  it('sends the rebuilt JSON with no agent and returns native true', async () => {
    mockAppend.mockResolvedValue(true);
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(true);
    expect(mockAppend).toHaveBeenCalledTimes(1);
    const [agentId, json] = mockAppend.mock.calls[0];
    expect(agentId).toBeNull();
    expect(JSON.parse(json)).toEqual(writeProvenancePayload(fileInput()));
  });

  it('folds native false, a non-boolean, and a throw into false', async () => {
    mockAppend.mockResolvedValueOnce(false);
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(false);
    mockAppend.mockResolvedValueOnce(undefined);
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(false);
    mockAppend.mockResolvedValueOnce('true');
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(false);
    mockAppend.mockRejectedValueOnce(new Error('native down'));
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(false);
    mockAppend.mockImplementationOnce(() => { throw new Error('sync throw'); });
    await expect(recordWriteProvenance(fileInput())).resolves.toBe(false);
  });

  it('never calls native for invalid input', async () => {
    mockAppend.mockResolvedValue(true);
    const bad = { ...fileInput(), state: 'clean' } as unknown as WriteProvenanceInput;
    await expect(recordWriteProvenance(bad)).resolves.toBe(false);
    const extra = { ...fileInput(), path: '/sdcard/a.txt' } as unknown as WriteProvenanceInput;
    await expect(recordWriteProvenance(extra)).resolves.toBe(false);
    expect(mockAppend).not.toHaveBeenCalled();
  });
});

describe('ids and hashes', () => {
  it('newProvenanceInstanceId is wp_ + 32 hex and fails closed on a bad RNG', () => {
    const a = newProvenanceInstanceId();
    expect(a).toMatch(/^wp_[0-9a-f]{32}$/);
    expect(newProvenanceInstanceId()).not.toBe(a);
    __setWriteProvenanceRandomBytesForTests(() => new Uint8Array(8));
    expect(() => newProvenanceInstanceId()).toThrow();
  });

  it('pathProvenanceHash hashes the canonical path and refuses non-canonical forms', () => {
    for (const path of ['/data/user/0/dev.shelly.terminal/files/home/a.txt', '/sdcard/メモ/a.md', '/']) {
      expect(pathProvenanceHash(path)).toBe(createHash('sha256').update(path, 'utf8').digest('hex'));
    }
    for (const p of ['a.txt', '', '/a//b', '/a/./b', '/a/../b', '/a/', '/a\nb', '/a\0b']) {
      expect(pathProvenanceHash(p)).toBeNull();
    }
  });
});
