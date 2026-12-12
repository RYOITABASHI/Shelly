/**
 * lib/mcp-typed-ops.ts — the pure half of the MCP typed operations `run_agent`
 * and `get_run_result` (plan "typed MCP operations with always-allow rules",
 * sections (b) and (c); DEFERRED.md「MCP の入口」 item 3).
 *
 * Pure: no native module, no store, no timers. lib/mcp-server-bridge.ts does
 * the I/O and runs the deny order; this file holds
 *  - strict argument validation (unknown keys → invalid_params),
 *  - the agent binding projection + its canonical hash (a rule is bound to the
 *    agent's security-relevant definition: an edit voids it),
 *  - the step 5–7 classifier (STOP-ALL, ingress taint, POLICY-001 deny /
 *    draft_only or a CRITICAL cli action) — a rule is consulted only after it,
 *    so a rule can never rescue any of these,
 *  - the error codes, and
 *  - the ticket → get_run_result response mapping (preview, byte-capped and
 *    redacted output, `untrusted: true`).
 */
import type { Agent, AgentAction } from '@/store/types';
import type { LoadedUserPolicy } from '@/lib/agent-user-policy-store';
import { describeApprovalRequest, evaluateActionPolicy } from '@/lib/agent-action-policy';
import { checkCommandSafety } from '@/lib/command-safety';
import { canonicalJson, MCP_PRINCIPAL_RE, type Sha256 } from '@/lib/mcp-request-auth';
import {
  isCanonicalAbsolutePath, PUT_FILE_MAX_BASE64_CHARS, PUT_FILE_MAX_BYTES, PUT_FILE_MAX_PATH_CHARS, PUT_FILE_OP,
} from '@/lib/mcp-put-file';

// ── Error codes (plan (c) "Error shape") ──────────────────────────────────

export const TYPED_OP_ERROR_CODES = [
  'disabled',
  'invalid_params',
  'unknown_agent',
  'halted',
  'backoff_active',
  'tainted',
  'policy_denied',
  'not_attended',
  // Native only (McpTypedOpConsumer): RN was live but the move of the request
  // into requests/ failed. RN never writes it; listed so the vocabulary stays
  // the one set the Kotlin refusals are checked against (mcp-typed-op-native-parity).
  'handoff_failed',
  'denied_by_user',
  'approval_timeout',
  'revoked',
  'target_changed',
  'busy',
  'launch_failed',
  'unknown_handle',
  // put_file (RS-2, PutFileCore.kt): the temp file could not be written (no
  // record, nothing visible) / the provenance record could not be written
  // (nothing visible) / the final rename failed (the record stays).
  'write_failed',
  'audit_failed',
  'store_failed',
] as const;
export type TypedOpErrorCode = (typeof TYPED_OP_ERROR_CODES)[number];

export type TypedOpRefusal = { code: TypedOpErrorCode; message: string };

export const TYPED_OPS_DISABLED_MESSAGE = 'typed operations are disabled (Settings → Agents → MCP: Allow typed operations)';

// ── Arguments ─────────────────────────────────────────────────────────────

export const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const RUN_HANDLE_RE = /^mr_[0-9a-f]{32}$/;

export const GET_RUN_RESULT_MAX_WAIT_MS = 20_000;
export const RUN_OUTPUT_DEFAULT_BYTES = 16 * 1024;
export const RUN_OUTPUT_MAX_BYTES = 64 * 1024;
/** Re-read period of the get_run_result long-poll. */
export const RUN_RESULT_POLL_MS = 500;
/** A repeated requestId within this window returns the existing handle. */
export const REQUEST_ID_WINDOW_MS = 10 * 60_000;
/** Live (accepted / running) MCP runs one principal may have at once. */
export const MAX_LIVE_RUNS_PER_PRINCIPAL = 2;
export const PREVIEW_MAX_CHARS = 500;
/**
 * A typed-op request is answered within this long after the server signed it
 * (scripts/shelly-mcp-server.js RESULT_TIMEOUT_MS) or never: the client has
 * given up by then, so it is dropped (both consumers), a dialog never outlives
 * it, and nothing launches after it.
 */
export const TYPED_REQUEST_DEADLINE_MS = 100_000;

