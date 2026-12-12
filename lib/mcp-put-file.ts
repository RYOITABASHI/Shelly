/**
 * lib/mcp-put-file.ts — the pure half of the MCP typed op `put_file` (RS-2)
 * on the RN side, mirrored from PutFileCore.kt (which decides; native
 * resolves the real path, writes the temp file, the RS-1 provenance record and
 * renames). Argument validation lives in lib/mcp-typed-ops.ts
 * (validatePutFileArgs).
 *
 *  - The always-allow target is `filedir:<real parent dir>`: one directory,
 *    non-recursive, matched only after the real path is resolved (symlinks
 *    followed), so a rule covers the files directly in that directory and
 *    nothing below or beside it.
 *  - Control areas are refused whatever rule exists (putFileControlAreaReason).
 *  - Results carry the real path's hash, never the path; audit lines carry
 *    hashes and sizes only.
 *
 * Pure and dependency-free (lib/mcp-always-allow.ts imports it): no native
 * module, no store, no timers, no logging.
 */
export const PUT_FILE_OP = 'put_file';
/** Decoded content cap; over it: invalid_params. Same as PutFileCore.MAX_BYTES. */
export const PUT_FILE_MAX_BYTES = 262_144;
/** 4 * ceil(PUT_FILE_MAX_BYTES / 3). */
export const PUT_FILE_MAX_BASE64_CHARS = 349_528;
export const PUT_FILE_MAX_PATH_CHARS = 1024;

// eslint-disable-next-line no-control-regex
const BAD_PATH_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** PutFileCore.isCanonicalAbsolute: absolute, not `/`, no empty / `.` / `..` segment, no control character, at most `max` UTF-16 units. */
export function isCanonicalAbsolutePath(p: unknown, max: number): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > max || !p.startsWith('/') || p === '/') return false;
  if (BAD_PATH_CHAR.test(p)) return false;
  return !p.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..');
}

export const PUT_FILE_TARGET_PREFIX = 'filedir:';
export const PUT_FILE_MAX_DIR_CHARS = 512;
/**
 * KEEP IN SYNC: PutFileCore.TARGET_RE_SRC (the same source text) and
 * McpAlwaysAllowStore TARGET_RES. Canonical absolute dir, ≤ 512 characters.
 */
// eslint-disable-next-line no-control-regex
export const PUT_FILE_TARGET_RE = /^filedir:(?=\/.{0,511}$)(?:\/(?!\.\.?(?:\/|$))[^/\u0000-\u001f\u007f-\u009f\u2028\u2029]+)+$/;

export const PUT_FILE_AUDIT_KIND = 'mcp_put_file';

export function parentOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

/** `filedir:<dir>` for a canonical `dir` of at most 512 characters, else null. */
export function filedirTarget(dir: string): string | null {
  if (!isCanonicalAbsolutePath(dir, PUT_FILE_MAX_DIR_CHARS)) return null;
  const t = `${PUT_FILE_TARGET_PREFIX}${dir}`;
  return PUT_FILE_TARGET_RE.test(t) ? t : null;
}

/** PutFileCore.ruleTargetForRealPath: the REAL parent directory's target (null: no rule can name it). */
export function putFileRuleTarget(realPath: string): string | null {
  if (!isCanonicalAbsolutePath(realPath, Number.MAX_SAFE_INTEGER)) return null;
  return filedirTarget(parentOf(realPath));
}

// ── Control areas ─────────────────────────────────────────────────────────

const GATE_HOME = '/home/user';

function within(root: string, target: string): boolean {
  if (!root) return false;
  const r = root === '/' ? '' : root.replace(/\/+$/, '');
  return target === r || target.startsWith(`${r}/`);
}

/** PutFileCore.homeAliases: the home and its /data/user/0 ↔ /data/data alias, longest first. */
export function homeAliases(home: string | null | undefined): string[] {
  if (typeof home !== 'string') return [];
  const h = home.replace(/\/+$/, '');
  if (!h.startsWith('/')) return [];
  const out = new Set([h]);
  const user0 = /^\/data\/user\/0\/(.+)$/.exec(h);
  const data = /^\/data\/data\/(.+)$/.exec(h);
  if (user0) out.add(`/data/data/${user0[1]}`);
  if (data) out.add(`/data/user/0/${data[1]}`);
  return [...out].sort((a, b) => b.length - a.length);
}

function appDataDirOf(home: string): string | null {
  const suffix = '/files/home';
  return home.endsWith(suffix) && home.length > suffix.length + 1 ? home.slice(0, -suffix.length) : null;
}

/**
 * KEEP IN SYNC: PutFileCore.controlAreaReason (fixture mcp-put-file-cases.json).
 * The reason `paths` (as sent and real) touch a Shelly control area, or null:
 * `<home>/.shelly/agents/…`, `<home>/.shelly-mcp-queue/…`, the app's private
 * data dir outside the home; lexically (home shown as /home/user) any mention
 * of the MCP queue, shared_prefs, the agent policy prefs, `.shelly` with
 * `agents`, or a policy.json / roles.json leaf next to `.shelly` / `agents`.
 */
