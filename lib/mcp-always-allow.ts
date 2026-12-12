/**
 * lib/mcp-always-allow.ts — MCP "always allow" rules for TYPED operations
 * (DEFERRED.md「MCP の入口」 item 3).
 *
 * The store is native (McpAlwaysAllowStore.kt: Keystore-MAC'd prefs, re-keyed
 * on every write, anything unverifiable reads as NO rules) because the
 * headless MCP path must read it without RN. This file holds the pure helpers
 * (rule key, target normalization, the closed typed-op set, a strict status
 * parser that fails to empty, the match decision mirrored for display) and
 * thin wrappers that degrade to "no rules" on builds without the native
 * methods.
 *
 * Rules:
 *  - A rule names one client (principal), one TYPED op, one target. Raw ops
 *    (run_command, write_file) never get a rule: isTypedOp() is false for
 *    them, the native decode rejects them and the native add refuses them.
 *  - A target is a canonical, closed-alphabet key naming ONE resource
 *    (`<kind>:<id>`), never a pattern. An op whose effect depends on free-form
 *    arguments has no target (normalizeTarget returns null): it can't be
 *    always-allowed.
 *  - Only the MCP bridge adds rules, after a human "always allow" tap (not
 *    wired yet). Settings lists and revokes; it can never add.
 *  - Regenerating the MCP token removes every rule (see purge* below).
 */
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { MCP_PRINCIPAL_RE, type Sha256 } from '@/lib/mcp-request-auth';
import { logInfo, logWarn } from '@/lib/debug-logger';
import { SERVICE_CONTROL_TARGET_RE, serviceControlRuleTarget, validateServiceControlArgs } from '@/lib/mcp-service-control';
import { PIPELINE_REFIRE_TARGET_RE, pipelineRefireRuleTarget, validatePipelineRefireArgs } from '@/lib/mcp-pipeline-refire';
import { AGENT_DEFINITION_TARGET_RE, agentDefinitionRuleTarget, validatePutAgentDefinitionArgs } from '@/lib/mcp-typed-ops';
import { PUT_FILE_TARGET_RE } from '@/lib/mcp-put-file';
import {
  INGRESS_ORIGIN_LAUNCHER,
  INGRESS_ORIGIN_MCP,
  parseIngressPrincipal,
  type IngressOriginName,
} from '@/lib/ingress-origin';

/** Keep in step with McpAlwaysAllowStore.TYPED_OPS. */
export const TYPED_OPS = ['run_agent', 'service_control', 'request_pipeline_refire', 'submit_instruction', 'put_stream_feed', 'apply_staged_env_secret', 'put_agent_definition', 'put_file'] as const;
export type TypedOp = (typeof TYPED_OPS)[number];

/**
 * McpAlwaysAllowStore.OP_ORIGINS: the one origin whose principals may hold a
 * rule for each op. MCP clients (bare 32-hex principal) for the MCP ops, the
 * verified launcher (`launcher:<32 hex>`) for submit_instruction.
 */
export const OP_ORIGINS: Readonly<Record<TypedOp, IngressOriginName>> = {
  run_agent: INGRESS_ORIGIN_MCP,
  service_control: INGRESS_ORIGIN_MCP,
  request_pipeline_refire: INGRESS_ORIGIN_MCP,
  submit_instruction: INGRESS_ORIGIN_LAUNCHER,
  put_stream_feed: INGRESS_ORIGIN_MCP,
  apply_staged_env_secret: INGRESS_ORIGIN_MCP,
  put_agent_definition: INGRESS_ORIGIN_MCP,
  put_file: INGRESS_ORIGIN_MCP,
};

/** The principal is of the origin [op] belongs to. */
export function isValidPrincipalFor(op: unknown, principal: unknown): boolean {
  return isTypedOp(op) && parseIngressPrincipal(principal)?.origin === OP_ORIGINS[op];
}

export const MAX_RULES = 200;
export const MAX_LABEL_CHARS = 64;
export const ALWAYS_ALLOW_STATUS_VERSION = 1;