const RUN_AGENT_KEYS = new Set(['agentId', 'requestId']);
const GET_RUN_RESULT_KEYS = new Set(['runHandle', 'waitMs', 'maxBytes']);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function unknownKey(args: Record<string, unknown>, allowed: Set<string>): string | null {
  return Object.keys(args).find((k) => !allowed.has(k)) ?? null;
}

export type RunAgentArgs = { agentId: string; requestId: string | null };

export function validateRunAgentArgs(args: unknown): { ok: true; args: RunAgentArgs } | { ok: false; refusal: TypedOpRefusal } {
  const bad = (message: string) => ({ ok: false as const, refusal: { code: 'invalid_params' as const, message } });
  if (!isPlainRecord(args)) return bad('arguments must be an object');
  const extra = unknownKey(args, RUN_AGENT_KEYS);
  if (extra !== null) return bad(`unknown argument: ${extra.slice(0, 40)}`);
  const { agentId, requestId } = args;
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return bad('agentId must match ^[A-Za-z0-9_-]{1,128}$');
  if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
    return bad('requestId must match ^[A-Za-z0-9_-]{8,64}$');
  }
  return { ok: true, args: { agentId, requestId: typeof requestId === 'string' ? requestId : null } };
}

export type GetRunResultArgs = { runHandle: string; waitMs: number; maxBytes: number };

/** Numbers are clamped (waitMs to [0, 20000], maxBytes to [1, 65536]); a non-finite one is refused. */
export function validateGetRunResultArgs(args: unknown): { ok: true; args: GetRunResultArgs } | { ok: false; refusal: TypedOpRefusal } {
  const bad = (message: string) => ({ ok: false as const, refusal: { code: 'invalid_params' as const, message } });
  if (!isPlainRecord(args)) return bad('arguments must be an object');
  const extra = unknownKey(args, GET_RUN_RESULT_KEYS);
  if (extra !== null) return bad(`unknown argument: ${extra.slice(0, 40)}`);
  const { runHandle, waitMs, maxBytes } = args;
  if (typeof runHandle !== 'string' || !RUN_HANDLE_RE.test(runHandle)) return bad('runHandle must match ^mr_[0-9a-f]{32}$');
  if (waitMs !== undefined && (typeof waitMs !== 'number' || !Number.isFinite(waitMs))) return bad('waitMs must be a number');
  if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes))) return bad('maxBytes must be a number');
  return {
    ok: true,
    args: {
      runHandle,
      waitMs: waitMs === undefined ? 0 : Math.min(GET_RUN_RESULT_MAX_WAIT_MS, Math.max(0, Math.floor(waitMs as number))),
      maxBytes: maxBytes === undefined ? RUN_OUTPUT_DEFAULT_BYTES : Math.min(RUN_OUTPUT_MAX_BYTES, Math.max(1, Math.floor(maxBytes as number))),
    },
  };
}

// ── put_agent_definition (RS-3) ───────────────────────────────────────────

export const PUT_AGENT_DEFINITION_OP = 'put_agent_definition';
/** Always-allow target of a create (one fixed resource: "a new agent"). */
export const AGENT_DEFINITION_TARGET_NEW = 'agentdef:new';
/** McpAlwaysAllowStore TARGET_RES for put_agent_definition (`new` is never an update id). */
export const AGENT_DEFINITION_TARGET_RE = /^agentdef:[A-Za-z0-9_-]{1,128}$/;

const PUT_AGENT_DEFINITION_KEYS = new Set(['mode', 'agentId', 'definition', 'enabled', 'requestId']);
/**
 * The CreateAgentParams fields an MCP client may set (RS-3 fact sheet,
 * 未確定 1; the reasons are in rs3-seat-result.md). Everything else is an
 * unknown field. `autonomous` is accepted only as `false`; `continuous` is
 * refused by name. AgentDefinitionCore.DEFINITION_KEYS lists the same keys.
 */
export const AGENT_DEFINITION_FIELDS = [
  'name',
  'description',
  'prompt',
  'schedule',
  'tool',
  'action',
  'workspaceRoot',
  'runOn',
  'autonomous',
] as const;
export type AgentDefinitionField = (typeof AGENT_DEFINITION_FIELDS)[number];
const DEFINITION_FIELD_SET: ReadonlySet<string> = new Set(AGENT_DEFINITION_FIELDS);
const CREATE_REQUIRED_FIELDS = ['name', 'prompt', 'tool'] as const;

