/**
 * lib/mcp-server-bridge.ts — RN-side half of the MCP server's file-queue IPC.
 *
 * scripts/shelly-mcp-server.js runs as a separate Node process (spawned by
 * MCPBridge.kt) and can't reach RN's JS state directly, so it writes a
 * tool-call request file to $HOME/.shelly-mcp-queue/requests/<callId>.json
 * and polls for .../results/<callId>.json.
 *
 * The read-only tools are scoped to data the user already exposed through
 * Shelly's own UI (registered agents, Sidebar repo paths; terminal session
 * transcripts only with mcpReadTerminalEnabled), non-identifying device
 * status (device_status), and — only with mcpDiagnosticsEnabled — Shelly's
 * own redacted log lines (read_logs) and its settings with every
 * secret-named setting withheld (get_settings). Nothing here writes a
 * setting: MCP has no settings-write tool. run_command / write_file
 * are gated by mcpExecEnabled, then by the agent gate as an untrusted
 * (tainted) request (lib/mcp-ingress-gate.ts: a deny — policy-write, the
 * strict agents-dir / shared_prefs form, CRITICAL, a POLICY-001 user deny
 * rule — is refused without asking), and then by an on-device approval tap
 * (requestApproval below) that a gate allow never skips. write_file is
 * checked on the real path (symlinks followed) before and after the tap.
 * Always decided HERE, never by the MCP peer; the node server also hides
 * the tools whose setting is off, but that is not relied on.
 *
 * Queue requests are authenticated (Inc 2): the server signs each one with
 * the per-start bridge key (lib/mcp-request-auth.ts); a file without a valid
 * MAC is dropped and logged, never run and never answered. Every verified
 * request is external (tainted) input; the approval modal says it came from
 * MCP, with the principal and the client's self-reported name. An approved
 * run_command runs with SHELLY_INGRESS* exported and inside a recorded window
 * (lib/mcp-ingress-origin.ts), so a `shelly agent add` it starts is marked.
 *
 * Protocol-era agnostic: this side only sees one request file per tool
 * call. Whether the peer is a legacy (initialize/session) client holding
 * one POST open, or a 2026-07-28 client that the server defers via MRTR
 * (InputRequiredResult + requestState retries), is handled entirely in
 * scripts/shelly-mcp-server.js — an MRTR retry re-attaches to the same
 * pending call and never writes a second request file, so the approval
 * modal can't be shown (or a command run) twice for one logical call.
 *
 * Typed operations (run_agent / get_run_result, mcpTypedOpsEnabled): see
 * runAgentTool below for the deny order (plan "typed MCP operations",
 * section (b)) and lib/mcp-typed-ops.ts for the pure parts. A run_agent
 * always-allow rule is written only after the explicit action-consent tap.
 * New rules bind both the definition and RN-evaluated sealed policy snapshot;
 * native verifies them again at acceptance and start. Legacy rules remain
 * dialog-only. See docs/mcp-agent-action-consent.md.
 * This is the foreground path: it still needs RN to drain the queue.
 * run_command / write_file arrive here only by the native McpRawToolConsumer's
 * handoff (with a single-use token) while "MCP: Run without approval" is off;
 * with it on, native runs them headless after the same gate (lib/mcp-raw-gate.ts).
 */

import * as FileSystem from 'expo-file-system/legacy';
import { useAgentStore } from '@/store/agent-store';
import { useSidebarStore } from '@/store/sidebar-store';
import { useSettingsStore } from '@/store/settings-store';
import { useTerminalStore } from '@/store/terminal-store';
import { useMcpApprovalStore, type McpApprovalDecision, type McpApprovalRequest } from '@/store/mcp-approval-store';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { execCommand } from '@/hooks/use-native-exec';
import { evaluateMcpCommand, gateCommandWithCwd, gateWriteCommand, resolveWriteTarget, shellQuote, type McpShellRunner } from '@/lib/mcp-ingress-gate';
import { getCachedUserPolicy, getCachedUserPolicyPin, loadUserPolicy, type LoadedUserPolicy } from '@/lib/agent-user-policy-store';
import { t } from '@/lib/i18n';
import { commandApprovalCopy } from '@/lib/mcp-approval-copy';
import { logError, logInfo } from '@/lib/debug-logger';
import { getDebugLogEntries } from '@/lib/debug-log-buffer';
import { redactSecretsText } from '@/lib/redact-secrets';
import { recordMcpHandoffConsumed, recordMcpLockApprovalConsumed, verifyMcpHandoffToken, verifyMcpLockApproval, verifyMcpRequest, type McpVerifiedRequest } from '@/lib/mcp-request-auth';
import {
  addMcpAlwaysAllowRule,
  findAlwaysAllowMatch,
  listMcpAlwaysAllowRules,
  mcpAlwaysAllowMatches,
  normalizeTarget,
  purgeMcpAlwaysAllowRulesExcept,
} from '@/lib/mcp-always-allow';
import {
  agentBindingHash,
  agentDefinitionRuleTarget,
  buildRunResultResponse,
  PUT_AGENT_DEFINITION_OP,
  validatePutAgentDefinitionArgs,
  classifyRunAgentDeny,
  declaredActions,
  findIdempotentTicket,
  isTerminalRunState,
  liveRunCount,
  MAX_LIVE_RUNS_PER_PRINCIPAL,
  parseRunTicket,
  parseRunTicketList,
  RUN_OUTPUT_MAX_BYTES,
  RUN_RESULT_POLL_MS,
  TYPED_OPS_DISABLED_MESSAGE,
  TYPED_REQUEST_DEADLINE_MS,
  validateGetRunResultArgs,
  validatePutFileArgs,
  validateRunAgentArgs,
  type McpRunTicket,
  type TypedOpErrorCode,
  type TypedOpRefusal,
} from '@/lib/mcp-typed-ops';
import {
  defaultAgentDefinitionDeps,
  executePutAgentDefinition,
  rememberAgentDefinition,
  rememberedAgentDefinition,
  type AgentDefinitionResult,
} from '@/lib/mcp-agent-definition';
import { ARTICLE_PIPELINE_FILE_MAX_BYTES } from '@/lib/agent-article-pipeline-file';
import {
  parseStreamFeedStoreResult, STREAM_FEED_OP, STREAM_FEED_TARGET, validateStreamFeedArgs,
  type StreamFeedStoreFailureCode,
} from '@/lib/mcp-stream-feed';
import {
  ENV_SECRET_OP, envSecretTarget, isEnvSecretName, parseEnvSecretResult, validateEnvSecretArgs,
} from '@/lib/mcp-env-secret';
import {
  parsePutFileResolve, parsePutFileWriteResult, PUT_FILE_AUDIT_KIND, PUT_FILE_OP, putFileRuleLabel,
} from '@/lib/mcp-put-file';
import { sha256HexOfBytes } from '@/lib/sha256';
import {
  parseServiceControlResult, SERVICE_FAILURE_CODES, serviceControlRuleBind, serviceControlRuleLabel,
  serviceControlRuleTarget, validateServiceControlArgs, type ServiceControlErrorCode,
} from '@/lib/mcp-service-control';
import { prepareInstallExecution, type InstallExecutionGate } from '@/lib/mcp-install-execution';
import {
  AUDIT_AGENT_ID_RE, PIPELINE_CONFIG_ERRORS, PIPELINE_CONFIG_NATIVE_ERROR, preparePipelineConfig,
  type PipelineConfigErrorCode, type PipelineConfigRead,
} from '@/lib/mcp-pipeline-config-prepare';
import {
  isPipelineRefireAccepted, parsePipelineRefireResult, pipelineRefireRuleBind, pipelineRefireRuleLabel,
  pipelineRefireRuleTarget, validatePipelineRefireArgs, type PipelineRefireErrorCode,
} from '@/lib/mcp-pipeline-refire';
import type { Agent } from '@/store/types';
import { beginMcpExecWindow, endMcpExecWindow, MCP_SHELLY_LAZY_FN, mcpIngressEnvPrefix, noteRequestSeenInWindow } from '@/lib/mcp-ingress-origin';
import { turnOffMcpSkipApproval } from '@/lib/mcp-skip-approval';
import { isApproveAllWithoutAskingOn, turnOffApproveAll } from '@/lib/approve-all-without-asking';
// Compiled into the JS bundle; CI rewrites it before the Gradle build (same
// pattern as optional-packs-pins.json).
import bundleFingerprintJson from '@/lib/bundle-fingerprint.json';

const QUEUE_DIR = `${FileSystem.documentDirectory}home/.shelly-mcp-queue`;
const REQUESTS_DIR = `${QUEUE_DIR}/requests`;
const RESULTS_DIR = `${QUEUE_DIR}/results`;
const POLL_INTERVAL_MS = 500;

type McpIngress = McpVerifiedRequest['ingress'];

// The per-start bridge key (hooks/use-mcp-server-bridge.ts). null = the
// server is not running from this JS context: every request is refused.
let bridgeKey: string | null = null;

/** Set before each server start, cleared when it stops. Never logged. */
export function setMCPBridgeKey(key: string | null): void {
  bridgeKey = key;
}

const expoRequestSha256: Sha256 = async (data) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Crypto = require('expo-crypto');
  return new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, data));
};
let requestSha256: Sha256 = expoRequestSha256;

/** Test hook (Jest has no expo-crypto digest). */
export function __setMCPRequestSha256ForTests(fn: Sha256 | null): void {
  requestSha256 = fn ?? expoRequestSha256;
}

const EXEC_DISABLED_ERROR = 'exec/write tools are disabled (Settings → Agents → MCP: Allow exec/write)';

// KEEP IN SYNC: McpRawToolDecision.kt STOP_ALL_ERROR / STOP_ALL_KILLED_ERROR.
const STOP_ALL_ERROR = 'all agents are stopped (STOP-ALL is on)';
const STOP_ALL_KILLED_ERROR = 'the command was stopped by STOP-ALL before it finished; it may have run in part';

/** The refusal for run_command / write_file while STOP-ALL is on; an unreadable state counts as on. */
async function stopAllRefusal(): Promise<ToolResult | null> {
  const halted = await TerminalEmulator.ingressHalted().catch(() => true);
  return halted === false ? null : { ok: false, error: STOP_ALL_ERROR, code: 'halted' };
}

function execEnabled(): boolean {
  return useSettingsStore.getState().settings.mcpExecEnabled === true;
}

/**
 * run_command / write_file reach RN only by the native McpRawToolConsumer's
 * handoff, which it makes only while the native "MCP: Run without approval"
 * switch is OFF (with it ON, native runs the call itself, headless, after the
 * same gate). So here the tap is always asked: the mcpSkipApproval setting is
 * only a mirror of that native switch (lib/mcp-skip-approval.ts) and is not
 * read here.
 */
async function approveRawTool(
  request: Omit<ApprovalRequestInput, 'alwaysAllowable'>,
  _callId: string,
  deadlineMs: number,
): Promise<{ decision: McpApprovalDecision; timedOut: boolean }> {
  // Never longer than the client waits: a late tap would run a command whose
  // caller was already told it timed out. The clock is read again after the
  // tap because RN timers pause in the background.
  const budgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
  if (!(budgetMs > 0)) return { decision: 'deny', timedOut: true };
  const answer = await requestApprovalDetailed(request, budgetMs);
  return Date.now() > deadlineMs ? { decision: 'deny', timedOut: true } : answer;
}

const RAW_EXPIRED_ERROR = 'the request expired before it could run';

/**
 * How long an approved run_command may run: the client's value (default 30 s),
 * ending 3 s before the client stops waiting; null when under 1 s is left.
 * KEEP IN SYNC: McpRawToolDecision.effectiveTimeoutMs. Exported for tests.
 */
export function rawCommandTimeoutMs(requested: unknown, deadlineMs: number, nowMs: number): number | null {
  const asked = typeof requested === 'number' && requested > 0 ? requested : 30_000;
  const ms = Math.min(asked, 90_000, deadlineMs - nowMs - 3_000);
  return ms >= 1_000 ? ms : null;
}

const RAW_AUDIT_FAILED_ERROR = 'not run: the audit line could not be written';

/**
 * The audit trail of one run_command / write_file handled here, in the shape
 * McpRawToolConsumer.kt writes when it runs them headless. Never the command,
 * path or content: only which tool, the outcome code and the gate's signals.
 */
function rawToolAudit(event: 'mcp_run_command' | 'mcp_write_file', ingress: McpIngress, callId: string) {
  const write = async (kind: string, code: string, signals?: readonly string[]): Promise<boolean> => {
    let ok = false;
    try {
      ok = (await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({
        kind, event, principal: ingress.principal, callId, code, ...(signals?.length ? { signals } : {}),
      }))) === true;
    } catch { /* reported below */ }
    if (!ok) logError('MCPBridge', `audit line not written: ${kind} ${event} ${code}`);
    return ok;
  };
  return {
    refuse: async (code: string, result: ToolResult, signals?: readonly string[]): Promise<ToolResult> => {
      await write('mcp_raw_tool_refused', code, signals);
      return result;
    },
    /** Written before the call runs: false means it must not run. */
    executing: () => write('mcp_raw_tool_executing', 'approved_by_user'),
    done: async (code: 'ok' | 'failed' | 'halted', result: ToolResult): Promise<ToolResult> => {
      await write('mcp_raw_tool_done', code);
      return result;
    },
  };
}

/**
 * The approval step of update_pipeline_config / update_delivery_script /
 * stage_install (approval every time; no rule, no "Skip all approvals").
 * An approval the owner already gave on the lock screen for THIS callId
 * (McpLockScreenApprovalActivity.kt -> `lock-approvals/<callId>`, verified,
 * single use) is honoured without a second tap and audited
 * `approved_on_lock_screen`; otherwise the dialog is shown, waiting up to the
 * request's approval deadline (INSTALL_CLASS_PRE_APPROVAL_MS from receipt).
 */
async function approveInstallClassTool(
  request: Omit<ApprovalRequestInput, 'alwaysAllowable'>,
  callId: string,
  deadlineMs: number,
  audit: (code: string) => Promise<void>,
): Promise<McpApprovalDecision> {
  // A lock-screen approval has no prepared consent details to show.
  if (!request.webSearchChangedPipelineIds?.length && await consumeLockScreenApproval(callId, request.kind, deadlineMs)) {
    await audit('approved_on_lock_screen');
    return 'once';
  }
  const remaining = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : installApprovalTimeoutMs;
  return (await requestApprovalDetailed(request, remaining, installApprovalTimeoutMs, callId)).decision;
}

/** When a tap for an install-class op stops counting: the approval deadline. */
function installApprovalExpiresAt(deadlineMs: number): number {
  return Number.isFinite(deadlineMs) ? deadlineMs : Date.now() + installApprovalTimeoutMs;
}

function installExecutionGate(epoch: number, callId: string): InstallExecutionGate {
  return {
    isRevoked: () => epoch !== queueEpoch,
    halted: async () => (await TerminalEmulator.ingressInstallGate(callId)) !== null,
    execEnabled,
    now: () => Date.now(),
  };
}

export const LOCK_APPROVALS_DIR = `${QUEUE_DIR}/lock-approvals`;

async function consumeLockScreenApproval(callId: string, tool: string, deadlineMs: number): Promise<boolean> {
  if (!Number.isFinite(deadlineMs)) return false;
  const uri = `${LOCK_APPROVALS_DIR}/${callId}`;
  let content: string;
  try {
    content = await FileSystem.readAsStringAsync(uri);
  } catch {
    return false; // none (the usual case)
  }
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    return false; // not consumed: refuse rather than leave it reusable
  }
  if (!(await verifyMcpLockApproval(content, bridgeKey, callId, tool, deadlineMs, Date.now(), requestSha256))) {
    logError('MCPBridge', `ignored an invalid lock-screen approval for call ${callId.slice(0, 8)}`);
    return false;
  }
  return recordMcpLockApprovalConsumed(callId, deadlineMs - INSTALL_CLASS_PRE_APPROVAL_MS);
}

const DIAGNOSTICS_DISABLED_ERROR = 'is disabled (Settings → Agents → MCP: Allow diagnostics)';

function diagnosticsEnabled(): boolean {
  return useSettingsStore.getState().settings.mcpDiagnosticsEnabled === true;
}

// ── Redaction for diagnostics output ─────────────────────────────────────
//
// redactSecretsText (lib/redact-secrets.ts) only knows a list of key
// formats. Text leaving the device over MCP gets these extra, shape-based
// passes too (Codex review, 2026-11-15): credentials in URLs, Bearer /
// Basic headers, secret-named key=value / key: value / JSON fields, and
// Telegram bot tokens. Over-redacting a log line is the safe direction.
// `pass[-_.]?w` also catches pass-word / pass_word / pass.word (2026-11-15
// Codex review); `pwd` and `passphrase` are listed on their own.
const SECRET_NAME = '[A-Za-z0-9_.-]*(?:token|key|secret|pass[-_.]?w|pwd|passphrase|credential|auth|cookie|bearer|session|signature)[A-Za-z0-9_.-]*';
const MCP_EXTRA_REDACTIONS: Array<[RegExp, string]> = [
  // scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<redacted>@'],
  // "secretName": "value"
  [new RegExp(`("${SECRET_NAME}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"<redacted>"'],
  // Authorization: Bearer xxx / Basic xxx
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <redacted>'],
  // Cookie: / Set-Cookie: — the whole header value to end of line (every
  // pair after the first `;` too). Runs before the key=value pass so that
  // pass sees `<redacted>` and leaves it.
  [/\b((?:Set-)?Cookie[ \t]*:[ \t]*)(?!<redacted)[^\r\n]*/gi, '$1<redacted>'],
  // secretName=value (query strings, env lines) and secretName: value
  // (headers). The value is a single- or double-quoted string (an
  // unterminated quote runs to end of line) or a bare run of characters.
  // The lookahead skips only a quoted value that is exactly a redaction
  // marker (an earlier pass's whole output, e.g. the JSON pass above) —
  // a value that merely STARTS with a marker (a known-format key that
  // redactSecretsText replaced, with more secret text after it) is still
  // consumed whole (Codex re-review, 2026-11-15).
  [new RegExp(`\\b(${SECRET_NAME})(\\s*[=:]\\s*)(?!['"]<redacted(?::[^'">]*)?>['"])(?:'[^'\\r\\n]*'?|"(?:[^"\\\\\\r\\n]|\\\\.)*"?|[^\\s&"',;#)]+)`, 'gi'), '$1$2<redacted>'],
  // Telegram bot token (123456789:AA…), including inside a URL path
  // (…/bot123456789:AA…/…): there the digits follow a letter, so a leading
  // \b would never match — anchor on the start or a non-digit instead.
  [/(^|[^\d])\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '$1<redacted:bot token>'],
];

/** redactSecretsText plus the shape-based passes above. Exported for tests. */
export function redactForMcp(text: string): string {
  let out = redactSecretsText(text);
  for (const [re, replacement] of MCP_EXTRA_REDACTIONS) out = out.replace(re, replacement);
  return out;
}

// ── read_logs ────────────────────────────────────────────────────────────

export const READ_LOGS_DEFAULT_LIMIT = 200;
export const READ_LOGS_MAX_LIMIT = 1000;
export const READ_LOGS_DEFAULT_BYTES = 32 * 1024;
/** Hard cap on the text read_logs returns, whatever the caller asks for. */
export const READ_LOGS_MAX_BYTES = 64 * 1024;
const LOGCAT_TIMEOUT_MS = 10_000;
// logcat holds whatever any code in the process printed, so only these
// Shelly tags are read (`-s` silences every other tag), and ReactNativeJS
// only for lines debug-logger wrote (`[Shelly][`). Every line is redacted
// again here. AndroidRuntime is limited to errors (this process's crashes).
export const LOGCAT_TAGS = [
  'ReactNativeJS:V',
  'AndroidRuntime:E',
  'MCPBridge:V',
  'HomeInitializer:V',
  'LibExtractor:V',
  'ShellyExec:V',
  'ShellyPTY:V',
  'TerminalEmulator:V',
  'TerminalSessionService:V',
  'AgentRuntime:V',
  'DeviceStatusBridge:V',
  'AppInfoSnapshot:V',
];

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Newest `limit` lines, then oldest lines dropped until the joined text fits
 * in `maxBytes` (a single line longer than that is cut). Exported for tests.
 */
export function capLogLines(lines: string[], limit: number, maxBytes: number): { text: string; returned: number; truncated: boolean } {
  let picked = lines.slice(-limit);
  let truncated = picked.length < lines.length;
  let size = 0;
  const kept: string[] = [];
  for (let i = picked.length - 1; i >= 0; i--) {
    const add = utf8Length(picked[i]) + (kept.length ? 1 : 0);
    if (size + add > maxBytes) {
      truncated = true;
      if (kept.length === 0) {
        // Cut the newest line itself (by characters, then re-check bytes).
        let cut = picked[i].slice(0, maxBytes);
        while (utf8Length(cut) > maxBytes) cut = cut.slice(0, -1);
        kept.unshift(cut);
      }
      break;
    }
    size += add;
    kept.unshift(picked[i]);
  }
  picked = kept;
  return { text: picked.join('\n'), returned: picked.length, truncated };
}

/** Keeps the Shelly lines of `logcat -v threadtime` output, redacted. Exported for tests. */
export function filterLogcatLines(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('--------- beginning of')) continue;
    // threadtime: "MM-DD HH:MM:SS.mmm  PID  TID L TAG     : message"
    const m = /^\S+\s+\S+\s+\d+\s+\d+\s+[VDIWEF]\s+(.+?)\s*:\s(.*)$/.exec(line);
    if (!m) continue;
    const tag = m[1];
    if (tag === 'ReactNativeJS' && !m[2].startsWith('[Shelly][') && !m[2].startsWith("'[Shelly][")) continue;
    if (!LOGCAT_TAGS.some((t) => t.slice(0, t.indexOf(':')) === tag)) continue;
    out.push(redactForMcp(line));
  }
  return out;
}

/** read_logs source "app": the in-memory log, one redacted line per entry. */
function appLogLines(): string[] {
  // Already redacted when logged (lib/debug-logger.ts); redacted again in
  // case a pattern was added since.
  return getDebugLogEntries().map((e) => redactForMcp(`${new Date(e.ts).toISOString()} ${e.level.toUpperCase()} ${e.line}`));
}

async function readLogs(args: Record<string, unknown>): Promise<ToolResult> {
  const source = args.source === undefined ? 'app' : args.source;
  if (source !== 'app' && source !== 'logcat') return { ok: false, error: 'source must be "app" or "logcat"' };
  const limit = clampInt(args.limit, READ_LOGS_DEFAULT_LIMIT, 1, READ_LOGS_MAX_LIMIT);
  const maxBytes = clampInt(args.maxBytes, READ_LOGS_DEFAULT_BYTES, 256, READ_LOGS_MAX_BYTES);
  let lines: string[];
  if (source === 'app') {
    lines = appLogLines();
  } else {
    // Own-process logcat: an app may read its own uid's log without
    // READ_LOGS. Fetch more than `limit` because the tag filter drops lines.
    try {
      const r = await execCommand(`logcat -d -v threadtime -t ${Math.min(limit * 4, 4000)} -s ${LOGCAT_TAGS.join(' ')}`, LOGCAT_TIMEOUT_MS);
      if (r.exitCode !== 0) {
        return { ok: false, error: `logcat is not readable from the app (exit ${r.exitCode}): ${redactForMcp((r.stderr || '').slice(0, 300))}` };
      }
      lines = filterLogcatLines(r.stdout);
    } catch (e) {
      return { ok: false, error: `logcat is not readable from the app: ${redactForMcp(e instanceof Error ? e.message : String(e))}` };
    }
  }
  const capped = capLogLines(lines, limit, maxBytes);
  return { ok: true, data: { source, lines: capped.returned, truncated: capped.truncated, text: capped.text } };
}

// ── read_agent_audit / read_article_history (queue fallback) ─────────────
//
// The MCP server answers these itself from a verified snapshot
// (scripts/shelly-mcp-server.js readAgentAudit / readArticleHistory); this is
// the fallback when it has none. Same caps, validation and answer shape —
// the constants must match the server's.

