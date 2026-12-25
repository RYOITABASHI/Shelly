/**
 * lib/activity-log.ts — the read-only activity timeline of the Agent Runs pane.
 *
 * Pure: builds ONE bounded read command, and turns the audit lines Shelly's
 * writers already append into one entry shape. Nothing here writes, and every
 * string read from disk is untrusted: cleaned, capped, shown as plain text.
 *
 * Files read (under ~/.shelly/agents), with their writers:
 *   logs/<id>/agent-driver-audit*.jsonl   shelly-agent-driver.js, shelly-capability-broker.js,
 *                                         the .sh runner, IngressAuditWriter.kt, AgentIngressTaint.kt,
 *                                         ContinuousLoop.kt
 *   logs/<id>/plan-executor-audit.jsonl   shelly-plan-executor.js, shelly-run-recovery.js,
 *                                         WebSearchOptInStore.kt
 *   logs/schedule-reconcile.jsonl         AgentAlarmScheduler.kt
 *   audits/<id>-agent-driver-audit.jsonl  mirrors (deleted agents, end of each run)
 *   audits/mcp-ingress-audit.jsonl        IngressAuditWriter.kt, mcp-server-bridge.ts, shelly-mcp-server.js
 *   audits/ingress-taint-audit.jsonl      AgentIngressTaint.kt
 *   audits/connectivity-guardian.jsonl    ConnectivityGuardian
 * Run logs come from the agent store (already synced by the pane).
 */
import type { AgentRunLog } from '@/store/types';

export type ActivityOutcome =
  | 'allowed' | 'denied' | 'asked' | 'approved' | 'done' | 'failed' | 'stopped' | 'skipped'
  /** A line without a verdict, or one this version does not know. Never shown as allowed. */
  | 'recorded';

export type ActivityWho =
  | { kind: 'agent'; id: string }
  | { kind: 'mcp'; id: string }
  | { kind: 'owner' | 'launcher' | 'schedule' | 'shelly' };

export interface ActivityEntry {
  key: string;
  ts: number;
  who: ActivityWho;
  /** A code (`activity.what.<code>`); an unknown one is shown as is. */
  what: string;
  target: string;
  outcome: ActivityOutcome;
  /** A code (`activity.reason.<code>`) or the writer's own short text. */
  reason: string;
  agentId?: string;
  /** Someone was asked (whatever the answer): the Approvals filter keeps it. */
  approval?: boolean;
  /** Path relative to ~/.shelly/agents, or 'run-log'. */
  source: string;
  /** Extra fields for the expanded row: [`activity.field.<name>`, value]. */
  details: [string, string][];
}

export interface ActivityParseResult {
  entries: ActivityEntry[];
  /** Lines that are not a JSON object with a valid time. */
  unreadableLines: number;
  /** Files that exist but could not be opened. */
  unreadableFiles: number;
  /** Older lines were left out (a long file's head, or files over the budget). */
  olderCut: boolean;
  /** The answer ended early, so newer lines may be missing too. */
  truncated: boolean;
}

export type ActivityFilter = 'all' | 'denied' | 'approvals';

export const ACTIVITY_FILE_TAIL_BYTES = 128 * 1024;
export const ACTIVITY_TOTAL_BYTES = 1536 * 1024; // native stdout cap is 4 MB
export const ACTIVITY_MAX_FILES = 60;
export const ACTIVITY_MAX_ENTRIES = 300;
export const ACTIVITY_READ_TIMEOUT_MS = 30_000;

// Same rule as SAFE_AGENT_ID_RE in lib/agent-audit-log.ts (which pulls in native code).
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]+$/;
const MAX_TARGET = 300;
const MAX_REASON = 300;
const MAX_CODE = 80;

// ── Reading ──────────────────────────────────────────────────────────────

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** A per-read marker, so no file content can pass for a section header. */
export function newActivityNonce(): string {
  const part = () => Math.random().toString(36).slice(2, 12).padEnd(10, '0');
  return `act-${part()}${part()}`;
}

/**
 * One bash command: the tail of each audit file, newest files first after the
 * agent-less ones, within a byte and a file budget. Only regular files with a
 * plain name, in real (not linked) directories; a cut file starts at a line.
 *
 * Starting a program is slow on the phone (3 MB in 60 files took 11 s with
 * several per file), so sizes and times come from ONE stat, and only a file
 * that has to be cut starts tail and sed.
 */