export const AGENT_DEFINITION_LIMITS = { name: 100, description: 2000, prompt: 16000, workspaceRoot: 512, schedule: 64 } as const;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,100}$/;
const MODEL_TOOL_TYPES: ReadonlySet<string> = new Set(['gemini-api', 'cerebras', 'groq', 'openrouter', 'perplexity', 'local']);
const CLI_IDS: ReadonlySet<string> = new Set(['codex', 'claude']);
const ACTION_TYPES: ReadonlySet<string> = new Set(['draft', 'notify']);
const RUN_ON: ReadonlySet<string> = new Set(['auto', 'on-device', 'cloud']);
/** Five cron fields of digits, `*`, `/`, `,` and `-` only; agent-scheduler decides the rest (RN re-check). */
const CRON_SHAPE_RE = /^[0-9*/,-]{1,16}( [0-9*/,-]{1,16}){4}$/;
// Control, bidi and zero-width characters; prompt/description may keep \n and \t.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_LINE_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;

export type AgentDefinitionTool =
  | { type: 'cli'; cli: 'codex' | 'claude' }
  | { type: 'gemini-api' | 'cerebras' | 'groq' | 'openrouter' | 'perplexity' | 'local'; model?: string }
  | { type: 'auto' };

export type AgentDefinition = {
  name?: string;
  description?: string;
  prompt?: string;
  schedule?: string | null;
  tool?: AgentDefinitionTool;
  action?: { type: 'draft' | 'notify' };
  workspaceRoot?: string;
  runOn?: 'auto' | 'on-device' | 'cloud';
  autonomous?: false;
};

export type PutAgentDefinitionArgs =
  | { mode: 'create'; definition: AgentDefinition; enabled: boolean | null; requestId: string | null }
  | { mode: 'update'; agentId: string; definition: AgentDefinition; enabled: boolean | null; requestId: string | null };

function validateDefinitionField(key: AgentDefinitionField, v: unknown): string | null {
  const text = (max: number, required: boolean, multiline: boolean) => {
    if (typeof v !== 'string') return `definition.${key} must be a string`;
    if (required && v.trim() === '') return `definition.${key} must not be empty`;
    if (Array.from(v).length > max) return `definition.${key} is longer than ${max} characters`;
    if ((multiline ? UNSAFE_TEXT_RE : UNSAFE_LINE_RE).test(v)) return `definition.${key} contains control characters`;
    return null;
  };
  switch (key) {
    case 'name':
      return text(AGENT_DEFINITION_LIMITS.name, true, false);
    case 'description':
      return text(AGENT_DEFINITION_LIMITS.description, false, true);
    case 'prompt':
      return text(AGENT_DEFINITION_LIMITS.prompt, true, true);
    case 'workspaceRoot':
      return text(AGENT_DEFINITION_LIMITS.workspaceRoot, true, false);
    case 'schedule':
      if (v === null) return null;
      if (typeof v !== 'string' || v.length > AGENT_DEFINITION_LIMITS.schedule || !CRON_SHAPE_RE.test(v)) {
        return 'definition.schedule must be null or a 5-field cron expression';
      }
      return null;
    case 'runOn':
      return typeof v === 'string' && RUN_ON.has(v) ? null : 'definition.runOn must be auto, on-device or cloud';
    case 'autonomous':
      return v === false ? null : 'definition.autonomous: true is not accepted over MCP (only the owner makes an agent autonomous in the app)';
    case 'action': {
      if (!isPlainRecord(v)) return 'definition.action must be an object';
      const extra = unknownKey(v, new Set(['type']));
      if (extra !== null) return `definition.action: unknown field ${extra.slice(0, 40)}`;
      return typeof v.type === 'string' && ACTION_TYPES.has(v.type) ? null : 'definition.action.type must be draft or notify';
    }
    case 'tool': {
      if (!isPlainRecord(v) || typeof v.type !== 'string') return 'definition.tool must be an object with a type';
      if (v.type === 'auto') return unknownKey(v, new Set(['type'])) === null ? null : 'definition.tool: auto takes no other field';
      if (v.type === 'cli') {
        if (unknownKey(v, new Set(['type', 'cli'])) !== null) return 'definition.tool: cli takes only cli';
        return typeof v.cli === 'string' && CLI_IDS.has(v.cli) ? null : 'definition.tool.cli must be codex or claude';
      }
      if (MODEL_TOOL_TYPES.has(v.type)) {
        if (unknownKey(v, new Set(['type', 'model'])) !== null) return `definition.tool: ${v.type} takes only model`;
        if (v.model !== undefined && (typeof v.model !== 'string' || !MODEL_RE.test(v.model))) return 'definition.tool.model must match ^[A-Za-z0-9._:/@+-]{1,100}$';
        return null;
      }
      return 'definition.tool.type is not one MCP may set';
    }
    default:
      return 'unknown field';
  }
}