export const AUDIT_TAIL_READ_BYTES = 256 * 1024;
export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 500;
export const AUDIT_DEFAULT_BYTES = 32 * 1024;
const AUDIT_MIN_BYTES = 256;
export const AUDIT_MAX_BYTES = 64 * 1024;
export const ARTICLE_HISTORY_READ_MAX_BYTES = 64 * 1024;
const ARTICLE_HISTORY_STREAM_RE = /^[a-z0-9-]{1,40}$/;
const AGENT_LOGS_PARTS = ['.shelly', 'agents', 'logs'];
const AGENT_LOG_READ_TIMEOUT_MS = 10_000;
// Must match scripts/shelly-mcp-server.js (see projectAuditLine there).
const ARTICLE_HISTORY_MAX_ENTRIES = 30;
const ARTICLE_HISTORY_TITLE_MAX_CHARS = 160;
const ARTICLE_HISTORY_URL_MAX_CHARS = 500;
export const AUDIT_STRING_KEYS: ReadonlySet<string> = new Set(['ts', 'kind', 'event', 'agentId', 'status', 'actionType', 'toolType', 'target', 'code', 'effect', 'origin', 'phase', 'engine', 'folder', 'file', 'verified', 'swallowed', 'round', 'stepIndex', 'durationMs']);
export const AUDIT_SCALAR_KEYS: ReadonlySet<string> = new Set(['stepIndex', 'durationMs', 'round', 'bytes', 'schemaVersion', 'exitCode', 'attempt', 'attempts', 'count', 'recorded', 'swallowed', 'draftPresent', 'unattended', 'halted', 'ok', 'lines', 'restarts', 'stepsRun', 'score', 'minScore', 'overall']);
const HISTORY_URL_CHARS_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const HISTORY_URL_HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;
const AUDIT_REASON_CODE_RE = /^[a-z0-9_-]{1,40}$/;
const AUDIT_STRING_MAX_CHARS = 200;
const AUDIT_PROBLEMS_MAX = 20;

function isPlainJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Redacted, then cut to `max` code points (never a secret cut in half first). */
function cleanAuditString(v: string, max: number): string {
  const cps = Array.from(redactForMcp(v));
  return cps.length <= max ? cps.join('') : cps.slice(0, max).join('');
}

/**
 * One audit JSONL line projected to explicit allowlists: numbers and booleans
 * only under AUDIT_SCALAR_KEYS / AUDIT_STRING_KEYS; strings only under
 * AUDIT_STRING_KEYS (capped, redacted); `reason` only when it is a code;
 * `problems` only as an array of strings. Every other key is dropped and only
 * counted (`omittedCount`), never named. Unparseable or non-object lines
 * become { unparsed: true }. Pure; must match the server's. Exported for tests.
 */
export function projectAuditLine(line: string): Record<string, unknown> {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return { unparsed: true };
  }
  if (!isPlainJsonObject(obj)) return { unparsed: true };
  const out: Record<string, unknown> = {};
  let omittedCount = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') && (AUDIT_SCALAR_KEYS.has(k) || AUDIT_STRING_KEYS.has(k))) {
      out[k] = v;
    } else if (typeof v === 'string' && AUDIT_STRING_KEYS.has(k)) {
      out[k] = cleanAuditString(v, AUDIT_STRING_MAX_CHARS);
    } else if (k === 'reason' && typeof v === 'string' && AUDIT_REASON_CODE_RE.test(v)) {
      out[k] = v;
    } else if (k === 'problems' && Array.isArray(v) && v.every((p) => typeof p === 'string')) {
      out[k] = (v as string[]).slice(0, AUDIT_PROBLEMS_MAX).map((p) => cleanAuditString(p, AUDIT_STRING_MAX_CHARS));
    } else {
      omittedCount += 1;
    }
  }
  if (omittedCount) out.omittedCount = omittedCount;
  return out;
}

// The broker view only exposes the fixed local LLM ref and numeric observations.
function projectLocalLlmAuditLine(line: string): Record<string, unknown> | null {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainJsonObject(row) || row.kind !== 'http.request' || row.authRef !== 'local-llm') return null;
  const out: Record<string, unknown> = { kind: row.kind, authRef: row.authRef };
  if (typeof row.ts === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.ts)) out.ts = row.ts;
  if (typeof row.status === 'number' && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599) out.status = row.status;
  if (typeof row.ok === 'boolean') out.ok = row.ok;
  const cache: Record<string, number> = {};
  if (isPlainJsonObject(row.local_llm_cache)) {
    for (const key of ['cached_tokens', 'cache_n', 'prompt_n', 'prompt_ms']) {
      const value = row.local_llm_cache[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) cache[key] = value;
    }
  }
  if (Object.keys(cache).length) out.local_llm_cache = cache;
  return out;
}

/**
 * scheme://host[:port]/path of an http(s) URL — no userinfo (everything up to
 * the last `@` of the authority is dropped), query or fragment — redacted, or
 * ''. Any character outside printable ASCII URL characters gives ''. Pure;
 * must match the server's. Exported for tests.
 */