export function buildActivityReadCommand(home: string, nonce: string): string {
  return `
export LC_ALL=C
A=${shellQuote(`${home}/.shelly/agents`)}; N=${shellQuote(nonce)}
C=${ACTIVITY_FILE_TAIL_BYTES}; B=${ACTIVITY_TOTAL_BYTES}; M=${ACTIVITY_MAX_FILES}
u=0; k=0; skip=0; bad=0
declare -A Z
first=(); rest=(); mirrors=()
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
emit() {
  s=\${Z[$1]:-}
  if [ -z "$s" ] || [ ! -r "$1" ]; then bad=$((bad+1)); return 0; fi
  [ "$s" -gt 0 ] || return 0
  n=$s; [ "$n" -le "$C" ] || n=$C
  if [ $((u+n)) -gt "$B" ] || [ "$k" -ge "$M" ]; then skip=$((skip+1)); return 0; fi
  u=$((u+n)); k=$((k+1))
  printf '\\n%s FILE %s %s\\n' "$N" "$s" "\${1#"$A"/}"
  if [ "$s" -gt "$C" ]; then tail -c "$C" "$1" | sed 1d; else printf '%s\\n' "$(<"$1")"; fi
}
if [ -d "$A" ] && [ ! -L "$A" ]; then
  if [ -d "$A/audits" ] && [ ! -L "$A/audits" ]; then
    for f in mcp-ingress-audit ingress-taint-audit connectivity-guardian; do plain "$A/audits/$f.jsonl" && first+=("$A/audits/$f.jsonl"); done
    for f in "$A"/audits/*.jsonl; do
      case "\${f##*/}" in *[!A-Za-z0-9._-]*|mcp-ingress-audit.jsonl|ingress-taint-audit.jsonl|connectivity-guardian.jsonl) continue;; esac
      plain "$f" && mirrors+=("$f")
    done
  fi
  if [ -d "$A/logs" ] && [ ! -L "$A/logs" ]; then
    plain "$A/logs/schedule-reconcile.jsonl" && first+=("$A/logs/schedule-reconcile.jsonl")
    for d in "$A"/logs/*; do
      case "\${d##*/}" in ''|*[!A-Za-z0-9_-]*) continue;; esac
      [ -d "$d" ] && [ ! -L "$d" ] || continue
      for f in "$d"/agent-driver-audit*.jsonl "$d"/plan-executor-audit.jsonl; do
        case "\${f##*/}" in *[!A-Za-z0-9._-]*) continue;; esac
        plain "$f" && rest+=("$f")
      done
    done
  fi
  all=("\${first[@]}" "\${rest[@]}" "\${mirrors[@]}")
  if [ "\${#all[@]}" -gt 0 ]; then
    order=()
    set -f; IFS='
'
    for f in $(stat -c '%Y %s %n' -- "\${all[@]}" 2>/dev/null | sort -rn); do
      f=\${f#* }; s=\${f%% *}; f=\${f#* }; Z[$f]=$s; order+=("$f")
    done
    for f in "\${first[@]}"; do emit "$f"; done
    for f in "\${order[@]}"; do
      case "$f" in
        "$A"/logs/schedule-reconcile.jsonl|"$A"/audits/mcp-ingress-audit.jsonl|"$A"/audits/ingress-taint-audit.jsonl|"$A"/audits/connectivity-guardian.jsonl) continue;;
        "$A"/audits/*-agent-driver-audit.jsonl)
          # A mirror is a copy of the append-only live file: nothing new in it.
          i=\${f##*/}; l="$A/logs/\${i%-agent-driver-audit.jsonl}/agent-driver-audit.jsonl"
          [ -n "\${Z[$l]:-}" ] && [ -r "$l" ] && [ "\${Z[$l]}" -ge "\${Z[$f]}" ] && continue;;
      esac
      emit "$f"
    done
    # A file stat could not read is reported, not skipped in silence.
    for f in "\${rest[@]}" "\${mirrors[@]}"; do [ -n "\${Z[$f]:-}" ] || bad=$((bad+1)); done
  fi
fi
printf '\\n%s END %s %s\\n' "$N" "$skip" "$bad"
`.trim();
}

export interface ActivitySection { path: string; size: number; lines: string[] }

/** Splits the command's answer. null = not an answer at all (an error). */
export function splitActivityOutput(stdout: string, nonce: string):
  { sections: ActivitySection[]; skippedFiles: number; unreadableFiles: number; truncated: boolean } | null {
  const sections: ActivitySection[] = [];
  let current: ActivitySection | null = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith(`${nonce} `)) {
      const parts = line.trimEnd().split(' ');
      if (parts[1] === 'END') {
        return { sections, skippedFiles: Number(parts[2]) || 0, unreadableFiles: Number(parts[3]) || 0, truncated: false };
      }
      current = { path: parts.slice(3).join(' '), size: Number(parts[2]) || 0, lines: [] };
      sections.push(current);
    } else if (current && line.trim()) {
      current.lines.push(line);
    }
  }
  return sections.length ? { sections, skippedFiles: 0, unreadableFiles: 0, truncated: true } : null;
}

// ── Cleaning ─────────────────────────────────────────────────────────────

const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]+/g;