/**
 * Strict arguments of put_agent_definition (RS-3). Unknown top-level or
 * definition fields → invalid_params; `autonomous: true` and `continuous`
 * are refused; update needs an existing-looking agentId (never `new`),
 * create never takes one (the executor picks the id). The native consumer
 * (AgentDefinitionCore.validate) runs a coarser subset of the same rules;
 * __tests__/fixtures/mcp-agent-definition-cases.json pins both.
 */
export function validatePutAgentDefinitionArgs(args: unknown): { ok: true; args: PutAgentDefinitionArgs } | { ok: false; refusal: TypedOpRefusal } {
  const bad = (message: string) => ({ ok: false as const, refusal: { code: 'invalid_params' as const, message } });
  if (!isPlainRecord(args)) return bad('arguments must be an object');
  const extra = unknownKey(args, PUT_AGENT_DEFINITION_KEYS);
  if (extra !== null) return bad(`unknown argument: ${extra.slice(0, 40)}`);
  const { mode, agentId, definition, enabled, requestId } = args;
  if (mode !== 'create' && mode !== 'update') return bad('mode must be create or update');
  if (mode === 'create' && agentId !== undefined) return bad('agentId is chosen by Shelly on create; do not send it');
  if (mode === 'update' && (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId) || agentId === 'new')) {
    return bad('update needs agentId matching ^[A-Za-z0-9_-]{1,128}$');
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') return bad('enabled must be a boolean');
  if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
    return bad('requestId must match ^[A-Za-z0-9_-]{8,64}$');
  }
  if (!isPlainRecord(definition)) return bad('definition must be an object');
  if (Object.prototype.hasOwnProperty.call(definition, 'continuous')) return bad('definition.continuous is not accepted over MCP');
  if (Object.prototype.hasOwnProperty.call(definition, 'autonomous') && definition.autonomous !== false) {
    return bad('definition.autonomous: true is not accepted over MCP (only the owner makes an agent autonomous in the app)');
  }
  const unknownField = Object.keys(definition).find((k) => !DEFINITION_FIELD_SET.has(k));
  if (unknownField !== undefined) return bad(`definition: unknown field ${unknownField.slice(0, 40)}`);
  if (mode === 'create') {
    for (const k of CREATE_REQUIRED_FIELDS) if (!Object.prototype.hasOwnProperty.call(definition, k)) return bad(`definition.${k} is required on create`);
  } else if (Object.keys(definition).length === 0) {
    return bad('definition must change at least one field');
  }
  for (const k of AGENT_DEFINITION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(definition, k)) continue;
    const err = validateDefinitionField(k, definition[k]);
    if (err) return bad(err);
  }
  // Rebuilt from the checked fields only (never the caller's object).
  const def: AgentDefinition = {};
  for (const k of AGENT_DEFINITION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(definition, k)) (def as Record<string, unknown>)[k] = JSON.parse(JSON.stringify(definition[k]));
  }
  const common = { definition: def, enabled: typeof enabled === 'boolean' ? enabled : null, requestId: typeof requestId === 'string' ? requestId : null };
  return mode === 'create'
    ? { ok: true, args: { mode, ...common } }
    : { ok: true, args: { mode, agentId: agentId as string, ...common } };
}

/** `agentdef:new` for a create, `agentdef:<agentId>` for an update. */
export function agentDefinitionRuleTarget(args: PutAgentDefinitionArgs): string {
  return args.mode === 'create' ? AGENT_DEFINITION_TARGET_NEW : `agentdef:${args.agentId}`;
}

// ── put_file (RS-2) ───────────────────────────────────────────────────────

export { isCanonicalAbsolutePath, PUT_FILE_MAX_BASE64_CHARS, PUT_FILE_MAX_BYTES, PUT_FILE_MAX_PATH_CHARS, PUT_FILE_OP };