export function articleHistoryUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > ARTICLE_HISTORY_URL_MAX_CHARS || !HISTORY_URL_CHARS_RE.test(raw)) return '';
  const m = /^(https?):\/\/([^/?#]*)([^?#]*)/i.exec(raw);
  if (!m) return '';
  const host = m[2].slice(m[2].lastIndexOf('@') + 1);
  if (!HISTORY_URL_HOST_RE.test(host)) return '';
  return redactForMcp(`${m[1].toLowerCase()}://${host}${m[3]}`);
}

export type ProjectedArticleHistory = { version: number | null; entries: { title: string; url: string; date: string }[] };

/**
 * The executor's article history ({version, entries:[{title, url, date}]}),
 * projected to exactly those fields; null when the shape is not that. Pure;
 * must match the server's. Exported for tests.
 */
export function projectArticleHistory(parsed: unknown): ProjectedArticleHistory | null {
  if (!isPlainJsonObject(parsed) || !Array.isArray(parsed.entries)) return null;
  const entries = (parsed.entries as unknown[]).filter(isPlainJsonObject).slice(-ARTICLE_HISTORY_MAX_ENTRIES).map((e) => ({
    title: typeof e.title === 'string' ? cleanAuditString(e.title, ARTICLE_HISTORY_TITLE_MAX_CHARS) : '',
    url: articleHistoryUrl(e.url),
    date: typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : '',
  }));
  return { version: typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? parsed.version : null, entries };
}

/**
 * Shell script that prints one status line — `missing`, `refused`, or
 * `ok <size>` followed by the last `tailBytes` bytes of the file — for
 * <home>/<dirs...>/<name>. Refuses a symlinked or non-directory component and
 * a file that is a symlink, not regular, or has more than one link. The file
 * is opened once (fd 3) and never reopened by name: its /proc/$$/fd/3 link
 * must equal the physical path (`cd -P` of home + the parts), and the link
 * count, size and bytes all come from that descriptor, so a rename of a
 * parent directory between the checks and the open is caught. No
 * /proc/$$/fd → refused. A FIFO swapped in after the `-f` test would block
 * the shell's open (`3<` has no non-blocking form in bash/mksh); that is
 * bounded by AGENT_LOG_READ_TIMEOUT_MS on execCommand, which kills the
 * script and answers an error. Every interpolated value is shell-quoted (and
 * already validated by the caller). Exported for tests.
 */
export function agentLogReadScript(home: string, dirs: string[], name: string, tailBytes: number): string {
  return [
    `h=$(cd -P -- ${shellQuote(home)} 2>/dev/null && pwd -P) || { echo missing; exit 0; }`,
    'd="$h"',
    `for p in ${dirs.map(shellQuote).join(' ')}; do d="$d/$p"; if [ -L "$d" ]; then echo refused; exit 0; fi; if [ ! -e "$d" ]; then echo missing; exit 0; fi; if [ ! -d "$d" ]; then echo refused; exit 0; fi; done`,
    `f="$d/"${shellQuote(name)}`,
    'if [ -L "$f" ]; then echo refused; exit 0; fi',
    'if [ ! -e "$f" ]; then echo missing; exit 0; fi',
    'if [ ! -f "$f" ]; then echo refused; exit 0; fi',
    'if [ ! -d "/proc/$$/fd" ]; then echo refused; exit 0; fi',
    '{',
    '  w=$(readlink "/proc/$$/fd/3") || { echo refused; exit 0; }',
    '  [ "$w" = "$f" ] || { echo refused; exit 0; }',
    '  [ -f "/proc/$$/fd/3" ] || { echo refused; exit 0; }',
    '  n=$(stat -L -c %h "/proc/$$/fd/3") || { echo refused; exit 0; }',
    '  [ "$n" = 1 ] || { echo refused; exit 0; }',
    '  s=$(stat -L -c %s "/proc/$$/fd/3") || { echo refused; exit 0; }',
    '  echo "ok $s"',
    `  tail -c ${Math.max(1, Math.floor(tailBytes))} <&3`,
    '  exit 0',
    '} 3< "$f"',
    'echo refused',
  ].join('\n');
}

type AgentLogRead = { missing: true } | { error: string } | { size: number; body: string };

async function readAgentLogFile(dirs: string[], name: string, tailBytes: number): Promise<AgentLogRead> {
  let r: { stdout: string; stderr: string; exitCode: number };
  try {
    r = await execCommand(agentLogReadScript(homeDir(), dirs, name, tailBytes), AGENT_LOG_READ_TIMEOUT_MS);
  } catch {
    return { error: 'the file could not be read' };
  }
  if (r.exitCode !== 0) return { error: 'the file could not be read' };
  const out = r.stdout || '';
  const nl = out.indexOf('\n');
  const head = (nl < 0 ? out : out.slice(0, nl)).trim();
  if (head === 'missing') return { missing: true };
  const m = /^ok (\d+)$/.exec(head);
  if (!m) return { error: 'refused: not a regular single-link file' };
  return { size: Number(m[1]), body: nl < 0 ? '' : out.slice(nl + 1) };
}

async function readAgentAuditTool(args: Record<string, unknown>): Promise<ToolResult> {
  const agentId = typeof args.agentId === 'string' ? args.agentId : '';
  if (!AUDIT_AGENT_ID_RE.test(agentId)) return { ok: false, error: 'agentId must be an agent id from list_agents' };
  if (!agentSummaries().some((a) => a.id === agentId)) return { ok: false, error: 'agentId is not a registered agent (see list_agents)' };
  if (args.source !== undefined && args.source !== 'plan' && args.source !== 'broker') {
    return { ok: false, error: 'source must be plan or broker' };
  }
  const broker = args.source === 'broker';
  const project = broker ? projectLocalLlmAuditLine : projectAuditLine;
  const limit = clampInt(args.limit, AUDIT_DEFAULT_LIMIT, 1, AUDIT_MAX_LIMIT);
  const maxBytes = clampInt(args.maxBytes, AUDIT_DEFAULT_BYTES, AUDIT_MIN_BYTES, AUDIT_MAX_BYTES);
  const read = await readAgentLogFile([...AGENT_LOGS_PARTS, agentId], broker ? 'agent-driver-audit.jsonl' : 'plan-executor-audit.jsonl', AUDIT_TAIL_READ_BYTES);
  if ('missing' in read) return { ok: false, error: broker ? `no broker audit log for agent ${agentId} yet` : `no audit log for agent ${agentId} yet (it has not run through the plan executor)` };
  if ('error' in read) return { ok: false, error: read.error };
  const partial = read.size > AUDIT_TAIL_READ_BYTES;
  let text = read.body;
  if (partial) {
    const nl = text.indexOf('\n');
    text = nl < 0 ? '' : text.slice(nl + 1);
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '').map(project).filter((row) => row !== null).map((row) => JSON.stringify(row));
  const capped = capLogLines(lines, limit, maxBytes);
  return { ok: true, data: { agentId, lines: capped.returned, truncated: capped.truncated || partial, text: capped.text, untrusted: true } };
}

async function readArticleHistoryTool(args: Record<string, unknown>): Promise<ToolResult> {
  const stream = typeof args.stream === 'string' ? args.stream : '';
  if (!ARTICLE_HISTORY_STREAM_RE.test(stream)) return { ok: false, error: 'stream must match ^[a-z0-9-]{1,40}$' };
  const read = await readAgentLogFile(AGENT_LOGS_PARTS, `article-history-${stream}.json`, ARTICLE_HISTORY_READ_MAX_BYTES + 1);
  if ('missing' in read) return { ok: false, error: `no article history for stream ${stream}` };
  if ('error' in read) return { ok: false, error: read.error };
  if (read.size > ARTICLE_HISTORY_READ_MAX_BYTES || utf8Length(read.body) > ARTICLE_HISTORY_READ_MAX_BYTES) {
    return { ok: false, error: `refused: article history is larger than ${ARTICLE_HISTORY_READ_MAX_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.body);
  } catch {
    return { ok: false, error: 'the article history is not valid JSON' };
  }
  const history = projectArticleHistory(parsed);
  if (!history) return { ok: false, error: 'the article history is not in the expected format' };
  return { ok: true, data: { stream, history, untrusted: true } };
}

// ── get_settings ─────────────────────────────────────────────────────────

/** Setting names whose values are never returned (case-insensitive substring).
 *  A superset of token|key|secret|password|credential, including the
 *  pass-word / pass_word / pwd / passphrase spellings: over-withholding a
 *  harmless setting is the safe direction. */
export const SETTINGS_DENYLIST_RE = /token|key|secret|pass[\s_.-]*w|pwd|passphrase|credential|auth|cookie|bearer/i;
const SETTINGS_MAX_DEPTH = 8;

/**
 * Settings with every secret-named key withheld, at any depth (a nested
 * object such as a per-provider config is filtered the same way). String
 * values are also passed through redactForMcp (URL credentials, secret-named
 * query parameters, key formats). Exported for tests.
 */
export function redactSettingsForMcp(settings: unknown): { settings: Record<string, unknown>; withheldKeys: string[] } {
  const withheld: string[] = [];
  const walk = (value: unknown, pathPrefix: string, depth: number): unknown => {
    if (typeof value === 'string') return redactForMcp(value);
    if (value === null || typeof value !== 'object') {
      return typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint' ? undefined : value;
    }
    if (depth >= SETTINGS_MAX_DEPTH) return '[omitted: too deep]';
    if (Array.isArray(value)) return value.map((v, i) => walk(v, `${pathPrefix}[${i}]`, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const keyPath = pathPrefix ? `${pathPrefix}.${k}` : k;
      if (SETTINGS_DENYLIST_RE.test(k)) {
        withheld.push(keyPath);
        continue;
      }
      const w = walk(v, keyPath, depth + 1);
      if (w !== undefined) out[k] = w;
    }
    return out;
  };
  const result = walk(settings, '', 0);
  return { settings: result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : {}, withheldKeys: withheld.sort() };
}

/** Bare (no file://) app home, the same form list_repos paths use. */
function homeDir(): string {
  return `${FileSystem.documentDirectory}home`.replace(/^file:\/\//, '');
}

const shellRunner: McpShellRunner = async (script) => {
  const r = await execCommand(script, 10_000);
  return { stdout: r.stdout, exitCode: r.exitCode };
};

/** For read-only checks the approval dialog waits on: not queued behind the
 *  run-log sync that starts whenever Shelly is opened (ExecLanes "approval"). */
const beforeDialogRunner: McpShellRunner = async (script) => {
  const r = await execCommand(script, 10_000, 'approval');
  return { stdout: r.stdout, exitCode: r.exitCode };
};

/** POLICY-001 user rules for the gate. Loaded once (the app keeps the cache
 *  current when the rules change); a failed load means "rules unavailable",
 *  which escalates side effects but never refuses on its own. */
async function userPolicy(): Promise<LoadedUserPolicy | null> {
  const cached = getCachedUserPolicy();
  if (cached) return cached;
  try {
    return await loadUserPolicy(async (cmd) => (await beforeDialogRunner(cmd)).stdout);
  } catch {
    return null;
  }
}

type StreamFeedErrorCode = StreamFeedStoreFailureCode
  | 'disabled' | 'revoked' | 'denied' | 'not_attended' | 'timeout' | 'native_error' | 'target_changed';

/** `code` (typed ops only) is shown by the server as `Error: [<code>] <message>`. */
type ToolResult = { ok: true; data: unknown; agentIds?: string[] } | { ok: false; error: string; code?: TypedOpErrorCode | 'digest_changed' | 'read_failed' | DeliveryScriptErrorCode | PipelineConfigErrorCode | ServiceControlErrorCode | PipelineRefireErrorCode | StreamFeedErrorCode };

const DEFAULT_APPROVAL_TIMEOUT_MS = 90_000;
let approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
// update_pipeline_config / update_delivery_script / stage_install: the dialog
// waits up to the request's approval deadline (owner decision 2026-11-29: 5 min).
let installApprovalTimeoutMs = 300_000;

/** Test hook: a shorter approval timeout (null restores the default). */
export function __setMCPApprovalTimeoutForTests(ms: number | null): void {
  approvalTimeoutMs = ms ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  installApprovalTimeoutMs = ms ?? INSTALL_CLASS_PRE_APPROVAL_MS;
}

type ApprovalRequestInput = {
  kind: McpApprovalRequest['kind'];
  webSearchChangedPipelineIds?: McpApprovalRequest['webSearchChangedPipelineIds'];
  summary: string;
  detail: string;
  target?: McpApprovalRequest['target'];
  gate?: McpApprovalRequest['gate'];
  effects?: McpApprovalRequest['effects'];
  riskLevel?: string;
  origin: McpIngress;
  /** Typed ops only: offers "always allow". Raw tools never pass it. */
  alwaysAllowable?: { op: string; targetLabel: string };
};

/** Surfaces a McpApprovalModal request and waits for a tap or a timeout
 *  (auto-denied — fail closed, matching every other unattended-action gate
 *  in this codebase), and says whether the answer was the timeout (exactly one
 *  resolution wins: a tap after the timeout is a no-op). See
 *  store/mcp-approval-store.ts for the queueing. */
async function requestApprovalDetailed(
  request: ApprovalRequestInput,
  timeoutMs: number = approvalTimeoutMs,
  capMs: number = approvalTimeoutMs,
  callId?: string,
): Promise<{ decision: McpApprovalDecision; timedOut: boolean }> {
  const lease = callId ? await TerminalEmulator.attachIngressPresentation(
    callId, Date.now() + Math.max(0, Math.min(capMs, timeoutMs)),
  ) : undefined;
  if (callId && !lease) return { decision: 'deny', timedOut: false };
  return new Promise((resolve) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const approvalWaitMs = Math.max(0, Math.min(capMs, timeoutMs));
    const expiresAt = Date.now() + approvalWaitMs;
    let settled = false;
    const settle = (decision: McpApprovalDecision, timedOut = false) => {
      if (settled) return;
      settled = true;
      resolve({ decision, timedOut });
    };
    // On-device found 2026-09-17: a timeout used to only resolve this
    // promise, never touching the store — so the modal stayed stuck on
    // the timed-out request (still `current`) and every later call queued
    // silently behind it, invisible, each ticking down its own timer
    // instead of ever being shown. respond() here clears/advances the
    // store the same way a real tap would, so the queue can't back up.
    const timer = setTimeout(() => {
      settle('deny', true);
      useMcpApprovalStore.getState().respond(id, 'deny');
    }, approvalWaitMs);
    useMcpApprovalStore.getState().enqueue({
      ...request,
      origin: { principal: request.origin.principal, clientNameSelfReported: request.origin.clientNameSelfReported },
      id,
      expiresAt,
      ingressOwner: lease ?? undefined,
      onDismiss: () => {
        clearTimeout(timer);
        settle('deny');
      },
      resolve: (decision) => {
        clearTimeout(timer);
        settle(decision);
      },
    });
  });
}

// Startup, shutdown and token revocation invalidate work from older queue epochs.
let queueEpoch = 0;
const REVOKED_ERROR = 'cancelled: pending MCP requests were revoked';

class McpRevokedError extends Error {}

function invalidateStageInstalls(clearLatest: boolean): boolean {
  try {
    const invalidated = TerminalEmulator.invalidateStageInstalls?.(clearLatest);
    if (invalidated === false) logError('MCPBridge', 'stage install invalidation failed');
    return invalidated === true;
  } catch {
    logInfo('MCPBridge', 'retrying stage install invalidation without arguments');
    try {
      if (TerminalEmulator.invalidateStageInstalls?.() === false) {
        logError('MCPBridge', 'stage install invalidation failed');
      }
    } catch {
      logError('MCPBridge', 'stage install invalidation failed');
    }
  }
  return false;
}

/** Confirms the native durable clear. The legacy fallback is best-effort. */
export async function clearLatestStageInstallResultConfirmed(): Promise<boolean> {
  return invalidateStageInstalls(true);
}

/** Reset and verify both omission switches, even when one reset fails. */
export async function resetMcpOmissionSwitches(): Promise<void> {
  const reason = 'MCP token changed';
  const resets = await Promise.allSettled([turnOffMcpSkipApproval(reason), turnOffApproveAll(reason)]);
  const failures = resets.flatMap((result) => result.status === 'rejected' ? [String(result.reason)] : []);
  if (failures.length) throw new Error(failures.join('; '));
}

/**
 * Deny pending approvals, invalidate in-flight work and clear the file queue.
 * Principal changes also clear the last installation result, reset both
 * omission switches, cancel live tickets and purge every always-allow rule.
 */
export async function revokePendingMCPRequests(opts: { tokenRevoked?: boolean } = {}): Promise<void> {
  await beginMCPRequestRevocation(opts)();
}

/** Invalidate approvals now, then finish queue cleanup under the server lock. */
export function beginMCPRequestRevocation(opts: { tokenRevoked?: boolean } = {}): () => Promise<void> {
  const tokenRevoked = opts.tokenRevoked === true;
  const failures: string[] = [];
  async function attempt(label: string, step: () => void | Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      failures.push(`${label}: ${String(error)}`);
    }
  }

  const epoch = ++queueEpoch;
  if (!invalidateStageInstalls(tokenRevoked)) {
    failures.push(tokenRevoked
      ? 'could not confirm that the latest stage install result was cleared'
      : 'could not confirm that pending stage installs were invalidated');
  }
  // Both operations run immediately, before the caller waits for the lock.
  const denied = attempt('denying MCP approvals', () => useMcpApprovalStore.getState().denyAll());
  const waitsAborted = attempt('aborting MCP result waits', abortRunResultWaits);
  return async () => {
    await Promise.all([denied, waitsAborted]);
    for (const dir of [REQUESTS_DIR, RESULTS_DIR, HANDOFFS_DIR]) {
      await attempt(`deleting ${dir}`, () => FileSystem.deleteAsync(dir, { idempotent: true }));
    }
    if (tokenRevoked) {
      await attempt('resetting omission switches', resetMcpOmissionSwitches);
      await attempt('cancelling run_agent tickets', cancelLiveRunTickets);
      await attempt('purging MCP rules', async () => {
        if (!(await purgeMcpAlwaysAllowRulesExcept(null))) {
          throw new Error('could not confirm that the MCP always-allow rules were removed');
        }
      });
    }
    if (failures.length) throw new Error(failures.join('; '));
    logInfo('MCPBridge', `revoked pending MCP requests (epoch=${epoch})`);
  };
}

const AGENT_REQUEST_FILE_RE = /^\.shelly-agent-(?:req|pending)-([0-9]{10,16}-[0-9a-f]{8})$/;

/** `shelly agent add` request ids currently in $HOME (req or pending). */
async function agentRequestIdsInHome(): Promise<Set<string> | null> {
  const names = await FileSystem.readDirectoryAsync(`${FileSystem.documentDirectory}home`).catch(() => null);
  if (!names) return null;
  const ids = new Set<string>();
  for (const n of names) {
    const m = AGENT_REQUEST_FILE_RE.exec(n);
    if (m) ids.add(m[1]);
  }
  return ids;
}

/**
 * Runs an approved MCP run_command with the ingress variables exported and
 * inside a recorded window: any `shelly agent add` request that appears in
 * $HOME while it runs is MCP-originated even if the command dropped the
 * variables (lib/mcp-ingress-origin.ts). Exported for tests.
 */
export async function runMcpCommand(
  full: string,
  timeoutMs: number,
  callId: string,
  ingress: McpIngress,
): Promise<{ stdout: string; stderr: string; exitCode: number; started: boolean; halted: boolean }> {
  const before = await agentRequestIdsInHome();
  beginMcpExecWindow(callId, ingress.principal);
  try {
    return await TerminalEmulator.execMcpCommand(`${mcpIngressEnvPrefix(ingress.principal, callId)}${MCP_SHELLY_LAZY_FN}${full}`, timeoutMs);
  } finally {
    const after = await agentRequestIdsInHome();
    if (after) {
      for (const reqId of after) {
        if (before && before.has(reqId)) continue;
        noteRequestSeenInWindow(reqId, callId, ingress.principal);
        logInfo('MCPBridge', `agent request ${reqId} appeared during MCP call ${callId}; marked as MCP-originated`);
      }
    }
    endMcpExecWindow(callId);
  }
}

async function callTool(
  tool: string,
  args: Record<string, unknown>,
  epoch: number,
  ingress: McpIngress,
  callId: string,
  /** Signed request deadline where the tool has one. */
  deadlineMs: number = Number.POSITIVE_INFINITY,
  requestFileMtimeMs: number | null = null,
): Promise<ToolResult> {
  switch (tool) {
    case 'list_agents': {
      return { ok: true, data: agentSummaries() };
    }
    case 'list_repos': {
      return { ok: true, data: useSidebarStore.getState().repoPaths };
    }
    case 'device_status': {
      // Capture a fresh reading for a missing or stale snapshot. The server
      // uses the registration IDs in this envelope to read and total the current
      // failure counters on disk, and only returns the totals to the caller.
      const device = await captureDeviceSection();
      if (!device) return { ok: false, error: 'device status is not available from this build of Shelly' };
      return {
        ok: true,
        data: { ...device, ageMs: 0, stale: false },
        agentIds: useAgentStore.getState().agents.map((agent) => agent.id),
      };
    }
    case 'read_logs': {
      if (!diagnosticsEnabled()) return { ok: false, error: `read_logs ${DIAGNOSTICS_DISABLED_ERROR}` };
      return readLogs(args);
    }
    case 'get_settings': {
      if (!diagnosticsEnabled()) return { ok: false, error: `get_settings ${DIAGNOSTICS_DISABLED_ERROR}` };
      return { ok: true, data: redactSettingsForMcp(useSettingsStore.getState().settings) };
    }
    case 'read_terminal_output': {
      // Separate switch: the screen can show tokens or pasted secrets.
      if (useSettingsStore.getState().settings.mcpReadTerminalEnabled !== true) {
        return { ok: false, error: 'read_terminal_output is disabled (Settings → Agents → MCP: Allow reading terminal output)' };
      }
      // `sessions[].id` is the JS-logical id (`session-1`, `shelly-1-...`);
      // the native module keys transcripts by `nativeSessionId` instead
      // (`session-<timestamp>`) — passing the logical id straight through
      // throws "Session <native-id-from-some-other-session> not found" on
      // the native side. On-device found 2026-09-17 via a live MCP call.
      const { sessions, activeSessionId } = useTerminalStore.getState();
      const requestedId = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : activeSessionId;
      const session = sessions.find((s) => s.id === requestedId || s.nativeSessionId === requestedId);
      if (!session) {
        return { ok: false, error: `no such terminal session: ${requestedId}` };
      }
      const maxLines = typeof args.maxLines === 'number' ? args.maxLines : 200;
      try {
        const text = await TerminalEmulator.getTranscriptText(session.nativeSessionId, maxLines);
        return { ok: true, data: text };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case 'git_status': {
      const targetPath = typeof args.path === 'string' ? args.path : '';
      const configured = useSidebarStore.getState().repoPaths;
      // Scoped to repos the user already added in the Sidebar — a remote
      // MCP client can't probe arbitrary filesystem paths through this
      // tool, only ones the user chose to expose through Shelly's own UI.
      if (!configured.includes(targetPath)) {
        return { ok: false, error: 'path is not a Shelly-configured repo (see list_repos)' };
      }
      try {
        const result = await execCommand(`cd ${shellQuote(targetPath)} && git status`, 10_000);
        if (result.exitCode !== 0) {
          return { ok: false, error: result.stderr || `git exited ${result.exitCode}` };
        }
        return { ok: true, data: result.stdout };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case 'read_agent_audit': {
      // Reached only when the server had no verified snapshot.
      return readAgentAuditTool(args);
    }
    case 'read_article_history': {
      return readArticleHistoryTool(args);
    }
    case 'run_command': {
      const trail = rawToolAudit('mcp_run_command', ingress, callId);
      if (!execEnabled()) {
        return trail.refuse('disabled', { ok: false, error: EXEC_DISABLED_ERROR });
      }
      const stopped = await stopAllRefusal();
      if (stopped) return trail.refuse('halted', stopped);
      const command = typeof args.command === 'string' ? args.command : '';
      if (!command.trim()) {
        return trail.refuse('invalid_params', { ok: false, error: 'command is required' });
      }
      const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined;
      // Judge the command together with its `cd`, so a cwd of ~/.shelly/agents
      // counts (the home prefix is shown to the gate as GATE_HOME).
      const full = cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
      const gate = evaluateMcpCommand(gateCommandWithCwd(command, cwd, homeDir()), homeDir(), await userPolicy());
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      if (gate.refused) {
        logInfo('MCPBridge', `run_command refused by the gate (${gate.summary})`);
        return trail.refuse('gate', { ok: false, error: `refused by Shelly's agent gate — ${gate.summary}` }, gate.outcome?.verdict.signals);
      }
      const copy = commandApprovalCopy(command, gate.outcome?.verdict.signals);
      const { decision, timedOut } = await approveRawTool({
        kind: 'run_command',
        summary: t(copy.titleKey),
        detail: `${command}\n\nGate: ${gate.summary}`,
        target: full,
        gate: gate.summary,
        effects: copy.effectKeys.map((key) => t(key)),
        riskLevel: gate.outcome?.verdict.dangerLevel,
        origin: ingress,
      }, callId, deadlineMs);
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      // Raw tools never offer "always allow" (no alwaysAllowable); a stray
      // 'always' is treated as 'once'. Rule writing is not done here.
      if (decision === 'deny') {
        return trail.refuse(timedOut ? 'approval_timeout' : 'denied_by_user', { ok: false, error: 'denied by user (or timed out waiting for a response)' });
      }
      // The setting or STOP-ALL may have changed while the modal was open.
      if (!execEnabled()) return trail.refuse('disabled', { ok: false, error: EXEC_DISABLED_ERROR });
      const stoppedMeanwhile = await stopAllRefusal();
      if (stoppedMeanwhile) return trail.refuse('halted', stoppedMeanwhile);
      if (!(await trail.executing())) return trail.refuse('audit_failed', { ok: false, error: RAW_AUDIT_FAILED_ERROR });
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      const timeoutMs = rawCommandTimeoutMs(args.timeoutMs, deadlineMs, Date.now());
      if (timeoutMs === null) return trail.refuse('expired', { ok: false, error: RAW_EXPIRED_ERROR });
      try {
        const result = await runMcpCommand(full, timeoutMs, callId, ingress);
        if (result.halted) return trail.done('halted', { ok: false, error: result.started ? STOP_ALL_KILLED_ERROR : STOP_ALL_ERROR, code: 'halted' });
        return trail.done(result.exitCode === 0 ? 'ok' : 'failed', { ok: true, data: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode } });
      } catch (e) {
        return trail.done('failed', { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    case 'write_file': {
      const trail = rawToolAudit('mcp_write_file', ingress, callId);
      if (!execEnabled()) {
        return trail.refuse('disabled', { ok: false, error: EXEC_DISABLED_ERROR });
      }
      const stopped = await stopAllRefusal();
      if (stopped) return trail.refuse('halted', stopped);
      const targetPath = typeof args.path === 'string' ? args.path : '';
      const content = typeof args.content === 'string' ? args.content : '';
      // repoPaths (from list_repos) are bare filesystem paths, never
      // file:// URIs — compare against the home dir with the scheme
      // stripped so the two match on the same footing.
      const home = homeDir();
      const allowedRoots = [home, ...useSidebarStore.getState().repoPaths];
      const resolved = await resolveWriteTarget(targetPath, allowedRoots, beforeDialogRunner);
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      if ('error' in resolved) {
        logInfo('MCPBridge', `write_file refused (${resolved.error})`);
        return trail.refuse('path', { ok: false, error: resolved.error });
      }
      const realPath = resolved.realPath;
      // Judged as the gate judges a worker's `tee -- <path>`, on both the
      // path as sent and where it really lands.
      const policy = await userPolicy();
      const gates = [evaluateMcpCommand(gateWriteCommand(realPath, home), home, policy)];
      if (realPath !== targetPath) gates.push(evaluateMcpCommand(gateWriteCommand(targetPath, home), home, policy));
      const denied = gates.find((g) => g.refused);
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      if (denied) {
        logInfo('MCPBridge', `write_file refused by the gate (${denied.summary})`);
        return trail.refuse('gate', { ok: false, error: `refused by Shelly's agent gate — ${denied.summary}` }, denied.outcome?.verdict.signals);
      }
      const preview = content.length > 400 ? `${content.slice(0, 400)}\n… (${content.length} bytes total)` : content;
      const shownPath = realPath === targetPath ? realPath : `${targetPath}\n→ ${realPath}`;
      const writesSecret = gates.some((g) => g.outcome?.verdict.signals.includes('secret-read'));
      const { decision, timedOut } = await approveRawTool({
        kind: 'write_file',
        summary: t(writesSecret ? 'mcp.approval_do_write_secret' : 'mcp.approval_do_write'),
        detail: `${shownPath}\n\nGate: ${gates[0].summary}\n\n${preview}`,
        target: `${shownPath}\n\n${preview}`,
        gate: gates[0].summary,
        effects: [
          ...(writesSecret ? [t('mcp.approval_effect_secret_write')] : []),
          t('mcp.approval_effect_overwrite'),
        ],
        origin: ingress,
      }, callId, deadlineMs);
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      // Raw tools never offer "always allow" (no alwaysAllowable); a stray
      // 'always' is treated as 'once'. Rule writing is not done here.
      if (decision === 'deny') {
        return trail.refuse(timedOut ? 'approval_timeout' : 'denied_by_user', { ok: false, error: 'denied by user (or timed out waiting for a response)' });
      }
      if (!execEnabled()) return trail.refuse('disabled', { ok: false, error: EXEC_DISABLED_ERROR });
      // A symlink swapped in while the modal was open must not redirect the
      // approved write: resolve again and require the same real path.
      const again = await resolveWriteTarget(targetPath, allowedRoots, shellRunner);
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      if (!again.ok || again.realPath !== realPath) {
        return trail.refuse('target_changed', { ok: false, error: `refused: the target changed while waiting for approval${'error' in again ? ` (${again.error})` : ''}` });
      }
      const stoppedMeanwhile = await stopAllRefusal();
      if (stoppedMeanwhile) return trail.refuse('halted', stoppedMeanwhile);
      if (!(await trail.executing())) return trail.refuse('audit_failed', { ok: false, error: RAW_AUDIT_FAILED_ERROR });
      // The audit write took time: a revoke or STOP-ALL that landed meanwhile still
      // wins (native checks STOP-ALL itself for run_command).
      if (epoch !== queueEpoch) return trail.refuse('revoked', { ok: false, error: REVOKED_ERROR });
      const stoppedLate = await stopAllRefusal();
      if (stoppedLate) return trail.refuse('halted', stoppedLate);
      try {
        // On-device found 2026-09-17: writeAsStringAsync needs a file://
        // URI — a bare path (what every MCP client naturally sends, and
        // what list_repos/git_status use elsewhere) throws "isn't writable".
        await FileSystem.writeAsStringAsync(`file://${realPath}`, content);
        return trail.done('ok', { ok: true, data: { path: realPath, bytes: content.length } });
      } catch (e) {
        return trail.done('failed', { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    case 'stage_install':
      return stageInstallTool(args, epoch, ingress, callId, deadlineMs);
    case 'update_delivery_script':
      return updateDeliveryScriptTool(args, epoch, ingress, callId, deadlineMs);
    case 'service_control':
      return serviceControlTool(args, epoch, ingress, callId, deadlineMs);
    case 'request_pipeline_refire':
      return pipelineRefireTool(args, epoch, ingress, callId, deadlineMs);
    case 'update_pipeline_config':
      return updatePipelineConfigTool(args, epoch, ingress, callId, deadlineMs,
        (requestFileMtimeMs ?? (deadlineMs - INSTALL_CLASS_PRE_APPROVAL_MS)) + PIPELINE_CONFIG_RESULT_TIMEOUT_MS);
    case 'stage_install_result':
      return stageInstallResultTool(epoch, ingress);
    case 'run_agent':
      return runAgentTool(args, epoch, ingress, callId, deadlineMs);
    case 'put_stream_feed':
      return streamFeedTool(args, epoch, ingress, callId, deadlineMs);
    case 'apply_staged_env_secret':
      return envSecretTool(args, epoch, ingress, callId, deadlineMs);
    case 'put_file':
      return putFileTool(args, epoch, ingress, callId, deadlineMs);
    case 'put_agent_definition':
      return agentDefinitionTool(args, epoch, ingress, callId, deadlineMs);
    case 'get_run_result':
      return getRunResultTool(args, epoch, ingress);
    default:
      return { ok: false, error: `unknown tool: ${tool}` };
  }
}

async function stageInstallResultTool(epoch: number, ingress: McpIngress): Promise<ToolResult> {
  const audit = async (code: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({
        kind: 'mcp_stage_install_result', event: 'mcp_stage_install_result', principal: ingress.principal, code,
      }));
      if (ok) return;
    } catch {
      // The read can still be returned if the audit sink is unavailable.
    }
    logError('MCPBridge', `stage_install_result audit line not written (${code})`);
  };
  const refuseRevoked = async (): Promise<ToolResult> => {
    await audit('revoked');
    return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
  };

  if (epoch !== queueEpoch) return refuseRevoked();
  let outcome;
  try {
    const getLastResult = TerminalEmulator.getLastStageInstallResult;
    if (typeof getLastResult === 'function') {
      outcome = await getLastResult.call(TerminalEmulator);
    }
  } catch {
    // Native bindings can throw synchronously or reject the read.
  }
  if (epoch !== queueEpoch) return refuseRevoked();
  if (!outcome) {
    await audit('read_failed');
    return { ok: false, error: 'could not read the latest stage install result', code: 'read_failed' };
  }
  const data = outcome.status === 'failure'
    ? { ...outcome, message: redactForMcp(outcome.message) }
    : outcome;
  await audit(data.status);
  return { ok: true, data };
}

const STAGE_INSTALL_WAIT_MS = 150_000;
let stageInstallWaitMs = STAGE_INSTALL_WAIT_MS;

export function __setStageInstallWaitForTests(ms: number | null): void {
  stageInstallWaitMs = ms ?? STAGE_INSTALL_WAIT_MS;
}

async function stageInstallTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string, approvalDeadline: number,
): Promise<ToolResult> {
  const audit = async (code: string): Promise<void> => {
    // Fixed fields only. APK paths, digests and installer messages stay out of the audit.
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({
        kind: 'mcp_stage_install', event: 'mcp_stage_install', principal: ingress.principal, code,
      }));
      if (!ok) logError('MCPBridge', `stage_install audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `stage_install audit line not written (${code})`);
    }
  };
  const refuse = async (code: string, error: string): Promise<ToolResult> => {
    await audit(code);
    return code === 'digest_changed' || code === 'revoked'
      ? { ok: false, error, code }
      : { ok: false, error };
  };
  const timeout = async (): Promise<ToolResult> => {
    await audit('timeout');
    return { ok: true, data: { status: 'timeout' } };
  };
  const haltedResult = async (): Promise<ToolResult> => {
    await audit('halted');
    return { ok: false, error: STOP_ALL_ERROR, code: 'halted' };
  };

  if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
  const { path, expectedSha256 } = args;
  if (typeof path !== 'string' || !path.startsWith('/') || !/\.apk$/i.test(path) || /[\x00-\x1f\x7f]/.test(path)) {
    return refuse('invalid_path', 'path must be an absolute .apk file path without control characters');
  }
  if (path.split('/').includes('..')) return refuse('invalid_path', 'path must not contain ".."');
  if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256))) {
    return refuse('invalid_digest', 'expectedSha256 must be 64 lowercase hex digits');
  }

  try {
    const resolved = await TerminalEmulator.resolveStageInstallPath(path, approvalDeadline);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= approvalDeadline) return timeout();
    if ('error' in resolved) {
      if (resolved.code === 'timeout') return timeout();
      return refuse('invalid_path', redactForMcp(resolved.error));
    }
    // Seal the validated resolution for the shared execution boundary:
    // commit may only ever hand these exact bytes to the installer, and it
    // accepts only an approval claiming this exact binding.
    const executionBinding = {
      requestId: callId,
      principal: ingress.principal,
      operation: 'stage_install',
      target: resolved.path,
      normalizedArgs: { path: resolved.path, expectedSha256: expectedSha256 ?? null },
      approvalDeadlineMs: approvalDeadline,
    };
    const prepared = prepareInstallExecution(installExecutionGate(epoch, callId), executionBinding, resolved.sha256, {
      path: resolved.path,
      sha256: resolved.sha256,
      expectedSha256: expectedSha256 ?? null,
    });
    await audit('approval_requested');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= approvalDeadline) return timeout();
    if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
    // The omission switches are implemented by the native raw/agent consumers.
    // This signed RN queue operation always requests a tap (or a lock-screen approval).
    const approvalExpiresAt = installApprovalExpiresAt(approvalDeadline);
    const decision = await approveInstallClassTool({
      kind: 'stage_install',
      summary: t('mcp.approval_stage_install'),
      detail: resolved.path,
      origin: ingress,
    }, callId, approvalDeadline, audit);
    // The boundary matches the approval against the whole binding, then
    // re-checks epoch, STOP-ALL, the decision, approval expiry and the
    // exec gate (in the order the checks above used to run) and consumes
    // the approval once before the installer session is created.
    const committed = await prepared.commit(
      { decision, expiresAtMs: approvalExpiresAt, contentId: resolved.sha256, ...executionBinding },
      async (snapshot): Promise<ToolResult> => {
        // Execution-start re-check: the stop facets and the approval
        // expiry, re-run at the moment the installer session would be
        // created (the boundary's contract point for the actual start).
        const startRefusal = await prepared.recheckAtExecutionStart();
        if (startRefusal === 'revoked') return refuse('revoked', REVOKED_ERROR);
        if (startRefusal === 'halted') return haltedResult();
        if (startRefusal === 'expired') return timeout();
        if (startRefusal) return refuse('native_error', 'could not stage the APK or read its install result');
        const deadline = Date.now() + stageInstallWaitMs;
        // Native revalidates the canonical path and hashes the exact bytes it will
        // install before creating a session.
        const generation = TerminalEmulator.stageInstallGeneration();
        const install = await TerminalEmulator.stageInstallApk(
          snapshot.path, snapshot.sha256, snapshot.expectedSha256, deadline, generation, callId,
        );
        if (epoch !== queueEpoch || ('error' in install && install.code === 'revoked')) {
          return refuse('revoked', REVOKED_ERROR);
        }
        if ('error' in install) {
          if (install.code === 'stop_all_active') return haltedResult();
          if (install.code === 'timeout' || install.code === 'expired') return timeout();
          return refuse(install.code ?? 'staging_failed', redactForMcp(install.error));
        }

        let data: Record<string, unknown> = { ...install, status: 'timeout' };
        let delay = 0;
        while (true) {
          if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
          // The installer dialog can stop RN's JS timers while Shelly is
          // backgrounded. Use a short native delay between reads.
          const outcome = await TerminalEmulator.getStageInstallResult(install.sessionId, delay);
          if (outcome.status === 'success' || outcome.status === 'failure') {
            data = outcome.status === 'success' ? { ...install, status: 'success' } : {
              ...install, status: 'failure', statusCode: outcome.statusCode, message: redactForMcp(outcome.message),
            };
            break;
          }
          if (outcome.status === 'user_action_required') data = { ...install, status: outcome.status };
          delay = Math.min(POLL_INTERVAL_MS, deadline - Date.now());
          if (delay <= 0) break;
        }
        await audit(String(data.status));
        return { ok: true, data };
      },
    );
    if ('refusal' in committed) {
      if (committed.refusal === 'revoked') return refuse('revoked', REVOKED_ERROR);
      if (committed.refusal === 'halted') return haltedResult();
      if (committed.refusal === 'disabled') return refuse('disabled', EXEC_DISABLED_ERROR);
      return refuse('denied', 'denied by user (or timed out waiting for a response)');
    }
    return committed.outcome;
  } catch {
    return refuse('native_error', 'could not stage the APK or read its install result');
  }
}

const DELIVERY_SCRIPT_ERRORS = {
  STAGED_MISSING: ['staged_missing', 'staged script is missing or is not a regular file'],
  SIZE_MISMATCH: ['size_mismatch', 'staged script size does not match expectedBytes'],
  DIGEST_MISMATCH: ['digest_mismatch', 'staged script digest does not match expectedSha256'],
  NODE_UNAVAILABLE: ['node_unavailable', 'Node.js is unavailable'],
  VERIFY_FAILED: ['verify_failed', 'could not copy and verify the temporary delivery script'],
  SYNTAX_ERROR: ['syntax_error', 'delivery script failed the Node.js syntax check'],
  BACKUP_FAILED: ['backup_failed', 'could not back up the previous delivery script'],
} as const;

type DeliveryScriptErrorCode = (typeof DELIVERY_SCRIPT_ERRORS)[keyof typeof DELIVERY_SCRIPT_ERRORS][0]
  | 'invalid_path' | 'invalid_digest' | 'invalid_size' | 'denied' | 'native_error' | 'disabled' | 'revoked' | 'halted';

async function updateDeliveryScriptTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string, deadlineMs: number,
): Promise<ToolResult> {
  const audit = async (code: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({
        kind: 'mcp_update_delivery_script', event: 'mcp_update_delivery_script', principal: ingress.principal, code,
      }));
      if (!ok) logError('MCPBridge', `update_delivery_script audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `update_delivery_script audit line not written (${code})`);
    }
  };
  const revoked = async (): Promise<ToolResult> => {
    await audit('revoked');
    return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
  };
  const refuse = async (code: DeliveryScriptErrorCode, error: string): Promise<ToolResult> => {
    await audit(code);
    return epoch !== queueEpoch ? revoked() : { ok: false, error, code };
  };
  const timeout = async (): Promise<ToolResult> => {
    await audit('timeout');
    return epoch !== queueEpoch ? revoked() : { ok: true, data: { status: 'timeout' } };
  };
  const nativeError = 'could not update the delivery script';

  if (epoch !== queueEpoch) return revoked();
  if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
  const { stagedPath, expectedSha256, expectedBytes } = args;
  if (typeof stagedPath !== 'string' || !/^\/sdcard\/Download\/[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(stagedPath)
    || stagedPath.includes('..') || /[\x00-\x1f\x7f]/.test(stagedPath)) {
    return refuse('invalid_path', 'stagedPath must name a .js file directly under /sdcard/Download');
  }
  if (typeof expectedSha256 !== 'string' || expectedSha256.length !== 64 || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    return refuse('invalid_digest', 'expectedSha256 must be 64 lowercase hex digits');
  }
  if (typeof expectedBytes !== 'number' || !Number.isInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > 1_048_576) {
    return refuse('invalid_size', 'expectedBytes must be an integer from 1 to 1048576');
  }

  const targetName = '.env.article-delivery.js';
  try {
    // Seal the validated arguments for the shared execution boundary:
    // commit may only ever replace the target with these exact bytes, and
    // it accepts only an approval claiming this exact binding.
    const executionBinding = {
      requestId: callId,
      principal: ingress.principal,
      operation: 'update_delivery_script',
      target: targetName,
      normalizedArgs: { stagedPath, expectedSha256, expectedBytes },
      approvalDeadlineMs: deadlineMs,
    };
    const prepared = prepareInstallExecution(installExecutionGate(epoch, callId), executionBinding, expectedSha256,
      { stagedPath, expectedSha256, expectedBytes, targetName });
    if (Date.now() >= deadlineMs) return timeout();
    await audit('approval_requested');
    if (epoch !== queueEpoch) return revoked();
    if (Date.now() >= deadlineMs) return timeout();
    if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
    const approvalExpiresAt = installApprovalExpiresAt(deadlineMs);
    const decision = await approveInstallClassTool({
      kind: 'update_delivery_script',
      summary: t('mcp.approval_update_delivery_script'),
      detail: `${stagedPath} → ${targetName}`,
      origin: ingress,
    }, callId, deadlineMs, audit);
    // The boundary matches the approval against the whole binding, then
    // re-checks epoch, STOP-ALL, the decision, approval expiry and the
    // exec gate (in the order the checks above used to run) and consumes
    // the approval once before the replacement script runs.
    const committed = await prepared.commit(
      { decision, expiresAtMs: approvalExpiresAt, contentId: expectedSha256, ...executionBinding },
      async (snapshot): Promise<ToolResult> => {
        // Execution-start re-check: the stop facets and the approval
        // expiry, re-run at the moment the replacement would run.
        const startRefusal = await prepared.recheckAtExecutionStart();
        if (startRefusal === 'revoked') return revoked();
        if (startRefusal === 'halted') return refuse('halted', STOP_ALL_ERROR);
        if (startRefusal === 'expired') return timeout();
        if (startRefusal) return refuse('native_error', nativeError);
        const { stagedPath, expectedSha256, expectedBytes, targetName } = snapshot;
        const shellyDir = `${homeDir()}/.shelly`;
        const agentsDir = `${shellyDir}/agents`;
        const target = `${agentsDir}/${targetName}`;
        // The default native exec lane is serial, including across bridge restarts.
        // Read the temp file on stdin because Node rejects the .new extension.
        const result = await execCommand(String.raw`
f=${shellQuote(stagedPath)}
expected=${shellQuote(expectedSha256)}
bytes=${shellQuote(String(expectedBytes))}
shelly=${shellQuote(shellyDir)}
agents=${shellQuote(agentsDir)}
target=${shellQuote(target)}
tmp=${shellQuote(target + '.new')}
backup=${shellQuote(target + '.bak')}
error() {
  printf '{"error":"%s"}\n' "$1"
  exit 1
}
fail() {
  rm -f "$tmp" 2>/dev/null
  error "$1"
}
sha256() {
  { sha256sum "$1" 2>/dev/null || toybox sha256sum "$1" 2>/dev/null; } | cut -c1-64
}
if [ -L "$shelly" ] || [ -L "$agents" ]; then error VERIFY_FAILED; fi
[ -f "$f" ] && [ ! -L "$f" ] || fail STAGED_MISSING
[ "$(stat -c %s "$f" 2>/dev/null)" = "$bytes" ] || fail SIZE_MISMATCH
[ "$(sha256 "$f")" = "$expected" ] || fail DIGEST_MISMATCH
command -v node >/dev/null 2>&1 || fail NODE_UNAVAILABLE
rm -f "$tmp" 2>/dev/null && cp "$f" "$tmp" 2>/dev/null || fail VERIFY_FAILED
measured_bytes=$(stat -c %s "$tmp" 2>/dev/null)
[ "$measured_bytes" = "$bytes" ] || fail SIZE_MISMATCH
[ "$(sha256 "$tmp")" = "$expected" ] || fail VERIFY_FAILED
if ! diagnostic=$(set -o pipefail; NODE_OPTIONS= node --check < "$tmp" 2>&1 | head -c 2048); then
  printf '%s\n' "$diagnostic" >&2
  fail SYNTAX_ERROR
fi
status=created
backed_up=false
previous=null
if [ -e "$target" ] || [ -L "$target" ]; then
  [ -f "$target" ] && [ ! -L "$target" ] || fail BACKUP_FAILED
  old=$(sha256 "$target")
  [[ "$old" =~ ^[0-9a-f]{64}$ ]] || fail BACKUP_FAILED
  rm -f "$backup" 2>/dev/null && cp "$target" "$backup" 2>/dev/null || fail BACKUP_FAILED
  status=updated
  backed_up=true
  previous='"'"$old"'"'
fi
mv -f "$tmp" "$target" 2>/dev/null || fail NATIVE_ERROR
printf '{"status":"%s","sha256":"%s","bytes":%s,"backup":%s,"previousSha256":%s}\n' \
  "$status" "$expected" "$measured_bytes" "$backed_up" "$previous"
        `, 60_000, undefined, callId);
        if (epoch !== queueEpoch) return revoked();

        let outcome;
        for (const line of result.stdout.trim().split('\n').reverse()) {
          try {
            outcome = JSON.parse(line);
            break;
          } catch {
            // The native shell can emit startup text around the result.
          }
        }
        if (outcome?.error === 'stop_all_active') return refuse('halted', STOP_ALL_ERROR);
        if (outcome?.error === 'revoked') return revoked();
        if (outcome?.error === 'expired') return timeout();
        if (typeof outcome?.error === 'string' && Object.prototype.hasOwnProperty.call(DELIVERY_SCRIPT_ERRORS, outcome.error)) {
          const [code, message] = DELIVERY_SCRIPT_ERRORS[outcome.error as keyof typeof DELIVERY_SCRIPT_ERRORS];
          const diagnostic = code === 'syntax_error' ? redactForMcp(result.stderr).trim().slice(0, 300) : '';
          return refuse(code, diagnostic ? `${message}: ${diagnostic}` : message);
        }
        if (result.exitCode !== 0 || !outcome || outcome.sha256 !== expectedSha256 || outcome.bytes !== expectedBytes) {
          return refuse('native_error', nativeError);
        }
        const { status, sha256, bytes, backup: backupCreated, previousSha256 } = outcome;
        const updated = status === 'updated' && backupCreated === true
          && typeof previousSha256 === 'string' && previousSha256.length === 64 && /^[0-9a-f]{64}$/.test(previousSha256);
        const created = status === 'created' && backupCreated === false && previousSha256 === null;
        if (!updated && !created) return refuse('native_error', nativeError);

        await audit(status);
        if (epoch !== queueEpoch) return revoked();
        return { ok: true, data: { status, sha256, bytes, backupCreated, previousSha256 } };
      },
    );
    if ('refusal' in committed) {
      if (committed.refusal === 'revoked') return revoked();
      if (committed.refusal === 'halted') return refuse('halted', STOP_ALL_ERROR);
      if (committed.refusal === 'disabled') return refuse('disabled', EXEC_DISABLED_ERROR);
      return refuse('denied', 'denied by user (or timed out waiting for a response)');
    }
    return committed.outcome;
  } catch {
    return epoch !== queueEpoch ? revoked() : refuse('native_error', nativeError);
  }
}

/**
 * service_control (lib/mcp-service-control.ts): start / stop / status of a
 * registered long-running service. The caller names an action and an id only;
 * what runs is fixed natively (ManagedServices.kt) and runs under the native
 * supervisor, never from the MCP server's process.
 *
 * Order: the refusal classes (arguments, epoch, exec setting, native support,
 * deadline, STOP-ALL for a start) first, then the approval ladder of the
 * typed ops (same shape as run_agent steps 8–10): (1) an always-allow rule
 * for `service:<id>:<action>`, (2) the "Skip all approvals" switch (once, no
 * rule written), (3) `not_attended` at once when Shelly is not in the
 * foreground, (4) the dialog, which offers "always allow". Neither a rule nor
 * the switch ever gets past STOP-ALL: execution re-checks it right before the
 * native call (and native checks it again at the spawn).
 * Audit: RN writes the approval stages and its own refusals; the native side
 * writes every start / stop outcome itself.
 */
async function serviceControlTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string, deadlineMs: number,
): Promise<ToolResult> {
  const lineBase = { kind: 'mcp_service_control', event: 'mcp_service_control', principal: ingress.principal };
  const audit = async (code: string, fields: { action?: string; serviceId?: string } = {}): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({ ...lineBase, ...fields, code }));
      if (!ok) logError('MCPBridge', `service_control audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `service_control audit line not written (${code})`);
    }
  };
  // Before validation the action / id are unchecked: the line carries neither.
  const valid = validateServiceControlArgs(args);
  if ('message' in valid) {
    if (epoch !== queueEpoch) return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    await audit('invalid_params');
    return { ok: false, error: valid.message, code: 'invalid_params' };
  }
  const { action, serviceId } = valid.args;
  const fields = { action, serviceId };
  const refuse = async (code: ServiceControlErrorCode, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('revoked', fields);
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit(code, fields);
    return { ok: false, error, code };
  };

  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
  if (typeof TerminalEmulator.serviceControl !== 'function') return refuse('native_error', 'service_control is not available in this build');
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');
  // STOP-ALL refuses a start before asking (native checks again at the spawn).
  if (action === 'start' && await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');

  const op = 'service_control';
  const principalTag = ingress.principal.slice(0, 8);
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call service_control again';

  // Runs the action once, after every check the authorization relied on is
  // repeated: the rule itself when no one tapped, then setting and STOP-ALL
  // (a rule / the switch never rescue it), epoch and deadline. The setting and
  // STOP-ALL come after the rule re-match so that a flip during its awaits is
  // still seen; STOP-ALL is the last await before the native call, and only
  // synchronous checks follow it.
  const execute = async (auth: { via: 'tap' | 'switch' } | { via: 'rule'; ruleId: string; target: string; bind: string }): Promise<ToolResult> => {
    if (auth.via === 'rule') {
      if (!(await mcpAlwaysAllowMatches(ingress.principal, op, auth.target, auth.bind))) return refuse('target_changed', ruleGone);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, auth.target, auth.bind);
      if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
    }
    if (!execEnabled()) return refuse('disabled', EXEC_DISABLED_ERROR);
    if (action === 'start' && await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could run');

    const raw = await TerminalEmulator.serviceControl!(action, serviceId, ingress.principal, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    const parsed = parseServiceControlResult(raw, serviceId);
    if (!parsed) return refuse('native_error', 'could not read the service state');
    // Native wrote the start / stop outcome line; status gets one here.
    if (action === 'status') await audit('status', fields);
    const data = { action, code: parsed.code, ...parsed.status };
    if (SERVICE_FAILURE_CODES.has(parsed.code)) {
      // The status rides in the message: an MCP error result carries text only.
      return { ok: false, error: `${action} ${serviceId}: ${parsed.code} ${JSON.stringify(parsed.status)}`, code: parsed.code as ServiceControlErrorCode };
    }
    return { ok: true, data };
  };

  try {
    const target = serviceControlRuleTarget(valid.args);
    const bind = await serviceControlRuleBind(valid.args, requestSha256);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);

    // 1. always-allow rule (only after every refusal class above). The rule
    // must be identifiable: its id is re-matched right before the native call.
    if (await mcpAlwaysAllowMatches(ingress.principal, op, target, bind)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, bind);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched service_control ${target} (principal=${principalTag})`);
        await audit('always_allowed', fields);
        return await execute({ via: 'rule', ruleId: rule.id, target, bind });
      }
      logError('MCPBridge', `always-allow rule matched service_control ${target} but could not be listed; asking instead`);
    }

    // 2. "Skip all approvals" (Settings only): a one-time 'once', no rule written.
    if (await isApproveAllWithoutAskingOn()) {
      logInfo('MCPBridge', `service_control ${target} auto-approved once (approveAllWithoutAsking, principal=${principalTag})`);
      await audit('auto_approved', fields);
      return await execute({ via: 'switch' });
    }

    // 3. Nobody to ask: refuse at once, never queue a dialog in the background.
    if (!appIsForeground()) {
      logInfo('MCPBridge', `service_control refused (not_attended) ${target}`);
      return await refuse('not_attended', 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now');
    }

    // 4. Dialog (three buttons: deny / once / always allow this service + action).
    await audit('approval_requested', fields);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    const approvalExpiresAt = Math.min(Date.now() + approvalTimeoutMs, deadlineMs);
    const label = serviceControlRuleLabel(valid.args);
    // Shelly may have left the foreground during the audit write: never queue
    // a dialog nobody can see.
    if (!appIsForeground()) {
      logInfo('MCPBridge', `service_control refused (not_attended) ${target}`);
      return await refuse('not_attended', 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now');
    }
    const { decision } = await requestApprovalDetailed({
      kind: 'service_control',
      summary: t('mcp.approval_service_control'),
      detail: t('mcp.approval_service_control_detail', { action, service: serviceId }),
      origin: ingress,
      alwaysAllowable: { op, targetLabel: label },
    }, approvalExpiresAt - Date.now(), approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= approvalExpiresAt) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always') {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, bind, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for service_control ${target} (principal=${principalTag})`);
        await audit('always_allow_saved', fields);
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); running once`);
        await audit('always_allow_not_saved', fields);
        showToast('mcp.always_allow_not_saved_service', 'The "always allow" rule could not be saved. The service action runs this once.');
      }
    }
    // A tap authorized this call itself (once or always): no rule re-match.
    return await execute({ via: 'tap' });
  } catch {
    return refuse('native_error', 'could not control the service');
  }
}

/**
 * request_pipeline_refire (lib/mcp-pipeline-refire.ts, search parity item 4):
 * one re-run of an opted-in article pipeline whose run today ended held,
 * failed or dead, on the S5 re-fire path. A typed op (listed with run_agent
 * under "MCP typed operations"): the same ladder as service_control —
 * refusals (arguments, epoch, setting, deadline, STOP-ALL) → always-allow
 * rule → "Skip all approvals" → not_attended → dialog. A rule or the switch
 * only skips the dialog: native checks STOP-ALL, the opt-in, today's run, the
 * daily maximum and duplicates on every call. Every outcome is one
 * mcp_pipeline_refire line (code; requestId when accepted).
 */
async function pipelineRefireTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string,
  deadlineMs: number,
): Promise<ToolResult> {
  const lineBase = { kind: 'mcp_pipeline_refire', event: 'mcp_pipeline_refire', principal: ingress.principal };
  const audit = async (code: string, fields: { pipelineId?: string; requestId?: string } = {}): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({ ...lineBase, ...fields, code }));
      if (!ok) logError('MCPBridge', `request_pipeline_refire audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `request_pipeline_refire audit line not written (${code})`);
    }
  };
  const valid = validatePipelineRefireArgs(args);
  if ('message' in valid) {
    if (epoch !== queueEpoch) return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    await audit('invalid_params');
    return { ok: false, error: valid.message, code: 'invalid_params' };
  }
  const { pipelineId } = valid.args;
  const fields = { pipelineId };
  const refuse = async (code: PipelineRefireErrorCode, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('revoked', fields);
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit(code, fields);
    return { ok: false, error, code };
  };
  const HALTED = 'all agents are stopped (STOP-ALL is on)';

  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
  if (typeof TerminalEmulator.requestPipelineRefire !== 'function') return refuse('native_error', 'request_pipeline_refire is not available in this build');
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');
  if (await stopAllActive()) return refuse('halted', HALTED);

  const op = 'request_pipeline_refire';
  const principalTag = ingress.principal.slice(0, 8);
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call request_pipeline_refire again';

  // As service_control's execute: every check the authorization relied on is
  // repeated, STOP-ALL last before the native call (which checks it again).
  const execute = async (auth: { via: 'tap' | 'switch' } | { via: 'rule'; ruleId: string; target: string; bind: string }): Promise<ToolResult> => {
    if (auth.via === 'rule') {
      if (!(await mcpAlwaysAllowMatches(ingress.principal, op, auth.target, auth.bind))) return refuse('target_changed', ruleGone);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, auth.target, auth.bind);
      if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
    }
    if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
    if (await stopAllActive()) return refuse('halted', HALTED);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could run');

    const raw = await TerminalEmulator.requestPipelineRefire!(pipelineId, ingress.principal, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    const parsed = parsePipelineRefireResult(raw);
    if (!parsed) return refuse('native_error', 'could not read the re-run request outcome');
    if (!isPipelineRefireAccepted(parsed.code)) {
      return refuse(parsed.code as PipelineRefireErrorCode, `re-run of ${pipelineId} refused: ${parsed.code}`);
    }
    await audit(parsed.code, { pipelineId, ...(parsed.requestId ? { requestId: parsed.requestId } : {}) });
    return { ok: true, data: { pipelineId, code: parsed.code, requestId: parsed.requestId } };
  };

  try {
    const target = pipelineRefireRuleTarget(valid.args);
    const bind = await pipelineRefireRuleBind(valid.args, requestSha256);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);

    // 1. always-allow rule.
    if (await mcpAlwaysAllowMatches(ingress.principal, op, target, bind)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, bind);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched request_pipeline_refire ${target} (principal=${principalTag})`);
        await audit('always_allowed', fields);
        return await execute({ via: 'rule', ruleId: rule.id, target, bind });
      }
      logError('MCPBridge', `always-allow rule matched request_pipeline_refire ${target} but could not be listed; asking instead`);
    }

    // 2. "Skip all approvals" (Settings only): a one-time 'once', no rule written.
    if (await isApproveAllWithoutAskingOn()) {
      logInfo('MCPBridge', `request_pipeline_refire ${target} auto-approved once (approveAllWithoutAsking, principal=${principalTag})`);
      await audit('auto_approved', fields);
      return await execute({ via: 'switch' });
    }

    // 3. Nobody to ask.
    const notAttended = 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now';
    if (!appIsForeground()) return await refuse('not_attended', notAttended);

    // 4. Dialog.
    await audit('approval_requested', fields);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    const approvalExpiresAt = Math.min(Date.now() + approvalTimeoutMs, deadlineMs);
    const label = pipelineRefireRuleLabel(valid.args);
    if (!appIsForeground()) return await refuse('not_attended', notAttended);
    const { decision } = await requestApprovalDetailed({
      kind: 'request_pipeline_refire',
      summary: t('mcp.approval_pipeline_refire'),
      detail: t('mcp.approval_pipeline_refire_detail', { pipeline: pipelineId }),
      origin: ingress,
      alwaysAllowable: { op, targetLabel: label },
    }, approvalExpiresAt - Date.now(), approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= approvalExpiresAt) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always') {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, bind, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for request_pipeline_refire ${target} (principal=${principalTag})`);
        await audit('always_allow_saved', fields);
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); running once`);
        await audit('always_allow_not_saved', fields);
        showToast('mcp.always_allow_not_saved_refire', 'The "always allow" rule could not be saved. The re-run request is made this once.');
      }
    }
    return await execute({ via: 'tap' });
  } catch {
    return refuse('native_error', 'could not request the re-run');
  }
}

/**
 * put_stream_feed (lib/mcp-stream-feed.ts, launcher ingress C7): stores the
 * stream feed for the launcher's provider. It arrives here only through the
 * native typed-op consumer's handoff (no rule matched natively).
 *
 * The feed is always tainted external data: it is handed to native as an
 * opaque string and never logged, audited, shown or passed anywhere else (the
 * dialog shows its byte count and a sha256 prefix only). Order: setting,
 * arguments, epoch, STOP-ALL, native support, deadline, then (1) an
 * always-allow rule for (principal, put_stream_feed, `stream-feed`), (2)
 * `not_attended` when Shelly is not in the foreground, (3) the dialog, which
 * offers "always allow". The "Skip all approvals" switch is NOT a step here:
 * tainted content never gets blanket approval. Storing re-checks the setting,
 * STOP-ALL, epoch and deadline (and the rule, when no one tapped); native
 * validates and checks STOP-ALL again and writes the storing / outcome lines.
 */
async function streamFeedTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string,
  deadlineMs: number,
): Promise<ToolResult> {
  const lineBase = { kind: 'mcp_stream_feed', event: 'mcp_stream_feed', principal: ingress.principal };
  const audit = async (code: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({ ...lineBase, code }));
      if (!ok) logError('MCPBridge', `put_stream_feed audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `put_stream_feed audit line not written (${code})`);
    }
  };
  const refuse = async (code: StreamFeedErrorCode, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('revoked');
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit(code);
    return { ok: false, error, code };
  };

  if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
  const valid = validateStreamFeedArgs(args);
  if ('message' in valid) return refuse(valid.code, valid.message);
  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
  if (typeof TerminalEmulator.streamFeedPut !== 'function') return refuse('native_error', 'put_stream_feed is not available in this build');
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');

  const { feedJson, expectedSha256, expectedBytes } = valid.args;
  const op = STREAM_FEED_OP;
  const target = STREAM_FEED_TARGET;
  const principalTag = ingress.principal.slice(0, 8);
  const feedTag = `sha=${valid.sha256.slice(0, 12)} bytes=${valid.bytes}`;
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call put_stream_feed again';

  const store = async (auth: { via: 'tap' } | { via: 'rule'; ruleId: string }): Promise<ToolResult> => {
    if (auth.via === 'rule') {
      if (!(await mcpAlwaysAllowMatches(ingress.principal, op, target, null))) return refuse('target_changed', ruleGone);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
    }
    if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
    if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before the feed could be stored');

    let raw: unknown;
    try {
      raw = await TerminalEmulator.streamFeedPut!(feedJson, expectedSha256, expectedBytes, ingress.principal, deadlineMs, callId);
    } catch {
      return refuse('native_error', 'the feed could not be stored');
    }
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    const parsed = parseStreamFeedStoreResult(raw, { sha256: valid.sha256, bytes: valid.bytes });
    if (!parsed) return refuse('native_error', 'could not read the store result');
    // Native wrote the storing / outcome line itself.
    if ('code' in parsed) {
      logInfo('MCPBridge', `put_stream_feed not stored (${parsed.code}, ${feedTag})`);
      return { ok: false, error: `the feed was not stored (${parsed.code}); the previous feed is kept`, code: parsed.code };
    }
    logInfo('MCPBridge', `put_stream_feed stored (${feedTag}, principal=${principalTag})`);
    return { ok: true, data: { stored: true, sha256: parsed.sha256, bytes: parsed.bytes, receivedAt: parsed.receivedAt, untrusted: true } };
  };

  try {
    // 1. always-allow rule (only after every refusal class above).
    if (await mcpAlwaysAllowMatches(ingress.principal, op, target, null)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched put_stream_feed (principal=${principalTag})`);
        await audit('always_allowed');
        return await store({ via: 'rule', ruleId: rule.id });
      }
      logError('MCPBridge', 'always-allow rule matched put_stream_feed but could not be listed; asking instead');
    }

    // No "Skip all approvals" step: the feed is tainted content.

    // 2. Nobody to ask: refuse at once, never queue a dialog in the background.
    const notAttended = 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now';
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'put_stream_feed refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }

    // 3. Dialog (deny / once / always allow this client to store the feed).
    await audit('approval_requested');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'put_stream_feed refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }
    const dialogBudgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
    if (!(dialogBudgetMs > 0)) return refuse('timeout', 'the request expired before it could be shown for approval');
    const label = t('mcp.stream_feed_rule_label');
    const { decision } = await requestApprovalDetailed({
      kind: 'put_stream_feed',
      summary: t('mcp.approval_stream_feed'),
      detail: t('mcp.approval_stream_feed_detail', { bytes: String(valid.bytes), sha: valid.sha256.slice(0, 12) }),
      origin: ingress,
      alwaysAllowable: { op, targetLabel: label },
    }, dialogBudgetMs, approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always') {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, null, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for put_stream_feed (principal=${principalTag})`);
        await audit('always_allow_saved');
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); storing once`);
        await audit('always_allow_not_saved');
        showToast('mcp.always_allow_not_saved_stream_feed', 'The "always allow" rule could not be saved. The feed is stored this once.');
      }
    }
    // A tap authorized this call itself (once or always): no rule re-match.
    return await store({ via: 'tap' });
  } catch {
    return refuse('native_error', 'the feed could not be stored');
  }
}

/**
 * apply_staged_env_secret (lib/mcp-env-secret.ts): places one allow-listed key
 * from a file the owner staged in the app's external files dir. The request
 * carries only name / sha256 / size; the value never enters JS. Order:
 * setting, arguments, epoch, STOP-ALL, native support, deadline, then (1) an
 * always-allow rule for (principal, apply_staged_env_secret, `env-secret:NAME`),
 * (2) `not_attended` when Shelly is not in the foreground, (3) the dialog.
 * There is NO "Skip all approvals" step (owner spec: rule or tap only).
 * Native validates again and writes the outcome lines itself.
 */
type ToolErrorCode = Extract<ToolResult, { ok: false }>['code'];

async function envSecretTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string,
  deadlineMs: number,
): Promise<ToolResult> {
  const lineBase = { kind: 'mcp_env_secret', event: 'mcp_env_secret', principal: ingress.principal };
  const rawName = typeof args?.name === 'string' ? args.name.slice(0, 40) : '';
  const audit = async (code: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({ ...lineBase, code, ...(isEnvSecretName(rawName) ? { name: rawName } : {}) }));
      if (!ok) logError('MCPBridge', `apply_staged_env_secret audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `apply_staged_env_secret audit line not written (${code})`);
    }
  };
  const refuse = async (code: string, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('revoked');
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit(code);
    return { ok: false, error, code: code as ToolErrorCode };
  };

  if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
  const valid = validateEnvSecretArgs(args);
  if ('message' in valid) return refuse(valid.code, valid.message);
  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
  if (typeof TerminalEmulator.applyStagedEnvSecret !== 'function') return refuse('native_error', 'apply_staged_env_secret is not available in this build');
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');

  const { name, expectedSha256, expectedBytes } = valid.args;
  const op = ENV_SECRET_OP;
  const target = envSecretTarget(name);
  const principalTag = ingress.principal.slice(0, 8);
  const tag = `name=${name} bytes=${expectedBytes}`;
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call apply_staged_env_secret again';

  const place = async (auth: { via: 'tap' } | { via: 'rule'; ruleId: string }): Promise<ToolResult> => {
    if (auth.via === 'rule') {
      if (!(await mcpAlwaysAllowMatches(ingress.principal, op, target, null))) return refuse('target_changed', ruleGone);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
    }
    if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
    if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before the key could be placed');

    let raw: unknown;
    try {
      raw = await TerminalEmulator.applyStagedEnvSecret!(name, expectedSha256, expectedBytes, ingress.principal, deadlineMs, callId);
    } catch {
      return refuse('native_error', 'the key could not be placed');
    }
    // Native returned: the value may already be placed, so report its result regardless of the epoch.
    const parsed = parseEnvSecretResult(raw, name);
    if (!parsed) {
      await audit('native_error');
      return { ok: false, error: 'could not read the placement result; check the audit log', code: 'native_error' };
    }
    // Native wrote the outcome line itself.
    if ('error' in parsed) {
      logInfo('MCPBridge', `apply_staged_env_secret not applied (${parsed.code}, ${tag}, principal=${principalTag})`);
      return { ok: false, error: parsed.error, code: parsed.code as ToolErrorCode };
    }
    logInfo('MCPBridge', `apply_staged_env_secret done (${tag}, principal=${principalTag})`);
    return parsed;
  };

  try {
    // 1. always-allow rule (only after every refusal class above).
    if (await mcpAlwaysAllowMatches(ingress.principal, op, target, null)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched apply_staged_env_secret (principal=${principalTag})`);
        await audit('always_allowed');
        return await place({ via: 'rule', ruleId: rule.id });
      }
      logError('MCPBridge', 'always-allow rule matched apply_staged_env_secret but could not be listed; asking instead');
    }

    // No "Skip all approvals" step: a key is placed by a rule or a tap only.

    // 2. Nobody to ask: refuse at once, never queue a dialog in the background.
    const notAttended = 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now';
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'apply_staged_env_secret refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }

    // 3. Dialog (deny / once / always allow this client to place this key).
    await audit('approval_requested');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'apply_staged_env_secret refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }
    const dialogBudgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
    if (!(dialogBudgetMs > 0)) return refuse('timeout', 'the request expired before it could be shown for approval');
    const label = t('mcp.env_secret_rule_label', { name });
    const { decision } = await requestApprovalDetailed({
      kind: 'apply_staged_env_secret',
      summary: t('mcp.approval_env_secret', { name }),
      detail: t(name === 'LOCAL_LLM_API_KEY' ? 'mcp.approval_local_env_secret_detail' : 'mcp.approval_env_secret_detail',
        { name, bytes: String(expectedBytes), sha: expectedSha256.slice(0, 12) }),
      origin: ingress,
      alwaysAllowable: { op, targetLabel: label },
    }, dialogBudgetMs, approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always') {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, null, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for apply_staged_env_secret (principal=${principalTag})`);
        await audit('always_allow_saved');
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); placing once`);
        await audit('always_allow_not_saved');
        showToast('mcp.always_allow_not_saved_env_secret', 'The "always allow" rule could not be saved. The key is placed this once.');
      }
    }
    // A tap authorized this call itself (once or always): no rule re-match.
    return await place({ via: 'tap' });
  } catch {
    return refuse('native_error', 'the key could not be placed');
  }
}

/**
 * put_agent_definition (RS-3, lib/mcp-agent-definition.ts): creates or changes
 * one agent definition. It arrives here only through the native consumer's
 * handoff (AgentDefinitionCore.kt: setting, arguments, epoch, STOP-ALL, then
 * RN live). Order here: setting → arguments (full check) → epoch → STOP-ALL →
 * deadline → target (update: the agent exists) → policy deny (POLICY-001 on
 * the resulting action; classifyRunAgentDeny) → requestId → (1) always-allow
 * rule for (principal, put_agent_definition, `agentdef:new` /
 * `agentdef:<id>`), only when the policy could be judged → (2) not_attended
 * when Shelly is not in the foreground → (3) the dialog. NO "Skip all
 * approvals" step: a definition written over MCP is external content. Every
 * check is repeated right before the execution, which marks the agent first
 * (nothing is created or changed without the mark).
 */
async function agentDefinitionTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string,
  deadlineMs: number,
): Promise<ToolResult> {
  const audit = async (kind: 'mcp_typed_op_refused' | 'mcp_agent_definition', code: string, agentId?: string): Promise<void> => {
    try {
      const line = { kind, event: 'mcp_put_agent_definition', principal: ingress.principal, code, ...(agentId ? { agentId } : {}) };
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(agentId ?? null, JSON.stringify(line));
      if (!ok) logError('MCPBridge', `put_agent_definition audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `put_agent_definition audit line not written (${code})`);
    }
  };
  const rawAgentId = typeof args?.agentId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(args.agentId) ? args.agentId : undefined;
  const refuse = async (code: string, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('mcp_typed_op_refused', 'revoked', rawAgentId);
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit('mcp_typed_op_refused', code, rawAgentId);
    return { ok: false, error, code: code as ToolErrorCode };
  };
  const HALTED = 'all agents are stopped (STOP-ALL is on); nothing was created or changed';

  if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
  const valid = validatePutAgentDefinitionArgs(args);
  if ('refusal' in valid) return refuse(valid.refusal.code, valid.refusal.message);
  const a = valid.args;
  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (await stopAllActive()) return refuse('halted', HALTED);
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');

  const existing = a.mode === 'update' ? useAgentStore.getState().agents.find((x) => x.id === a.agentId) ?? null : null;
  if (a.mode === 'update' && !existing) return refuse('unknown_agent', 'no agent with that id (see list_agents)');
  if (existing && (existing.autonomous === true || existing.continuous)) {
    return refuse('policy_denied', 'this agent is autonomous or continuous; only the owner changes it, in the app');
  }
  // The scheduler decides which cron shapes it can arm (the argument check only checked the grammar).
  if (typeof a.definition.schedule === 'string') {
    const { cronToIntervalMs } = await import('@/lib/agent-scheduler');
    if (cronToIntervalMs(a.definition.schedule) === null) return refuse('invalid_params', 'definition.schedule is not a schedule Shelly can arm');
  }
  const policy = await userPolicy();
  const deny = classifyRunAgentDeny({
    agentId: a.mode === 'update' ? a.agentId : 'agentdef-new',
    agent: { action: a.definition.action ?? existing?.action, actions: existing?.actions },
    halted: false,
    tainted: false,
    policy,
    homeDir: homeDir(),
  });
  if (deny.refusal) return refuse(deny.refusal.code, deny.refusal.message);

  const remembered = rememberedAgentDefinition(ingress.principal, a, Date.now());
  if (remembered?.kind === 'conflict') return refuse('invalid_params', 'requestId was already used for another request');
  if (remembered?.kind === 'same') {
    const prior = await remembered.result;
    return 'data' in prior ? { ok: true, data: { ...prior.data, existing: true } } : { ok: false, error: prior.error, code: prior.code as ToolErrorCode };
  }

  const op = PUT_AGENT_DEFINITION_OP;
  const target = agentDefinitionRuleTarget(a);
  const principalTag = ingress.principal.slice(0, 8);
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call put_agent_definition again';

  const execute = async (auth: { via: 'tap' } | { via: 'rule'; ruleId: string }): Promise<ToolResult> => {
    if (auth.via === 'rule') {
      if (!(await mcpAlwaysAllowMatches(ingress.principal, op, target, null))) return refuse('target_changed', ruleGone);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
    }
    if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
    if (await stopAllActive()) return refuse('halted', HALTED);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before the definition could be written');
    if (a.mode === 'update' && !useAgentStore.getState().agents.some((x) => x.id === a.agentId)) {
      return refuse('unknown_agent', 'no agent with that id (see list_agents)');
    }
    const again = rememberedAgentDefinition(ingress.principal, a, Date.now());
    if (again?.kind === 'conflict') return refuse('invalid_params', 'requestId was already used for another request');
    let pending: Promise<AgentDefinitionResult>;
    if (again?.kind === 'same') {
      pending = again.result;
    } else {
      const deps = await defaultAgentDefinitionDeps(
        async (cmd) => {
          const r = await execCommand(cmd, 120_000);
          if (r.exitCode !== 0) throw new Error(r.stderr || `exit ${r.exitCode}`);
          return r.stdout;
        },
        (code, agentId) => audit('mcp_agent_definition', code, agentId),
      );
      pending = executePutAgentDefinition(a, ingress.principal, callId, deps);
      rememberAgentDefinition(ingress.principal, a, Date.now(), pending);
    }
    // From here the request has run: answer its result regardless of the epoch.
    const r = await pending;
    if ('error' in r) {
      logInfo('MCPBridge', `put_agent_definition ${a.mode} failed (${r.code}, principal=${principalTag})`);
      return { ok: false, error: r.error, code: r.code as ToolErrorCode };
    }
    logInfo('MCPBridge', `put_agent_definition ${a.mode} ${r.data.agentId} done (enabled=${r.data.enabled}, principal=${principalTag})`);
    return { ok: true, data: { ...r.data, ...(again?.kind === 'same' ? { existing: true } : {}) } };
  };

  try {
    // 1. always-allow rule — only when the policy could be judged for the declared action.
    if (deny.ruleEligible && await mcpAlwaysAllowMatches(ingress.principal, op, target, null)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched put_agent_definition ${target} (principal=${principalTag})`);
        await audit('mcp_agent_definition', 'always_allowed', rawAgentId);
        return await execute({ via: 'rule', ruleId: rule.id });
      }
      logError('MCPBridge', 'always-allow rule matched put_agent_definition but could not be listed; asking instead');
    }

    // No "Skip all approvals" step: the definition is external content.

    // 2. Nobody to ask: refuse at once.
    const notAttended = 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now';
    if (!appIsForeground()) return await refuse('not_attended', notAttended);

    // 3. Dialog (deny / once / always allow this client for this target).
    await audit('mcp_agent_definition', 'approval_requested', rawAgentId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (!appIsForeground()) return await refuse('not_attended', notAttended);
    const dialogBudgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
    if (!(dialogBudgetMs > 0)) return refuse('timeout', 'the request expired before it could be shown for approval');
    const d = a.definition;
    const label = a.mode === 'create'
      ? t('mcp.agent_definition_rule_label_new')
      : t('mcp.agent_definition_rule_label_update', { agent: a.agentId }).slice(0, 64); // MAX_LABEL_CHARS
    const promptPreview = typeof d.prompt === 'string' ? (d.prompt.length > 300 ? `${d.prompt.slice(0, 300)}…` : d.prompt) : '—';
    const { decision } = await requestApprovalDetailed({
      kind: 'put_agent_definition',
      summary: a.mode === 'create'
        ? t('mcp.approval_agent_definition_create')
        : t('mcp.approval_agent_definition_update', { agent: shortName(existing?.name ?? a.agentId) }),
      detail: (a.mode === 'create' ? '' : `${existing?.name ?? '—'} (${a.agentId})\n`) + t('mcp.approval_agent_definition_detail', {
        fields: Object.keys(d).join(', '),
        name: d.name ?? existing?.name ?? '—',
        tool: d.tool?.type ?? '—',
        schedule: d.schedule === undefined ? '—' : d.schedule ?? 'manual',
        enabled: a.enabled === null ? '—' : String(a.enabled),
        prompt: promptPreview,
      }),
      origin: ingress,
      ...(deny.ruleEligible ? { alwaysAllowable: { op, targetLabel: label } } : {}),
    }, dialogBudgetMs, approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always' && deny.ruleEligible) {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, null, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for put_agent_definition ${target} (principal=${principalTag})`);
        await audit('mcp_agent_definition', 'always_allow_saved', rawAgentId);
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); writing once`);
        await audit('mcp_agent_definition', 'always_allow_not_saved', rawAgentId);
        showToast('mcp.always_allow_not_saved_agent_definition', 'The "always allow" rule could not be saved. The definition is written this once.');
      }
    }
    // A tap authorized this call itself (once or always): no rule re-match.
    return await execute({ via: 'tap' });
  } catch {
    return refuse('native_error', 'the agent definition could not be written');
  }
}

/**
 * put_file (RS-2; PutFileCore.kt decides, PutFileStore.kt writes). It arrives
 * here only through the native typed-op consumer's handoff (no rule matched
 * natively, RN live). Order, as the other typed ops: setting, arguments,
 * epoch, STOP-ALL, native support, deadline, then native putFileResolve (the
 * policy deny stage: roots after symlinks, control areas, symlink /
 * hard-linked leaf, missing parent; then the idempotency stage), then (1) an
 * always-allow rule for (principal, put_file, `filedir:<real parent dir>`),
 * (2) `not_attended` when Shelly is not in the foreground, (3) the dialog,
 * which offers "always allow" for that directory. No "Skip all approvals"
 * step: the content is external input. Native validates, re-resolves (must
 * still be the real path shown) and writes temp file → provenance record →
 * rename, and writes the outcome line itself. The content and the path are
 * never logged or audited; the client gets the path's hash only.
 */
async function putFileTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string,
  deadlineMs: number,
): Promise<ToolResult> {
  const lineBase = { kind: PUT_FILE_AUDIT_KIND, event: PUT_FILE_AUDIT_KIND, principal: ingress.principal };
  const audit = async (code: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({ ...lineBase, code }));
      if (!ok) logError('MCPBridge', `put_file audit line not written (${code})`);
    } catch {
      logError('MCPBridge', `put_file audit line not written (${code})`);
    }
  };
  const refuse = async (code: string, error: string): Promise<ToolResult> => {
    if (epoch !== queueEpoch) {
      await audit('revoked');
      return { ok: false, error: REVOKED_ERROR, code: 'revoked' };
    }
    await audit(code);
    return { ok: false, error, code: code as ToolErrorCode };
  };

  if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
  const valid = validatePutFileArgs(args);
  if ('refusal' in valid) return refuse(valid.refusal.code, valid.refusal.message);
  if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
  if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
  if (typeof TerminalEmulator.putFileResolve !== 'function' || typeof TerminalEmulator.putFileWrite !== 'function') {
    return refuse('native_error', 'put_file is not available in this build');
  }
  if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before it could be shown for approval');

  const { requestId, bytes, content } = valid.args;
  const sha256 = sha256HexOfBytes(content);
  const roots = [homeDir(), ...useSidebarStore.getState().repoPaths];
  const op = PUT_FILE_OP;
  const principalTag = ingress.principal.slice(0, 8);
  const ruleGone = 'the always-allow rule no longer applies (removed, or the rules became unreadable); call put_file again';

  try {
    // Policy deny stage, then the idempotency stage (native, authoritative).
    const resolved = parsePutFileResolve(await TerminalEmulator.putFileResolve!(valid.args.path, roots, ingress.principal, requestId, sha256, bytes));
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (!resolved) return refuse('native_error', 'could not resolve the path');
    if ('error' in resolved) {
      logInfo('MCPBridge', `put_file refused (${resolved.code})`);
      return refuse(resolved.code, resolved.error);
    }
    if ('existing' in resolved) {
      await audit('existing_seen');
      logInfo('MCPBridge', `put_file requestId repeated; answered with the earlier result (principal=${principalTag})`);
      return { ok: true, data: { ...resolved.existing, ...(requestId ? { requestId } : {}), existing: true } };
    }
    const { realPath, pathSha256, target } = resolved;

    const write = async (auth: { via: 'tap' } | { via: 'rule'; ruleId: string }): Promise<ToolResult> => {
      if (auth.via === 'rule') {
        if (!target || !(await mcpAlwaysAllowMatches(ingress.principal, op, target, null))) return refuse('target_changed', ruleGone);
        const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
        if (!still || still.id !== auth.ruleId) return refuse('target_changed', ruleGone);
      }
      if (!typedOpsEnabled()) return refuse('disabled', TYPED_OPS_DISABLED_MESSAGE);
      if (await stopAllActive()) return refuse('halted', 'all agents are stopped (STOP-ALL is on)');
      if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
      if (Date.now() >= deadlineMs) return refuse('timeout', 'the request expired before the file could be written');
      let raw: unknown;
      try {
        raw = await TerminalEmulator.putFileWrite!(JSON.stringify(args), ingress.principal, deadlineMs, callId, roots, realPath);
      } catch {
        return refuse('native_error', 'the file could not be written');
      }
      // Native returned: the file may be written, so report its result regardless of the epoch.
      const parsed = parsePutFileWriteResult(raw, { sha256, bytes, pathSha256, requestId });
      if (!parsed) {
        await audit('native_error');
        return { ok: false, error: 'could not read the write result; check the audit log', code: 'native_error' as ToolErrorCode };
      }
      // Native wrote the outcome line itself.
      if ('error' in parsed) {
        logInfo('MCPBridge', `put_file not written (${parsed.code}, principal=${principalTag})`);
        return { ok: false, error: parsed.error, code: parsed.code as ToolErrorCode };
      }
      logInfo('MCPBridge', `put_file written (bytes=${bytes}, principal=${principalTag})`);
      return { ok: true, data: parsed.data };
    };

    // 1. always-allow rule for the real directory (only after every refusal class above).
    if (target && await mcpAlwaysAllowMatches(ingress.principal, op, target, null)) {
      const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, op, target, null);
      if (rule) {
        logInfo('MCPBridge', `always-allow rule ${rule.id} matched put_file (principal=${principalTag})`);
        await audit('always_allowed');
        return await write({ via: 'rule', ruleId: rule.id });
      }
      logError('MCPBridge', 'always-allow rule matched put_file but could not be listed; asking instead');
    }

    // No "Skip all approvals" step: the content is external input.

    // 2. Nobody to ask: refuse at once, never queue a dialog in the background.
    const notAttended = 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now';
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'put_file refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }

    // 3. Dialog (deny / once / always allow this client to write files directly in this directory).
    await audit('approval_requested');
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (!appIsForeground()) {
      logInfo('MCPBridge', 'put_file refused (not_attended)');
      return await refuse('not_attended', notAttended);
    }
    const dialogBudgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
    if (!(dialogBudgetMs > 0)) return refuse('timeout', 'the request expired before it could be shown for approval');
    const label = target ? putFileRuleLabel(t('mcp.put_file_rule_label'), target) : '';
    const { decision } = await requestApprovalDetailed({
      kind: 'put_file',
      summary: t('mcp.approval_put_file', { bytes: String(bytes) }),
      detail: t('mcp.approval_put_file_detail', { path: realPath, bytes: String(bytes), sha: sha256.slice(0, 12) }),
      origin: ingress,
      ...(target ? { alwaysAllowable: { op, targetLabel: label } } : {}),
    }, dialogBudgetMs, approvalTimeoutMs, callId);
    if (epoch !== queueEpoch) return refuse('revoked', REVOKED_ERROR);
    if (decision === 'deny') return refuse('denied', 'denied by user (or timed out waiting for a response)');
    if (Date.now() >= deadlineMs) return refuse('timeout', 'the approval came after the request expired');
    if (decision === 'always' && target) {
      const added = await addMcpAlwaysAllowRule(ingress.principal, op, target, null, label, null, callId);
      if (added.ok) {
        logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for put_file (principal=${principalTag})`);
        await audit('always_allow_saved');
      } else {
        logError('MCPBridge', `always-allow rule not saved (${added.code}); writing once`);
        await audit('always_allow_not_saved');
        showToast('mcp.always_allow_not_saved_put_file', 'The "always allow" rule could not be saved. The file is written this once.');
      }
    }
    // A tap authorized this call itself (once or always): no rule re-match.
    return await write({ via: 'tap' });
  } catch {
    return refuse('native_error', 'the file could not be written');
  }
}

