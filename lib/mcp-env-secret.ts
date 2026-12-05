/**
 * lib/mcp-env-secret.ts — the pure half (RN side) of the MCP typed op
 * `apply_staged_env_secret` (docs/superpowers/aidb-place-route-proposal.md,
 * option E). An MCP client asks Shelly to append ONE allow-listed key to
 * ~/.shelly/agents/.env from a staged file the owner put in the app's
 * external files dir; the request carries only the name, the staged file's
 * digest and its size. For LOCAL_LLM_API_KEY the stager hashes the intended
 * origin with the bytes using scripts/local-llm-stage-proof.py. The value never enters JS: native (StagedEnvSecretCore
 * / StagedEnvSecretStore) reads the staged file, places the line, deletes the
 * staged file and runs the Codex check (StagedEnvSecretVerifier).
 *
 * The policy-write gate is untouched: this is not a command. Only an
 * always-allow rule for (principal, apply_staged_env_secret,
 * `env-secret:<NAME>`) or a human tap places a key; "Skip all approvals" never
 * does.
 *
 * Same argument checks, same order, in scripts/shelly-mcp-server.js
 * (pre-check) and StagedEnvSecretCore.validate (authoritative).
 *
 * Pure: no native module, no store, no timers, no logging.
 */

export const ENV_SECRET_OP = 'apply_staged_env_secret';
export const ENV_SECRET_TARGET_PREFIX = 'env-secret:';
/** Keep in step with StagedEnvSecretCore.STAGE_FILES. */
export const ENV_SECRET_NAMES = ['AIDB_API_KEY', 'LOCAL_LLM_API_KEY'] as const;
export type EnvSecretName = (typeof ENV_SECRET_NAMES)[number];
/** StagedEnvSecretCore.MAX_STAGE_BYTES. */
export const ENV_SECRET_MAX_STAGE_BYTES = 513;

export type EnvSecretArgs = { name: EnvSecretName; expectedSha256: string; expectedBytes: number };

export type EnvSecretValidation =
  | { ok: true; args: EnvSecretArgs }
  | { ok: false; code: 'invalid_params'; message: string };

const ARG_KEYS = ['name', 'expectedSha256', 'expectedBytes'];
const SHA256_RE = /^[0-9a-f]{64}$/;

export function envSecretTarget(name: EnvSecretName): string {
  return `${ENV_SECRET_TARGET_PREFIX}${name}`;
}

export function isEnvSecretName(v: unknown): v is EnvSecretName {
  return typeof v === 'string' && (ENV_SECRET_NAMES as readonly string[]).includes(v);
}

export function validateEnvSecretArgs(args: unknown): EnvSecretValidation {
  const bad = (message: string): EnvSecretValidation => ({ ok: false, code: 'invalid_params', message });
  if (!args || typeof args !== 'object' || Array.isArray(args)) return bad('arguments must be an object');
  const a = args as Record<string, unknown>;
  for (const k of Object.keys(a)) if (!ARG_KEYS.includes(k)) return bad(`unknown argument: ${k.slice(0, 40)}`);
  if (!isEnvSecretName(a.name)) return bad(`name must be one of ${ENV_SECRET_NAMES.join(', ')}`);
  if (typeof a.expectedSha256 !== 'string' || !SHA256_RE.test(a.expectedSha256)) return bad('expectedSha256 must match ^[0-9a-f]{64}$');
  if (typeof a.expectedBytes !== 'number' || !Number.isInteger(a.expectedBytes)
    || a.expectedBytes < 1 || a.expectedBytes > ENV_SECRET_MAX_STAGE_BYTES) {
    return bad(`expectedBytes must be an integer 1..${ENV_SECRET_MAX_STAGE_BYTES}`);
  }
  return { ok: true, args: { name: a.name, expectedSha256: a.expectedSha256, expectedBytes: a.expectedBytes } };
}