const PUT_FILE_KEYS = new Set(['path', 'contentBase64', 'requestId']);

export const PUT_FILE_PATH_MESSAGE = `path must be a canonical absolute file path (no empty, . or .. segments, no trailing slash, no control characters, at most ${PUT_FILE_MAX_PATH_CHARS} characters)`;
export const PUT_FILE_BASE64_MESSAGE = 'contentBase64 must be standard base64 with padding (canonical)';
export const PUT_FILE_TOO_LARGE_MESSAGE = `the content is larger than ${PUT_FILE_MAX_BYTES} bytes once decoded`;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * KEEP IN SYNC: PutFileCore.decodeBase64Strict. RFC 4648 §4 base64: length a
 * multiple of 4, `=` only as the last one or two characters, the unused bits
 * of the last group zero. Null otherwise.
 */
export function decodeBase64Strict(s: string): Uint8Array | null {
  if (s.length % 4 !== 0) return null;
  if (s.length === 0) return new Uint8Array(0);
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  const v = [0, 0, 0, 0];
  for (let i = 0; i < s.length; i += 4) {
    const last = i + 4 === s.length;
    for (let k = 0; k < 4; k += 1) {
      const ch = s[i + k];
      if (ch === '=') {
        if (!last || k < 4 - pad) return null;
        v[k] = 0;
      } else {
        if (last && k >= 4 - pad) return null;
        const x = B64.indexOf(ch);
        if (x < 0) return null;
        v[k] = x;
      }
    }
    if (last && pad === 2 && (v[1] & 0x0f) !== 0) return null;
    if (last && pad === 1 && (v[2] & 0x03) !== 0) return null;
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    out[o++] = (n >> 16) & 0xff;
    if (!(last && pad === 2)) out[o++] = (n >> 8) & 0xff;
    if (!(last && pad >= 1)) out[o++] = n & 0xff;
  }
  return out;
}

export type PutFileArgs = { path: string; contentBase64: string; requestId: string | null; bytes: number; content: Uint8Array };

/**
 * KEEP IN SYNC: PutFileCore.validate (same order, same messages; fixture
 * __tests__/fixtures/mcp-put-file-cases.json). Unknown key → path →
 * contentBase64 (length cap, canonical base64, decoded cap) → requestId.
 * Every failure is invalid_params; native validates again before writing.
 */
export function validatePutFileArgs(args: unknown): { ok: true; args: PutFileArgs } | { ok: false; refusal: TypedOpRefusal } {
  const bad = (message: string) => ({ ok: false as const, refusal: { code: 'invalid_params' as const, message } });
  if (!isPlainRecord(args)) return bad('arguments must be an object');
  const extra = unknownKey(args, PUT_FILE_KEYS);
  if (extra !== null) return bad(`unknown argument: ${extra.slice(0, 40)}`);
  const { path, contentBase64, requestId } = args;
  if (!isCanonicalAbsolutePath(path, PUT_FILE_MAX_PATH_CHARS)) return bad(PUT_FILE_PATH_MESSAGE);
  if (typeof contentBase64 !== 'string') return bad(PUT_FILE_BASE64_MESSAGE);
  if (contentBase64.length > PUT_FILE_MAX_BASE64_CHARS) return bad(PUT_FILE_TOO_LARGE_MESSAGE);
  const content = decodeBase64Strict(contentBase64);
  if (!content) return bad(PUT_FILE_BASE64_MESSAGE);
  if (content.length > PUT_FILE_MAX_BYTES) return bad(PUT_FILE_TOO_LARGE_MESSAGE);
  if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
    return bad('requestId must match ^[A-Za-z0-9_-]{8,64}$');
  }
  return {
    ok: true,
    args: { path, contentBase64, requestId: typeof requestId === 'string' ? requestId : null, bytes: content.length, content },
  };
}

// ── Binding (ASSUMPTION A4, plan (b)) ─────────────────────────────────────

/** Security-relevant Agent fields a rule is bound to. Runtime fields
 *  (lastRun, lastResult, nextExpectedAt, oneShot*, …) are left out, so a rule
 *  survives runs but not edits. McpAgentBinding.BIND_FIELDS (Kotlin) lists the
 *  same fields; the shared fixture test keeps them in step. */