/** Plain one-line text: no control, bidi or invisible characters, capped. */
export function cleanActivityText(value: unknown, max: number): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return '';
  const text = value.slice(0, max * 4).replace(UNSAFE_CHARS, ' ').replace(/ {2,}/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

type Line = Record<string, unknown>;
const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');

function lineTime(o: Line): number {
  const ts = typeof o.ts === 'number' ? o.ts : typeof o.ts === 'string' ? Date.parse(o.ts) : NaN;
  return Number.isFinite(ts) && ts > 0 && ts < 8.64e15 ? ts : NaN;
}

const DETAIL_FIELDS = [
  'cwd', 'signals', 'verdictDecision', 'level', 'dangerLevel', 'approvalKind', 'gateError', 'method', 'exitCode', 'signal',
  'status', 'durationMs', 'toolType', 'actionType', 'unattended', 'origin', 'effect', 'engine', 'stepIndex', 'iteration',
  'failures', 'principal', 'source', 'action', 'serviceId', 'pipelineId', 'name', 'why', 'error', 'expectedAt', 'attempts',
] as const;

function detailsOf(o: Line): [string, string][] {
  const out: [string, string][] = [];
  for (const field of DETAIL_FIELDS) {
    const raw = o[field];
    const text = Array.isArray(raw)
      ? raw.slice(0, 12).map((v) => cleanActivityText(v, 60)).filter(Boolean).join(', ')
      : cleanActivityText(raw, MAX_TARGET);
    if (text) out.push([field, text]);
  }
  return out;
}

// ── One line → one entry ─────────────────────────────────────────────────

interface Draft {
  outcome: ActivityOutcome;
  what?: string;
  target?: unknown;
  reason?: unknown;
  who?: ActivityWho;
  approval?: boolean;
}

const DENY_WORDS = new Set(['decline', 'declined', 'deny', 'denied', 'abort', 'cancel']);
const ACCEPT_WORDS = new Set(['accept', 'accepted', 'allow', 'approved']);

function gateDecision(o: Line): Draft {
  const decision = lower(o.decision);
  const action = lower(o.actionDecision);
  const verdict = lower(o.verdictDecision);
  const escalation = lower(o.escalationDecision);
  const base = {
    what: o.approvalKind && /file|:(write|edit)$/i.test(String(o.approvalKind)) ? 'file_change' : 'command',
    target: o.command || o.approvalKind,
    reason: o.escalationReason || o.reason || o.gateError,
    approval: typeof o.escalationReqId === 'string' && !o.ingressTainted,
  };
  const accepted = ACCEPT_WORDS.has(decision) && (!action || ACCEPT_WORDS.has(action));
  if (DENY_WORDS.has(decision) || DENY_WORDS.has(action) || lower(o.answer) === 'n') return { ...base, outcome: 'denied' };
  if (accepted && ACCEPT_WORDS.has(escalation)) return { ...base, outcome: 'approved' };
  if (accepted && verdict === 'allow' && !o.gateError) return { ...base, outcome: 'allowed' };
  if (!decision && !action) {
    if (verdict === 'deny') return { ...base, outcome: 'denied' };
    if (verdict === 'gray') return { ...base, outcome: 'asked' };
    if (verdict === 'allow' && !o.gateError) return { ...base, outcome: 'allowed' };
  }
  return { ...base, outcome: 'recorded', reason: base.reason || decision || verdict };
}

function brokerLine(kind: string, o: Line): Draft {
  const place = [o.host, o.path].map((v) => cleanActivityText(v, MAX_TARGET)).join('');
  const target = place || o.cwd;
  if (kind === 'http.request.approval') {
    const stage = lower(o.stage);
    const outcome: ActivityOutcome = stage === 'requested' ? 'asked'
      : stage === 'accepted' ? 'approved'
        : ['declined', 'timeout', 'mismatch'].includes(stage) ? 'denied' : 'recorded';
    return { outcome, target, reason: o.reason || stage };
  }
  const decision = lower(o.decision);
  const outcome: ActivityOutcome = decision === 'deny' ? 'denied'
    : decision !== 'allow' ? 'recorded'
      : o.ok === false ? 'failed' : 'allowed';
  return { outcome, target, reason: o.reason || (o.ok === false ? o.status : '') };
}

/** What an ingress `code` means when the kind alone does not say it. */
const CODE_OUTCOMES: Record<string, ActivityOutcome> = {};
const codes = (outcome: ActivityOutcome, list: string) => {
  for (const code of list.split(' ')) CODE_OUTCOMES[code] = outcome;
};
codes('asked', 'approval_requested');
codes('approved', 'approved_by_user approved_on_lock_screen always_allowed always_allow_saved auto_approved approve_all');
codes('denied', 'denied denied_by_user policy_denied tainted not_attended not_approved revoked disabled target_changed '
  + 'registration_changed digest_changed binding_changed policy_changed invalid_params invalid_config invalid_current '
  + 'invalid_digest invalid_path invalid_rebuild invalid_size invalid_feed bad_request bad_mac unauthorized replay '
  + 'replay_capacity gate path agent_not_enabled agent_not_found unknown_agent unknown_handle unknown_pipeline untrusted '
  + 'timeout audit_failed approval_timeout approval_expired presentation_unavailable not_opted_in not_configured too_large');
codes('skipped', 'busy duplicate backoff_active expired stale run_ticket_expired no_run_today run_active delivered '
  + 'daily_limit not_recoverable already_running reconcile_skipped');
codes('stopped', 'halted stop_all_active cancelled restart_limit reconcile_halted reconcile_restart_limit');
codes('failed', 'failed failure error native_error internal_error unavailable crashed interrupted always_allow_not_saved '
  + 'reconcile_exception audit_unreadable not_recorded reconcile_unverified');
codes('done', 'ok success done created updated written existing existing_seen already_present applied verified enabled '
  + 'accepted started stopped restarted restart_scheduled reconcile_restart_scheduled status');

function codeOutcome(code: string): ActivityOutcome {
  if (Object.prototype.hasOwnProperty.call(CODE_OUTCOMES, code)) return CODE_OUTCOMES[code];
  return /_failed$/.test(code) ? 'failed' : 'recorded';
}

function ingressLine(kind: string, o: Line): Draft {
  const code = cleanActivityText(o.code, MAX_CODE);
  // Shelly's own watch over its services: no client asked for it.
  if (kind === 'mcp_service_control' && !o.principal && code.startsWith('reconcile_')) {
    return { who: { kind: 'shelly' }, what: 'service_upkeep', outcome: code === 'reconcile_started' ? 'done' : codeOutcome(code), target: o.serviceId, reason: code };
  }
  const target = o.serviceId || o.pipelineId || o.name;
  const reason = code || o.reason;
  const op = cleanActivityText(o.event, MAX_CODE) || kind;
  if (kind === 'stop_all') {
    return {
      who: { kind: 'owner' },
      what: code === 'off' ? 'stop_all_off' : code.startsWith('on') ? 'stop_all_on' : kind,
      outcome: code === 'off' ? 'done' : code === 'on' || code === 'on_incomplete' ? 'stopped' : code === 'on_failed' ? 'failed' : 'recorded',
      reason: code === 'on' || code === 'off' ? '' : reason,
    };
  }
  if (kind.startsWith('launcher_')) {
    const verdict = kind.replace(/^launcher_submit_/, '');
    const outcome = ({ accepted: 'allowed', pending: 'asked', denied: 'denied', approved: 'approved', user_denied: 'denied', expired: 'skipped' } as
      Record<string, ActivityOutcome>)[verdict] ?? codeOutcome(code);
    const who: ActivityWho | undefined = verdict === 'approved' || verdict === 'user_denied' ? { kind: 'owner' }
      : /^launcher_(submit|feed)/.test(kind) ? { kind: 'launcher' } : undefined;
    return { who, outcome, reason };
  }
  if (kind === 'mcp_service_control_spec') return { outcome: o.ok === true ? 'done' : o.ok === false ? 'failed' : 'recorded', target, reason: o.reason };
  if (/^mcp_(typed_op|raw_tool)_/.test(kind) || kind === 'ingress_tainted_refused') {
    const stopped = codeOutcome(code) === 'stopped';
    if (/_(refused|dropped)$/.test(kind)) return { what: op, outcome: stopped ? 'stopped' : 'denied', target, reason };
    if (kind.endsWith('_handoff_failed')) return { what: op, outcome: 'failed', target, reason: reason || 'handoff_failed' };
    if (kind.endsWith('_handed_off')) return { what: op, outcome: 'recorded', target, reason: 'passed_to_app' };
    if (kind.endsWith('_executing')) return { what: op, outcome: codeOutcome(code) === 'approved' ? 'approved' : 'allowed', target, reason };
    if (kind.endsWith('_done')) return { what: op, outcome: code === 'ok' ? 'done' : stopped || code === 'revoked' ? 'stopped' : code ? 'failed' : 'recorded', target, reason: code === 'ok' ? '' : reason };
    return { what: op, outcome: codeOutcome(code), target, reason };
  }
  return { outcome: codeOutcome(code), target, reason };
}

/** Lines that only repeat what another line, or the run itself, already says. */
const NOISE = new Set((
  // driver
  'agent_message_completed answer_file_written claude_agent_runtime claude_auth_plan claude_exit claude_init_denied_tools_listed '
  + 'claude_initialized codex_exit codex_image_canary codex_image_canary_generated codex_image_canary_inside_read '
  + 'codex_isolated_auth_persisted driver_start escalation_queued file_change_patch_updated grant_spend_requested '
  + 'grant_spend_receipt_accepted item_started mcp_server_startup_observed thread_started turn_completed turn_started '
  + 'usage_recorded web_search_count_unwritten web_search_drain_end web_search_drain_start audit_append_failed '
  // executor: article and sourcing steps
  + 'article_config_reloaded article_history_recorded article_history_used article_recovery_feedback_applied article_self_talk_cut '
  + 'article_structure article_structure_fallback best_version_skipped best_version_used cli_branch_start cli_slot_acquired '
  + 'cli_slot_wait continuous_paid_pin_usage editor_rescue_result editor_rescue_skipped editor_rescue_started editor_retry '
  + 'editor_reused editor_scored editor_unresolved final_review final_review_skipped grounding_research handoff_skipped '
  + 'handoff_verdict local_generation_completed longform_independent_review longform_prompt_cut longform_retry materials_read '
  + 'pool_offered pool_selection pool_type_repeat pool_unavailable pool_unverified_main previously_covered_partial '
  + 'previously_covered_unavailable previously_covered_used provider_override_applied provider_override_deferred '
  + 'provider_override_restart queue_refilled queue_ticked research_fingerprint research_history_match research_history_repeat '
  + 'research_history_retry research_history_retry_skipped research_note_urls_added research_numbers_degraded '
  + 'research_numbers_exhausted research_numbers_insufficient research_numbers_retry research_numbers_unchecked '
  + 'research_topic_exhausted research_type_repeat review_editor_skipped review_editor_verdict source_text sourcing_compact '
  + 'sourcing_model_failure_fallback sourcing_no_sources sourcing_no_web_sources sourcing_postprocess sourcing_research '
  + 'voice_local_retry voice_passed web_search_budget web_search_opt_in_applied '
  // recovery
  + 'recovery_feedback recovery_feedback_shared plan_exit_observed plan_refire_pending'
).split(' '));

const EVENT_DRAFTS: Record<string, [ActivityOutcome, string?]> = {
  // driver
  escalation_requested: ['asked'], escalation_timeout: ['denied', 'timeout'], escalation_fail_closed: ['denied'],
  escalation_denied_unattended: ['denied', 'denied_unattended'], escalation_preapproved: ['approved'],
  file_change_accepted: ['allowed'], file_change_approval_requested: ['asked'], file_change_unapproved_path: ['denied'],
  claude_tool_outside_allowlist: ['denied'], grant_spend_receipt_rejected: ['denied'], preapproval_grant_rejected: ['denied'],
  codex_web_search: ['recorded'], codex_web_search_limit: ['stopped'], codex_image_saved: ['done'], driver_signal: ['stopped'],
  // executor
  plan_halted: ['stopped', 'halted'], action_trusted_allow: ['allowed'], action_unattended_local_allow: ['allowed'],
  action_article_draft_allow: ['allowed'], action_approval_signature_rejected: ['denied'], draft_saved: ['done'],
  article_held: ['skipped'], draft_exists: ['skipped'], suppressed_draft: ['denied'], queue_empty: ['skipped'],
  cli_run_time_exhausted: ['stopped'], handoff_out_of_time: ['stopped'], web_search_budget_spent: ['stopped'],
  signed_approval_verifier_key_untrusted: ['denied'],
  // recovery
  plan_orphaned: ['failed'], plan_hung: ['stopped'], plan_refire: ['done'], plan_refire_request_blocked: ['denied'],
  plan_refire_request_expired: ['skipped'],
  // scheduler
  missed: ['skipped'], deferred: ['skipped'], duplicate_suppressed: ['skipped'], late_run: ['recorded'],
  reconcile_start_refused: ['failed'], claim_not_durable: ['failed'], start_mark_not_durable: ['failed'],
};

const GUARDIAN_FAILED = new Set(['grant_missing', 'write_failed', 'timeout', 'not_applied', 'verify_failed', 'dispatch_failed', 'failed', 'settle_timeout', 'probe_unknown', 'unverified']);

/** null = noise. */
function draftOf(o: Line, source: string): Draft | null {
  const kind = cleanActivityText(o.kind, MAX_CODE);
  const event = cleanActivityText(o.event, MAX_CODE);
  if (kind === 'gate_decision') return gateDecision(o);
  if (['http.request', 'http.request.approval', 'http.resolve-redirect', 'http.fetch-text', 'scoped.fs', 'workspace.exec'].includes(kind)) return brokerLine(kind, o);
  if (kind === 'continuous_loop') {
    const target = o.iteration ? `#${cleanActivityText(o.iteration, 12)}` : '';
    const outcome: ActivityOutcome = event === 'stop' ? 'stopped' : event === 'pass' ? codeOutcome(lower(o.code)) : 'recorded';
    return { what: event ? `continuous_${event}` : kind, target, outcome, reason: event === 'pass' && o.code === 'ok' ? '' : o.code };
  }
  if (kind === 'ingress_taint') return { what: `ingress_taint_${cleanActivityText(o.action, 20)}`, outcome: 'recorded', reason: o.source };
  if (kind === 'web_search_opt_in') return { what: kind, outcome: 'recorded', reason: event };
  if (kind === 'wifi_guardian') {
    const result = lower(o.outcome);
    const outcome: ActivityOutcome = GUARDIAN_FAILED.has(result) ? 'failed'
      : result === 'preapproval_off' ? 'denied'
        : result === 'stopped' || result === 'disabled' ? 'stopped' : ['done', 'assist'].includes(result) ? 'done' : 'recorded';
    if (['already', 'ok', 'settled', 'superseded'].includes(result)) return null;
    return { who: { kind: 'shelly' }, what: kind, outcome, target: o.step === 'sequence' ? '' : o.step, reason: result === 'done' ? '' : result };
  }
  const isPlan = kind === 'plan.executor' || kind === 'plan.recovery';
  const scheduler = source === 'logs/schedule-reconcile.jsonl';
  if (!isPlan && !scheduler && (/^(mcp_|launcher_|residency_)/.test(kind) || kind === 'stop_all'
    || (kind === 'ingress_tainted_refused' && o.code))) return ingressLine(kind, o);

  const name = isPlan || scheduler ? event : kind;
  if (!name) return { what: kind || 'unknown_line', outcome: 'recorded' };
  if (NOISE.has(name)) return null;
  if (scheduler && name === 'settled') return null;
  const target = o.command || o.file || o.folder || o.tool || o.host || o.query;
  const reason = o.reason || o.why || o.detail || o.error;

  switch (name) {
    case 'plan_start': return { what: 'run', outcome: 'recorded', reason: 'no_end_recorded' };
    case 'plan_finish': return { what: 'run', ...runOutcome(lower(o.status), reason) };
    case 'plan_exit': return { what: 'run', outcome: 'recorded', reason: o.signal ? `signal ${cleanActivityText(o.signal, 20)}` : `exit ${cleanActivityText(o.exitCode, 12)}` };
    case 'driver_finish': return o.exitCode === 0 ? null : { what: 'worker', outcome: /signal|halt/.test(lower(o.reason)) ? 'stopped' : 'failed', reason };
    case 'cli_branch_end': return o.exitCode === 0 && !o.terminated ? null
      : { what: 'worker', outcome: o.terminated ? 'stopped' : 'failed', target: o.engine, reason: o.terminated || o.signal || `exit ${cleanActivityText(o.exitCode, 12)}` };
    case 'escalation_resolved': return { what: 'approval', outcome: ACCEPT_WORDS.has(lower(o.decision)) ? 'approved' : 'denied', target, reason };
    case 'policy_gate': {
      const effect = lower(o.effect);
      return { what: name, outcome: effect === 'deny' || effect === 'draft_only' ? 'denied' : effect === 'ask' ? 'asked' : 'recorded', target: o.actionType, reason: reason || effect };
    }
    case 'after_draft_hook': {
      const status = lower(o.status);
      return { what: name, outcome: status === 'ok' ? 'done' : status === 'refused' ? 'denied' : status.startsWith('skipped') ? 'skipped' : status ? 'failed' : 'recorded', reason: status === 'ok' ? '' : status };
    }
    case 'web_search_opt_in': return { what: name, outcome: 'recorded', reason: reason || o.state };
    default:
  }
  const what = name.startsWith('escalation_') && Object.prototype.hasOwnProperty.call(EVENT_DRAFTS, name) ? 'approval' : name;
  if (Object.prototype.hasOwnProperty.call(EVENT_DRAFTS, name)) {
    const [outcome, code] = EVENT_DRAFTS[name];
    return { what, outcome, target: target || o.actionType, reason: reason || code };
  }
  // Names follow one habit across the writers; anything else has no verdict.
  const outcome: ActivityOutcome = /(_refused|_denied|_declined|_blocked|_mismatch|_untrusted)$/.test(name) ? 'denied'
    : /(_failed|_error|_timeout|_unavailable|_malformed)$/.test(name) || name === 'codex_image_missing' || name === 'codex_image_unreadable' ? 'failed' : 'recorded';
  return { what, outcome, target: target || o.actionType, reason };
}

function runOutcome(status: string, reason: unknown): { outcome: ActivityOutcome; reason: unknown } {
  const halted = /kill-switch|stopped by the user|STOP-ALL/i.test(typeof reason === 'string' ? reason : '');
  if (status === 'halted' || (status === 'skipped' && halted)) return { outcome: 'stopped', reason: reason || 'halted' };
  if (status === 'success') return { outcome: 'done', reason };
  if (status === 'error' || status === 'unavailable') return { outcome: 'failed', reason: reason || status };
  if (status === 'skipped') return { outcome: 'skipped', reason };
  return { outcome: 'recorded', reason: reason || status };
}

function whoOf(o: Line, agentId: string | undefined, source: string): ActivityWho {
  const kind = lower(o.kind);
  const principal = lower(o.principal);
  if (principal.startsWith('launcher:')) return { kind: 'launcher' };
  if (/^[0-9a-f]{32}$/.test(principal)) return { kind: 'mcp', id: principal.slice(0, 8) };
  if (source === 'logs/schedule-reconcile.jsonl') return { kind: 'schedule' };
  if (kind.startsWith('mcp_')) return { kind: 'mcp', id: '' };
  return agentId ? { kind: 'agent', id: agentId } : { kind: 'shelly' };
}

// ── Files → entries ──────────────────────────────────────────────────────

interface FileInfo { agentId?: string; mirrorOf?: string }

/** null = not a file this reader asks for. */
function fileInfo(path: string): FileInfo | null {
  const live = /^logs\/([^/]+)\/(agent-driver-audit[A-Za-z0-9._-]*|plan-executor-audit)\.jsonl$/.exec(path);
  if (live) return SAFE_AGENT_ID_RE.test(live[1]) ? { agentId: live[1] } : null;
  const mirror = /^audits\/(.+)-agent-driver-audit\.jsonl$/.exec(path);
  if (mirror) return SAFE_AGENT_ID_RE.test(mirror[1]) ? { agentId: mirror[1], mirrorOf: `logs/${mirror[1]}/agent-driver-audit.jsonl` } : null;
  return /^(audits\/[A-Za-z0-9._-]+|logs\/schedule-reconcile)\.jsonl$/.test(path) ? {} : null;
}

interface Row { entry: ActivityEntry; o: Line; name: string; hidden?: boolean }

const RUN_START_SLACK_MS = 60_000;
const ONE_RUN_MS = 10_000;

/** Folds a run's start into its end, and an approval's steps into the gate row they belong to. */
function mergeRows(rows: Row[]): void {
  const starts = rows.filter((r) => r.name === 'plan_start');
  const closes = rows.filter((r) => ['plan_finish', 'plan_orphaned', 'plan_hung', 'plan_exit'].includes(r.name));
  const used = new Map<Row, Row>();
  for (const close of closes) {
    const declared = typeof close.o.runStartTs === 'string' ? Date.parse(close.o.runStartTs) : NaN;
    const began = Number.isFinite(declared) ? declared
      : typeof close.o.durationMs === 'number' ? close.entry.ts - close.o.durationMs : close.entry.ts;
    const slack = Number.isFinite(declared) ? 1 : typeof close.o.durationMs === 'number' ? RUN_START_SLACK_MS : ONE_RUN_MS;
    let best: Row | null = null;
    for (const start of starts) {
      const gap = Math.abs(start.entry.ts - began);
      if (start.entry.ts > close.entry.ts + 1000 || gap > slack) continue;
      if (used.has(start) && !Number.isFinite(declared)) continue;
      if (!best || gap < Math.abs(best.entry.ts - began)) best = start;
    }
    if (!best) continue;
    const owner = used.get(best);
    // A process exit only adds its code to the row that closed the same run.
    if (owner && owner !== close && (close.name === 'plan_exit' || owner.name === 'plan_exit')) {
      const [keep, drop] = close.name === 'plan_exit' ? [owner, close] : [close, owner];
      drop.hidden = true;
      keep.entry.details.push(...drop.entry.details.filter(([k]) => !keep.entry.details.some(([seen]) => seen === k)));
      used.set(best, keep);
      continue;
    }
    if (!owner) used.set(best, close);
    best.hidden = true;
    for (const [k, v] of best.entry.details) if (!close.entry.details.some(([seen]) => seen === k)) close.entry.details.push([k, v]);
  }
  const gates = new Map<string, Row>();
  for (const row of rows) {
    if (row.name === 'gate_decision' && typeof row.o.escalationReqId === 'string') gates.set(row.o.escalationReqId, row);
  }
  const answered = new Map<string, Row>();
  for (const row of rows) {
    if (row.entry.what !== 'approval' || typeof row.o.reqId !== 'string') continue;
    const gate = gates.get(row.o.reqId);
    // Only a question, or a step with the same result, may disappear.
    if (gate && (row.entry.outcome === 'asked' || row.entry.outcome === gate.entry.outcome)) row.hidden = true;
    else if (row.entry.outcome !== 'asked') answered.set(row.o.reqId, row);
  }
  for (const row of rows) {
    if (row.hidden || row.entry.what !== 'approval' || row.entry.outcome !== 'asked') continue;
    const answer = answered.get(row.o.reqId as string);
    if (!answer) continue;
    row.hidden = true;
    if (!answer.entry.target) answer.entry.target = row.entry.target;
  }
}

/** Parses every section. Runs are merged inside one agent, never across agents. */
export function parseActivitySections(sections: ActivitySection[]): { entries: ActivityEntry[]; unreadableLines: number } {
  const seenByFile = new Map<string, Set<string>>();
  for (const s of sections) if (sections.some((m) => fileInfo(m.path)?.mirrorOf === s.path)) seenByFile.set(s.path, new Set(s.lines));
  const byAgent = new Map<string, Row[]>();
  let unreadableLines = 0;
  for (const section of sections) {
    const info = fileInfo(section.path);
    if (!info) continue;
    const live = info.mirrorOf ? seenByFile.get(info.mirrorOf) : undefined;
    section.lines.forEach((raw, index) => {
      if (live?.has(raw)) return;
      let o: Line | null = null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) o = parsed as Line;
      } catch { /* counted below */ }
      const ts = o ? lineTime(o) : NaN;
      if (!o || Number.isNaN(ts)) { unreadableLines += 1; return; }
      const draft = draftOf(o, section.path);
      if (!draft) return;
      const named = typeof o.agentId === 'string' && SAFE_AGENT_ID_RE.test(o.agentId) && o.agentId !== '-' ? o.agentId : undefined;
      const agentId = info.agentId ?? named;
      const kind = cleanActivityText(o.kind, MAX_CODE);
      const name = kind === 'plan.executor' || kind === 'plan.recovery' ? cleanActivityText(o.event, MAX_CODE) : kind;
      const entry: ActivityEntry = {
        key: `${section.path}:${index}`,
        ts,
        who: draft.who ?? whoOf(o, agentId, section.path),
        what: draft.what || (kind.startsWith('plan.') || !kind ? cleanActivityText(o.event, MAX_CODE) : kind),
        target: cleanActivityText(draft.target, MAX_TARGET),
        outcome: draft.outcome,
        reason: cleanActivityText(draft.reason, MAX_REASON),
        ...(agentId ? { agentId } : {}),
        ...(draft.approval ? { approval: true } : {}),
        source: section.path,
        details: detailsOf(o),
      };
      const group = agentId ?? '';
      const rows = byAgent.get(group);
      if (rows) rows.push({ entry, o, name });
      else byAgent.set(group, [{ entry, o, name }]);
    });
  }
  const entries: ActivityEntry[] = [];
  for (const rows of byAgent.values()) {
    mergeRows(rows);
    for (const row of rows) if (!row.hidden) entries.push(row.entry);
  }
  return { entries, unreadableLines };
}