export function putFileControlAreaReason(paths: readonly string[], home: string, homeReal: string | null): string | null {
  const homes = [...new Set([...homeAliases(home), ...homeAliases(homeReal)])].sort((a, b) => b.length - a.length);
  for (const p of paths) {
    for (const h of homes) {
      if (within(`${h}/.shelly/agents`, p)) return 'agents_dir';
      if (within(`${h}/.shelly-mcp-queue`, p)) return 'mcp_queue';
      const app = appDataDirOf(h);
      if (app !== null && within(app, p) && !within(h, p)) return 'app_private';
    }
    let mapped = p;
    for (const h of homes) {
      if (mapped === h || mapped.startsWith(`${h}/`)) {
        mapped = GATE_HOME + mapped.slice(h.length);
        break;
      }
    }
    if (mapped.includes('.shelly-mcp-queue')) return 'mcp_queue';
    if (mapped.includes('shared_prefs') || mapped.includes('shelly_agent_policy')) return 'app_prefs';
    if (mapped.includes('.shelly') && mapped.includes('agents')) return 'agents_dir';
    const leaf = mapped.slice(mapped.lastIndexOf('/') + 1);
    if ((leaf.startsWith('policy.json') || leaf.startsWith('roles.json')) && (mapped.includes('.shelly') || mapped.includes('agents'))) {
      return 'policy_file';
    }
  }
  return null;
}

// ── Native answers (TerminalEmulatorModule putFileResolve / putFileWrite) ──

const SHA256_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[a-z_]{1,32}$/;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export type PutFileWritten = { pathSha256: string; sha256: string; bytes: number };

function parseWritten(v: unknown): PutFileWritten | null {
  if (!isPlainRecord(v)) return null;
  const { pathSha256, sha256, bytes } = v;
  if (typeof pathSha256 !== 'string' || !SHA256_RE.test(pathSha256)) return null;
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return null;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > PUT_FILE_MAX_BYTES) return null;
  return { pathSha256, sha256, bytes };
}

export type PutFileResolveResult =
  | { ok: false; code: string; error: string }
  | { ok: true; existing: PutFileWritten }
  | { ok: true; realPath: string; pathSha256: string; target: string | null };

/** putFileResolve's answer; null when malformed (the caller refuses). */
export function parsePutFileResolve(raw: unknown): PutFileResolveResult | null {
  const v = parseJson(raw);
  if (!isPlainRecord(v)) return null;
  if (v.ok === false) {
    return typeof v.code === 'string' && CODE_RE.test(v.code) && typeof v.error === 'string'
      ? { ok: false, code: v.code, error: v.error.slice(0, 300) }
      : null;
  }
  if (v.ok !== true) return null;
  if (v.existing !== undefined) {
    const existing = parseWritten(v.existing);
    return existing ? { ok: true, existing } : null;
  }
  const { realPath, pathSha256, target } = v;
  if (!isCanonicalAbsolutePath(realPath, Number.MAX_SAFE_INTEGER)) return null;
  if (typeof pathSha256 !== 'string' || !SHA256_RE.test(pathSha256)) return null;
  if (target !== null && (typeof target !== 'string' || target !== putFileRuleTarget(realPath))) return null;
  if (target === null && putFileRuleTarget(realPath) !== null) return null;
  return { ok: true, realPath, pathSha256, target: target as string | null };
}

export type PutFileWriteResult =
  | { ok: false; code: string; error: string }
  | { ok: true; data: PutFileWritten & { requestId?: string; existing?: true } };

/**
 * putFileWrite's ToolResult JSON. A success must name the content sha256 and
 * size that were asked for and (unless an earlier result) the resolved path
 * hash; anything else is null.
 */
export function parsePutFileWriteResult(
  raw: unknown,
  expected: { sha256: string; bytes: number; pathSha256: string; requestId: string | null },
): PutFileWriteResult | null {
  const v = parseJson(raw);
  if (!isPlainRecord(v)) return null;
  if (v.ok === false) {
    return typeof v.code === 'string' && CODE_RE.test(v.code) && typeof v.error === 'string'
      ? { ok: false, code: v.code, error: v.error.slice(0, 300) }
      : null;
  }
  if (v.ok !== true || !isPlainRecord(v.data)) return null;
  const w = parseWritten(v.data);
  if (!w || w.sha256 !== expected.sha256 || w.bytes !== expected.bytes || w.pathSha256 !== expected.pathSha256) return null;
  const data: PutFileWritten & { requestId?: string; existing?: true } = { ...w };
  if (v.data.requestId !== undefined) {
    if (v.data.requestId !== expected.requestId) return null;
    data.requestId = v.data.requestId as string;
  }
  if (v.data.existing !== undefined) {
    if (v.data.existing !== true) return null;
    data.existing = true;
  }
  return { ok: true, data };
}

/** Display label for a rule (≤ 64 characters, no control / bidi / zero-width characters): the dir's tail. */
export function putFileRuleLabel(prefix: string, target: string): string {
  const dir = target.slice(PUT_FILE_TARGET_PREFIX.length);
  // eslint-disable-next-line no-control-regex
  const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F-\u009F\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '?');
  const full = clean(`${prefix} ${dir}`);
  if (full.length <= 64) return full;
  const room = 64 - clean(prefix).length - 2;
  return `${clean(prefix)} …${clean(dir).slice(-Math.max(1, room))}`.slice(0, 64);
}