export const AGENT_BIND_FIELDS = [
  'prompt',
  'tool',
  'toolPinned',
  'autonomous',
  'requireActionApproval',
  'autonomyLevel',
  'workspaceRoot',
  'outputPath',
  'action',
  'actions',
  'orchestration',
  'skillId',
  'notificationTrigger',
  'runOn',
  'memory',
] as const;

/**
 * Every bind field, absent ones as null (so absent and undefined hash the same).
 * The values are normalized through a JSON round trip, i.e. to exactly what
 * `~/.shelly/agents/<id>.json` holds (agent-manager writes JSON.stringify of
 * the agent): a nested `undefined` key disappears, a non-finite number becomes
 * null. The native consumer (McpAgentBinding.kt, PR 6) hashes the on-disk JSON,
 * so a rule created from the in-memory agent must hash the same bytes.
 * Fixture: __tests__/fixtures/mcp-agent-binding-cases.json.
 */
export function agentBindingProjection(agent: Partial<Agent>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const src = agent as Record<string, unknown>;
  for (const f of AGENT_BIND_FIELDS) out[f] = src[f] === undefined ? null : src[f];
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** bind = sha256(canonicalJson(projection)), 64 lowercase hex. */
export async function agentBindingHash(agent: Partial<Agent>, sha256: Sha256): Promise<string> {
  return hex(await sha256(new TextEncoder().encode(canonicalJson(agentBindingProjection(agent)))));
}

// ── Steps 5–7: deny classes a rule never rescues ──────────────────────────

/** The agent's declared actions (`action` and `actions`), without duplicates by reference. */
export function declaredActions(agent: Pick<Agent, 'action' | 'actions'>): AgentAction[] {
  const out: AgentAction[] = [];
  if (agent.action && typeof agent.action === 'object') out.push(agent.action);
  if (Array.isArray(agent.actions)) for (const a of agent.actions) if (a && typeof a === 'object' && !out.includes(a)) out.push(a);
  return out;
}

function hostOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#@\s]*@)?([^/?#:\s]+)/i.exec(url.trim());
  return m ? m[2].toLowerCase() : null;
}

export type RunAgentDenyInput = {
  agentId: string;
  agent: Pick<Agent, 'action' | 'actions'>;
  /** STOP-ALL: the store's `halted` or the `.halted` sentinel. */
  halted: boolean;
  /** isAgentIngressTainted (true when the taint store is unreadable / overflows). */
  tainted: boolean;
  /** POLICY-001 user rules; null = could not be loaded. */
  policy: LoadedUserPolicy | null;
  /** Bare app home, for `~` in path rules. */
  homeDir: string;
};

/** `refusal` null = not refused. `ruleEligible` false: the user's policy rules
 *  could not be read / verified and the agent declares ANY action, so an
 *  always-allow rule must not skip the tap (fail closed; the owner still
 *  decides). Mirrors native step 7 (McpTypedOpPolicy): only an agent with no
 *  declared action at all is clearable without a readable policy — a deny or
 *  draft_only rule the unreadable policy may hold can match any action type.
 *  Always false with a refusal. */
export type RunAgentDenyResult = { refusal: TypedOpRefusal | null; ruleEligible: boolean };

/**
 * Steps 5–7 of the deny order, in that order. A deny here is final: the
 * bridge consults the always-allow store only after this returns no refusal.
 * CRITICAL (ASSUMPTION A2): a POLICY-001 user deny / draft_only rule matching
 * a declared side-effecting action, or a cli action whose command
 * checkCommandSafety rates CRITICAL.
 */