/** Same rule as AgentIngressTaint.AGENT_ID_RE / isValidIngressAgentId. Case-sensitive. */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TARGET_RES: Record<TypedOp, RegExp> = {
  run_agent: /^agent:[A-Za-z0-9_-]{1,128}$/,
  service_control: SERVICE_CONTROL_TARGET_RE,
  request_pipeline_refire: PIPELINE_REFIRE_TARGET_RE,
  // The launcher ingress has one target (McpAlwaysAllowStore TARGET_RES).
  submit_instruction: /^hayato$/,
  // The stream feed has one fixed target (McpAlwaysAllowStore TARGET_RES).
  put_stream_feed: /^stream-feed$/,
  // One allow-listed env name per rule (StagedEnvSecretCore.STAGE_FILES).
  apply_staged_env_secret: /^env-secret:(AIDB_API_KEY|LOCAL_LLM_API_KEY)$/,
  // RS-3: `agentdef:new` (create) or `agentdef:<agentId>` (update; `new` is never an update id).
  put_agent_definition: AGENT_DEFINITION_TARGET_RE,
  // One REAL directory, non-recursive (PutFileCore.TARGET_RE, lib/mcp-put-file.ts).
  put_file: PUT_FILE_TARGET_RE,
};
const RULE_ID_RE = /^r_[0-9a-f]{16}$/;
const BIND_RE = /^[0-9a-f]{64}$/;
// Same set as lib/mcp-request-auth.ts UNSAFE_NAME_CHARS / McpAlwaysAllowStore.
// eslint-disable-next-line no-control-regex
const UNSAFE_LABEL_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;
const RULE_KEYS = new Set(['id', 'principal', 'op', 'target', 'bind', 'label', 'createdAt', 'actionPolicyPin']);

export type AlwaysAllowRule = {
  id: string;
  principal: string;
  op: TypedOp;
  target: string;
  /** sha256 hex of the target's security-relevant definition; absent = any. */
  bind?: string;
  /** Display only, never used for matching. */
  label: string;
  createdAt: number;
  /** Present only after explicit consent to actions, pinned to the verified policy. */
  actionPolicyPin?: string;
};

export type AlwaysAllowStatus = {
  status: 'empty' | 'ok' | 'unreadable';
  rules: AlwaysAllowRule[];
};

const EMPTY: AlwaysAllowStatus = { status: 'empty', rules: [] };
const UNREADABLE: AlwaysAllowStatus = { status: 'unreadable', rules: [] };

export function isTypedOp(op: unknown): op is TypedOp {
  return typeof op === 'string' && (TYPED_OPS as readonly string[]).includes(op);
}

export function isValidAlwaysAllowTarget(op: unknown, target: unknown): boolean {
  return isTypedOp(op) && typeof target === 'string' && TARGET_RES[op].test(target);
}

/**
 * The canonical target a typed op's arguments name, or null when the op can't
 * be always-allowed (unknown / raw op, malformed arguments). Only identifying
 * arguments go into the target; free-form ones never do.
 */
export function normalizeTarget(op: unknown, args: unknown): string | null {
  if (!isTypedOp(op) || !args || typeof args !== 'object' || Array.isArray(args)) return null;
  switch (op) {
    case 'run_agent': {
      const agentId = (args as { agentId?: unknown }).agentId;
      return typeof agentId === 'string' && AGENT_ID_RE.test(agentId) ? `agent:${agentId}` : null;
    }
    case 'service_control': {
      const valid = validateServiceControlArgs(args);
      return valid.ok ? serviceControlRuleTarget(valid.args) : null;
    }
    case 'request_pipeline_refire': {
      const valid = validatePipelineRefireArgs(args);
      return valid.ok ? pipelineRefireRuleTarget(valid.args) : null;
    }
    case 'put_stream_feed':
      // Fixed target; the feed itself never enters the rule.
      return 'stream-feed';
    case 'apply_staged_env_secret': {
      // The allow-listed name only; the digest and size never enter the rule.
      const name = (args as { name?: unknown }).name;
      return typeof name === 'string' && /^env-secret:(AIDB_API_KEY|LOCAL_LLM_API_KEY)$/.test(`env-secret:${name}`) ? `env-secret:${name}` : null;
    }
    case 'put_agent_definition': {
      // mode + agentId only; the definition itself never enters the rule.
      const valid = validatePutAgentDefinitionArgs(args);
      return valid.ok ? agentDefinitionRuleTarget(valid.args) : null;
    }
    case 'put_file':
      // The target is the REAL parent dir, known only after native resolves
      // the path (lib/mcp-put-file.ts putFileRuleTarget); never from the args.
      return null;
    default:
      return null;
  }
}

/** The unique key of a rule: principal ␀ op ␀ target. */
export function ruleKey(principal: string, op: string, target: string): string {
  return `${principal}\u0000${op}\u0000${target}`;
}

