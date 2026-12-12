/**
 * MCP write provenance (RS-1, record-only).
 *
 * One `mcp_write_provenance` line per MCP-originated write, appended by native
 * IngressAuditWriter (buildWriteProvenanceLineFromJson) to
 * `~/.shelly/agents/audits/mcp-ingress-audit.jsonl`. Native rebuilds the line
 * from the same closed shape checked here and stamps its own clock.
 *
 * Nothing reads these lines yet. `recordWriteProvenance` resolves to the
 * native append's result so a later caller can refuse to write when the record
 * was not written; every failure (bad input, missing native method, native
 * false, a throw) is `false`. Bad input never reaches native.
 *
 * The state is the literal 'unverifiable': this module has no way to record
 * any other state.
 */
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { sha256Hex } from '@/lib/sha256';

export const WRITE_PROVENANCE_KIND = 'mcp_write_provenance';
export const WRITE_PROVENANCE_MAX_BYTES = 16_777_216;

const PRINCIPAL_RE = /^[0-9a-f]{32}$/;
const CALL_ID_RE = /^[0-9A-Za-z-]{1,64}$/;
const INSTANCE_ID_RE = /^wp_[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface ProvenanceBase {
  principal: string;
  callId?: string;
  instanceId: string;
  state: 'unverifiable';
  sha256: string;
  bytes: number;
}

export type WriteProvenanceInput =
  | (ProvenanceBase & { op: 'put_file'; targetKind: 'file'; pathSha256: string })
  | (ProvenanceBase & { op: 'put_agent_definition'; targetKind: 'agent'; agentId: string })
  | (ProvenanceBase & { op: 'artifact_save'; targetKind: 'artifact'; artifactId?: string });

const OP_TARGET: Record<string, string> = {
  put_file: 'file',
  put_agent_definition: 'agent',
  artifact_save: 'artifact',
};

const BASE_KEYS = ['principal', 'callId', 'op', 'instanceId', 'state', 'targetKind', 'sha256', 'bytes'];
const TARGET_KEYS: Record<string, string[]> = {
  file: ['pathSha256'],
  agent: ['agentId'],
  artifact: ['artifactId'],
};

function isStr(v: unknown, re: RegExp): v is string {
  return typeof v === 'string' && re.test(v);
}

/**
 * The closed line body for native, or null. Same rules as Kotlin
 * buildWriteProvenanceLine: own keys only, no null values, undefined only on
 * optional fields (omitted from the payload), op bound to its targetKind, the
 * target's id for its kind only.
 */
export function writeProvenancePayload(input: unknown): Record<string, string | number> | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const targetKind = o.targetKind;
  if (typeof o.op !== 'string' || typeof targetKind !== 'string' || OP_TARGET[o.op] !== targetKind) return null;
  if (!Object.prototype.hasOwnProperty.call(OP_TARGET, o.op)) return null;
  const allowed = new Set([...BASE_KEYS, ...TARGET_KEYS[targetKind]]);
  for (const k of Object.keys(o)) {
    if (!allowed.has(k) || o[k] === null) return null;
  }
  if (!isStr(o.principal, PRINCIPAL_RE)) return null;
  if (o.callId !== undefined && !isStr(o.callId, CALL_ID_RE)) return null;
  if (!isStr(o.instanceId, INSTANCE_ID_RE)) return null;
  if (o.state !== 'unverifiable') return null;
  if (!isStr(o.sha256, SHA256_RE)) return null;
  const bytes = o.bytes;
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0 || bytes > WRITE_PROVENANCE_MAX_BYTES) return null;
  if (targetKind === 'file' && !isStr(o.pathSha256, SHA256_RE)) return null;
  if (targetKind === 'agent' && !isStr(o.agentId, AGENT_ID_RE)) return null;
  if (targetKind === 'artifact' && o.artifactId !== undefined && !isStr(o.artifactId, ARTIFACT_ID_RE)) return null;

  const out: Record<string, string | number> = {
    kind: WRITE_PROVENANCE_KIND,
    event: WRITE_PROVENANCE_KIND,
    principal: o.principal,
  };
  if (typeof o.callId === 'string') out.callId = o.callId;
  out.op = o.op;
  out.instanceId = o.instanceId;
  out.state = 'unverifiable';
  out.targetKind = targetKind;
  if (typeof o.pathSha256 === 'string') out.pathSha256 = o.pathSha256;
  if (typeof o.agentId === 'string') out.agentId = o.agentId;
  if (typeof o.artifactId === 'string') out.artifactId = o.artifactId;
  out.sha256 = o.sha256;
  out.bytes = bytes === 0 ? 0 : bytes;
  return out;
}

/** Records one provenance line. True only when native says the line was written. */
export async function recordWriteProvenance(input: WriteProvenanceInput): Promise<boolean> {
  const payload = writeProvenancePayload(input);
  if (!payload) return false;
  try {
    const ok = await TerminalEmulator?.appendMcpIngressAudit?.(null, JSON.stringify(payload));
    return ok === true;
  } catch {
    return false;
  }
}

// ---- ids and hashes ---------------------------------------------------------

type RandomBytes = (n: number) => Uint8Array;
const expoRandomBytes: RandomBytes = (n) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('expo-crypto').getRandomBytes(n);
};
let randomBytes: RandomBytes = expoRandomBytes;

/** Test hook (Jest has no expo-crypto). */
export function __setWriteProvenanceRandomBytesForTests(fn: RandomBytes | null): void {
  randomBytes = fn ?? expoRandomBytes;
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** `wp_` + 32 lowercase hex from 16 random bytes. Throws if the RNG fails. */
export function newProvenanceInstanceId(): string {
  const b = randomBytes(16);
  if (!(b instanceof Uint8Array) || b.length !== 16) throw new Error('random instance id generation failed');
  return `wp_${hex(b)}`;
}

/**
 * SHA-256 (64 lowercase hex) of the UTF-8 bytes of an already-resolved real
 * path. This does not resolve the path: the caller passes the canonical one.
 * Null for anything that is not in canonical form (not absolute, a `.`/`..`
 * or empty segment, a trailing slash, NUL or a line break), so two spellings
 * of one file cannot get two hashes from here.
 */
export function pathProvenanceHash(realPath: string): string | null {
  if (typeof realPath !== 'string' || !realPath.startsWith('/') || /[\0\r\n]/.test(realPath)) return null;
  if (realPath !== '/') {
    const segs = realPath.slice(1).split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..')) return null;
  }
  return sha256Hex(realPath);
}