/** The whole read: null when the answer is not one (show an error, not "empty"). */
export function parseActivityOutput(stdout: string, nonce: string): ActivityParseResult | null {
  const split = splitActivityOutput(stdout, nonce);
  if (!split) return null;
  const parsed = parseActivitySections(split.sections);
  return {
    ...parsed,
    unreadableFiles: split.unreadableFiles,
    olderCut: split.skippedFiles > 0 || split.sections.some((s) => s.size > ACTIVITY_FILE_TAIL_BYTES),
    truncated: split.truncated,
  };
}

/**
 * Adds the runs only the run log knows (.sh and in-app chains). One audit row
 * accounts for at most one run log. Never takes the run's output text.
 */
export function addRunLogs(entries: ActivityEntry[], runHistory: Record<string, AgentRunLog[]>): ActivityEntry[] {
  const out = [...entries];
  for (const [agentId, logs] of Object.entries(runHistory)) {
    const closes = entries.filter((e) => e.agentId === agentId && ['run', 'plan_orphaned', 'plan_hung', 'continuous_stop'].includes(e.what) && e.reason !== 'no_end_recorded');
    const taken = new Set<ActivityEntry>();
    for (const log of logs) {
      if (!Number.isFinite(log.timestamp) || log.timestamp <= 0) continue;
      const loop = log.toolUsed === 'continuous';
      const match = closes.find((e) => !taken.has(e) && (e.what === 'continuous_stop') === loop && Math.abs(e.ts - log.timestamp) <= ONE_RUN_MS);
      if (match) { taken.add(match); continue; }
      const failed = log.status !== 'success';
      const { outcome, reason } = runOutcome(log.status, failed ? log.errorMessage : '');
      out.push({
        key: `run-log:${agentId}:${log.timestamp}:${cleanActivityText(log.toolUsed, 40)}`,
        ts: log.timestamp,
        who: { kind: 'agent', id: agentId },
        what: loop ? 'continuous_stop' : 'run',
        target: '',
        outcome: loop ? 'stopped' : outcome,
        reason: cleanActivityText(reason, MAX_REASON),
        agentId,
        source: 'run-log',
        details: detailsOf({ toolType: log.toolUsed, durationMs: log.durationMs, status: log.status }),
      });
    }
  }
  return dropQuietPasses(out);
}