export function classifyRunAgentDeny(input: RunAgentDenyInput): RunAgentDenyResult {
  if (input.halted) return { refusal: { code: 'halted', message: 'all agents are stopped (STOP-ALL is on)' }, ruleEligible: false };
  if (input.tainted) {
    return { refusal: { code: 'tainted', message: 'this agent was created or changed over MCP (or the ingress-mark store is unreadable); it is not started over MCP' }, ruleEligible: false };
  }
  const policyUnavailable = !input.policy || input.policy.unavailable;
  const actions = declaredActions(input.agent);
  for (const action of actions) {
    const type = typeof action.type === 'string' ? action.type : 'unknown';
    const command = type === 'cli' && typeof action.command === 'string' ? action.command : '';
    if (type === 'cli' && command && checkCommandSafety(command).level === 'CRITICAL') {
      return { refusal: { code: 'policy_denied', message: 'a cli action of this agent is rated CRITICAL' }, ruleEligible: false };
    }
    const desc = describeApprovalRequest({
      agentId: input.agentId,
      actionType: type,
      command,
      intentMode: action.intentMode ?? null,
      intentTarget: action.intentTarget ?? null,
      intentShareText: action.intentShareText ?? null,
      dmReplyText: action.dmReplyText ?? null,
      destinationHost: hostOf(action.webhookUrl),
      preview: '',
      origin: 'event',
    });
    if (!input.policy) continue;
    const verdict = evaluateActionPolicy(desc, {
      enabled: true,
      rules: input.policy.data.rules,
      homeDir: input.homeDir,
      rulesUnavailable: input.policy.unavailable,
    });
    if (verdict.decision === 'deny' || verdict.decision === 'draft_only') {
      return { refusal: { code: 'policy_denied', message: `refused by your agent safety rules (${verdict.decision}) for a ${type} action` }, ruleEligible: false };
    }
  }
  return { refusal: null, ruleEligible: !(policyUnavailable && actions.length > 0) };
}

// ── Tickets → get_run_result ──────────────────────────────────────────────

export const RUN_STATES = ['accepted', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'lost'] as const;
export type RunState = (typeof RUN_STATES)[number];
const TERMINAL_STATES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'skipped', 'cancelled', 'lost']);
const LIVE_STATES: ReadonlySet<string> = new Set(['accepted', 'running']);
const REASON_RE = /^[a-z_]{1,32}$/;

export type McpRunTicket = {
  handle: string;
  principal: string;
  requestId?: string;
  agentId: string;
  state: RunState;
  reason?: string;
  acceptedAt: number;
  drainDeadlineMs?: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number;
  runLog?: { timestamp: number; status: string; outputPreview: string; errorMessage: string; savedPath?: string };
  outputFile?: string;
};

export function isTerminalRunState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Parses one ticket object (native encode()). Null when malformed. Untrusted: fields are checked, not believed. */
export function parseRunTicket(raw: unknown): McpRunTicket | null {
  let o: unknown = raw;
  if (typeof raw === 'string') {
    try {
      o = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(o)) return null;
  const { handle, principal, requestId, agentId, state, reason, acceptedAt, drainDeadlineMs, startedAt, finishedAt, exitCode, runLog, outputFile } = o;
  if (o.v !== 1 || typeof handle !== 'string' || !RUN_HANDLE_RE.test(handle)) return null;
  if (typeof principal !== 'string' || !MCP_PRINCIPAL_RE.test(principal)) return null;
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return null;
  if (typeof state !== 'string' || !(RUN_STATES as readonly string[]).includes(state)) return null;
  if (!isNum(acceptedAt)) return null;
  if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) return null;
  if (reason !== undefined && (typeof reason !== 'string' || !REASON_RE.test(reason))) return null;
  if (startedAt !== undefined && !isNum(startedAt)) return null;
  if (finishedAt !== undefined && !isNum(finishedAt)) return null;
  if (exitCode !== undefined && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) return null;
  if (outputFile !== undefined && outputFile !== `${handle}.out`) return null;
  const t: McpRunTicket = { handle, principal, agentId, state: state as RunState, acceptedAt };
  if (drainDeadlineMs !== undefined) {
    if (!isNum(drainDeadlineMs) || drainDeadlineMs < acceptedAt) return null;
    t.drainDeadlineMs = drainDeadlineMs;
  }
  if (requestId !== undefined) t.requestId = requestId as string;
  if (reason !== undefined) t.reason = reason as string;
  if (startedAt !== undefined) t.startedAt = startedAt as number;
  if (finishedAt !== undefined) t.finishedAt = finishedAt as number;
  if (exitCode !== undefined) t.exitCode = exitCode as number;
  if (outputFile !== undefined) t.outputFile = outputFile as string;
  if (runLog !== undefined) {
    if (!isPlainRecord(runLog)) return null;
    const { timestamp, status, outputPreview, errorMessage, savedPath } = runLog;
    if (!isNum(timestamp) || typeof status !== 'string' || typeof outputPreview !== 'string' || typeof errorMessage !== 'string') return null;
    if (savedPath !== undefined && typeof savedPath !== 'string') return null;
    t.runLog = { timestamp, status, outputPreview, errorMessage };
    if (typeof savedPath === 'string') t.runLog.savedPath = savedPath;
  }
  return t;
}