const PIPELINE_CONFIG_AUDIT = 'mcp_update_pipeline_config';
// The approval deadline (from receipt) of update_pipeline_config /
// update_delivery_script / stage_install: the tap (RN's dialog, or the
// lock-screen approval) must come before it (owner decision 2026-11-29: 5 min).
// KEEP IN SYNC: McpInstallOpDecision.kt PRE_APPROVAL_MS.
const INSTALL_CLASS_PRE_APPROVAL_MS = 300_000;
// Matches STAGE_INSTALL_RESULT_TIMEOUT_MS in shelly-mcp-server.js.
const PIPELINE_CONFIG_RESULT_TIMEOUT_MS = 470_000;

type PipelineConfigFailureCode = 'timeout' | 'revoked' | 'agent_not_found' | 'other';

type PipelineConfigAuditSwap = {
  changedPipelineIds: string[];
  swapStatus: 'created' | 'updated';
  sha256: string;
  bytes: number;
  backupCreated: boolean;
  previousSha256?: string;
};

type PipelineConfigAuditCounts = PipelineConfigAuditSwap & {
  rebuiltCount: number;
  rebuildFailedCount: number;
  rebuiltAgentIds: string[];
  failedAgentIds: string[];
  failedReasonCodes: PipelineConfigFailureCode[];
  webSearchRebound: string[];
  webSearchRebindFailed: string[];
};