/** A good continuous pass says nothing its own run row does not. */
function dropQuietPasses(entries: ActivityEntry[]): ActivityEntry[] {
  const runs = entries.filter((e) => e.what === 'run');
  return entries.filter((e) => e.what !== 'continuous_pass' || e.outcome !== 'done'
    || !runs.some((r) => r.agentId === e.agentId && Math.abs(r.ts - e.ts) <= ONE_RUN_MS));
}

// ── Selecting ────────────────────────────────────────────────────────────

const DENIED_OUTCOMES = new Set<ActivityOutcome>(['denied', 'stopped', 'failed']);
const APPROVAL_OUTCOMES = new Set<ActivityOutcome>(['asked', 'approved']);
const APPROVAL_DENIALS = new Set(['denied_by_user', 'approval_timeout', 'approval_expired', 'timeout']);

function matchesFilter(entry: ActivityEntry, filter: ActivityFilter): boolean {
  if (filter === 'denied') return DENIED_OUTCOMES.has(entry.outcome);
  if (filter === 'approvals') {
    return !!entry.approval || APPROVAL_OUTCOMES.has(entry.outcome)
      || (entry.outcome === 'denied' && (entry.what === 'approval' || APPROVAL_DENIALS.has(entry.reason) || entry.what === 'launcher_submit_user_denied'));
  }
  return true;
}