/** Parses the native list (listMcpRunTickets); malformed entries are skipped. Null when the list itself is unusable. */
export function parseRunTicketList(raw: unknown): McpRunTicket[] | null {
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const out: McpRunTicket[] = [];
  for (const item of arr) {
    const t = parseRunTicket(item);
    if (t) out.push(t);
  }
  return out;
}

/** The matching ticket within the request ID window or still pending within its drain window. */
export function findIdempotentTicket(
  tickets: readonly McpRunTicket[],
  principal: string,
  requestId: string,
  now: number,
): McpRunTicket | null {
  let best: McpRunTicket | null = null;
  for (const t of tickets) {
    if (t.principal !== principal || t.requestId !== requestId) continue;
    if (t.acceptedAt - now > 60_000) continue;
    const pendingDrain = t.state === 'accepted' && t.drainDeadlineMs !== undefined && now <= t.drainDeadlineMs;
    if (now - t.acceptedAt > REQUEST_ID_WINDOW_MS && !pendingDrain) continue;
    if (!best || t.acceptedAt > best.acceptedAt) best = t;
  }
  return best;
}

export function liveRunCount(tickets: readonly McpRunTicket[], principal: string): number {
  return tickets.filter((t) => t.principal === principal && LIVE_STATES.has(t.state)).length;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The longest prefix of `text` that is at most `maxBytes` UTF-8 bytes (never splits a character). */
export function cutToBytes(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  // Binary search on code-point boundaries.
  const cps = Array.from(text);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(cps.slice(0, mid).join('')) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return cps.slice(0, lo).join('');
}

function clipChars(text: string, max: number): string {
  const cps = Array.from(text);
  return cps.length <= max ? text : cps.slice(0, max).join('');
}

export type RunResultResponse = {
  runHandle: string;
  agentId: string;
  state: RunState;
  reason?: string;
  acceptedAt: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  exitCode?: number;
  result?: {
    status: string;
    preview: string;
    savedPath?: string;
    output?: string;
    outputBytes: number;
    truncated: boolean;
  };
  untrusted: true;
};

/**
 * The get_run_result body for a ticket. `rawOutput` is the run's output
 * snapshot (or null); it is redacted FIRST and then cut to `maxBytes`, so a
 * cut never exposes half a redacted secret's surroundings in a new shape.
 * `outputBytes` is the redacted output's full size. Everything text-shaped
 * goes through `redact`. Always `untrusted: true`.
 */
export function buildRunResultResponse(
  ticket: McpRunTicket,
  rawOutput: string | null,
  maxBytes: number,
  redact: (text: string) => string,
): RunResultResponse {
  const out: RunResultResponse = {
    runHandle: ticket.handle,
    agentId: ticket.agentId,
    state: ticket.state,
    acceptedAt: ticket.acceptedAt,
    untrusted: true,
  };
  if (ticket.reason !== undefined) out.reason = ticket.reason;
  if (ticket.startedAt !== undefined) out.startedAt = ticket.startedAt;
  if (ticket.finishedAt !== undefined) out.finishedAt = ticket.finishedAt;
  if (ticket.startedAt !== undefined && ticket.finishedAt !== undefined && ticket.finishedAt >= ticket.startedAt) {
    out.durationMs = ticket.finishedAt - ticket.startedAt;
  }
  if (ticket.exitCode !== undefined) out.exitCode = ticket.exitCode;
  if (ticket.runLog || rawOutput !== null) {
    const cap = Math.min(RUN_OUTPUT_MAX_BYTES, Math.max(1, Math.floor(maxBytes)));
    const redacted = rawOutput === null ? null : redact(rawOutput);
    const cut = redacted === null ? null : cutToBytes(redacted, cap);
    out.result = {
      status: ticket.runLog ? clipChars(ticket.runLog.status, 32) : ticket.state,
      preview: ticket.runLog ? clipChars(redact(ticket.runLog.outputPreview), PREVIEW_MAX_CHARS) : '',
      outputBytes: redacted === null ? 0 : utf8Bytes(redacted),
      truncated: redacted !== null && cut !== redacted,
    };
    if (ticket.runLog?.savedPath) out.result.savedPath = redact(ticket.runLog.savedPath);
    if (cut !== null) out.result.output = cut;
  }
  return out;
}