// Bind the bytes sent to the parser to the measured digest, even if the
// Downloads file changes during this read. ASCII output survives the JNI
// string conversion, including configs containing supplementary characters.
const PIPELINE_CONFIG_READ = String.raw`
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const [file, cap, expectedBytes, expectedHash] = process.argv.slice(1);
const staged = expectedHash !== undefined;
let result;
try {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('not a regular file');
    const buffer = Buffer.alloc(Number(cap) + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    const bytes = buffer.subarray(0, size);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (staged && size !== Number(expectedBytes)) result = { error: 'size_mismatch' };
    else if (staged && sha256 !== expectedHash) result = { error: 'digest_mismatch' };
    else if (size > Number(cap)) result = { error: 'invalid_current' };
    else {
      try {
        result = { sha256, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
      } catch {
        result = staged ? { error: 'invalid_config' } : { error: 'invalid_current', sha256 };
      }
    }
  } finally {
    fs.closeSync(fd);
  }
} catch (error) {
  result = staged ? { error: 'staged_missing' }
    : error.code === 'ENOENT' ? { sha256: null, text: null } : { error: 'invalid_current' };
}
console.log(JSON.stringify(result).replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
`;

function pipelineShellOutcome(stdout: string): unknown {
  // Native shells can print startup text before the response.
  return JSON.parse(stdout.trimEnd().split('\n').at(-1) ?? '');
}