/** Newest first. The cap is applied after the filter, so a busy day cannot hide a refusal from its own filter. */
export function selectActivity(
  entries: ActivityEntry[], options: { filter: ActivityFilter; agentId?: string | null },
): { entries: ActivityEntry[]; cut: boolean } {
  const matching = entries
    .filter((e) => matchesFilter(e, options.filter) && (!options.agentId || e.agentId === options.agentId))
    .map((entry, index) => ({ entry, index }))
    // Same instant: the later line in the file is the newer one.
    .sort((a, b) => b.entry.ts - a.entry.ts || b.index - a.index)
    .map((x) => x.entry);
  return { entries: matching.slice(0, ACTIVITY_MAX_ENTRIES), cut: matching.length > ACTIVITY_MAX_ENTRIES };
}

export interface ActivityDay { key: string; title: string; data: ActivityEntry[] }

/** Groups already-sorted entries by local calendar day. */
export function groupActivityByDay(entries: ActivityEntry[]): ActivityDay[] {
  const days: ActivityDay[] = [];
  for (const entry of entries) {
    const d = new Date(entry.ts);
    const key = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
    const last = days[days.length - 1];
    if (last?.key === key) last.data.push(entry);
    else days.push({ key, title: key, data: [entry] });
  }
  return days;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Plain wording for a code; an unknown code is returned as it is. */
export function activityWording(t: Translate, group: 'what' | 'reason' | 'field', code: string): string {
  if (!code) return '';
  const key = `activity.${group}.${code}`;
  const text = t(key);
  return text === key ? code : text;
}

export function activityWho(t: Translate, who: ActivityWho, agentName: (id: string) => string): string {
  if (who.kind === 'agent') return cleanActivityText(agentName(who.id), 80) || who.id;
  if (who.kind === 'mcp') return who.id ? t('activity.who.mcp_id', { id: who.id }) : t('activity.who.mcp');
  return t(`activity.who.${who.kind}`);
}