function isValidRule(r: AlwaysAllowRule): boolean {
  return (
    RULE_ID_RE.test(r.id)
    && isValidPrincipalFor(r.op, r.principal)
    && isValidAlwaysAllowTarget(r.op, r.target)
    && (r.bind === undefined || BIND_RE.test(r.bind))
    && (r.actionPolicyPin === undefined || (r.bind !== undefined && (r.actionPolicyPin === 'absent' || BIND_RE.test(r.actionPolicyPin))))
    && r.label.length <= MAX_LABEL_CHARS
    && !UNSAFE_LABEL_CHARS.test(r.label)
    && Number.isSafeInteger(r.createdAt)
    && r.createdAt >= 0
  );
}

/**
 * Parses the native status JSON (mcpAlwaysAllowList / Remove). Strict, like
 * the native decode: anything malformed — a raw op, a bad field, an unknown
 * key, a duplicate id or key, too many rules — makes the whole result
 * `unreadable` with NO rules. Never throws.
 */
export function parseAlwaysAllowStatus(raw: unknown): AlwaysAllowStatus {
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return UNREADABLE;
    const { version, status, rules } = o as { version?: unknown; status?: unknown; rules?: unknown };
    if (version !== ALWAYS_ALLOW_STATUS_VERSION || !Array.isArray(rules) || rules.length > MAX_RULES) return UNREADABLE;
    if (status === 'unreadable') return UNREADABLE;
    if (status !== 'empty' && status !== 'ok') return UNREADABLE;
    const out: AlwaysAllowRule[] = [];
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const r of rules) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return UNREADABLE;
      if (Object.keys(r).some((k) => !RULE_KEYS.has(k))) return UNREADABLE;
      const { id, principal, op, target, bind, label, createdAt, actionPolicyPin } = r as Record<string, unknown>;
      if (typeof id !== 'string' || typeof principal !== 'string' || typeof target !== 'string') return UNREADABLE;
      if (typeof label !== 'string' || typeof createdAt !== 'number' || !isTypedOp(op)) return UNREADABLE;
      if (bind !== undefined && typeof bind !== 'string') return UNREADABLE;
      const rule: AlwaysAllowRule = { id, principal, op, target, label, createdAt };
      if (bind !== undefined) rule.bind = bind as string;
      if (actionPolicyPin !== undefined) {
        if (typeof actionPolicyPin !== 'string') return UNREADABLE;
        rule.actionPolicyPin = actionPolicyPin;
      }
      if (!isValidRule(rule)) return UNREADABLE;
      const key = ruleKey(principal, op, target);
      if (ids.has(id) || keys.has(key)) return UNREADABLE;
      ids.add(id);
      keys.add(key);
      out.push(rule);
    }
    if (out.length === 0) return EMPTY;
    return { status: 'ok', rules: out };
  } catch {
    return UNREADABLE;
  }
}

/**
 * The match decision, mirrored from McpAlwaysAllowStore.findMatch (for
 * display and tests; the request path asks native). A rule with a bind
 * matches only that bind; one without matches any. Invalid inputs match
 * nothing.
 */
export function findAlwaysAllowMatch(
  rules: readonly AlwaysAllowRule[],
  principal: string,
  op: string,
  target: string,
  bind: string | null,
): AlwaysAllowRule | null {
  if (!isValidPrincipalFor(op, principal) || !isValidAlwaysAllowTarget(op, target)) return null;
  if (bind !== null && !BIND_RE.test(bind)) return null;
  return rules.find((r) => r.principal === principal && r.op === op && r.target === target
    && (r.bind === undefined || r.bind === bind)) ?? null;
}

/** First 8 characters of the principal's id (origin prefix dropped): the client ID shown in Settings. */
export function clientIdLabel(principal: string): string {
  const parsed = parseIngressPrincipal(principal);
  return (parsed ? parsed.id : principal).slice(0, 8);
}