async function readPipelineConfig(
  path: string, parentCheck: string, staged?: { bytes: number; sha256: string },
): Promise<PipelineConfigRead> {
  const result = await execCommand(`
if ${parentCheck}; then printf '{"error":"verify_failed"}\\n'; exit 0; fi
command -v node >/dev/null 2>&1 || { printf '{"error":"node_unavailable"}\\n'; exit 0; }
NODE_OPTIONS= node -e ${shellQuote(PIPELINE_CONFIG_READ)} -- ${shellQuote(path)} ${ARTICLE_PIPELINE_FILE_MAX_BYTES}${staged ? ` ${staged.bytes} ${staged.sha256}` : ''}
`, 15_000);
  if (result.exitCode !== 0) return { error: 'verify_failed' };
  return pipelineShellOutcome(result.stdout) as PipelineConfigRead;
}

// Reconciliation may encounter a replacement larger than the config reader's cap.
async function measurePipelineConfigSha256(path: string, targetCheck: string): Promise<string | undefined> {
  const result = await execCommand(`
target=${shellQuote(path)}
if ${targetCheck}; then exit 1; fi
[ -f "$target" ] || exit 1
digest=$(sha256sum "$target" 2>/dev/null || toybox sha256sum "$target" 2>/dev/null) || exit 1
printf '%s\\n' "\${digest%% *}"
`, 15_000);
  const digest = result.stdout.trimEnd().split('\n').at(-1) ?? '';
  if (result.exitCode === 0 && /^[0-9a-f]{64}$/.test(digest)) return digest;
}

// These script outcomes affirm that the target rename did not happen.
const PIPELINE_CONFIG_SWAP_ERRORS = new Set([
  'timeout', 'verify_failed', 'staged_missing', 'size_mismatch', 'digest_mismatch',
  'node_unavailable', 'syntax_error', 'current_changed', 'backup_failed', 'native_error',
]);

function swapPipelineConfig(
  stagedPath: string, expectedSha256: string, expectedBytes: number, target: string, previousSha256: string | null,
  resultDeadlineMs: number, callId: string,
) {
  return execCommand(String.raw`
f=${shellQuote(stagedPath)}
expected=${expectedSha256}
bytes=${expectedBytes}
target=${shellQuote(target)}
agents=${shellQuote(`${homeDir()}/.shelly/agents`)}
shelly=${shellQuote(`${homeDir()}/.shelly`)}
tmp="$target.new"
backup="$target.bak"
deadline_ms=${shellQuote(String(resultDeadlineMs))}
previous=${previousSha256 ?? 'null'}
error() {
  printf '{"error":"%s"}\n' "$1"
  exit 1
}
fail() {
  rm -f "$tmp" 2>/dev/null
  error "$1"
}
sha256() {
  { sha256sum "$1" 2>/dev/null || toybox sha256sum "$1" 2>/dev/null; } | cut -c1-64
}
if [ "$(date +%s)" -ge "$(( deadline_ms / 1000 ))" ]; then error timeout; fi
if [ -L /sdcard/Download ] || [ -L "$shelly" ] || [ -L "$agents" ] ||
   [ -L "$target" ] || [ -L "$tmp" ] || [ -L "$backup" ]; then error verify_failed; fi
[ -f "$f" ] && [ ! -L "$f" ] || error staged_missing
[ "$(stat -c %s "$f" 2>/dev/null)" = "$bytes" ] || error size_mismatch
[ "$(sha256 "$f")" = "$expected" ] || error digest_mismatch
command -v node >/dev/null 2>&1 || error node_unavailable
mkdir -p "$agents" 2>/dev/null || error verify_failed
rm -f "$tmp" 2>/dev/null && cp "$f" "$tmp" 2>/dev/null || fail verify_failed
measured_bytes=$(stat -c %s "$tmp" 2>/dev/null)
[ "$measured_bytes" = "$bytes" ] || fail size_mismatch
measured_sha=$(sha256 "$tmp")
[ "$measured_sha" = "$expected" ] || fail verify_failed
NODE_OPTIONS= node -e 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))' < "$tmp" 2>/dev/null || fail syntax_error
status=created
backed_up=false
if [ -e "$target" ] || [ -L "$target" ]; then
  [ -f "$target" ] && [ ! -L "$target" ] && [ "$(sha256 "$target")" = "$previous" ] || fail current_changed
  rm -f "$backup" 2>/dev/null && cp "$target" "$backup" 2>/dev/null || fail backup_failed
  status=updated
  backed_up=true
elif [ "$previous" != null ]; then
  fail current_changed
fi
mv -f "$tmp" "$target" 2>/dev/null || fail native_error
printf '{"status":"%s","sha256":"%s","bytes":%s,"backupCreated":%s}\n' \
  "$status" "$measured_sha" "$measured_bytes" "$backed_up"
`, 60_000, undefined, callId);
}

// Requests can validate and wait for approval concurrently. Keep each swap
// and its rebuilds together so an older snapshot cannot finish after a newer one.
let pipelineConfigWriteQueue: Promise<void> = Promise.resolve();

async function updatePipelineConfigTool(
  args: Record<string, unknown>, epoch: number, ingress: McpIngress, callId: string, deadlineMs: number,
  resultDeadlineMs: number,
): Promise<ToolResult> {
  let committedSwap: PipelineConfigAuditSwap | undefined;
  const rebuilt: string[] = [];
  const rebuildFailed: { agentId: string; reason: string }[] = [];
  const failedReasonCodes: PipelineConfigFailureCode[] = [];
  let webSearchRebound: string[] = [];
  let webSearchRebindFailed: string[] = [];
  const recordFailure = (agentId: string, reason: string, code: PipelineConfigFailureCode): void => {
    rebuildFailed.push({ agentId, reason });
    failedReasonCodes.push(code);
  };
  const audit = async (code: string, counts?: PipelineConfigAuditCounts, observedSha256?: string): Promise<void> => {
    try {
      const ok = await TerminalEmulator.appendMcpIngressAudit?.(null, JSON.stringify({
        kind: PIPELINE_CONFIG_AUDIT, event: PIPELINE_CONFIG_AUDIT, principal: ingress.principal, code, ...counts, observedSha256,
      }));
      if (ok) return;
    } catch {
      // Audit errors use fixed fields only.
    }
    logError('MCPBridge', `update_pipeline_config audit line not written (${code})`);
  };
  const committedCounts = (): PipelineConfigAuditCounts | undefined => committedSwap && ({
    ...committedSwap,
    rebuiltCount: rebuilt.length,
    rebuildFailedCount: rebuildFailed.length,
    rebuiltAgentIds: rebuilt.slice(),
    failedAgentIds: rebuildFailed.map(({ agentId }) => agentId),
    failedReasonCodes: failedReasonCodes.slice(),
    webSearchRebound,
    webSearchRebindFailed,
  });
  const revokedResult: ToolResult = { ok: false, error: REVOKED_ERROR, code: 'revoked' };
  const revoked = async (): Promise<ToolResult> => {
    await audit('revoked', committedCounts());
    return revokedResult;
  };
  const refuseConfig = async (code: PipelineConfigErrorCode, error: string): Promise<ToolResult> => {
    await audit(code);
    return epoch !== queueEpoch ? revokedResult : { ok: false, error, code };
  };
  const timeout = async (counts?: PipelineConfigAuditCounts, opts?: { expiryJudged?: boolean }): Promise<ToolResult> => {
    // With expiryJudged, prepare already decided the expiry; the base flow
    // reached timeout() in the same continuation as that decision, so no
    // epoch change could land before the audit. Keep that parity: an epoch
    // change after prepare's judgment must not rewrite the audit code to
    // 'revoked' (the response below still follows the epoch, as before).
    if (!opts?.expiryJudged && epoch !== queueEpoch) return revoked();
    await audit('timeout', counts);
    const error = counts
      ? 'timed out: the config swap committed. See the audit record for rebuild outcomes'
      : PIPELINE_CONFIG_ERRORS.timeout;
    return epoch !== queueEpoch ? revokedResult : { ok: false, error, code: 'timeout' };
  };
  const nativeError = PIPELINE_CONFIG_NATIVE_ERROR;
  const shellRefusal = (code: string) => {
    if (!Object.prototype.hasOwnProperty.call(PIPELINE_CONFIG_ERRORS, code)) return refuseConfig('native_error', nativeError);
    return refuseConfig(code as PipelineConfigErrorCode, PIPELINE_CONFIG_ERRORS[code]);
  };

  if (epoch !== queueEpoch) return revoked();
  if (!execEnabled()) return refuseConfig('disabled', EXEC_DISABLED_ERROR);

  try {
    // Argument validation, the staged config's validation, the rebuild
    // pairs and presets, and the diff against the current config live in
    // the UI-independent prepare (lib/mcp-pipeline-config-prepare.ts);
    // this ladder keeps the audit, the approval and the execution. The
    // settings are read at prepare's rebuild-validation point, exactly
    // where this flow used to read the store.
    const preparedConfig = await preparePipelineConfig({
      args,
      home: homeDir(),
      resultDeadlineMs,
      readConfig: readPipelineConfig,
      getSettings: () => {
        const { agentVaultPath, agentCustomPath } = useSettingsStore.getState().settings;
        return { agentVaultPath, agentCustomPath };
      },
      checks: {
        isRevoked: () => epoch !== queueEpoch,
        isExpired: () => Date.now() >= deadlineMs,
      },
    });
    if ('interruption' in preparedConfig) {
      return preparedConfig.interruption === 'revoked' ? revoked() : timeout(undefined, { expiryJudged: true });
    }
    if (preparedConfig.ok === false) {
      return refuseConfig(preparedConfig.code, preparedConfig.error);
    }
    const { stagedPath, expectedSha256, expectedBytes, target, changedPipelineIds, webSearchChangedPipelineIds, rebuilds } = preparedConfig.snapshot;

    // Seal everything the swap and the rebuilds may act on for the shared
    // execution boundary. The exec gate keeps its existing check point
    // inside the serialized write queue below, hence deferExecGate. The
    // binding's normalized arguments carry the rebuild pairs themselves,
    // and the snapshot keeps them next to the presets built from them.
    const executionBinding = {
      requestId: callId,
      principal: ingress.principal,
      operation: 'update_pipeline_config',
      target,
      normalizedArgs: { stagedPath, expectedSha256, expectedBytes, rebuild: preparedConfig.snapshot.rebuildPairs, webSearchChangedPipelineIds },
      approvalDeadlineMs: deadlineMs,
    };
    const prepared = prepareInstallExecution(installExecutionGate(epoch, callId), executionBinding, expectedSha256,
      preparedConfig.snapshot, { deferExecGate: true });

    await audit('approval_requested');
    if (epoch !== queueEpoch) return revoked();
    if (Date.now() >= deadlineMs) return timeout();
    if (!execEnabled()) return refuseConfig('disabled', EXEC_DISABLED_ERROR);
    const approvalExpiresAt = installApprovalExpiresAt(deadlineMs);
    const decision = await approveInstallClassTool({
      kind: 'update_pipeline_config',
      summary: t('mcp.approval_update_pipeline_config'),
      ...(webSearchChangedPipelineIds.length ? { webSearchChangedPipelineIds: [...webSearchChangedPipelineIds] } : {}),
      detail: t('mcp.approval_update_pipeline_config_detail', {
        basename: stagedPath.split('/').at(-1)!,
        bytes: expectedBytes,
        pipelines: changedPipelineIds.join(', ') || '—',
        agents: rebuilds.map(({ agentId }) => agentId).join(', ') || '—',
      }),
      origin: ingress,
    }, callId, deadlineMs, audit);
    // The boundary matches the approval against the whole binding, then
    // re-checks epoch, STOP-ALL, the decision and approval expiry (in the
    // order the checks above used to run) and consumes the approval once
    // before the swap queue is entered.
    const committed = await prepared.commit(
      { decision, expiresAtMs: approvalExpiresAt, contentId: expectedSha256, ...executionBinding },
      async (snapshot): Promise<ToolResult> => {
        const {
          stagedPath, expectedSha256, expectedBytes, target, targetCheck, previousSha256,
          changedPipelineIds, webSearchChangedPipelineIds, rebuilds, resultDeadlineMs,
        } = snapshot;
        const precedingWrite = pipelineConfigWriteQueue;
        let releaseWrite!: () => void;
        pipelineConfigWriteQueue = new Promise<void>((resolve) => { releaseWrite = resolve; });
        try {
          await precedingWrite;
          if (epoch !== queueEpoch) return revoked();
          if (!execEnabled()) return refuseConfig('disabled', EXEC_DISABLED_ERROR);
          if (Date.now() >= resultDeadlineMs) return timeout();
          // STOP-ALL re-check at the actual execution start, last before
          // the swap (the service_control order): a halt that landed
          // during the queue wait stops the swap. Only the stop facets are
          // re-checked here; this caller's approval/result deadline
          // behaviour above is unchanged.
          if (await prepared.recheckAtExecutionStart({ approvalExpiry: false }) === 'halted') {
            return refuseConfig('halted', STOP_ALL_ERROR);
          }
          const status = previousSha256 === null ? 'created' : 'updated';
          const backupCreated = previousSha256 !== null;
          let outcome: Record<string, unknown> | null = null;
          let exitCode: number | null = null;
          try {
            const result = await swapPipelineConfig(
              stagedPath, expectedSha256, expectedBytes, target, previousSha256, resultDeadlineMs, callId,
            );
            exitCode = result.exitCode;
            outcome = pipelineShellOutcome(result.stdout) as Record<string, unknown> | null;
          } catch {
            // The rename can land before native execution delivers its record.
          }
          if (outcome?.error === 'stop_all_active') return refuseConfig('halted', STOP_ALL_ERROR);
          if (outcome?.error === 'revoked') return revoked();
          if (outcome?.error === 'expired') return timeout();
          if (typeof outcome?.error === 'string' && PIPELINE_CONFIG_SWAP_ERRORS.has(outcome.error)) {
            return epoch !== queueEpoch ? revoked() : shellRefusal(outcome.error);
          }
          if (outcome?.error !== undefined || exitCode !== 0 || outcome?.sha256 !== expectedSha256 || outcome?.bytes !== expectedBytes
            || outcome?.status !== status || outcome?.backupCreated !== backupCreated) {
            let observedSha256: string | null | undefined;
            try {
              const current = await readPipelineConfig(target, targetCheck);
              observedSha256 = current.sha256;
            } catch {
              // Try an independent measurement if the config reader fails.
            }
            if (observedSha256 === undefined) {
              try {
                observedSha256 = await measurePipelineConfigSha256(target, targetCheck);
              } catch {
                // Native execution could not measure the target.
              }
            }
            if (observedSha256 !== expectedSha256) {
              if (observedSha256 === previousSha256) {
                return epoch !== queueEpoch ? revoked() : refuseConfig('native_error', nativeError);
              }
              await audit('native_error', undefined, observedSha256 ?? undefined);
              return epoch !== queueEpoch ? revokedResult : { ok: false, error: nativeError, code: 'native_error' };
            }
          }
          committedSwap = {
            changedPipelineIds, swapStatus: status, sha256: expectedSha256, bytes: expectedBytes, backupCreated,
            ...(previousSha256 === null ? {} : { previousSha256 }),
          };
          const failUnattempted = (fromIndex: number, reason: 'revoked' | 'timeout'): void => {
            for (const { agentId } of rebuilds.slice(fromIndex)) {
              recordFailure(agentId, reason, reason);
            }
          };
          if (epoch !== queueEpoch) {
            failUnattempted(0, 'revoked');
            return revoked();
          }

          for (const [index, { agentId, preset }] of rebuilds.entries()) {
            let writeLanded = false;
            try {
              const { updateAgent } = await import('@/lib/agent-manager');
              if (epoch !== queueEpoch) {
                failUnattempted(index, 'revoked');
                return revoked();
              }
              if (Date.now() >= resultDeadlineMs) {
                failUnattempted(index, 'timeout');
                return timeout(committedCounts());
              }
              // The edit path under persistAgentDraft calls this same writer,
              // which materializes metadata, the run script and the PlanSpec.
              const agent = await updateAgent(agentId, {
                name: preset.name,
                description: preset.prompt.slice(0, 120),
                prompt: preset.prompt,
                orchestration: preset.orchestration,
                action: preset.action,
                actions: undefined,
                tool: preset.tool,
                ...preset.output,
                memory: undefined,
              }, async (command) => {
                if (epoch !== queueEpoch) throw new McpRevokedError(REVOKED_ERROR);
                const executed = await execCommand(command, 120_000);
                if (executed.exitCode !== 0) throw new Error(executed.stderr || `agent persistence exited with code ${executed.exitCode}`);
                if (command.includes(`run-agent-${agentId}.sh`) && command.includes(`plan-agent-${agentId}.json`)) {
                  writeLanded = true;
                }
                return executed.stdout;
              });
              if (agent) rebuilt.push(agentId);
              else recordFailure(agentId, 'agent not found', 'agent_not_found');
            } catch (error) {
              if (writeLanded) {
                rebuilt.push(agentId);
              } else if (error instanceof McpRevokedError) {
                recordFailure(agentId, 'revoked', 'revoked');
              } else {
                const message = error instanceof Error ? error.message : String(error);
                const reason = redactForMcp(message).trim().slice(0, 300) || 'agent persistence failed';
                recordFailure(agentId, reason, 'other');
              }
            }
            if (epoch !== queueEpoch) {
              failUnattempted(index + 1, 'revoked');
              return revoked();
            }
          }

          if (webSearchChangedPipelineIds.length) {
            if (rebuildFailed.length || Date.now() >= resultDeadlineMs) {
              webSearchRebindFailed = [...webSearchChangedPipelineIds];
            } else {
              try {
                const outcome = await TerminalEmulator.rebindWebSearchOptIns([...webSearchChangedPipelineIds]);
                webSearchRebound = outcome.rebound;
                webSearchRebindFailed = outcome.failed;
              } catch {
                webSearchRebindFailed = [...webSearchChangedPipelineIds];
              }
            }
          }
          await audit(status, committedCounts());
          if (epoch !== queueEpoch) return revokedResult;
          return { ok: true, data: {
            status, sha256: expectedSha256, bytes: expectedBytes, backupCreated, previousSha256,
            changedPipelineIds, rebuilt, rebuildFailed,
          } };
        } finally {
          releaseWrite();
        }
      },
    );
    if ('refusal' in committed) {
      if (committed.refusal === 'revoked') return revoked();
      if (committed.refusal === 'halted') return refuseConfig('halted', STOP_ALL_ERROR);
      if (committed.refusal === 'disabled') return refuseConfig('disabled', EXEC_DISABLED_ERROR);
      if (committed.refusal === 'already_consumed') return refuseConfig('native_error', nativeError);
      return refuseConfig('denied', 'denied by user (or timed out waiting for a response)');
    }
    return committed.outcome;
  } catch {
    return epoch !== queueEpoch ? revoked() : refuseConfig('native_error', nativeError);
  }
}

// ── Typed operations: run_agent / get_run_result ─────────────────────────

const AGENTS_DIR = `${FileSystem.documentDirectory}home/.shelly/agents`;

function typedOpsEnabled(): boolean {
  return useSettingsStore.getState().settings.mcpTypedOpsEnabled === true;
}

function refuse(r: TypedOpRefusal): ToolResult {
  return { ok: false, error: r.message, code: r.code };
}

const DISABLED: TypedOpRefusal = { code: 'disabled', message: TYPED_OPS_DISABLED_MESSAGE };
const REVOKED: TypedOpRefusal = { code: 'revoked', message: REVOKED_ERROR };
const UNKNOWN_AGENT: TypedOpRefusal = { code: 'unknown_agent', message: 'no enabled agent with that id (see list_agents)' };
const UNKNOWN_HANDLE: TypedOpRefusal = { code: 'unknown_handle', message: 'no run with that handle for this client' };
const EXPIRED: TypedOpRefusal = { code: 'approval_timeout', message: 'the request expired before the run could start' };
/** Room left after a dialog for the launch and the result write. */
const DIALOG_DEADLINE_MARGIN_MS = 2_000;

/**
 * Step 4: the agent must be in the store AND in ~/.shelly/agents/<id>.json
 * with a matching id and enabled — the check native AgentRuntime.isAgentEnabled
 * makes. Null otherwise (unreadable counts as missing).
 */
async function resolveRunAgentTarget(agentId: string): Promise<Agent | null> {
  const agent = useAgentStore.getState().agents.find((a) => a.id === agentId);
  if (!agent || agent.enabled !== true) return null;
  const raw = await FileSystem.readAsStringAsync(`${AGENTS_DIR}/${agentId}.json`).catch(() => null);
  if (typeof raw !== 'string') return null;
  try {
    const onDisk = JSON.parse(raw);
    if (!onDisk || onDisk.id !== agentId || onDisk.enabled !== true) return null;
  } catch {
    return null;
  }
  return agent;
}

/** STOP-ALL: the store flag or the `.halted` sentinel. An unreadable sentinel counts as halted. */
async function stopAllActive(): Promise<boolean> {
  if (useAgentStore.getState().halted) return true;
  try {
    const info = await FileSystem.getInfoAsync(`${AGENTS_DIR}/.halted`);
    return info.exists === true;
  } catch {
    return true;
  }
}

/** isAgentIngressTainted (true when the mark store is unreadable / overflows,
 *  and on any error). Required lazily: lib/agent-ingress-taint pulls in
 *  expo-secure-store, which the bridge's other callers never need. */
async function agentIngressTainted(agentId: string): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isAgentIngressTainted } = require('@/lib/agent-ingress-taint') as typeof import('@/lib/agent-ingress-taint');
    return (await isAgentIngressTainted(agentId)) !== false;
  } catch {
    return true;
  }
}

/** Steps 5–7 for `agent` (re-run after the dialog too). Writes the taint audit line. */
async function runAgentDenyCheck(agentId: string, agent: Agent, ingress: McpIngress) {
  const halted = await stopAllActive();
  // Only consulted when not halted (classify checks halted first anyway).
  const tainted = halted ? false : await agentIngressTainted(agentId);
  const policy = halted || tainted ? null : await userPolicy();
  // Synchronously after the policy itself: the file state it was read from.
  const policyPin = policyPinFor(policy);
  const result = classifyRunAgentDeny({
    agentId,
    agent,
    halted,
    tainted,
    policy,
    homeDir: homeDir(),
  });
  if (result.refusal?.code === 'tainted') {
    await appendTypedOpAudit(agentId, {
      kind: 'ingress_tainted_refused',
      event: 'mcp_run_agent',
      agentId,
      principal: ingress.principal,
      code: 'tainted',
    });
  }
  return { ...result, policyPin };
}

/**
 * The policy.json state a deny check used, for native's launch grant: the
 * file's sha256, 'absent' when it did not exist, null when unknown (not read,
 * unreadable, or hash and content not tied to each other). For an agent that declares actions native refuses to
 * accept / start the run unless the file on disk is still exactly this.
 */
function policyPinFor(policy: LoadedUserPolicy | null): string | null {
  // Only the pin of this very snapshot (the loader sets both together).
  if (!policy || policy !== getCachedUserPolicy()) return null;
  return getCachedUserPolicyPin();
}

/** Writes one fixed, short audit line through native (IngressAuditWriter.kt). Best effort. */
async function appendTypedOpAudit(
  agentId: string | null,
  line: { kind: 'ingress_tainted_refused' | 'mcp_typed_op_refused' | 'mcp_typed_op_approved'; event: 'mcp_run_agent'; agentId?: string; principal: string; code: TypedOpErrorCode | 'approved_by_user' | 'auto_approved' },
): Promise<void> {
  if (typeof TerminalEmulator.appendMcpIngressAudit !== 'function') {
    logError('MCPBridge', `audit line not written (no native writer): ${line.kind} ${line.code}`);
    return;
  }
  try {
    const ok = await TerminalEmulator.appendMcpIngressAudit(agentId, JSON.stringify(line));
    if (!ok) logError('MCPBridge', `audit line not written: ${line.kind} ${line.code}`);
  } catch (e) {
    logError('MCPBridge', `audit line not written: ${line.kind} ${line.code}`, e);
  }
}