const VERIFY_STATUSES = new Set([
  'ok', 'tool_failed', 'no_tool_call', 'empty_result', 'timeout', 'halted', 'codex_failed',
  'codex_missing', 'env_missing', 'invalid_name', 'unreadable', 'not_run',
]);
/** Keep in step with StagedEnvSecretCore.VERIFY_REASONS (a test compares the lists). */
export const VERIFY_REASONS: readonly string[] = [
  'shim_missing', 'config_missing', 'server_table_missing', 'server_table_unsupported', 'server_disabled',
  'server_shape_invalid', 'server_url_rejected', 'server_auth_unsupported', 'model_missing', 'run_dir_failed',
  'home_write_failed', 'auth_link_failed', 'preflight_features_spawn', 'preflight_features_exit',
  'preflight_features_timeout', 'preflight_features_mismatch', 'preflight_mcp_exit', 'preflight_mcp_not_json',
  'preflight_mcp_mismatch', 'preflight_mcp_timeout', 'budget_exhausted', 'codex_spawn_failed',
  'codex_exit_nonzero', 'halted_file_unreadable', 'internal_error',
  'native_extract_failed', 'native_helper_write_failed', 'native_exec_failed', 'native_no_marker', 'native_exception',
  'unknown',
];
const CODE_RE = /^[a-z_]{1,32}$/;

export type EnvSecretToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; code: string };

/**
 * Native's result JSON, accepted only in its fixed shape (the same object the
 * headless consumer writes). Anything else is null (the bridge answers
 * native_error).
 */
export function parseEnvSecretResult(raw: unknown, name: EnvSecretName): EnvSecretToolResult | null {
  if (typeof raw !== 'string') return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.ok === false) {
    return typeof o.code === 'string' && CODE_RE.test(o.code) && typeof o.error === 'string'
      ? { ok: false, error: o.error.slice(0, 400), code: o.code }
      : null;
  }
  if (o.ok !== true || !o.data || typeof o.data !== 'object') return null;
  const d = o.data as Record<string, unknown>;
  if (d.status !== 'applied' && d.status !== 'already_present' && d.status !== 'verify_only') return null;
  if (d.name !== name) return null;
  const int = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  if (!int(d.envBytesBefore) || !int(d.envBytesAfter) || typeof d.stageDeleted !== 'boolean') return null;
  const ver = d.verification as Record<string, unknown> | undefined;
  if (!ver || typeof ver !== 'object' || typeof ver.status !== 'string' || !VERIFY_STATUSES.has(ver.status)) return null;
  const titles = Array.isArray(ver.titles) ? ver.titles.filter((x): x is string => typeof x === 'string').slice(0, 3) : [];
  return {
    ok: true,
    data: {
      status: d.status,
      name,
      envBytesBefore: d.envBytesBefore,
      envBytesAfter: d.envBytesAfter,
      stageDeleted: d.stageDeleted,
      verification: {
        status: ver.status,
        toolCalls: int(ver.toolCalls) ? ver.toolCalls : 0,
        completedCalls: int(ver.completedCalls) ? ver.completedCalls : 0,
        resultChars: int(ver.resultChars) ? ver.resultChars : 0,
        ...(int(ver.items) ? { items: ver.items } : {}),
        titles,
        ...(typeof ver.codexExit === 'number' && Number.isInteger(ver.codexExit) ? { codexExit: ver.codexExit } : {}),
        ...(typeof ver.reason === 'string' ? { reason: VERIFY_REASONS.includes(ver.reason) ? ver.reason : 'unknown' } : {}),
        ...(typeof ver.exitCode === 'number' && Number.isInteger(ver.exitCode) ? { exitCode: ver.exitCode } : {}),
        ...(typeof ver.elapsedMs === 'number' && Number.isInteger(ver.elapsedMs) ? { elapsedMs: ver.elapsedMs } : {}),
      },
      untrusted: true,
    },
  };
}