/** Where a rule's principal comes from, for the Settings list (MCP client or the verified launcher). */
export function ruleOrigin(principal: string): IngressOriginName | null {
  return parseIngressPrincipal(principal)?.origin ?? null;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * The principal scripts/shelly-mcp-server.js derives for a token
 * (createMcpHandler: sha256Hex("shelly-mcp-principal:" + token).slice(0, 32)).
 */
export async function mcpPrincipalForToken(token: string, sha256: Sha256): Promise<string> {
  const digest = await sha256(utf8(`shelly-mcp-principal:${token}`));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// ── Native wrappers ────────────────────────────────────────────────────────

/** Every rule as stored; `empty` on builds without the store. */
export async function listMcpAlwaysAllowRules(): Promise<AlwaysAllowStatus> {
  if (!TerminalEmulator.mcpAlwaysAllowList) return EMPTY;
  return parseAlwaysAllowStatus(await TerminalEmulator.mcpAlwaysAllowList().catch(() => null));
}

/** True only when native confirms a matching rule. False on any doubt. */
export async function mcpAlwaysAllowMatches(
  principal: string,
  op: string,
  target: string,
  bind: string | null,
): Promise<boolean> {
  if (!TerminalEmulator.mcpAlwaysAllowMatch) return false;
  if (!MCP_PRINCIPAL_RE.test(principal) || !isValidAlwaysAllowTarget(op, target)) return false;
  if (bind !== null && !BIND_RE.test(bind)) return false;
  try {
    return (await TerminalEmulator.mcpAlwaysAllowMatch(principal, op, target, bind)) === true;
  } catch {
    return false;
  }
}

export type AlwaysAllowAddResult = {
  ok: boolean;
  code: 'added' | 'replaced' | 'invalid' | 'full' | 'failed' | 'unavailable';
  id?: string;
};

/**
 * ONLY for the MCP bridge after a human "always allow" tap won the approval.
 * Never call it from Settings, chat, a file, an agent or anything an MCP
 * client controls.
 */
export async function addMcpAlwaysAllowRule(
  principal: string,
  op: string,
  target: string,
  bind: string | null,
  label: string,
  actionPolicyPin: string | null = null,
  callId?: string,
): Promise<AlwaysAllowAddResult> {
  if (!TerminalEmulator.mcpAlwaysAllowAdd) return { ok: false, code: 'unavailable' };
  if (!MCP_PRINCIPAL_RE.test(principal) || !isValidAlwaysAllowTarget(op, target)) return { ok: false, code: 'invalid' };
  if (bind !== null && !BIND_RE.test(bind)) return { ok: false, code: 'invalid' };
  try {
    const add = TerminalEmulator.mcpAlwaysAllowAdd;
    const res = JSON.parse(await (callId
      ? add(principal, op, target, bind, label, actionPolicyPin, callId)
      : add(principal, op, target, bind, label, actionPolicyPin)));
    const codes = ['added', 'replaced', 'invalid', 'full', 'failed'];
    const code = codes.includes(res?.code) ? res.code : 'failed';
    const ok = res?.ok === true && (code === 'added' || code === 'replaced') && typeof res.id === 'string';
    return ok ? { ok, code, id: res.id } : { ok: false, code: code === 'added' || code === 'replaced' ? 'failed' : code };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

/** Settings revoke. `ok: false` when native did not confirm. */
export async function removeMcpAlwaysAllowRules(ids: string[]): Promise<AlwaysAllowStatus & { ok: boolean }> {
  if (!TerminalEmulator.mcpAlwaysAllowRemove) return { ...EMPTY, ok: false };
  try {
    const raw = await TerminalEmulator.mcpAlwaysAllowRemove(ids);
    const ok = (() => {
      try {
        return JSON.parse(raw)?.ok === true;
      } catch {
        return false;
      }
    })();
    logInfo('McpAlwaysAllow', `revoked ${ids.length} rule(s) ok=${ok}`);
    return { ...parseAlwaysAllowStatus(raw), ok };
  } catch (e) {
    logWarn('McpAlwaysAllow', 'revoke failed', e);
    return { ...(await listMcpAlwaysAllowRules()), ok: false };
  }
}

/**
 * Token cascade: keeps only `principal`'s rules; null removes every rule.
 * True only when the native store confirms the purge.
 */
export async function purgeMcpAlwaysAllowRulesExcept(principal: string | null): Promise<boolean> {
  if (!TerminalEmulator.mcpAlwaysAllowPurgeExcept) return false;
  if (principal !== null && !MCP_PRINCIPAL_RE.test(principal)) return false;
  try {
    return (await TerminalEmulator.mcpAlwaysAllowPurgeExcept(principal)) === true;
  } catch {
    return false;
  }
}

/**
 * Token cascade, step 2 (after the new token is saved): removes any rule not
 * keyed to the new token's principal — e.g. one a call that raced the lock
 * added under the old token. Throws when not confirmed.
 */
export async function purgeMcpAlwaysAllowRulesForNewToken(token: string, sha256: Sha256): Promise<void> {
  const principal = await mcpPrincipalForToken(token, sha256);
  if (!(await purgeMcpAlwaysAllowRulesExcept(principal))) {
    throw new Error('could not confirm that always-allow rules of other MCP tokens were removed');
  }
}