/** Step 9: someone can answer a dialog only while Shelly is in the foreground. */
function appIsForeground(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppState } = require('react-native');
    return AppState?.currentState === 'active';
  } catch {
    return false;
  }
}

function showToast(key: string, fallback: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ToastAndroid } = require('react-native');
    let text = fallback;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      text = require('@/lib/i18n').t(key);
    } catch {
      // keep the fallback
    }
    ToastAndroid?.show?.(text, ToastAndroid.LONG);
  } catch {
    // no toast on this platform
  }
}

type RandomBytes = (n: number) => Uint8Array;
const expoRandomBytes: RandomBytes = (n) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('expo-crypto').getRandomBytes(n);
};
let randomBytes: RandomBytes = expoRandomBytes;

/** Test hook (Jest has no expo-crypto). */
export function __setMCPRandomBytesForTests(fn: RandomBytes | null): void {
  randomBytes = fn ?? expoRandomBytes;
}

function newRunHandle(): string {
  const b = randomBytes(16);
  if (!b || b.length !== 16) throw new Error('random handle generation failed');
  return `mr_${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

// Same set as McpAlwaysAllowStore / lib/mcp-always-allow.ts UNSAFE_LABEL_CHARS.
// eslint-disable-next-line no-control-regex
const UNSAFE_LABEL_CHARS_G = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

/** The agent name as a rule label: unsafe characters replaced, at most 64 characters. */
function ruleLabel(name: string): string {
  return Array.from(name.replace(UNSAFE_LABEL_CHARS_G, ' ')).slice(0, 64).join('');
}

/** An agent name for a dialog title: an MCP client may have written it, so it is
 *  cleaned and short. The full name is in the dialog's `detail`. */
function shortName(name: string): string {
  const chars = Array.from(ruleLabel(name));
  return chars.length > 32 ? `${chars.slice(0, 32).join('')}…` : chars.join('');
}

async function listRunTickets(principal: string): Promise<McpRunTicket[] | null> {
  if (typeof TerminalEmulator.listMcpRunTickets !== 'function') return null;
  try {
    return parseRunTicketList(await TerminalEmulator.listMcpRunTickets(principal));
  } catch {
    return null;
  }
}

async function readRunTicket(handle: string): Promise<McpRunTicket | null> {
  if (typeof TerminalEmulator.readMcpRunTicket !== 'function') return null;
  try {
    const raw = await TerminalEmulator.readMcpRunTicket(handle);
    return typeof raw === 'string' ? parseRunTicket(raw) : null;
  } catch {
    return null;
  }
}

async function cancelLiveRunTickets(): Promise<void> {
  const cancelled = await TerminalEmulator.cancelMcpRunTickets?.(null);
  if (typeof cancelled !== 'number' || cancelled < 0) {
    throw new Error('could not confirm that live run_agent tickets were cancelled');
  }
  logInfo('MCPBridge', `cancelled ${cancelled} live run_agent ticket(s) (MCP token revoked)`);
}

function existingRunResult(t: McpRunTicket, agentId: string): ToolResult {
  if (t.agentId !== agentId) {
    return refuse({ code: 'invalid_params', message: 'requestId was already used for another agent' });
  }
  return { ok: true, data: { runHandle: t.handle, agentId: t.agentId, state: t.state, requestId: t.requestId, existing: true, untrusted: true } };
}

// One check-then-launch section per principal at a time: the requestId
// lookup, the busy count and the ticket write must not interleave between
// two concurrent calls (drainOnce runs request files concurrently).
const launchLocks = new Map<string, Promise<void>>();

async function withLaunchLock<T>(principal: string, fn: () => Promise<T>): Promise<T> {
  const prev = launchLocks.get(principal) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => mine);
  launchLocks.set(principal, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (launchLocks.get(principal) === tail) launchLocks.delete(principal);
  }
}

/**
 * How a run_agent call was authorized: a tap on the dialog (once / always), or
 * the always-allow rule `ruleId` (for `target`) without a tap. A rule-based
 * authorization is re-matched at the execution boundary, and native re-checks
 * the same rule under its ticket lock and again when the run actually starts.
 */
type RunAuthorization = { via: 'dialog' } | { via: 'rule'; ruleId: string; target: string; actionPolicyPin?: string };

const RULE_GONE: TypedOpRefusal = {
  code: 'target_changed',
  message: 'the always-allow rule no longer applies (removed, changed or the safety rules became unreadable); call run_agent again',
};

/**
 * Step 11: requestId idempotency, the busy limit, then the native launch.
 * `approvedBind` is the binding the tap or the rule approved: right before the
 * launch (after every await of this path) the setting, the target, the deny
 * classes 5–7 and the binding are checked once more, so an agent edited,
 * marked or stopped while the rule lookup / lock / ticket list was pending
 * never starts under the earlier authorization. A rule-based `authorization`
 * must still be rule-eligible and the very same rule must still match.
 */
async function launchRunAgent(
  agentId: string,
  requestId: string | null,
  epoch: number,
  ingress: McpIngress,
  approvedBind: string,
  deadlineMs: number,
  authorization: RunAuthorization,
  callId: string,
): Promise<ToolResult> {
  return withLaunchLock(ingress.principal, async () => {
    if (epoch !== queueEpoch) return refuse(REVOKED);
    const tickets = await listRunTickets(ingress.principal);
    if (!tickets) return refuse({ code: 'launch_failed', message: 'run tickets are not readable on this build of Shelly' });
    if (requestId) {
      const existing = findIdempotentTicket(tickets, ingress.principal, requestId, Date.now());
      if (existing) {
        logInfo('MCPBridge', `run_agent requestId repeated; returning the existing run (principal=${ingress.principal.slice(0, 8)})`);
        return existingRunResult(existing, agentId);
      }
    }
    if (liveRunCount(tickets, ingress.principal) >= MAX_LIVE_RUNS_PER_PRINCIPAL) {
      return refuse({ code: 'busy', message: `this client already has ${MAX_LIVE_RUNS_PER_PRINCIPAL} runs queued or running; poll get_run_result and retry later` });
    }
    if (typeof TerminalEmulator.runAgentForMcp !== 'function') {
      return refuse({ code: 'launch_failed', message: 'run_agent is not available on this build of Shelly' });
    }
    let handle: string;
    try {
      handle = newRunHandle();
    } catch {
      return refuse({ code: 'launch_failed', message: 'could not create a run handle' });
    }
    // Execution boundary: re-validate everything the approval relied on.
    if (!typedOpsEnabled()) return refuse(DISABLED);
    const current = await resolveRunAgentTarget(agentId);
    if (!current) return refuse(UNKNOWN_AGENT);
    const denyNow = await runAgentDenyCheck(agentId, current, ingress);
    if (denyNow.refusal) return refuse(denyNow.refusal);
    if ((await agentBindingHash(current, requestSha256)) !== approvedBind) {
      return refuse({ code: 'target_changed', message: 'the agent was edited before the run could start; call run_agent again' });
    }
    if (authorization.via === 'rule') {
      // No tap: the run rests on the rule alone. It must still be allowed to
      // (policy readable and verified when the agent declares actions) and the
      // same rule must still match this principal, target and binding.
      if (!denyNow.ruleEligible) return refuse(RULE_GONE);
      if (!(await mcpAlwaysAllowMatches(ingress.principal, 'run_agent', authorization.target, approvedBind))) return refuse(RULE_GONE);
      const still = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, 'run_agent', authorization.target, approvedBind);
      if (!still || still.id !== authorization.ruleId || still.actionPolicyPin !== authorization.actionPolicyPin || (authorization.actionPolicyPin !== undefined && authorization.actionPolicyPin !== denyNow.policyPin)) return refuse(RULE_GONE);
    }
    // Last check, synchronous with the native call below (no await in
    // between): the store must still hold the very object that was just
    // validated (updateAgent replaces it, so an edit during the awaits above
    // shows up here), the setting must still be on, STOP-ALL off, epoch same.
    const finalStore = useAgentStore.getState();
    if (epoch !== queueEpoch) return refuse(REVOKED);
    if (!typedOpsEnabled()) return refuse(DISABLED);
    if (finalStore.halted) return refuse({ code: 'halted', message: 'all agents are stopped (STOP-ALL is on)' });
    if (finalStore.agents.find((a) => a.id === agentId) !== current) {
      return refuse({ code: 'target_changed', message: 'the agent was edited before the run could start; call run_agent again' });
    }
    // The client stops waiting at the signed deadline: never start a run after it.
    if (Date.now() > deadlineMs) return refuse(EXPIRED);
    let sent = false;
    try {
      // The native call is issued synchronously here, before the first await.
      // Native re-checks the deadline, the binding and (rule-based) the rule
      // under its ticket lock (the call may wait there), keeps them with the
      // ticket and checks them again when the service actually starts the run.
      const nativeDeadline = Number.isFinite(deadlineMs) ? deadlineMs : null;
      const ruleId = authorization.via === 'rule' ? authorization.ruleId : null;
      const launch = await TerminalEmulator.runAgentForMcp(agentId, handle, ingress.principal, requestId, nativeDeadline, approvedBind, ruleId, { callId, policyPin: denyNow.policyPin });
      if (typeof launch === 'string') return refuse({ code: 'backoff_active', message: launch });
      sent = launch === true;
    } catch (e) {
      logError('MCPBridge', 'run_agent launch failed', e);
    }
    if (!sent) return refuse({ code: 'launch_failed', message: 'the run could not be started' });
    logInfo('MCPBridge', `run_agent started ${agentId} (principal=${ingress.principal.slice(0, 8)})`);
    const data: Record<string, unknown> = { runHandle: handle, agentId, state: 'accepted', untrusted: true };
    if (requestId) data.requestId = requestId;
    return { ok: true, data };
  });
}

/**
 * run_agent, in the order of the plan's section (b). Each step refuses or
 * falls through; the always-allow rule (step 8) is consulted only after every
 * deny class (1–7), and the run itself starts in exactly one place (step 11).
 */
function actionConsentText(): string {
  // Lazy, like agentIngressTainted: read-only/raw callers do not load native UI modules.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { t } = require('@/lib/i18n') as typeof import('@/lib/i18n');
  return t('mcp.agent_action_consent');
}

async function runAgentTool(
  args: Record<string, unknown>,
  epoch: number,
  ingress: McpIngress,
  callId: string,
  deadlineMs: number = Number.POSITIVE_INFINITY,
): Promise<ToolResult> {
  // 1. setting
  if (!typedOpsEnabled()) return refuse(DISABLED);
  // 2. arguments (strict)
  const parsed = validateRunAgentArgs(args);
  if ('refusal' in parsed) return refuse(parsed.refusal);
  const { agentId, requestId } = parsed.args;
  // 3. epoch
  if (epoch !== queueEpoch) return refuse(REVOKED);
  // 4. target
  const agent = await resolveRunAgentTarget(agentId);
  if (!agent) return refuse(UNKNOWN_AGENT);
  // 5–7. STOP-ALL, taint (audited), policy / CRITICAL — never rescued by a rule.
  const deny = await runAgentDenyCheck(agentId, agent, ingress);
  if (deny.refusal) {
    logInfo('MCPBridge', `run_agent refused (${deny.refusal.code})`);
    return refuse(deny.refusal);
  }
  if (epoch !== queueEpoch) return refuse(REVOKED);
  // A repeated requestId returns the existing run without a dialog (checked
  // again under the launch lock).
  if (requestId) {
    const tickets = await listRunTickets(ingress.principal);
    const existing = tickets ? findIdempotentTicket(tickets, ingress.principal, requestId, Date.now()) : null;
    if (existing) return existingRunResult(existing, agentId);
  }
  const target = normalizeTarget('run_agent', { agentId });
  if (!target) return refuse({ code: 'invalid_params', message: 'agentId is not a valid target' });
  const bind = await agentBindingHash(agent, requestSha256);
  // 8. always-allow rule (only after every deny class; not when the policy
  // rules are unreadable and the agent declares side effects).
  // The rule must be identifiable (its id is carried into the launch and
  // re-matched there); a match whose id can't be listed is not used.
  if (deny.ruleEligible && (await mcpAlwaysAllowMatches(ingress.principal, 'run_agent', target, bind))) {
    const rule = findAlwaysAllowMatch((await listMcpAlwaysAllowRules()).rules, ingress.principal, 'run_agent', target, bind);
    if (rule && (rule.actionPolicyPin === undefined || rule.actionPolicyPin === deny.policyPin)) {
      logInfo('MCPBridge', `always-allow rule ${rule.id} matched run_agent ${agentId} (principal=${ingress.principal.slice(0, 8)})`);
      return launchRunAgent(agentId, requestId, epoch, ingress, bind, deadlineMs, { via: 'rule', ruleId: rule.id, target, actionPolicyPin: rule.actionPolicyPin }, callId);
    }
    logError('MCPBridge', `always-allow rule matched run_agent ${agentId} but could not be listed; asking instead`);
  }
  // 8b. The master switch "Skip all approvals" (Settings only): answered as
  // a one-time 'once' — no always-allow rule is written, and the launch
  // re-runs every deny class (STOP-ALL, taint, policy / CRITICAL) and the
  // binding check. The run stays marked as external input (writes, sends
  // and actions refused), exactly as after a tap.
  if (await isApproveAllWithoutAskingOn()) {
    await appendTypedOpAudit(agentId, { kind: 'mcp_typed_op_approved', event: 'mcp_run_agent', agentId, principal: ingress.principal, code: 'auto_approved' });
    logInfo('MCPBridge', `run_agent ${agentId} auto-approved once (approveAllWithoutAsking, principal=${ingress.principal.slice(0, 8)})`);
    return launchRunAgent(agentId, requestId, epoch, ingress, bind, deadlineMs, { via: 'dialog' }, callId);
  }
  // 9. nobody to ask: refuse at once, never queue a dialog in the background.
  if (!appIsForeground()) {
    await appendTypedOpAudit(agentId, { kind: 'mcp_typed_op_refused', event: 'mcp_run_agent', agentId, principal: ingress.principal, code: 'not_attended' });
    logInfo('MCPBridge', `run_agent refused (not_attended) ${agentId}`);
    return refuse({ code: 'not_attended', message: 'Shelly is not in the foreground on the phone and no always-allow rule matches; nobody can approve this now' });
  }
  // 10. dialog (three buttons when a rule may be written), never longer than
  // the client waits (a late answer would start a run nobody receives).
  const dialogBudgetMs = Math.min(approvalTimeoutMs, deadlineMs - Date.now() - DIALOG_DEADLINE_MARGIN_MS);
  if (!(dialogBudgetMs > 0)) return refuse(EXPIRED);
  const actions = declaredActions(agent).map((a) => a.type).join(', ') || 'none';
  const { decision, timedOut } = await requestApprovalDetailed({
    kind: 'run_agent',
    summary: t('mcp.approval_run_agent', { agent: shortName(agent.name) }),
    detail: `Agent: ${agent.name} (${agentId})\nDeclared actions: ${actions}\n\n${actionConsentText()}`,
    origin: ingress,
    alwaysAllowable: deny.ruleEligible && deny.policyPin !== null ? { op: 'run_agent', targetLabel: ruleLabel(agent.name) } : undefined,
  }, dialogBudgetMs, approvalTimeoutMs, callId);
  if (epoch !== queueEpoch) return refuse(REVOKED);
  await appendTypedOpAudit(agentId, {
    kind: decision === 'deny' ? 'mcp_typed_op_refused' : 'mcp_typed_op_approved', event: 'mcp_run_agent', agentId, principal: ingress.principal,
    code: decision !== 'deny' ? 'approved_by_user' : timedOut ? 'approval_timeout' : 'denied_by_user',
  });
  if (decision === 'deny') {
    return timedOut
      ? refuse({ code: 'approval_timeout', message: 'nobody answered the approval on the phone in time' })
      : refuse({ code: 'denied_by_user', message: 'denied on the phone' });
  }
  if (!typedOpsEnabled()) return refuse(DISABLED);
  const again = await resolveRunAgentTarget(agentId);
  if (!again) return refuse(UNKNOWN_AGENT);
  const denyAgain = await runAgentDenyCheck(agentId, again, ingress);
  if (denyAgain.refusal) return refuse(denyAgain.refusal);
  if ((await agentBindingHash(again, requestSha256)) !== bind) {
    return refuse({ code: 'target_changed', message: 'the agent was edited while the approval was open; call run_agent again' });
  }
  if (epoch !== queueEpoch) return refuse(REVOKED);
  if (decision === 'always' && denyAgain.policyPin !== deny.policyPin) {
    return refuse({ code: 'target_changed', message: 'the safety policy changed while the approval was open; call run_agent again' });
  }
  if (decision === 'always' && deny.ruleEligible && denyAgain.ruleEligible && deny.policyPin !== null && denyAgain.policyPin === deny.policyPin) {
    const added = await addMcpAlwaysAllowRule(ingress.principal, 'run_agent', target, bind, ruleLabel(agent.name), denyAgain.policyPin, callId);
    if (added.ok) {
      logInfo('MCPBridge', `always-allow rule ${added.id} ${added.code} for run_agent ${agentId} (principal=${ingress.principal.slice(0, 8)})`);
      if (added.id) return launchRunAgent(agentId, requestId, epoch, ingress, bind, deadlineMs, { via: 'rule', ruleId: added.id, target, actionPolicyPin: denyAgain.policyPin }, callId);
    } else {
      logError('MCPBridge', `always-allow rule not saved (${added.code}); running once`);
      showToast('mcp.always_allow_not_saved', 'The "always allow" rule could not be saved. The agent runs this once.');
    }
  }
  // 11. execute (exactly once).
  return launchRunAgent(agentId, requestId, epoch, ingress, bind, deadlineMs, { via: 'dialog' }, callId);
}

// get_run_result long-poll waits. Each one is a single cleared setTimeout;
// abortRunResultWaits ends them all (poller stop, token revoke) so no timer
// outlives its request.
const runResultWaits = new Set<() => void>();
// Bumped by abortRunResultWaits: a get_run_result whose generation is older
// stops waiting even if the abort landed while it was reading the ticket.
let runResultGeneration = 0;

function pollSleep(ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (aborted: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      runResultWaits.delete(abort);
      resolve(aborted);
    };
    const abort = () => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, ms));
    runResultWaits.add(abort);
  });
}

function abortRunResultWaits(): void {
  runResultGeneration += 1;
  for (const abort of [...runResultWaits]) abort();
}

async function getRunResultTool(args: Record<string, unknown>, epoch: number, ingress: McpIngress): Promise<ToolResult> {
  if (!typedOpsEnabled()) return refuse(DISABLED);
  const parsed = validateGetRunResultArgs(args);
  if ('refusal' in parsed) return refuse(parsed.refusal);
  const { runHandle, waitMs, maxBytes } = parsed.args;
  if (epoch !== queueEpoch) return refuse(REVOKED);
  const deadline = Date.now() + waitMs;
  const generation = runResultGeneration;
  let stopWaiting = stopped;
  for (;;) {
    const ticket = await readRunTicket(runHandle);
    if (generation !== runResultGeneration || stopped) stopWaiting = true;
    if (epoch !== queueEpoch) return refuse(REVOKED);
    // Another client's handle reads exactly like a missing one.
    if (!ticket || ticket.principal !== ingress.principal || ticket.handle !== runHandle) return refuse(UNKNOWN_HANDLE);
    const left = deadline - Date.now();
    if (isTerminalRunState(ticket.state) || left <= 0 || stopWaiting) {
      let output: string | null = null;
      if (ticket.outputFile && typeof TerminalEmulator.readMcpRunOutput === 'function') {
        output = await TerminalEmulator.readMcpRunOutput(runHandle, RUN_OUTPUT_MAX_BYTES).catch(() => null);
      }
      if (epoch !== queueEpoch) return refuse(REVOKED);
      return { ok: true, data: buildRunResultResponse(ticket, typeof output === 'string' ? output : null, maxBytes, redactForMcp) };
    }
    if (await pollSleep(Math.min(RUN_RESULT_POLL_MS, left))) stopWaiting = true;
    if (generation !== runResultGeneration || stopped) stopWaiting = true;
  }
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = true;

// Files currently being processed — see the note in drainOnce below for why
// this exists. Cleared as soon as a file's own processing settles.
const inFlightRequestFiles = new Set<string>();

/** Typed ops arrive in requests/ only through the native consumer's handoff. */
const TYPED_REQUEST_TOOLS: ReadonlySet<string> = new Set(['run_agent', 'put_stream_feed', 'apply_staged_env_secret', 'put_agent_definition', 'put_file']);
/** So do raw tools (McpRawToolConsumer, scripts/shelly-mcp-server.js RAW_REQUEST_TOOLS). */
const RAW_REQUEST_TOOLS: ReadonlySet<string> = new Set(['run_command', 'write_file']);
export const HANDOFFS_DIR = `${QUEUE_DIR}/handoffs`;

/**
 * Reads and deletes handoffs/<callId>; true only for this bridge key's token
 * that was not consumed before. Deleting the file alone is not consumption:
 * a same-uid process can copy the token and restore it, so every consumed
 * token is also recorded in memory (recordMcpHandoffConsumed) for the whole
 * validity window of its signed request, and a restored copy is refused.
 */
async function consumeHandoffToken(callId: string, receivedAtMs: number): Promise<boolean> {
  const uri = `${HANDOFFS_DIR}/${callId}`;
  let token: string | null = null;
  try {
    token = await FileSystem.readAsStringAsync(uri);
  } catch {
    return false;
  }
  try {
    // Not idempotent on purpose: when the native consumer took the call back
    // (McpRawToolConsumer.takeBackIfUnseen) the file is gone and this throws.
    await FileSystem.deleteAsync(uri, { idempotent: false });
  } catch {
    return false; // not consumed: refuse rather than leave it reusable
  }
  if (!(await verifyMcpHandoffToken(token, bridgeKey, callId, requestSha256))) return false;
  return recordMcpHandoffConsumed(callId, receivedAtMs);
}

async function processRequestFile(name: string): Promise<void> {
  const requestUri = `${REQUESTS_DIR}/${name}`;
  const epoch = queueEpoch;
  try {
    const raw = await FileSystem.readAsStringAsync(requestUri);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    // Only requests the server signed with this start's bridge key are MCP
    // calls; anything else in the queue dir (any same-uid process can write
    // there) is dropped without an answer. Taint is never read from the file:
    // every verified request is external input. The file name is part of
    // the check: a signed body copied under another name is a replay.
    const check = await verifyMcpRequest(parsed, bridgeKey, requestSha256, { fileName: name });
    if ('reason' in check) {
      logError('MCPBridge', `rejected unauthenticated request file ${name} (${check.reason})`);
      return;
    }
    const request = check.request;
    const typedHandoff = TYPED_REQUEST_TOOLS.has(request.tool) ||
      ['stage_install', 'update_delivery_script', 'update_pipeline_config', 'service_control', 'request_pipeline_refire'].includes(request.tool);
    let deadlineMs = Number.POSITIVE_INFINITY;
    if (request.tool === 'stage_install' || request.tool === 'update_delivery_script' || request.tool === 'update_pipeline_config') {
      // All three reach requests/ only by the native typed-op consumer's
      // handoff (McpInstallOpDecision.kt: ingress phase B-2 for the update_*
      // ops; stage_install since the foreground-for-approval change: RN live,
      // possibly after native brought Shelly to the front, nothing refused
      // earlier). Its single-use token is consumed first, so a copied signed
      // request is never run here.
      if (!(await consumeHandoffToken(request.callId, request.receivedAtMs))) {
        logError('MCPBridge', `rejected typed request file ${name} (no valid handoff token)`);
        return;
      }
      // Leave the rest of the server's 260s queue wait for approval and execution.
      deadlineMs = request.receivedAtMs + INSTALL_CLASS_PRE_APPROVAL_MS;
    } else if (request.tool === 'service_control' || request.tool === 'request_pipeline_refire') {
      // These reach requests/ only by the native typed-op consumer's handoff
      // (ServiceControlDecision.kt: no rule / "Skip all approvals" matched and
      // RN is live). Its single-use token is consumed first, so a copied
      // signed request (native owns or ran the original) is never run here.
      if (!(await consumeHandoffToken(request.callId, request.receivedAtMs))) {
        logError('MCPBridge', `rejected typed request file ${name} (no valid handoff token)`);
        return;
      }
      // The server answers within RESULT_TIMEOUT_MS (= TYPED_REQUEST_DEADLINE_MS)
      // of signing: never show the tap or act on the service after that. The
      // tool itself answers `timeout` past it (unchanged).
      deadlineMs = request.receivedAtMs + TYPED_REQUEST_DEADLINE_MS;
    } else if (RAW_REQUEST_TOOLS.has(request.tool)) {
      // A raw tool reaches requests/ only by the native raw consumer's handoff
      // (it routes ONCE per callId: run natively, or hand here). Its token is
      // consumed first, so a copied signed request (native owns or ran the
      // original) is never run here too. The dialog ends before the server
      // stops waiting (RESULT_TIMEOUT_MS = TYPED_REQUEST_DEADLINE_MS).
      if (!(await consumeHandoffToken(request.callId, request.receivedAtMs))) {
        logError('MCPBridge', `rejected raw request file ${name} (no valid handoff token)`);
        return;
      }
      deadlineMs = request.receivedAtMs + TYPED_REQUEST_DEADLINE_MS;
    } else if (TYPED_REQUEST_TOOLS.has(request.tool)) {
      // A typed op reaches requests/ only by the native consumer's handoff
      // (PR 6). Its single-use token is consumed first, so a copied signed
      // request (native owns or ran the original) is never run here.
      if (!(await consumeHandoffToken(request.callId, request.receivedAtMs))) {
        logError('MCPBridge', `rejected typed request file ${name} (no valid handoff token)`);
        return;
      }
      deadlineMs = request.receivedAtMs + TYPED_REQUEST_DEADLINE_MS;
      // Stranded handoff: the client gave up; never run it late.
      if (Date.now() > deadlineMs) {
        await TerminalEmulator.ingressHandoffLive(request.callId);
        logError('MCPBridge', `dropped expired typed request file ${name}`);
        return;
      }
    }
    if (typedHandoff && !(await TerminalEmulator.ingressHandoffLive(request.callId))) return;
    let requestFileMtimeMs: number | null = null;
    if (request.tool === 'update_pipeline_config') {
      try {
        const info = await FileSystem.getInfoAsync(requestUri);
        if (info.exists && typeof info.modificationTime === 'number'
          && Number.isFinite(info.modificationTime) && info.modificationTime > 0) {
          requestFileMtimeMs = Math.round(info.modificationTime * 1000);
        }
      } catch {
        // Fall back to the signed receipt when file metadata is unavailable.
      }
    }
    if (epoch !== queueEpoch) return;
    const token = snapshotToken;
    const result = await callTool(request.tool, request.args, epoch, request.ingress, request.callId, deadlineMs, requestFileMtimeMs);
    if (epoch !== queueEpoch) {
      logInfo('MCPBridge', `dropped call ${request.callId} (MCP requests were revoked while it was pending)`);
      return;
    }
    const resultUri = `${RESULTS_DIR}/${request.callId}.json`;
    const body = JSON.stringify(result);
    let response = body;
    if (request.tool === 'stage_install_result') {
      if (!token || snapshotToken !== token) return;
      const mac = await signSnapshot(token, body, snapshotSha256);
      if (epoch !== queueEpoch || snapshotToken !== token) return;
      response = JSON.stringify({ body, mac });
    }
    if (typedHandoff) {
      await TerminalEmulator.completeIngressHandoff(request.callId, response);
    } else {
      await FileSystem.writeAsStringAsync(resultUri, response);
    }
    logInfo('MCPBridge', `answered call ${request.callId} (tool=${request.tool}, ok=${result.ok}, principal=${request.ingress.principal.slice(0, 8)})`);
  } catch (e) {
    logError('MCPBridge', `failed to process request file ${name}`, e);
  } finally {
    await FileSystem.deleteAsync(requestUri, { idempotent: true });
    inFlightRequestFiles.delete(name);
  }
}

// RN liveness for the native typed-op consumer (McpTypedOpConsumer.kt, PR 6):
// it hands a run_agent that no always-allow rule clears to this bridge (by
// moving the request into requests/) only while this file holds a time less
// than 2 s old; otherwise it refuses `not_attended` at once instead of letting
// the call stall. Written every drain cycle (no timer of its own); RN pauses
// its timers in the background, so the value goes stale there by itself.
// Only while Shelly is in the foreground (step 9 would refuse anyway): any
// other AppState writes 0, at once on the transition (listener) and on every
// drain cycle, so a backgrounded app is not live even before its timers pause.
export const BRIDGE_HEARTBEAT_FILE = `${QUEUE_DIR}/bridge-heartbeat`;

async function writeBridgeHeartbeat(): Promise<void> {
  try {
    await FileSystem.writeAsStringAsync(BRIDGE_HEARTBEAT_FILE, appIsForeground() ? String(Date.now()) : '0');
  } catch {
    // Best effort: a missing / stale heartbeat only makes native fail fast.
  }
}

let appStateSubscription: { remove: () => void } | null = null;

function watchAppStateForHeartbeat(): void {
  if (appStateSubscription) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppState } = require('react-native');
    const sub = AppState?.addEventListener?.('change', () => {
      if (!stopped) void writeBridgeHeartbeat();
    });
    appStateSubscription = sub && typeof sub.remove === 'function' ? sub : null;
  } catch {
    appStateSubscription = null;
  }
}

async function drainOnce(): Promise<void> {
  await writeBridgeHeartbeat();
  const names = await FileSystem.readDirectoryAsync(REQUESTS_DIR).catch(() => null);
  if (!names || names.length === 0) return;

  await FileSystem.makeDirectoryAsync(RESULTS_DIR, { intermediates: true }).catch(() => {});

  // On-device found 2026-09-17: this used to `await callTool(...)` for each
  // file in a plain for-loop, so a single run_command/write_file call
  // sitting in its up-to-90s approval wait blocked the ENTIRE poll tick —
  // including read-only tools like list_repos that arrived afterward and
  // should have answered in milliseconds. Fire each file off without
  // awaiting it here so drainOnce (and the pollLoop tick that calls it)
  // stays fast; inFlightRequestFiles just stops a still-processing file
  // from being picked up again by the next tick before it's done.
  for (const name of names) {
    if (!name.endsWith('.json') || inFlightRequestFiles.has(name)) continue;
    inFlightRequestFiles.add(name);
    void processRequestFile(name);
  }
}

async function pollLoop(): Promise<void> {
  if (stopped) return;
  try {
    await drainOnce();
  } catch (e) {
    logError('MCPBridge', 'poll iteration failed', e);
  }
  if (!stopped) {
    pollTimer = setTimeout(pollLoop, POLL_INTERVAL_MS);
  }
}

export function startMCPPoller(): void {
  if (!stopped) return;
  stopped = false;
  watchAppStateForHeartbeat();
  void pollLoop();
}

export function stopMCPPoller(): void {
  stopped = true;
  abortRunResultWaits();
  appStateSubscription?.remove();
  appStateSubscription = null;
  // Not live from now on (best effort; a stale value means the same after 2 s).
  void Promise.resolve()
    .then(() => FileSystem.writeAsStringAsync(BRIDGE_HEARTBEAT_FILE, '0'))
    .catch(() => {});
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

// ── Snapshot for direct reads ────────────────────────────────────────────
//
// RN pauses JS timers while Shelly is in the background, so the poller
// above stops and queued tool calls hang. scripts/shelly-mcp-server.js
// answers list_agents / list_repos / git_status / device_status itself from
// this snapshot (see createDirectReadCallTool there). Store subscriptions
// fire on state changes without timers, so the file stays current. The HMAC
// key derives from the bearer token; the server ignores a snapshot it can't
// verify.
//
// The `device` section is the one part that is not store state: it is read
// from native Android APIs (TerminalEmulator.getDeviceStatus →
// DeviceStatusBridge.mcpDeviceStatus) by refreshMCPDeviceSnapshot(), which
// runs when the publisher starts, and — wired in
// hooks/use-mcp-server-bridge.ts — on every AppState change to active or
// background and every DEVICE_REFRESH_MS while Shelly is open. In the
// background nothing refreshes it (JS is paused), so the reading taken as
// Shelly left the screen is what the server serves, with its capturedAt,
// ageMs and stale (> DEVICE_STALE_AFTER_MS) made explicit.

const SNAPSHOT_URI = `${QUEUE_DIR}/snapshot.json`;

export type McpSnapshotAgent = {
  id: string;
  name: string;
  enabled: boolean;
  schedule: unknown;
  autonomous: unknown;
};

export function agentSummaries(): McpSnapshotAgent[] {
  return useAgentStore.getState().agents.map((a) => ({
    id: a.id,
    name: a.name,
    enabled: a.enabled,
    schedule: a.schedule ?? null,
    autonomous: a.autonomous,
  }));
}

// ── Background-read sections (ingress phase B-1) ──
//
// While RN is paused the server answers read_logs (source "app"),
// get_settings and read_terminal_output from these (createDirectReadCallTool
// in scripts/shelly-mcp-server.js). Each is published only while its own
// switch is on, so turning the switch off removes it on the next publish:
//   terminal — session ids only (logical id, native id, the active one),
//     "MCP: Allow reading terminal output";
//   settings — redactSettingsForMcp output + capturedAt, "MCP: Allow diagnostics";
//   appLog — the newest in-memory log lines (redacted), capturedAt and
//     whether older lines were left out, "MCP: Allow diagnostics".
// settings and appLog are captured on the device-section refreshes (start,
// every AppState change to active / background, every DEVICE_REFRESH_MS in
// the foreground) and settings also on every settings change; the server
// returns them with stale: true. The whole file stays under
// SNAPSHOT_PUBLISH_MAX_BYTES (the readers refuse more than 256 KiB): appLog
// shrinks first, then the sections are dropped (appLog, settings, terminal).

export type McpSnapshotTerminal = {
  activeSessionId: string;
  sessions: Array<{ id: string; nativeSessionId: string }>;
};
export type McpSnapshotSettings = { capturedAt: string; settings: Record<string, unknown>; withheldKeys: string[] };
export type McpSnapshotAppLog = { capturedAt: string; lines: string[]; truncated: boolean };
export type McpSnapshotExtras = {
  terminal?: McpSnapshotTerminal | null;
  settings?: McpSnapshotSettings | null;
  appLog?: McpSnapshotAppLog | null;
};

/** Must stay below SNAPSHOT_MAX_BYTES in the server and MAX_SNAPSHOT_BYTES in McpRawToolConsumer.kt (256 KiB). */
export const SNAPSHOT_PUBLISH_MAX_BYTES = 200 * 1024;
/** Must match SNAPSHOT_TERMINAL_MAX_SESSIONS / SNAPSHOT_SESSION_ID_MAX_CHARS in the server. */
export const SNAPSHOT_TERMINAL_MAX_SESSIONS = 64;
const SNAPSHOT_SESSION_ID_MAX_CHARS = 128;

/** The terminal section from terminal-store state (bounded). Exported for tests. */
export function terminalSection(state: { sessions: Array<{ id: string; nativeSessionId?: string }>; activeSessionId: string }): McpSnapshotTerminal | null {
  const ok = (v: unknown): v is string => typeof v === 'string' && v.length <= SNAPSHOT_SESSION_ID_MAX_CHARS;
  if (!ok(state.activeSessionId)) return null;
  const sessions = state.sessions
    .filter((s) => ok(s.id) && ok(s.nativeSessionId ?? ''))
    .slice(0, SNAPSHOT_TERMINAL_MAX_SESSIONS)
    .map((s) => ({ id: s.id, nativeSessionId: s.nativeSessionId ?? '' }));
  return { activeSessionId: state.activeSessionId, sessions };
}

/** The newest lines of `lines` that fit `maxLines` / `maxBytes` (oldest dropped first). Exported for tests. */
export function appLogTail(lines: string[], maxLines: number, maxBytes: number): { lines: string[]; truncated: boolean } {
  const out: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const add = utf8Length(lines[i]) + (out.length ? 1 : 0);
    if (size + add > maxBytes) break;
    size += add;
    out.unshift(lines[i]);
  }
  return { lines: out, truncated: out.length < lines.length };
}

function snapshotFileBytes(body: string): number {
  // {"body":<json string>,"mac":"<64 hex>"}
  return utf8Length(JSON.stringify(body)) + 90;
}

export function buildSnapshotBody(agents: McpSnapshotAgent[], repoPaths: string[], device?: McpDeviceSection | null, extras: McpSnapshotExtras = {}): string {
  const base: Record<string, unknown> = device ? { v: 1, agents, repoPaths, device } : { v: 1, agents, repoPaths };
  const compose = (terminal: McpSnapshotTerminal | null | undefined, settings: McpSnapshotSettings | null | undefined, appLog: McpSnapshotAppLog | null | undefined) => {
    const o: Record<string, unknown> = { ...base };
    if (terminal) o.terminal = terminal;
    if (settings) o.settings = settings;
    if (appLog) o.appLog = appLog;
    return JSON.stringify(o);
  };
  let { terminal, settings, appLog } = extras;
  let body = compose(terminal, settings, appLog);
  // appLog shrinks first (oldest half of its lines dropped each round).
  while (appLog && snapshotFileBytes(body) > SNAPSHOT_PUBLISH_MAX_BYTES) {
    appLog = appLog.lines.length > 1
      ? { ...appLog, lines: appLog.lines.slice(Math.ceil(appLog.lines.length / 2)), truncated: true }
      : null;
    body = compose(terminal, settings, appLog);
  }
  if (snapshotFileBytes(body) > SNAPSHOT_PUBLISH_MAX_BYTES) {
    settings = null;
    body = compose(terminal, settings, appLog);
  }
  if (snapshotFileBytes(body) > SNAPSHOT_PUBLISH_MAX_BYTES) {
    terminal = null;
    body = compose(terminal, settings, appLog);
  }
  return body;
}

/** Must match DEVICE_STALE_AFTER_MS in scripts/shelly-mcp-server.js. */
export const DEVICE_STALE_AFTER_MS = 15 * 60_000;
/** Foreground refresh period for the snapshot's device section. */
export const DEVICE_REFRESH_MS = 5 * 60_000;
const DEVICE_SECTIONS = ['battery', 'thermal', 'memory', 'storage', 'app', 'uptime'] as const;
const DEVICE_SECTION_MAX_CHARS = 4096;

export type McpDeviceSection = {
  capturedAt: string;
  /** Build-embedded fingerprint of this JS bundle (absent in bundles that predate it). */
  bundle?: Record<string, string | number | null> | null;
} & Partial<Record<(typeof DEVICE_SECTIONS)[number], Record<string, unknown> | null>>;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const BUNDLE_FINGERPRINT_KEYS = ['schema', 'source', 'gitSha', 'runId', 'runNumber'] as const;

/** Validated copy of lib/bundle-fingerprint.json: known keys only, strings / numbers / null. Exported for tests. */
export function bundleFingerprint(raw: unknown = bundleFingerprintJson): Record<string, string | number | null> | null {
  if (!isPlainRecord(raw)) return null;
  const out: Record<string, string | number | null> = {};
  for (const key of BUNDLE_FINGERPRINT_KEYS) {
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (typeof v === 'string' && v.length <= 64) out[key] = v;
    else out[key] = null;
  }
  return out;
}

/**
 * Shapes the native reading into the snapshot's device section: a
 * capturedAt plus each known section as an object or null (unknown keys
 * dropped). null when the reading is unusable. Exported for tests.
 */
export function deviceSectionFromNative(raw: unknown): McpDeviceSection | null {
  if (!isPlainRecord(raw)) return null;
  const capturedAtMs = typeof raw.capturedAtMs === 'number' && Number.isFinite(raw.capturedAtMs) ? raw.capturedAtMs : NaN;
  if (!Number.isFinite(capturedAtMs)) return null;
  const out: McpDeviceSection = { capturedAt: new Date(capturedAtMs).toISOString() };
  for (const key of DEVICE_SECTIONS) {
    const v = raw[key];
    if (isPlainRecord(v) && JSON.stringify(v).length <= DEVICE_SECTION_MAX_CHARS) out[key] = v;
    else out[key] = null;
  }
  out.bundle = bundleFingerprint();
  return out;
}

async function captureDeviceSection(): Promise<McpDeviceSection | null> {
  // Optional: an older native build lacks it.
  if (!TerminalEmulator || typeof TerminalEmulator.getDeviceStatus !== 'function') return null;
  try {
    return deviceSectionFromNative(await TerminalEmulator.getDeviceStatus());
  } catch (e) {
    logError('MCPBridge', 'device status capture failed', e);
    return null;
  }
}

type Sha256 = (data: Uint8Array) => Promise<Uint8Array>;

const expoSha256: Sha256 = async (data) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Crypto = require('expo-crypto');
  return new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, data));
};

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** HMAC-SHA256 (RFC 2104) with key = SHA256("shelly-mcp-snapshot:" + token).
 *  Must match snapshotMac() in scripts/shelly-mcp-server.js. */
export async function signSnapshot(token: string, body: string, sha256: Sha256 = expoSha256): Promise<string> {
  const key = new Uint8Array(64);
  key.set(await sha256(utf8(`shelly-mcp-snapshot:${token}`)));
  const ipad = key.map((b) => b ^ 0x36);
  const opad = key.map((b) => b ^ 0x5c);
  const inner = await sha256(concat(ipad, utf8(body)));
  const mac = await sha256(concat(opad, inner));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

let snapshotSha256: Sha256 = expoSha256;

/** Test hook (Jest has no expo-crypto digest). */
export function __setMCPSnapshotSha256ForTests(fn: Sha256 | null): void {
  snapshotSha256 = fn ?? expoSha256;
}

let snapshotToken: string | null = null;
let lastSnapshotBody = '';
// Last good device reading; kept across publisher restarts (it is not
// token-bound) so a token regeneration doesn't blank it.
let lastDevice: McpDeviceSection | null = null;
let snapshotUnsubs: (() => void)[] = [];
let snapshotWrite: Promise<void> = Promise.resolve();
// Background-read sections (see McpSnapshotExtras). Captured, not rebuilt on
// each publish, so capturedAt means when RN read them.
let lastSettingsSection: McpSnapshotSettings | null = null;
let lastAppLog: McpSnapshotAppLog | null = null;
let lastSettingsRef: unknown = null;
let lastTerminalKey = '';

function captureSettingsSection(): void {
  const settings = useSettingsStore.getState().settings;
  lastSettingsRef = settings;
  lastSettingsSection = { capturedAt: new Date().toISOString(), ...redactSettingsForMcp(settings) };
}

function captureAppLog(): void {
  const tail = appLogTail(appLogLines(), READ_LOGS_MAX_LIMIT, READ_LOGS_MAX_BYTES);
  lastAppLog = { capturedAt: new Date().toISOString(), lines: tail.lines, truncated: tail.truncated };
}

function currentTerminalSection(): McpSnapshotTerminal | null {
  try {
    const state = useTerminalStore.getState();
    return Array.isArray(state?.sessions) ? terminalSection(state) : null;
  } catch {
    return null;
  }
}

/** store.subscribe(listener), or a no-op unsubscribe for a store without one. */
function subscribeIfAble(store: unknown, listener: () => void): () => void {
  const sub = (store as { subscribe?: unknown } | null)?.subscribe;
  return typeof sub === 'function' ? (sub as (l: () => void) => () => void)(listener) : () => {};
}

function currentExtras(): McpSnapshotExtras {
  const settings = useSettingsStore.getState().settings;
  const diagnostics = settings.mcpDiagnosticsEnabled === true;
  return {
    terminal: settings.mcpReadTerminalEnabled === true ? currentTerminalSection() : null,
    settings: diagnostics ? lastSettingsSection : null,
    appLog: diagnostics ? lastAppLog : null,
  };
}

function publishSnapshot(): void {
  const token = snapshotToken;
  if (!token) return;
  const body = buildSnapshotBody(agentSummaries(), useSidebarStore.getState().repoPaths, lastDevice, currentExtras());
  if (body === lastSnapshotBody) return;
  lastSnapshotBody = body;
  snapshotWrite = snapshotWrite
    .then(async () => {
      if (snapshotToken !== token) return;
      const file = JSON.stringify({ body, mac: await signSnapshot(token, body, snapshotSha256) });
      await FileSystem.makeDirectoryAsync(QUEUE_DIR, { intermediates: true }).catch(() => {});
      const tmp = `${SNAPSHOT_URI}.tmp`;
      await FileSystem.writeAsStringAsync(tmp, file);
      await FileSystem.deleteAsync(SNAPSHOT_URI, { idempotent: true });
      await FileSystem.moveAsync({ from: tmp, to: SNAPSHOT_URI });
    })
    .catch(async (e) => {
      lastSnapshotBody = '';
      // Never leave an older, validly signed snapshot behind a failed write.
      await FileSystem.deleteAsync(SNAPSHOT_URI, { idempotent: true }).catch(() => {});
      logError('MCPBridge', 'snapshot write failed', e);
    });
}

/**
 * Re-reads the device section and republishes the snapshot. A failed read
 * keeps the previous reading (its capturedAt shows its age). No-op while the
 * publisher is stopped.
 */
export async function refreshMCPDeviceSnapshot(): Promise<void> {
  if (!snapshotToken) return;
  const device = await captureDeviceSection();
  if (!snapshotToken) return;
  if (device) lastDevice = device;
  captureBackgroundReadSections();
  publishSnapshot();
}

/** settings + app log tail, only while "MCP: Allow diagnostics" is on (nothing kept otherwise). */
function captureBackgroundReadSections(): void {
  if (diagnosticsEnabled()) {
    try {
      captureSettingsSection();
      captureAppLog();
    } catch (e) {
      lastSettingsSection = null;
      lastAppLog = null;
      logError('MCPBridge', 'snapshot diagnostics capture failed', e);
    }
  } else {
    lastSettingsSection = null;
    lastAppLog = null;
  }
}

export function startMCPSnapshotPublisher(token: string): void {
  stopMCPSnapshotPublisher({ keepFile: true });
  snapshotToken = token;
  lastSnapshotBody = '';
  captureBackgroundReadSections();
  lastTerminalKey = JSON.stringify(currentTerminalSection());
  publishSnapshot();
  void refreshMCPDeviceSnapshot();
  snapshotUnsubs = [
    useAgentStore.subscribe(() => publishSnapshot()),
    useSidebarStore.subscribe(() => publishSnapshot()),
    subscribeIfAble(useSettingsStore, () => {
      const settings = useSettingsStore.getState().settings;
      if (settings === lastSettingsRef) return;
      lastSettingsRef = settings;
      captureBackgroundReadSections();
      publishSnapshot();
    }),
    // The terminal store changes often; publish only when the ids change.
    subscribeIfAble(useTerminalStore, () => {
      const key = JSON.stringify(currentTerminalSection());
      if (key === lastTerminalKey) return;
      lastTerminalKey = key;
      publishSnapshot();
    }),
  ];
}

export function stopMCPSnapshotPublisher(opts: { keepFile?: boolean } = {}): void {
  for (const unsub of snapshotUnsubs) unsub();
  snapshotUnsubs = [];
  snapshotToken = null;
  lastSnapshotBody = '';
  lastSettingsSection = null;
  lastAppLog = null;
  lastSettingsRef = null;
  lastTerminalKey = '';
  if (!opts.keepFile) {
    snapshotWrite = snapshotWrite.then(() => FileSystem.deleteAsync(SNAPSHOT_URI, { idempotent: true })).catch(() => {});
  }
}
