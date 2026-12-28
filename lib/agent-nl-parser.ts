/**
 * lib/agent-nl-parser.ts — Deterministic JP/EN NL → agent-fields parser (Phase 0 §2.1 / §3).
 *
 * This is the **deterministic template grammar**: a pure, offline, unit-testable parser
 * that turns an utterance like "毎日8時にXの下書きを作って" into a structured draft
 * {name, prompt, schedule, action, tool}. It is BOTH the MVP's primary parser for common
 * phrasings AND the fallback the spec requires when the LLM parse is unavailable (§3:
 * "NL parse must never hard-block registration").
 *
 * HARD REQUIREMENT (§2.1): the schedule MUST be one of the scheduler's whitelisted cron
 *   shapes — every-N-minutes (N=1..59) | every-N-hours, fixed minute 0 (N=1..23) |
 *   daily "M H * * *" | weekly "M H * * D" (D=0..6)
 * (see lib/agent-scheduler.ts). If a confident schedule cannot be produced, we return
 * `schedule: null` with `scheduleConfident: false` so the confirmation card forces a manual
 * selection — we NEVER silently register an agent that will never fire.
 *
 * The result is a PREVIEW draft, not a live agent. The caller shows it in the confirm card.
 */
import { Agent, AgentAction, AgentMemoryConfig, AgentOrchestrationStep, SocialConnectorMeta, SocialPlatform, ToolChoice } from '@/store/types';
import { suggestTool, suggestToolForDraft, toolChoiceToLabel } from './agent-tool-router';
import { detectApiCallSteps, parseStepsFromText, normalizeSteps, detectToolPinnedSteps, detectParallelSteps, pruneIneffectiveParallelGroups, isNotifyOnlyClause, foldReportBackClause, tagStepsWithToolMentions, extractNamePrefix, saveOnlyClauseLabel, trailingSaveClauseLabel } from './agent-orchestration';
import { buildCollectionPipeline, isArticlePipelineRequest, type PipelinePreset } from './agent-pipeline-presets';
import { redactSecretsText } from './redact-secrets';
import { detectRunWithoutApprovalLevel, stripRunWithoutApprovalPhrases } from './agent-run-without-approval';
import { deriveWorkspaceRootFromText } from './agent-workspace-from-request';
import enLocale from './i18n/locales/en';
import jaLocale from './i18n/locales/ja';
import { encodeAtOneShot, encodeRelativeOneShot, formatOneShotLabel, isOneShotSchedule } from './agent-oneshot';
import { continuousTextLocale, formatContinuousSummary, parseContinuousIntent, stripContinuousPhrases } from './agent-continuous';
import type { RoleRoutingInfo } from './agent-role-types';

export interface ParsedAgentDraft {
  /** Short, editable label derived from the task (user can override in the card). */
  name: string;
  /** Automatic ClosePaw routing of a UI-operation step (2026-10-14, see
   *  lib/agent-closepaw-routing.ts): `clause` is the step ClosePaw will do by
   *  operating the phone (`routed`), or — when ClosePaw is not installed —
   *  the step that could not be automated (`routed: false`, caveat set).
   *  Every confirmation surface states it explicitly. Absent = no routing. */
  closePawRouting?: { clause: string; app: string; routed: boolean };
  /** `shelly agent add` request this draft was parsed from (set by
   *  hooks/use-ai-pane-dispatch.ts only for a 'terminal-request' dispatch).
   *  The approval binding and the shell-readable summary exist only for a
   *  draft carrying it. Absent = an ordinary user draft. */
  terminalRequestId?: string;
  /** Includes direct Terminal pane input, which has no file-queue request id. */
  terminalOrigin?: boolean;
  /** The `shelly agent add` request came in through MCP (marker or MCP
   *  command window, lib/mcp-ingress-origin.ts): the agent is marked on
   *  confirm (lib/mcp-agent-ingress.ts). Set only by the dispatch. */
  mcpIngress?: { principal: string; callId: string };
  /** The actionable instruction fed to the agent (schedule phrase stripped). */
  prompt: string;
  /** Cron in one of the 3 whitelisted shapes, or null when it could not be parsed. */
  schedule: string | null;
  /** false → the card MUST force a manual schedule selection before registering. */
  scheduleConfident: boolean;
  /** Human-readable schedule label for the card, e.g. "毎日 08:00" / "未設定（要選択）". */
  scheduleLabel: string;
  /** When a time was parsed but the frequency was ambiguous, pre-fill this in the card. */
  suggestedTime?: { hour: number; minute: number };
  /** A recurrence was stated but the time is missing: the card pre-selects this
   *  frequency (instead of falling to 'once'/run-now) and asks for a time. The
   *  schedule itself stays null/not-confident — never auto-registered. */
  suggestedFrequency?: 'daily' | 'weekly';
  /** Dow csv ("1" / "1,5") accompanying a 'weekly' suggestedFrequency. */
  suggestedDowList?: string;
  /** Delivery capability. Defaults to 'draft' (write to outputPath). Never 'publish'. */
  action: AgentAction;
  /** Multi-destination fan-out (2026-07-28 — authoring-side follow-up to
   *  backend commit e2b65e16a, which added Agent.actions?: AgentAction[] but
   *  left NL detection/UI unwired). Set ONLY when detectMultiSocialActions
   *  confidently resolved 2+ distinct post targets sharing one verb
   *  ("ブルースカイとXに投稿して" / "post this to bluesky and x") — see that
   *  function's doc comment in this file for the exact resolution rules
   *  (every named platform must resolve to exactly one registered connector,
   *  or the whole multi-target read is abandoned in favor of the ordinary
   *  single-target `action` above). `action` above is always kept in sync as
   *  `actions[0]` in this case, so every caller that only ever reads `action`
   *  (unaware `actions` exists) keeps working exactly as before — mirrors
   *  Agent.actions's own "`actions` is additive, `action` stays the
   *  documented single-action field" contract. Absent/undefined = the
   *  ordinary single-action case (existing behavior, byte-identical). */
  actions?: AgentAction[];
  /** Routed tool (reuses the keyword router). */
  tool: ToolChoice;
  toolLabel: string;
  /** Default for the card's Autonomous toggle (set true when the `@agent autonomous`
   *  alias was used). The card is the source of truth; this is just the initial value. */
  autonomous?: boolean;
  /** Phase 1 memory: set when the utterance asked the agent to remember something
   *  ("覚えておいて" / "remember that …"). Absent = no memory write. Recall is
   *  always attempted at run time regardless of this flag. */
  memory?: AgentMemoryConfig;
  /** Phase 2a: a matching reusable skill surfaced for gated reuse in the confirm
   *  card. Set by the dispatcher (async skill match), not the pure parser. */
  /** `executablePlan`: reusing the skill replaces the agent's steps with the
   *  recipe's stored plan (lib/agent-skills.ts skillHasExecutablePlan) — the
   *  only kind of reuse that keeps a `shelly agent add` draft in-app-only. */
  matchedSkill?: { id: string; name: string; successCount: number; executablePlan?: boolean; planFingerprint?: string | null };
  /** Phase 4: ordered step instructions when the utterance is multi-step
   *  ("まず…次に…最後に" / numbered), OR (Phase 6) a plain て-form/comma-delimited
   *  chain naming a tool per clause ("パープレで集めて、ローカルLLMで要約して…") —
   *  see detectToolPinnedSteps. Each entry is either a plain string (auto-routed,
   *  same as before), a { instruction, tool } object pinning a concrete tool for
   *  just that step, or a narrowly-detected explicit { instruction, apiCall }
   *  request (v1.1). Absent/<2 = single-run. */
  orchestrationSteps?: Array<string | AgentOrchestrationStep>;
  /** G6: hard character budget for the final orchestration output. */
  charLimit?: number;
  /** Article pipeline: Agent.orchestration.longform. */
  longform?: boolean;
  /** Article pipeline: the output folder and file name the agent is created
   *  with. Distinct from the free-text `outputPath` hint below, which the
   *  summary displays but registration does not store. */
  presetOutput?: { outputPath: string; outputTemplate: string };
  /** Set when the utterance asked for a delivery action that isn't backed by a
   *  real `action.type` (LINE-posting — "LINEに投稿して" has no wired dispatch
   *  at all; X-posting without a registered connector — see
   *  SOCIAL_POST_NO_CONNECTOR_CAVEAT), so `action` stayed `draft` instead of
   *  reflecting what the user actually asked for. The confirm card should
   *  surface this as a visible warning; absent = no caveat. */
  actionCaveat?: string;
  /** Package name(s) that should trigger this agent when a matching
   *  notification arrives (NOTIFY-001). Set by the pure parser when
   *  confidently extractable from the utterance, OR filled in later via
   *  conversational slot-filling when the utterance implies a
   *  notification-triggered agent but no package was extractable. Absent =
   *  not a notification-triggered agent.
   *  `authorizedSenders` (NOTIFY-001 Increment 3): optional exact-match sender
   *  allowlist that upgrades the trigger to a sender-gated text channel. The
   *  NL parser NEVER populates it (inferring an authz allowlist from free text
   *  is too risky) — it is only entered explicitly on the confirm card /
   *  Sidebar editor. See store/types.ts's Agent.notificationTrigger. */
  notificationTrigger?: { packageNames: string[]; authorizedSenders?: string[] };
  /** Free-text output destination hint, gathered either from the utterance
   *  or via conversational slot-filling when the agent's action is 'draft'
   *  and no global vault/output-path preference is configured. Absent =
   *  the caller falls back to its default output path template. */
  outputPath?: string;
  /** Set when the utterance named a social platform (or a registered
   *  connector's own label) with a posting verb ("Blueskyに投稿して"), and
   *  MORE THAN ONE registered connector matched (either several connectors
   *  on the same platform, or a platform match plus a separate label match)
   *  — genuinely ambiguous which one to use. `action` stays whatever
   *  detectAction() resolved (normally 'draft') until conversational
   *  slot-filling (lib/agent-slot-fill.ts, field 'socialConnector') asks
   *  the user to pick one and rewrites `action` to a real `social-post`.
   *  Absent = no ambiguity to resolve (either a single connector matched
   *  and `action` is already `social-post`, or no social-post intent was
   *  detected at all). See parseAgentNL's `connectors` parameter. */
  socialPostCandidates?: SocialConnectorMeta[];
  /** True when a recurring schedule (daily or weekly) was stated using a bare
   *  time-of-day WORD with no digit ("毎朝ニュースまとめて") and parseSchedule
   *  resolved it to a DEFAULT time (see TIME_OF_DAY_DEFAULTS) instead of
   *  asking the user to restate it with an explicit time. `schedule` IS
   *  confident/fireable in this case, but the assumption must be surfaced
   *  (never silently opaque) and — per the chat-native confirm flow's hard
   *  safety gate — a draft carrying this flag must never skip the
   *  await-confirm round-trip even under a "no approval needed" default
   *  setting. See lib/agent-plan-summary.ts's hasDraftAssumptions /
   *  shouldAutoRegisterDraft and summarizeAgentDraftAsText's assumed-time
   *  annotation + next-fire line. Absent/false = every schedule field on
   *  this draft was either explicit or genuinely unset (existing behavior,
   *  unaffected — see parseSchedule's TIME_OF_DAY_DEFAULTS doc comment for
   *  the "explicit digit interpretation is never touched" guarantee). */
  scheduleAssumed?: boolean;
  /** True when one or more fields on this draft were filled in (or
   *  overridden) by the hybrid LLM-extraction fallback (2026-07-23 —
   *  hooks/use-ai-pane-dispatch.ts's @agent create flow, see
   *  lib/agent-llm-fallback.ts's extractAgentFieldsWithLlm) rather than by
   *  this deterministic parser alone. The fallback only runs when the
   *  deterministic parse was itself low-confidence (see
   *  isLowConfidenceAgentDraft) — an LLM extraction is inherently less
   *  trustworthy than an explicit deterministic match, so this flag is
   *  consulted by lib/agent-plan-summary.ts's hasDraftAssumptions (same
   *  "never silently auto-register an assumption" gate scheduleAssumed
   *  already feeds) to force one human confirm round-trip even when every
   *  extracted field looks complete and explicit. Absent/false = this draft
   *  came entirely from the deterministic parser (existing behavior,
   *  unaffected). */
  llmExtracted?: boolean;
  /** 2026-07-24 on-device finding: "明日の準備をよろしく" (no concrete task
   *  content, just a vague request) fell straight through to the SCHEDULE
   *  slot-fill question ("いつ実行しますか？"), which reads as a non-sequitur
   *  when the thing that's actually unclear is WHAT to do, not WHEN. Whether
   *  a task description is concrete enough to act on is judged by the SAME
   *  local-LLM extraction call isLowConfidenceAgentDraft already triggers
   *  (lib/agent-llm-fallback.ts's extractAgentFieldsWithLlm) — deliberately
   *  not a hardcoded pattern list, since "is this task clear" is exactly the
   *  kind of judgment a fixed regex can't make reliably across arbitrary
   *  phrasing. When set, this is the LLM's own clarifying question text
   *  ("具体的に何を準備すればいいですか？" etc.) — lib/agent-slot-fill.ts's
   *  nextMissingSlot surfaces it as a NEW 'taskDetail' slot, asked BEFORE
   *  schedule/notificationTrigger/outputPath, so the conversation clarifies
   *  the task itself first. The LLM is only ever trusted to ask a QUESTION
   *  here, never to invent what the task should be — applySlotAnswer's
   *  'taskDetail' branch appends the user's own follow-up reply into
   *  draft.prompt, exactly like every other slot answer. */
  needsTaskClarification?: string;
  /** 2026-08-01 (Hermes-style "Smart" comprehension pass): the local-LLM
   *  fallback's OWN read of whether the utterance expresses intent for
   *  UNATTENDED/autonomous execution — see lib/agent-llm-fallback.ts's
   *  AgentLlmExtraction.autonomousIntent / mergeLlmExtractionIntoDraft.
   *  This is a PROPOSAL ONLY and must never be treated as the decision: it
   *  deliberately does NOT flip `autonomous` above (the card/toggle stays the
   *  source of truth), exactly the way an LLM-proposed schedule phrase never
   *  becomes `schedule` without passing parseSchedule() first. The consumer
   *  is lib/agent-slot-fill.ts's 'autonomous' slot, which uses it to decide
   *  whether it still has to ASK — the human answer, not this flag, is what
   *  ever sets `autonomous`. undefined = the LLM had no signal either way (or
   *  never ran, the overwhelmingly common case — this field is untouched by
   *  the deterministic parser). */
  llmAutonomousIntent?: boolean;
  /** Epoch-ms "don't fire before this date" anchor (see lib/agent-scheduler.ts's
   *  nextTriggerMs/isScheduleMissed `notBefore` param and Agent.startNotBefore
   *  on store/types.ts), extracted from a narrow whitelist of start-date phrases
   *  ("来週あたりから" / "来月から" / "25日から" / "starting next week" / … — see
   *  parseStartNotBefore) rather than general date NLU. Absent/null = no
   *  constraint — the schedule fires on its normal cadence starting immediately,
   *  today's existing behavior (unaffected). Present = the FIRST fire must not
   *  happen before this date; the caller threads it through to installSchedule's
   *  nextTriggerMs call so an utterance like "来週あたりから毎朝ニュースを
   *  チェックして" resolves to daily 08:00 starting NEXT Monday instead of
   *  firing tomorrow morning — the cron shape alone (`0 8 * * *`) has no way to
   *  encode a start date. Purely a lower bound on when firing may begin; it
   *  never changes what the cron itself computes once that date has passed. */
  startNotBefore?: number | null;
  /** 2026-07-28 bug fix (docs/superpowers/DEFERRED.md's "「今」/「今すぐ」が
   *  保留下書きへのパッチ・登録済みエージェントへの補正として schedule:'once'
   *  を無条件に信頼する" entry): set by lib/agent-draft-patch.ts's
   *  applyPatchToPendingSession when a follow-up patch to a still-pending
   *  (not-yet-registered) draft would have overwritten an ALREADY-real
   *  recurring `schedule` with parseSchedule's 'once' ("run now") sentinel —
   *  mirrors applyCorrectionToJustRegisteredAgent's `runNowRequested` result
   *  field (RegisteredAgentCorrectionResult) for the already-registered
   *  correction window, applied one layer earlier, before registration even
   *  happens. In that case `schedule` is left untouched (the recurring cron
   *  survives) and this flag is set on the patched draft instead, so that
   *  whichever confirm path the user eventually takes (a typed confirm reply,
   *  which reads PendingAgentSession.draft, or an AgentChatConfirm tap, which
   *  reads the same patched value off ChatMessage.agentDraft — both are kept
   *  in sync by the same patch, see hooks/use-ai-pane-dispatch.ts) carries the
   *  intent through draftToConfirmedAgentDraft into ConfirmedAgentDraft, and
   *  confirmAgentDraft fires ONE ADDITIONAL runAgentNow right after the agent
   *  is created/updated with its real recurring schedule intact. Absent/false
   *  = no additional run-now action needed on confirm (existing behavior,
   *  unaffected — this is also the shape a genuinely still-unregistered
   *  draft's "今" reply needs when there is NO real schedule yet to protect,
   *  which resolves `schedule` to 'once' exactly as before this fix). */
  runOnceOnConfirm?: boolean;
  /** True when `schedule` is a one-shot ('@at' sentinel, lib/agent-oneshot.ts)
   *  read from a BARE clock time — no once-marker ("一回だけ" / "just once")
   *  and no day word (今日 / tomorrow) — so "once, not daily" is an
   *  interpretation. Treated like scheduleAssumed by hasDraftAssumptions:
   *  never auto-registered without one human confirm, and the summary says
   *  how it was read. */
  oneShotImplicit?: boolean;
  /** 2026-10-15: `tool` was EXPLICITLY named by the user in a single-clause
   *  request (「パープレで…」 / "with Perplexity") — see suggestToolForDraft.
   *  Persisted as the agent's concrete configured tool at confirm
   *  (resolveConfirmedToolAndRunOn) instead of `auto`. */
  toolExplicit?: boolean;
  /** 2026-10-30: the agent-level `tool` was changed by a chat edit of an
   *  already-registered single-step agent (「全部ローカルで」, see
   *  lib/agent-draft-patch.ts tryPatchStepTools) — the edit confirm persists
   *  the new tool instead of keeping the registered one byte-for-byte. */
  toolPatched?: boolean;
  /** 2026-10-30 ("zero questions" agent setup): 'manual' = the agent has NO
   *  firing schedule on purpose — it is registered and waits to be run by
   *  hand (Sidebar ▶ / `@agent run`), persisted with `schedule: null`. This
   *  is distinct from a null schedule WITHOUT this flag, which the confirm
   *  flow reads as "run once now, then discard" (isEphemeralOneShot). Only
   *  meaningful while `schedule` is still null — any later schedule answer /
   *  patch that sets a real schedule supersedes it automatically (see
   *  isManualTriggerDraft, the single reader of this flag). */
  trigger?: 'manual';
  /** true when `trigger: 'manual'` was DEFAULTED because the utterance named
   *  no schedule at all (rather than the user saying 手動/manual). The summary
   *  says so in one line instead of asking "いつ実行しますか？", and
   *  hasDraftAssumptions treats it like any other default (one human confirm). */
  triggerAssumed?: boolean;
  /** Continuous mode (2026-10-30, lib/agent-continuous.ts): the utterance asked
   *  the agent to keep going — 「止めるまで続けて」「1時間ごとに続けて」
   *  「終わるまで」 / "keep going until I stop it" / "until it's done". The
   *  agent registers with `schedule: null` and runs as a native loop; the
   *  limits (50 iterations / 24h / no paid API) are filled with their defaults
   *  at registration and shown in the summary line, never asked. Only
   *  meaningful while `schedule` is still null (see isContinuousDraft). */
  continuous?: { cooldownMs: number; goalCheck?: boolean; dailyBudgetJpy?: number };
  /** The user's own words for the final save action ("メモとして保存") when a
   *  trailing save clause was absorbed into the agent's 'draft' action instead
   *  of becoming a work step. The underlying action stays 'draft'; this only
   *  changes how the summary names it. */
  saveActionLabel?: string;
  /** Display-only preview of where a 'draft' action without an explicit
   *  outputPath will save (resolved from Settings by the dispatcher just
   *  before the summary is shown). Never persisted to the agent. */
  saveDestinationPreview?: string;
  /** MONITOR MAP "Register this team" (lib/monitor-team-registration.ts):
   *  hand-off token. Lives on the draft so it survives chat patches
   *  (applyDraftPatch spreads the draft) and reaches confirm/cancel. */
  monitorTeamToken?: string;
  /** Per-agent action-approval override carried to createAgent (MONITOR
   *  team "ask before writing", collapsed to the agent). Undefined =
   *  inherit the global default. */
  requireActionApproval?: boolean;
  /** "承認なしで実行" asked for in the user's own words ("承認なしで",
   *  "without approval"). Shown in the summary the user OKs; on confirm it
   *  is written to the Keystore-backed store (lib/agent-run-without-approval.ts),
   *  never to the agent definition. */
  runWithoutApproval?: boolean;
  /** 2026-11-01: 'all' when the user's words asked for the "no approvals at
   *  all" level (すべて承認なしで実行 / "run fully without approval"). Only
   *  meaningful with runWithoutApproval; absent = the standard level. */
  runWithoutApprovalLevel?: 'all';
  /** 2026-11-01: the CLI workspace derived from the paths the request names
   *  (lib/agent-workspace-from-request.ts), home-relative (`~/demo`). Shown
   *  in the summary; the dispatcher resolves it to an absolute path and
   *  passes it to createAgent as workspaceRoot. */
  workspaceRoot?: string;
  /** Agent roles (2026-11-02, WP3): set when lib/agent-role-router.ts routed
   *  this draft's units to user-defined roles. `original` is the draft as it
   *  was before routing (revertRoleRouting restores it). Shown in the confirm
   *  text; absent = no routing. */
  roleRouting?: RoleRoutingInfo & { original: Omit<ParsedAgentDraft, 'roleRouting'> };
  /** Display-only: 'unavailable' when roles.json could not be verified, so
   *  the confirm text says no roles were used (routing fail-closed). */
  roleRoutingNotice?: 'unavailable';
  /** The original utterance, preserved for the card / fallback editing. */
  rawText: string;
}

/**
 * true when this draft is a manual-only agent: flagged `trigger: 'manual'`
 * AND nothing since has given it a real schedule, a still-ambiguous partial
 * schedule, or a notification trigger. Deriving it (instead of trusting the
 * flag alone) means every existing code path that SETS a schedule (slot-fill,
 * draft patch, LLM merge) supersedes manual without having to know about it.
 */
/** true when this draft registers a continuous loop (see
 *  ParsedAgentDraft.continuous): no schedule / notification trigger since set. */
export function isContinuousDraft(
  draft: Pick<ParsedAgentDraft, 'continuous' | 'schedule' | 'notificationTrigger'>,
): boolean {
  return (
    !!draft.continuous &&
    draft.schedule === null &&
    !(draft.notificationTrigger && draft.notificationTrigger.packageNames.length > 0)
  );
}

export function isManualTriggerDraft(
  draft: Pick<ParsedAgentDraft, 'trigger' | 'schedule' | 'suggestedFrequency' | 'notificationTrigger'>,
): boolean {
  return (
    draft.trigger === 'manual' &&
    draft.schedule === null &&
    draft.suggestedFrequency === undefined &&
    !(draft.notificationTrigger && draft.notificationTrigger.packageNames.length > 0)
  );
}

// cron dow is Sunday=0..Saturday=6 (Linux). JP weekday char → dow.
const JP_WEEKDAY: Record<string, number> = {
  日: 0, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6,
};
const EN_WEEKDAY: Array<[RegExp, number]> = [
  [/\bsun(day)?\b/i, 0],
  [/\bmon(day)?\b/i, 1],
  [/\btue(s|sday)?\b/i, 2],
  [/\bwed(nesday)?\b/i, 3],
  [/\bthu(r|rs|rsday)?\b/i, 4],
  [/\bfri(day)?\b/i, 5],
  [/\bsat(urday)?\b/i, 6],
];

export interface ParsedTime {
  hour: number;
  minute: number;
}

// ── Time-match interpreters ──────────────────────────────────────────────
// Each function turns a single regex match into a ParsedTime (or null when the
// resulting hour/minute is out of range). These are the SOLE source of truth
// for "what does this match mean" — both the singular extractTime() and the
// plural extractTimes() call them, so JP/EN AM-PM arithmetic can never drift
// between the two paths.

/** "夜2時" / "every night at 2" is 02:00, not 14:00: past midnight people keep
 *  saying "night". 12 is midnight, 0-4 stay as they are, 5-11 are PM. */
function nightHour(hour: number): number {
  if (hour === 12) return 0;
  return hour >= 5 && hour < 12 ? hour + 12 : hour;
}

/** `nextDay`: said as "night" but past midnight, so it belongs to the calendar
 *  day after the named one ("金曜の夜2時" is Saturday 02:00). */
type MatchedTime = ParsedTime & { nextDay?: boolean };

const EN_NIGHT_BEFORE_RE = /(?:\b(?:every|each)\s*(?:[a-z]+day\s+)?night|\bnightly)\s*,?\s*$/i;
const EN_NIGHT_AFTER_RE = /^\s*,?\s*(?:every|each)\s*(?:[a-z]+day\s+)?night\b/i;
const EN_EVENING_BEFORE_RE = /\b(?:every|each)\s*(?:[a-z]+day\s+)?evening\s*,?\s*$/i;
const EN_EVENING_AFTER_RE = /^\s*,?\s*(?:every|each)\s*(?:[a-z]+day\s+)?evening\b/i;

/** An EN hour without am/pm, read by the "every night / evening" attached to it.
 *  Only the adjacent phrase counts: "every morning at 7, check the job that runs
 *  every night" stays 07:00. */
function withEnRecurringContext(t: ParsedTime, m: RegExpMatchArray, text: string): MatchedTime {
  if (m[3]) return t;
  const start = m.index ?? 0;
  const before = text.slice(0, start);
  const after = text.slice(start + m[0].length);
  if (EN_NIGHT_BEFORE_RE.test(before) || EN_NIGHT_AFTER_RE.test(after)) {
    const hour = nightHour(t.hour);
    return { ...t, hour, ...(hour <= 4 ? { nextDay: true } : {}) };
  }
  if ((EN_EVENING_BEFORE_RE.test(before) || EN_EVENING_AFTER_RE.test(after)) && t.hour > 0 && t.hour < 12) {
    return { ...t, hour: t.hour + 12 };
  }
  return t;
}

/** Interpret a match of the JP `(meridiem)? N時 (半|M分)?` pattern. */
function interpretJpMatch(match: RegExpMatchArray): ParsedTime | null {
  let hour = parseInt(match[2], 10);
  let minute = 0;
  if (match[3] === '半') minute = 30;
  else if (match[4] !== undefined) minute = parseInt(match[4], 10);
  const meridiem = match[1];
  if (meridiem === '夜' || meridiem === '晩') {
    hour = nightHour(hour);
  } else if ((meridiem === '午後' || meridiem === '夕方' || meridiem === '昼') && hour < 12) {
    // 昼1時=13:00 … 昼3時=15:00; 昼12時 stays 12:00 (guarded by hour < 12).
    hour += 12;
  } else if ((meridiem === '午前' || meridiem === '朝' || meridiem === '深夜') && hour === 12) {
    hour = 0; // 午前12時/深夜12時 = 0:00
  }
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return { hour, minute };
  return null;
}

/** Interpret a match of the EN `at N(:MM)?(am/pm)?` or `H:MM(am/pm)?` pattern
 *  (both share the same 3-group shape: hour, optional minute, optional meridiem). */
function interpretEnHourMinuteMatch(match: RegExpMatchArray): ParsedTime | null {
  let hour = parseInt(match[1], 10);
  const minute = match[2] !== undefined ? parseInt(match[2], 10) : 0;
  const mer = match[3]?.toLowerCase();
  if (mer === 'pm' && hour < 12) hour += 12;
  else if (mer === 'am' && hour === 12) hour = 0;
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return { hour, minute };
  return null;
}

/** Interpret a match of the EN bare `H am/pm` pattern. */
function interpretEnMeridiemOnlyMatch(match: RegExpMatchArray): ParsedTime | null {
  let hour = parseInt(match[1], 10);
  const mer = match[2].toLowerCase();
  if (mer === 'pm' && hour < 12) hour += 12;
  else if (mer === 'am' && hour === 12) hour = 0;
  if (hour >= 0 && hour <= 23) return { hour, minute: 0 };
  return null;
}

/** Extract a time-of-day from JP or EN text. Returns null when none is found. */
function extractTime(text: string): MatchedTime | null {
  // JP: optional meridiem + N時 + (半 | M分)
  //   "午後8時半" "夜8時" "朝7時30分" "8時"
  const jp = text.match(/(午前|午後|朝|夜|夕方|晩|深夜|昼)?\s*(\d{1,2})\s*時\s*(半|(\d{1,2})\s*分)?/);
  if (jp) {
    const t = interpretJpMatch(jp);
    if (t) return (jp[1] === '夜' || jp[1] === '晩') && t.hour <= 4 ? { ...t, nextDay: true } : t;
  }

  // EN/numeric. Ordered branches; a bare standalone number is NOT a time (ambiguous).
  //  1. "at N(:MM)?(am/pm)?" — bound to "at", so "process top 10 posts at 8" → 8:00.
  //  2. "H:MM(am/pm)?"       — colon form; minute and meridiem are independent so
  //                            "8:30pm" → 20:30 and "9:15am" → 09:15 both work.
  //  3. "H am/pm"            — bare hour carrying a meridiem ("8pm" → 20:00).
  const at = text.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  const colon = at ? null : text.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
  const meridiemOnly = at || colon ? null : text.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  const m = at || colon;
  if (m) {
    const t = interpretEnHourMinuteMatch(m);
    if (t) return withEnRecurringContext(t, m, text);
  } else if (meridiemOnly) {
    const t = interpretEnMeridiemOnlyMatch(meridiemOnly);
    if (t) return t;
  }

  return null;
}

/**
 * Extract MULTIPLE non-overlapping times from JP or EN text (Track B: "daily-multi"
 * — e.g. "毎日朝8:00と夜21:00に" / "every day at 8am and 9pm"). Reuses the exact
 * same interpreters as extractTime() so plural parsing can never drift from the
 * singular path. Builds a FRESH global RegExp per pattern per call — never reuses
 * a shared/module-level `g`-flagged RegExp, whose `lastIndex` would leak state
 * across calls.
 *
 * Each of the 4 sub-patterns (mirroring extractTime's precedence: JP=0 highest,
 * EN "at"=1, EN colon=2, EN bare meridiem=3) is scanned independently across the
 * whole text. Hits are sorted by start position (ties broken by priority), then
 * walked left-to-right accepting only non-overlapping spans — so e.g. "at 8:30pm"
 * (EN "at", priority 1) wins over the overlapping bare "8:30pm" (colon, priority 2)
 * reading of the same substring. Exact-duplicate {hour,minute} results are deduped.
 * Returned in text-encounter order.
 */
function extractTimes(text: string): ParsedTime[] {
  interface TimeHit {
    start: number;
    end: number;
    priority: number;
    time: ParsedTime;
  }
  const hits: TimeHit[] = [];

  for (const m of text.matchAll(new RegExp(/(午前|午後|朝|夜|夕方|晩|深夜|昼)?\s*(\d{1,2})\s*時\s*(半|(\d{1,2})\s*分)?/.source, 'g'))) {
    const t = interpretJpMatch(m);
    if (t) hits.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, priority: 0, time: t });
  }
  for (const m of text.matchAll(new RegExp(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.source, 'gi'))) {
    const t = interpretEnHourMinuteMatch(m);
    if (t) hits.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, priority: 1, time: withEnRecurringContext(t, m, text) });
  }
  for (const m of text.matchAll(new RegExp(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/.source, 'gi'))) {
    const t = interpretEnHourMinuteMatch(m);
    if (t) hits.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, priority: 2, time: withEnRecurringContext(t, m, text) });
  }
  for (const m of text.matchAll(new RegExp(/\b(\d{1,2})\s*(am|pm)\b/.source, 'gi'))) {
    const t = interpretEnMeridiemOnlyMatch(m);
    if (t) hits.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, priority: 3, time: t });
  }

  hits.sort((a, b) => a.start - b.start || a.priority - b.priority);

  const accepted: TimeHit[] = [];
  for (const hit of hits) {
    const overlaps = accepted.some((a) => hit.start < a.end && hit.end > a.start);
    if (!overlaps) accepted.push(hit);
  }

  const seen = new Set<string>();
  const result: ParsedTime[] = [];
  for (const hit of accepted) {
    const key = `${hit.time.hour}:${hit.time.minute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(hit.time);
  }
  return result;
}

// Exported so lib/agent-slot-fill.ts's applySlotAnswer can build a schedule
// label/cron from a suggestedDowList/suggestedTime pair without duplicating
// this formatting -- see the "merge partial recurrence across turns" fix.
export function fmtTime(t: ParsedTime): string {
  return `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
}

export const JP_DOW_LABEL = ['日', '月', '火', '水', '木', '金', '土'];

/**
 * JP/EN time-of-day WORDS (no explicit digit) → a Propose-and-Echo default
 * HH:MM, consulted ONLY from within a branch of parseSchedule that has
 * ALREADY established a recurrence (a dailyMarker or a non-empty weekday
 * list) and where extractTime() found no explicit digit-based time —
 * "毎朝ニュースまとめて" resolves via the 朝 entry to 08:00, but "朝7時" never
 * reaches this table at all (extractTime's own JP regex already resolves the
 * digit confidently upstream). Order matters: checked top-to-bottom, first
 * match wins, so a more specific word is listed BEFORE a broader one it is a
 * substring of — 深夜 ("late night") contains 夜 ("night") as a substring and
 * must be tested first, or every 深夜 utterance would incorrectly resolve to
 * 夜's 21:00 instead of 深夜's own 00:00.
 */
const TIME_OF_DAY_DEFAULTS: Array<[RegExp, ParsedTime]> = [
  [/深夜/, { hour: 0, minute: 0 }],
  [/朝イチ|起きたら|朝|\bmorning\b/i, { hour: 8, minute: 0 }],
  [/正午|昼/, { hour: 12, minute: 0 }],
  [/夕方/, { hour: 18, minute: 0 }],
  [/夜|\bnight\b|\bevening\b/i, { hour: 21, minute: 0 }],
];

/** hour → the JP time-of-day word from TIME_OF_DAY_DEFAULTS that produces
 *  it — a reverse lookup so callers (lib/agent-plan-summary.ts's assumed-
 *  schedule annotation) can render "（「朝」→08:00と解釈）" without threading
 *  the originally-matched word through ParsedAgentDraft. Safe as a 1:1 map:
 *  every default hour in the table above is unique. */
export const TIME_OF_DAY_ASSUMPTION_LABEL: Record<number, string> = {
  0: '深夜',
  8: '朝',
  12: '昼',
  18: '夕方',
  21: '夜',
};

/** Resolve a bare time-of-day word to its default HH:MM, or null when none of
 *  TIME_OF_DAY_DEFAULTS matches. See that table's doc comment for the exact
 *  scope/ordering contract. */
function resolveTimeOfDayDefault(text: string): ParsedTime | null {
  for (const [re, t] of TIME_OF_DAY_DEFAULTS) {
    if (re.test(text)) return t;
  }
  return null;
}

export interface ScheduleResult {
  schedule: string | null;
  confident: boolean;
  label: string;
  suggestedTime?: ParsedTime;
  /** A recurrence was clearly stated but the TIME is missing, so we can't emit a
   *  confident cron. The card pre-selects this frequency (instead of 'once') and
   *  forces the user to pick a time. schedule stays null — never auto-registered. */
  suggestedFrequency?: 'daily' | 'weekly';
  /** For a weekly suggestion: the dow csv ("1" or "1,5") to pre-select the chips. */
  suggestedDowList?: string;
  /** True when `schedule`/`confident` above were produced by resolving a bare
   *  time-of-day WORD (see TIME_OF_DAY_DEFAULTS) rather than an explicit
   *  digit time — propagated to ParsedAgentDraft.scheduleAssumed by the
   *  caller. Absent/false = every part of this result came from an explicit
   *  parse (existing behavior). */
  assumedTimeOfDay?: boolean;
  /** One-shot (run once at a future time — '@in' / '@at' sentinel, see
   *  lib/agent-oneshot.ts) produced from a BARE clock time with no once-marker
   *  and no day word ("14:55に…" / "at 2:55pm …"). It is still confident, but
   *  the once-vs-recurring reading is an interpretation: callers that already
   *  know a recurrence (slot-fill / draft patch) must prefer combining the
   *  time with it, and the summary declares the interpretation. */
  oneShotImplicit?: boolean;
  /** [start, end) spans of `text` that stated the one-shot timing (time,
   *  day word, "in 5 minutes", "一回だけ" …), removed from the derived prompt. */
  oneShotStrip?: Array<[number, number]>;
  /** The WHOLE text says "no schedule, I'll run it myself" (手動 / スケジュール
   *  なし / 自分で実行 / manual / no schedule). schedule stays null and
   *  confident stays false — callers map this to ParsedAgentDraft.trigger. */
  manual?: boolean;
}

/** Whole-answer "manual only" phrasings. Anchored so a task that merely
 *  mentions 手動 ("手動バックアップの手順をまとめて") is never read as one. */
const MANUAL_SCHEDULE_ANSWER_RE =
  /^\s*(?:手動(?:で(?:実行|起動)?|実行|のみ|だけ|でいい|で(?:いい|大丈夫))?|スケジュール(?:は)?(?:なし|無し|不要|いらない|要らない)|定期(?:実行)?(?:は)?(?:なし|無し|不要|いらない)|自分で(?:実行|起動|動かす|回す)(?:する|します)?|必要な(?:とき|時)に(?:実行|自分で実行)?|manual(?:ly)?(?:\s+only)?|run\s+(?:it\s+)?manually|no\s+schedule|i(?:'ll|\s+will)\s+run\s+it\s+(?:myself|manually)|on\s+demand)\s*[。.!！]?\s*$/i;

/** Localized "manual (no schedule)" label, in the language of `text` (same
 *  JA/EN heuristic as detectMessageLocale) — never a hardcoded JP string that
 *  could leak into an English notification. */
export function manualScheduleLabel(text: string): string {
  return (/[぀-ヿ一-鿿]/.test(text) ? jaLocale : enLocale)['agentcard.sched_manual'];
}

export function isManualScheduleAnswer(text: string): boolean {
  return MANUAL_SCHEDULE_ANSWER_RE.test(text);
}

// ── One-shot ("in 5 minutes" / "5分後" / "at 14:55" / "明日8時に") ──────────
// Deterministic detection of a run-ONCE-at-a-future-time request. Produces a
// DRAFT-stage sentinel ('@in <ms>' relative / '@at H:MM[ +N]' wall clock — see
// lib/agent-oneshot.ts), resolved to an absolute '@once <epochMs>' only when
// the user confirms registration, so a relative delay counts from the OK.
// Never fires when the utterance carries any recurrence cue (毎日 / every /
// ごと / a weekday / "starting tomorrow" …): those keep their existing
// recurring parse, and "every day at 14:55" stays a daily cron.

const RECURRENCE_CUE_RE =
  /毎|ごと|おき|間隔|日次|週次|月次|隔週|隔月|定期|[日月火水木金土]曜|平日|週末|[1１一]\s*日\s*に?\s*[1１一]\s*[回度]|(?:分|時間|日|週|月|年)\s*に\s*[1１一]\s*[回度]|\bevery\b|\beach\s+(?:day|week|month|morning|evening|night|hour|minute)\b|\b(?:daily|weekly|hourly|monthly|nightly)\b|\bweekdays?\b|\bweekends?\b|\bonce\s+(?:a|an|per|every|each)\b|\b(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?s?\b|\brepeat(?:edly|ing)?\b|\bregularly\b/i;

// Cadences the weekly branch / non-expressible-cadence guard handle (or
// refuse) without any of the cue words above: a bare weekday run leading into
// a time ("火・金の朝8時" — same adjacency rule as parseSchedule's weekly
// branch), "週3回", "第2週", "biweekly".
const RECURRENCE_CADENCE_RE =
  /[日月火水木金土]曜?日?(?:\s*[・、，,と＆&]\s*[日月火水木金土]曜?日?)+(?=\s*(?:の|は|、|,)?\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}\s*[:時])|週\s*[0-9０-９一二三四五六七]+\s*[回度]|第\s*[0-9０-９一二三四五六七八九十]+\s*(?:週|[日月火水木金土]曜)|biweekly|fortnightly/i;

const EN_NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, 'forty five': 45,
  'forty-five': 45, forty: 40, fifty: 50, sixty: 60, ninety: 90,
};
const EN_REL_NUM_SRC =
  '(\\d+(?:\\.\\d+)?|a\\s+couple(?:\\s+of)?|couple\\s+of|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty[- ]five|forty|fifty|sixty|ninety)';
const EN_REL_UNIT_SRC = '(seconds?|secs?|minutes?|mins?|m|hours?|hrs?|hr|h)';
const EN_REL_PATTERNS: RegExp[] = [
  // "in 5 minutes" / "in an hour" / "after 10 min" / "in 2 hours and a half" / "in 5m"
  new RegExp(
    `\\b(?:in|after)\\s+(?:about\\s+|around\\s+|roughly\\s+|approximately\\s+|exactly\\s+|just\\s+|another\\s+)?${EN_REL_NUM_SRC}\\s*(?:more\\s+)?${EN_REL_UNIT_SRC}(\\s+and\\s+a\\s+half)?\\b(?:\\s+from\\s+now)?`,
    'i',
  ),
  // "10 minutes from now" / "an hour later"
  new RegExp(`\\b${EN_REL_NUM_SRC}\\s*${EN_REL_UNIT_SRC}(\\s+and\\s+a\\s+half)?\\s+(?:from\\s+now|later)\\b`, 'i'),
];
const EN_HALF_HOUR_RE = /\b(?:in|after)\s+(?:about\s+)?half\s+an?\s+hour\b(?:\s+from\s+now)?|\bhalf\s+an?\s+hour\s+(?:from\s+now|later)\b/i;
const EN_QUARTER_HOUR_RE = /\b(?:in|after)\s+(?:a\s+)?quarter\s+(?:of\s+an?\s+)?hour\b/i;

// JP numerals: ASCII / fullwidth digits or simple kanji (五 / 十 / 三十 / 四十五).
const JP_NUM_SRC = '([0-9０-９]+|[一二三四五六七八九十]+)';
const JP_REL_LEAD = '(?:あと|今から|いまから|これから)?\\s*';
const JP_REL_TAIL = '\\s*(?:ほど|くらい|ぐらい)?\\s*(?:後|経ったら|たったら|したら|経って)(?:には|に|で)?';
const JP_REL_HOURS_RE = new RegExp(`${JP_REL_LEAD}${JP_NUM_SRC}\\s*時間\\s*(?:${JP_NUM_SRC}\\s*分|(半))?${JP_REL_TAIL}`);
const JP_REL_MINUTES_RE = new RegExp(`${JP_REL_LEAD}${JP_NUM_SRC}\\s*分${JP_REL_TAIL}`);
const JP_REL_SECONDS_RE = new RegExp(`${JP_REL_LEAD}${JP_NUM_SRC}\\s*秒${JP_REL_TAIL}`);
// "あと10分で" / "あと1時間半で"
const JP_REL_ATO_RE = new RegExp(`あと\\s*${JP_NUM_SRC}\\s*(分|時間)(半)?\\s*(?:ほど|くらい|ぐらい)?\\s*(?:で|したら)(?:に)?`);

const ONCE_MARKER_RES: RegExp[] = [
  /\b(?:just|only)\s+once\b|\bonce\s+only\b|\b(?:just\s+)?one\s+time(?:\s+only)?\b|\ba\s+single\s+time\b|\bone-?(?:off|shot)\b/gi,
  // Bare "once" only where it reads as a frequency adverb (clause end / before
  // a time phrase) — never the conjunction "once you finish …", never "at once".
  /\bonce\b(?=\s*(?:$|[,.!?]|at\b|in\b|today\b|tomorrow\b|tonight\b))/gi,
  /[一1１]\s*[回度]\s*(?:だけ|きり|限り|のみ)|今回(?:だけ|限り)|単発で?|ワンショットで?|[一1１]\s*回(?:実行)?/g,
];

const EN_DAY_PATTERNS: Array<[RegExp, number | null]> = [
  [/\b(?:the\s+)?day\s+after\s+tomorrow(?:\s+(?:morning|afternoon|evening|night))?\b/i, 2],
  [/\btomorrow(?:\s+(?:morning|afternoon|evening|night))?\b/i, 1],
  [/\b(?:later\s+)?today\b|\btonight\b|\bthis\s+(?:morning|afternoon|evening)\b/i, null],
];
const JP_DAY_PATTERNS: Array<[RegExp, number | null]> = [
  [/(?:明後日|あさって)の?/, 2],
  [/(?:明日|あした|あす)(?!\s*から)の?|明朝の?/, 1],
  [/(?:今日|きょう|本日|今夜|今晩|今朝)の?/, null],
];
const PM_CONTEXT_RE = /\b(?:tonight|evening|afternoon|night)\b|今夜|今晩/i;

function parseJpNumber(raw: string): number | null {
  const ascii = raw.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (/^\d+$/.test(ascii)) return parseInt(ascii, 10);
  const digits: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!/^[一二三四五六七八九十]+$/.test(raw)) return null;
  const tenIdx = raw.indexOf('十');
  if (tenIdx === -1) return raw.length === 1 ? digits[raw] : null;
  const tensPart = raw.slice(0, tenIdx);
  const onesPart = raw.slice(tenIdx + 1);
  if (tensPart.length > 1 || onesPart.length > 1) return null;
  const tens = tensPart ? digits[tensPart] : 1;
  const ones = onesPart ? digits[onesPart] : 0;
  if (tens === undefined || ones === undefined) return null;
  return tens * 10 + ones;
}

function parseEnNumber(raw: string): number | null {
  const s = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/^\d/.test(s)) return parseFloat(s);
  if (s.startsWith('a couple') || s.startsWith('couple')) return 2;
  return EN_NUMBER_WORDS[s] ?? null;
}

function enUnitMs(unit: string): number {
  const u = unit.toLowerCase();
  if (u.startsWith('s')) return 1000;
  if (u.startsWith('m')) return 60_000;
  return 3_600_000;
}

interface SpanMatch {
  ms: number;
  start: number;
  end: number;
}

// Words that, right before "in 5 minutes", make the delay part of the task's
// content ("meetings that START in 5 minutes", "tasks DUE in an hour").
const EN_EMBEDDED_DELAY_PREV_WORD_RE =
  /\b(?:that|which|who|when|starts?|starting|started|begins?|beginning|due|expires?|expiring|ends?|ending|happens?|happening|occurs?|occurring|arrives?|arriving|leaves?|leaving|closes?|closing|opens?|opening|finish(?:es)?|finishing|scheduled|ready|available|coming|upcoming)\s*$/i;
const CLAUSE_LEAD_RE = /(?:^|[,.;:!?、。])\s*(?:(?:please|then|and|ok(?:ay)?|hey|so)\s*,?\s*)?$/i;
const CLAUSE_TAIL_RE = /^\s*(?:$|[,.;:!?、。])/;

/**
 * true when a relative delay match reads as part of the task's CONTENT rather
 * than when to run it. EN: a content verb / relative pronoun right before it
 * ("that start in 5 minutes"), or a mid-sentence position (neither leading
 * its clause nor ending the sentence). JA: attached to a noun with の
 * ("会議の5分後に") — an adverbial "ニュースを5分後にまとめて" stays explicit.
 */
function isEmbeddedRelativeDelay(text: string, rel: SpanMatch): boolean {
  const before = text.slice(0, rel.start);
  const after = text.slice(rel.end);
  const matched = text.slice(rel.start, rel.end);
  if (/[぀-ヿ一-鿿]/.test(matched)) {
    return /の\s*$/.test(before);
  }
  if (EN_EMBEDDED_DELAY_PREV_WORD_RE.test(before)) return true;
  return !CLAUSE_LEAD_RE.test(before) && !CLAUSE_TAIL_RE.test(after);
}

/** Longest-standing max for a relative one-shot — anything further out is
 *  almost certainly not a "run once later" request, so stay fail-closed. */
const ONE_SHOT_MAX_RELATIVE_MS = 30 * 24 * 60 * 60 * 1000;

function matchRelativeDelay(text: string): SpanMatch | null {
  const span = (m: RegExpMatchArray, ms: number): SpanMatch => ({
    ms,
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  });
  const half = text.match(EN_HALF_HOUR_RE);
  if (half) return span(half, 30 * 60_000);
  const quarter = text.match(EN_QUARTER_HOUR_RE);
  if (quarter) return span(quarter, 15 * 60_000);
  for (const re of EN_REL_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const n = parseEnNumber(m[1]);
    if (n === null || !(n > 0)) continue;
    const unitMs = enUnitMs(m[2]);
    // "in a second" is an idiom, not a schedule — seconds need a digit.
    if (unitMs === 1000 && !/^\d/.test(m[1])) continue;
    const extra = m[3] ? 0.5 : 0;
    return span(m, Math.round((n + extra) * unitMs));
  }
  const jpHours = text.match(JP_REL_HOURS_RE);
  if (jpHours) {
    const h = parseJpNumber(jpHours[1]);
    const mins = jpHours[2] ? parseJpNumber(jpHours[2]) : jpHours[3] ? 30 : 0;
    if (h !== null && mins !== null && h + mins > 0) return span(jpHours, h * 3_600_000 + mins * 60_000);
  }
  const jpMinutes = text.match(JP_REL_MINUTES_RE);
  if (jpMinutes) {
    const n = parseJpNumber(jpMinutes[1]);
    if (n !== null && n > 0) return span(jpMinutes, n * 60_000);
  }
  const jpSeconds = text.match(JP_REL_SECONDS_RE);
  if (jpSeconds) {
    const n = parseJpNumber(jpSeconds[1]);
    if (n !== null && n > 0) return span(jpSeconds, n * 1000);
  }
  const ato = text.match(JP_REL_ATO_RE);
  if (ato) {
    const n = parseJpNumber(ato[1]);
    if (n !== null && n > 0) {
      const ms = ato[2] === '時間' ? n * 3_600_000 + (ato[3] ? 30 * 60_000 : 0) : n * 60_000;
      return span(ato, ms);
    }
  }
  return null;
}

interface TimeSpanMatch {
  time: ParsedTime;
  start: number;
  end: number;
  explicitMeridiem: boolean;
}

/** extractTime() with the matched span — same precedence (JP, EN "at", colon,
 *  bare meridiem) and the same interpreters, so the two can never disagree
 *  about what time a phrase means. The span also swallows a trailing JP
 *  particle (に / には / で) so stripping it leaves no dangling に. */
function findTimeMatch(text: string): TimeSpanMatch | null {
  const withSpan = (m: RegExpMatchArray, time: ParsedTime | null, explicitMeridiem: boolean): TimeSpanMatch | null => {
    if (!time) return null;
    const start = m.index ?? 0;
    let end = start + m[0].length;
    const tail = text.slice(end).match(/^\s*(?:には|に|で)/);
    if (tail) end += tail[0].length;
    return { time, start, end, explicitMeridiem };
  };
  const jp = text.match(/(午前|午後|朝|夜|夕方|晩|深夜|昼)?\s*(\d{1,2})\s*時\s*(半|(\d{1,2})\s*分)?/);
  if (jp) {
    const r = withSpan(jp, interpretJpMatch(jp), !!jp[1]);
    if (r) return r;
  }
  const at = text.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  const colon = at ? null : text.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
  const m = at || colon;
  if (m) return withSpan(m, interpretEnHourMinuteMatch(m), !!m[3]);
  const meridiemOnly = text.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  if (meridiemOnly) return withSpan(meridiemOnly, interpretEnMeridiemOnlyMatch(meridiemOnly), true);
  return null;
}

export interface OneShotDetection {
  /** Draft-stage sentinel: '@in <ms>' or '@at H:MM[ +N]'. */
  schedule: string;
  suggestedTime?: ParsedTime;
  /** Bare clock time with no once-marker / day word (see ScheduleResult.oneShotImplicit). */
  implicit: boolean;
  strip: Array<[number, number]>;
}

/** Detect a one-shot request (see the section comment above). Pure; null when
 *  the utterance carries no one-shot timing or any recurrence cue. */
export function detectOneShotSchedule(text: string): OneShotDetection | null {
  if (RECURRENCE_CUE_RE.test(text) || RECURRENCE_CADENCE_RE.test(text)) return null;
  // "明日から8時に" / "starting tomorrow at 8" = a START anchor for a recurring
  // schedule, never a one-time run.
  if (START_NOT_BEFORE_PATTERNS.some(([re]) => re.test(text))) return null;

  const strip: Array<[number, number]> = [];
  let hasOnceMarker = false;
  for (const re of ONCE_MARKER_RES) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) {
      hasOnceMarker = true;
      strip.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
    }
  }

  const rel = matchRelativeDelay(text);
  if (rel) {
    if (rel.ms <= 0 || rel.ms > ONE_SHOT_MAX_RELATIVE_MS) return null;
    // An EMBEDDED delay ("meetings that start in 5 minutes" / "会議の5分後に")
    // describes the task's content, not when to run it: keep it in the
    // prompt, and only treat it as a one-shot interpretation that needs a
    // human confirm.
    if (isEmbeddedRelativeDelay(text, rel)) {
      return { schedule: encodeRelativeOneShot(rel.ms), implicit: true, strip };
    }
    strip.push([rel.start, rel.end]);
    return { schedule: encodeRelativeOneShot(rel.ms), implicit: false, strip };
  }

  const tm = findTimeMatch(text);
  if (!tm) return null;
  strip.push([tm.start, tm.end]);

  let dayOffset: number | null = null;
  let hasDayWord = false;
  for (const [re, offset] of [...EN_DAY_PATTERNS, ...JP_DAY_PATTERNS]) {
    const m = text.match(re);
    if (!m) continue;
    hasDayWord = true;
    strip.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
    if (offset !== null && (dayOffset === null || offset > dayOffset)) dayOffset = offset;
  }

  let { hour } = tm.time;
  const { minute } = tm.time;
  // Only a night word attached to this very time counts; "今夜の献立" or "last
  // night's alerts" elsewhere is what the task is about.
  const nightContext =
    /^(?:夜|晩)/.test(text.slice(tm.start)) ||
    /(?:\btonight|\b(?:tomorrow|this)\s+night|今夜|今晩)\s*(?:の|,|、)?\s*$/i.test(text.slice(0, tm.start)) ||
    /^\s*(?:tonight|tomorrow\s+night)\b/i.test(text.slice(tm.end));
  if (!tm.explicitMeridiem) {
    if (nightContext) hour = nightHour(hour);
    else if (hour < 12 && PM_CONTEXT_RE.test(text.replace(/\blast\s+night\b/gi, ''))) hour += 12;
  }
  // "明日の夜2時" is the small hours that follow tomorrow's night.
  if (nightContext && hour <= 4 && dayOffset !== null && !/\bam\b|午前|深夜/i.test(text)) dayOffset += 1;

  return {
    schedule: encodeAtOneShot(hour, minute, dayOffset),
    suggestedTime: { hour, minute },
    implicit: !hasOnceMarker && !hasDayWord,
    strip,
  };
}

/** Remove the [start,end) spans (overlaps merged) and tidy the leftover
 *  punctuation/particles so "In 5 minutes, first …" → "first …" and
 *  "今日の14時55分にニュースをまとめて" → "ニュースをまとめて". */
function removeSpans(text: string, spans: Array<[number, number]>): string {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (end <= cursor) continue;
    out += text.slice(cursor, Math.max(cursor, start)) + ' ';
    cursor = Math.max(cursor, end);
  }
  out += text.slice(cursor);
  return out
    .replace(/[ \t]{2,}/g, ' ')
    // A removed span between two Japanese characters leaves no gap ("ニュースを まとめて").
    .replace(/([぀-ヿ一-鿿])[ \t]+(?=[぀-ヿ一-鿿])/g, '$1')
    .replace(/\s+([,.!?、。])/g, '$1')
    .replace(/([,、])\s*[,、]+/g, '$1')
    .replace(/^[\s,、。.]*(?:には|に|で)?[\s,、]*/, '')
    .replace(/[\s,、]+$/, '')
    .trim();
}

function oneShotLocale(text: string): 'en' | 'ja' {
  return /[぀-ヿ一-鿿]/.test(text) ? 'ja' : 'en';
}

/** Parse the schedule, constrained to the whitelisted cron shapes. */
export function parseSchedule(text: string): ScheduleResult {
  const lower = text.toLowerCase();

  // ── Manual only ("手動" / "スケジュールなし" / "manual") — an explicit answer
  // that this agent has no firing schedule. Not a cron, never confident; the
  // caller turns `manual` into ParsedAgentDraft.trigger = 'manual'.
  if (isManualScheduleAnswer(text)) {
    return { schedule: null, confident: false, label: manualScheduleLabel(text), manual: true };
  }

  // ── 0. Run once, right now — no recurrence, no time to parse. The single most
  // common answer to "when should this run?" was previously unrecognized (fell
  // through every branch to the generic "未設定" fallback below), so a plain
  // "すぐに"/"今すぐ" answer looped the slot-fill question forever instead of
  // resolving to the Once frequency. `schedule: 'once'` is a sentinel (see
  // decodeCron) — not a real cron string. A bare "今" (2026-07-24 on-device
  // finding) is the SAME intent stated even more tersely — the ONLY content
  // of a reply to "いつ実行しますか？" is unambiguous, unlike "今" appearing
  // inside a longer sentence, which is why this stays anchored to the WHOLE
  // trimmed string exactly like its "今すぐ" sibling, not a bare substring
  // match. ──
  if (/^\s*(?:今\s*すぐ|今|すぐ(?:に)?|直ちに|即時|即座に)\s*$/.test(text) ||
      /^\s*(?:right\s+(?:now|away)|immediately|now|asap)\s*[.!]?\s*$/i.test(text)) {
    return { schedule: 'once', confident: true, label: '今すぐ（1回のみ）' };
  }

  // ── 0b. "run right now" as a LEADING clause of a longer utterance — distinct
  // from branch 0 above (whole-string-only, for slot-fill replies). 2026-07-24
  // on-device finding: "今すぐデバイスのストレージとメモリの空き容量を教え
  // て" still asked "いつ実行しますか？" because only the whole-string branch
  // recognized "今すぐ" — a leading clause within a real command was never
  // handled. Deliberately excludes bare "今" here (unlike branch 0): as a
  // 1-character PREFIX it collides with 今日/今回/今週/... constantly, so
  // only the unambiguous multi-char phrases qualify as a leading clause.
  // derivePrompt/NAME_STRIP_RE strip this same clause so it doesn't leak into
  // the derived name/prompt (mirrors every other leading schedule clause).
  if (
    /^\s*(?:今すぐ|すぐに|すぐ|直ちに|即時|即座に)[、,]?\s*\S/.test(text) ||
    // 2026-11-01 (Inc4): "Right now. At the same time: …" — a sentence-ending
    // period (or a colon) after the leading phrase is the same lead-in.
    /^\s*(?:right\s+now|right\s+away|immediately|asap)[,.:!]?\s+\S/i.test(text)
  ) {
    return { schedule: 'once', confident: true, label: '今すぐ（1回のみ）' };
  }

  // ── 0c. "run right now" as a CLAUSE-LEADING or TRAILING phrase elsewhere in
  // a longer utterance — 2026-08-13 on-device QA finding: branch 0 is
  // whole-string-only and 0b requires the phrase to lead the ENTIRE
  // utterance, so a notification-trigger / conditional lead-in placed before
  // the once-now phrase ("通知が来たらすぐに要約して", "when I get a
  // notification, summarize it right now") matched neither — it fell through
  // every later branch to the generic ambiguous-schedule fallback (or, worse,
  // to an unrelated daily/weekly cron if the utterance also happened to carry
  // a recurrence word), silently discarding the user's actual "just run this
  // once, now" intent. Two additional shapes are recognized here, chosen to
  // be narrow enough that the pre-existing "GitHub Trendingをすぐにまとめて"
  // case (a mid-clause adverb fused directly onto its own verb, no clause
  // boundary before it) still does NOT match, exactly as before:
  //   (i) CLAUSE-LEADING: immediately after a comma/reading-mark (、,) or a
  //       conditional-clause ending (たら/れば) — covers JP "Xしたら(、)今すぐ
  //       Yして" (with or without the written comma — voice dictation often
  //       drops it) and an EN ", right now do Y" phrasing.
  //   (ii) TRAILING: at the very end of the utterance — covers EN's natural
  //       postposed-adverb phrasing ("do Y right now"). Bare "すぐ" is
  //       deliberately excluded from the trailing set (unlike the leading
  //       sets above and in 0b): a trailing bare "すぐ" collides with the
  //       unrelated locative sense ("駅からすぐ" = "right by the station"),
  //       whereas a trailing multi-character phrase (今すぐ/すぐに/直ちに/
  //       即時/即座に) is not ambiguous that way.
  // derivePrompt is deliberately NOT extended to strip these new shapes: they
  // sit mid-utterance next to real content (the trigger/conditional clause),
  // unlike 0b's purely-leading case, so leaving the wording in `prompt` is
  // the safer default — see 0b's own doc comment for the leading-only strip.
  if (
    /(?:^|[、,]|たら|れば)\s*(?:今すぐ|すぐに|すぐ|直ちに|即時|即座に)[、,]?\s*\S/.test(text) ||
    /(?:^|,)\s*(?:right\s+now|right\s+away|immediately|asap)[,]?\s+\S/i.test(text) ||
    /\S\s*(?:今すぐ|すぐに|直ちに|即時|即座に)\s*[。！!？?]?\s*$/.test(text) ||
    /\s(?:right\s+now|right\s+away|immediately|asap)\s*[.!?]?\s*$/i.test(text)
  ) {
    return { schedule: 'once', confident: true, label: '今すぐ（1回のみ）' };
  }

  // ── 0d. One-shot at a future time ("in 5 minutes" / "5分後に" / "at 14:55" /
  // "明日の朝8時" / "一回だけ14時に") — see detectOneShotSchedule. Skipped
  // whenever the utterance carries ANY recurrence cue, so every recurring
  // branch below is reached exactly as before for those. ──
  const oneShot = detectOneShotSchedule(text);
  if (oneShot) {
    return {
      schedule: oneShot.schedule,
      confident: true,
      label: formatOneShotLabel(oneShot.schedule, oneShotLocale(text), Date.now()) ?? oneShot.schedule,
      suggestedTime: oneShot.suggestedTime,
      oneShotImplicit: oneShot.implicit || undefined,
      oneShotStrip: oneShot.strip,
    };
  }

  // ── 1. Every-N-minutes interval → `*/N * * * *` (N must be 1..59) ──
  const intervalJp = text.match(/(\d+)\s*分\s*(?:ごと|おき|毎|間隔)|(\d+)\s*分に\s*1\s*回/);
  const intervalEn = lower.match(/every\s+(\d+)\s*(?:min|mins|minute|minutes)\b/);
  const intervalN = intervalJp
    ? parseInt(intervalJp[1] ?? intervalJp[2], 10)
    : intervalEn
    ? parseInt(intervalEn[1], 10)
    : null;
  if (intervalN !== null) {
    if (intervalN >= 1 && intervalN <= 59) {
      return { schedule: `*/${intervalN} * * * *`, confident: true, label: `${intervalN}分ごと` };
    }
    // 60+ min or 0 cannot be expressed by `*/N` → force manual selection.
    return {
      schedule: null,
      confident: false,
      label: '未設定（分間隔が範囲外・要選択）',
    };
  }

  // ── 1b. Every-N-hours interval → `0 */N * * *` (N must be 1..23) ──
  const hourIntervalJp = text.match(/(\d+)\s*時間\s*(?:ごと|おき|毎)/);
  const hourIntervalEn = lower.match(/every\s+(\d+)\s*hours?\b/);
  const hourIntervalN = hourIntervalJp
    ? parseInt(hourIntervalJp[1], 10)
    : hourIntervalEn
    ? parseInt(hourIntervalEn[1], 10)
    : null;
  if (hourIntervalN !== null) {
    if (hourIntervalN >= 1 && hourIntervalN <= 23) {
      return { schedule: `0 */${hourIntervalN} * * *`, confident: true, label: `${hourIntervalN}時間おき` };
    }
    // 24+ hours or 0 cannot be expressed by `0 */N * * *` → force manual selection.
    return {
      schedule: null,
      confident: false,
      label: '未設定（時間間隔は1〜23の範囲外・要選択）',
    };
  }

  // Biweekly / Nth-weekday / N-times-a-week cadences are NOT expressible in the
  // whitelisted weekly cron. Registering them as a plain weekly would silently
  // change the meaning ("隔週月曜" → EVERY Monday, "第2月曜" → every Monday), so
  // force manual selection. These markers are schedule-specific (not topic words).
  if (
    /隔週|隔月|第\s*[0-9０-９一二三四五六七八九十]+\s*(?:週|[日月火水木金土]曜)|週\s*[2-7２-７]\s*回|biweekly|fortnightly/i.test(text) ||
    /\b(every\s+other\s+week|every\s+\d+\s+weeks?)\b/i.test(lower)
  ) {
    return { schedule: null, confident: false, label: '未設定（この周期は非対応・要選択）' };
  }

  const matchedTime = extractTime(text);
  const time: ParsedTime | null = matchedTime && { hour: matchedTime.hour, minute: matchedTime.minute };

  // "1日1回 / 1日に1回 / 一日一回 / 1日1度" = once per day → daily. The leading "1日"
  // run is REQUIRED (no bare 日 alternative): that both rejects a DATE context
  // ("7月1日に1回", "21日に1回" — the digit/月 before 日 fails the negated class) and
  // kanji-compound day-words ("今日/明日/誕生日/平日に1回" — no [1一] before 日). No JS
  // lookbehind reliance (Hermes-safe negated class).
  const dailyOnce = /(?:^|[^0-9０-９月/／])[1１一]\s*日\s*に?\s*[1１一]\s*[回度]/.test(text);
  // An explicit daily marker (毎日 / daily) outranks an incidental weekday mention,
  // so "毎日月曜の予定を8時に通知" stays daily instead of collapsing to weekly-Mon.
  // "every morning/evening/night" carry the same daily-recurrence force as
  // "every day" — they just also imply a time-of-day word, which is handled
  // by the exact same assumedTimeOfDay/resolveTimeOfDayDefault path already
  // used for bare JP 毎朝/毎晩/毎夕 below (see TIME_OF_DAY_DEFAULTS's doc
  // comment). A digit time still wins when present ("every evening at 6pm" —
  // `time` is non-null so the assumed-default branch is never reached).
  const dailyMarker =
    /毎日|毎朝|毎晩|毎夕|日次/.test(text) ||
    dailyOnce ||
    /\b(every\s*day|everyday|daily|each\s+day|once\s+a\s+day|every\s*morning|every\s*evening|every\s*night|nightly(?=\s+at\b))\b/.test(
      lower,
    );

  // ── 2. Weekly → `M H * * D` (single day) or `M H * * d1,d2,…` (multi-day) ──
  // Collect EVERY weekday mentioned so "月曜と金曜" → `* * 1,5` instead of being
  // flattened to the first day. JP detection requires 曜 (unambiguous: avoids
  // 日次 / 今日 / 日報 false-positives); a bare 月/金/日 is too ambiguous to trust.
  // EN matches whole words. The scheduler accepts a comma DOW list (DOW_LIST_RE).
  const dows = new Set<number>();
  if (!dailyMarker) {
    // (a) 曜-qualified weekdays (月曜 / 金曜) — always unambiguous.
    const jpQualified = text.match(/[日月火水木金土](?=曜)/g);
    if (jpQualified) for (const ch of jpQualified) dows.add(JP_WEEKDAY[ch]);
    // (b) A separator-joined bare run of 2+ weekday chars (火・金 / 月、水、金 / 火と金)
    // is admitted ONLY when it leads directly into the time ("火・金の朝8時"). That
    // adjacency is what separates a real schedule from element / celestial lists
    // like 火・水 (fire/water 五行) or 日・月 (sun/moon), which are followed by a NOUN,
    // not a time. A lone bare 月/金/日 stays ambiguous and is never matched.
    const runs = text.match(
      /[日月火水木金土]曜?日?(?:\s*[・、，,と＆&]\s*[日月火水木金土]曜?日?)+(?=\s*(?:の|は|、|,)?\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}\s*[:時])/g,
    );
    if (runs) {
      for (const run of runs) {
        // Strip "曜日"/"曜" FIRST so the trailing 日 of 曜日 (e.g. "火曜日") isn't
        // extracted as Sunday — "月曜日と火曜日" must be 1,2 not 0,1,2.
        const chars = run.replace(/曜日?/g, ' ').match(/[日月火水木金土]/g);
        if (chars) for (const ch of chars) dows.add(JP_WEEKDAY[ch]);
      }
    }
    for (const [re, d] of EN_WEEKDAY) {
      if (re.test(lower)) dows.add(d);
    }
  }
  const dowList = [...dows].map((d) => (matchedTime?.nextDay ? (d + 1) % 7 : d)).sort((a, b) => a - b);
  if (dowList.length > 0) {
    const dowField = dowList.join(',');
    const dayLabel = dowList.map((d) => JP_DOW_LABEL[d]).join('・');
    if (time) {
      return {
        schedule: `${time.minute} ${time.hour} * * ${dowField}`,
        confident: true,
        label: `毎週${dayLabel} ${fmtTime(time)}`,
      };
    }
    // No explicit digit time, but a recurrence (weekday list) IS established —
    // check the time-of-day-word default before giving up and asking. See
    // TIME_OF_DAY_DEFAULTS's doc comment for scope/ordering.
    const assumedWeekly = resolveTimeOfDayDefault(text);
    if (assumedWeekly) {
      return {
        schedule: `${assumedWeekly.minute} ${assumedWeekly.hour} * * ${dowField}`,
        confident: true,
        label: `毎週${dayLabel} ${fmtTime(assumedWeekly)}`,
        suggestedTime: assumedWeekly,
        assumedTimeOfDay: true,
      };
    }
    return {
      schedule: null,
      confident: false,
      label: `毎週${dayLabel} 時刻未設定（要選択）`,
      suggestedFrequency: 'weekly',
      suggestedDowList: dowField,
    };
  }

  // ── 3. Daily → `M H * * *` (explicit daily marker + a time) ──
  if (dailyMarker) {
    // 3a. Multiple specific times per day ("毎日朝8:00と夜21:00に" / "every day at
    // 8am and 9pm") → `M H1,H2,... * * *`, one shared minute across all hours.
    // Only reachable here (no weekday qualifier — §2's dowList branch already
    // returned above), so this never touches the weekly path.
    const times = extractTimes(text);
    if (times.length >= 2) {
      if (times.length > 4) {
        // Cap: max 4 times/day.
        return { schedule: null, confident: false, label: '未設定（1日4件までのみ対応・要選択）' };
      }
      const minutes = new Set(times.map((t) => t.minute));
      if (minutes.size > 1) {
        // Different minutes per time is explicitly OUT OF SCOPE — never silently
        // collapse/drop one time. Force manual selection instead.
        return { schedule: null, confident: false, label: '未設定（時刻ごとに分が異なる場合は要選択）' };
      }
      const minute = times[0].minute;
      const hourList = [...new Set(times.map((t) => t.hour))].sort((a, b) => a - b);
      if (hourList.length >= 2) {
        const hhmmList = hourList.map((h) => fmtTime({ hour: h, minute })).join('・');
        return {
          schedule: `${minute} ${hourList.join(',')} * * *`,
          confident: true,
          label: `毎日 ${hhmmList}`,
        };
      }
    }

    if (time) {
      return {
        schedule: `${time.minute} ${time.hour} * * *`,
        confident: true,
        label: `毎日 ${fmtTime(time)}`,
      };
    }
    // No explicit digit time, but a daily recurrence marker (毎日/毎朝/…) IS
    // established — check the time-of-day-word default before giving up and
    // asking. E.g. "毎朝ニュースまとめて" → 08:00. See TIME_OF_DAY_DEFAULTS's
    // doc comment for scope/ordering; "毎朝7時に" never reaches here because
    // `time` above is already non-null for that case.
    const assumedDaily = resolveTimeOfDayDefault(text);
    if (assumedDaily) {
      return {
        schedule: `${assumedDaily.minute} ${assumedDaily.hour} * * *`,
        confident: true,
        label: `毎日 ${fmtTime(assumedDaily)}`,
        suggestedTime: assumedDaily,
        assumedTimeOfDay: true,
      };
    }
    return {
      schedule: null,
      confident: false,
      label: '毎日 時刻未設定（要選択）',
      suggestedFrequency: 'daily',
    };
  }

  // ── Ambiguous: a time but no frequency word. We cannot tell once-vs-daily, and a
  // one-shot isn't in the cron whitelist anyway. Surface the time so the card can
  // pre-fill HH:MM and ask the user to pick a frequency. Never auto-register. ──
  if (time) {
    return {
      schedule: null,
      confident: false,
      label: `時刻 ${fmtTime(time)}（頻度未選択）`,
      suggestedTime: time,
    };
  }

  return { schedule: null, confident: false, label: '未設定（要選択）' };
}

// ── Start-date anchor ("来週あたりから毎朝…" / "starting next week …") ──────────
// A narrow, deliberately small phrase whitelist for "don't start firing until
// this date" — NOT general date NLU. Feeds ParsedAgentDraft.startNotBefore
// (see its doc comment for how the caller threads this through to
// lib/agent-scheduler.ts's nextTriggerMs/isScheduleMissed `notBefore` param).
// Explicit weekday-based start phrases ("月曜日から") are OUT OF SCOPE this
// pass — they would collide with the existing recurrence-weekday parsing
// above (the `dows`/JP_WEEKDAY scan), which already treats a bare 曜-qualified
// weekday as the RECURRENCE day, not a one-time start anchor.

/** Upcoming Monday 00:00:00 local time. If `now` IS already Monday, "next
 *  week" means 7 days out (the FOLLOWING Monday), not today — "next X never
 *  silently means today" is the same rule TIME_OF_DAY_DEFAULTS-adjacent code
 *  follows elsewhere in this file. */
function resolveNextMondayStart(now: Date): number {
  const day = now.getDay(); // 0=Sun..6=Sat
  let daysUntilMonday = (1 - day + 7) % 7;
  if (daysUntilMonday === 0) daysUntilMonday = 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMonday, 0, 0, 0, 0).getTime();
}

/** The 1st of next month, 00:00:00 local time. */
function resolveNextMonthStart(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
}

/** Tomorrow's date, 00:00:00 local time. */
function resolveTomorrowStart(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0).getTime();
}

/** The soonest occurrence of the matched day-of-month ("25日から" → match[1] ===
 *  "25"), 00:00:00 local time — this month if that date hasn't passed yet
 *  (day > today's date), else next month. Guards against a rolled-over Date
 *  (e.g. "31日" landing in a 30-day month) by reading .getDate() back after
 *  construction and rejecting the match outright rather than silently
 *  producing the wrong day. */
function resolveDayOfMonthStart(match: RegExpMatchArray, now: Date): number | null {
  const day = parseInt(match[1], 10);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const alreadyPassed = day <= now.getDate();
  const targetMonth = now.getMonth() + (alreadyPassed ? 1 : 0);
  const candidate = new Date(now.getFullYear(), targetMonth, day, 0, 0, 0, 0);
  if (candidate.getDate() !== day) return null; // JS Date rolled over — invalid day for the target month
  return candidate.getTime();
}

// Ordered [pattern, resolver] pairs — same convention as TIME_OF_DAY_DEFAULTS
// above. First match wins; parseStartNotBefore returns null when nothing
// matches, or when a matched resolver itself rejects the date (the
// day-of-month rollover guard).
const START_NOT_BEFORE_PATTERNS: Array<[RegExp, (m: RegExpMatchArray, now: Date) => number | null]> = [
  [/(\d{1,2})\s*日から/, resolveDayOfMonthStart],
  [/来週(?:あたり|くらい)?から/, (_m, now) => resolveNextMondayStart(now)],
  [/来月(?:あたり|くらい)?から/, (_m, now) => resolveNextMonthStart(now)],
  [/明日から/, (_m, now) => resolveTomorrowStart(now)],
  [/\b(?:starting|from)\s+next\s+week\b/i, (_m, now) => resolveNextMondayStart(now)],
  [/\b(?:starting|from)\s+next\s+month\b/i, (_m, now) => resolveNextMonthStart(now)],
  [/\b(?:starting|from)\s+tomorrow\b/i, (_m, now) => resolveTomorrowStart(now)],
];

/**
 * Parse a "don't start firing before this date" anchor from a narrow JA/EN
 * phrase whitelist (see the section doc comment above) — deliberately NOT
 * general date NLU. `now` is injectable for deterministic tests (same
 * convention as lib/agent-card-cron.ts's nextFireDate). Returns null when no
 * whitelisted phrase matches, or when a matched phrase resolves to an invalid
 * date (see resolveDayOfMonthStart's guard) — never a best-guess fallback.
 */
export function parseStartNotBefore(text: string, now: Date = new Date()): number | null {
  for (const [re, resolve] of START_NOT_BEFORE_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const result = resolve(m, now);
      if (result !== null) return result;
    }
  }
  return null;
}

// 2026-07-24 fuzz-sweep finding: the negated character class only excluded
// whitespace and a few JP punctuation marks, so a URL typed with NO space
// before a following JP particle/verb ("https://example.com/hookにPOSTして",
// a very plausible mobile/voice-dictation phrasing) had the trailing
// Japanese text swallowed straight into the "URL" match — corrupting the
// ACTUAL webhookUrl the agent would POST to, not just a display string.
// Exclude the common JP script ranges (CJK/JP punctuation, hiragana,
// katakana, CJK ideographs, fullwidth forms) so the match stops at the
// first JP character even with no separating whitespace. Real URLs in this
// app's supported use cases are ASCII, so this can only narrow matches.
const URL_RE = /https?:\/\/[^\s、。)）　-〿぀-ヿ一-鿿＀-￯]+/i;

// ── browser-pane NL detection (2026-08-05 — DEFERRED.md "(d) ブラウザ自動化"
// follow-up: the action type itself landed 2026-08-04 and was on-device
// verified 2026-08-05, but the ONLY authoring path was hand-editing the
// agent's JSON file; that omission was explicitly batch-scoping, not a safety
// decision). This section is the deterministic Tier 1 NL authoring path for
// the NARROW "open URL X and click / extract text from CSS selector Y" case.
//
// Deliberately conservative, mirroring the cli branch's privilege-escalation
// guard: an utterance only resolves to `browser-pane` when it carries BOTH an
// explicit page-operation verb (extract-text / click) AND a browser context
// cue (an http(s) URL, a bare domain bound to an open/access verb, the word
// ブラウザ/browser, or a ページ/サイト mention). Everything else keeps its
// existing action resolution byte-identical. The action this produces is the
// SAME attended-only, never-auto-accepted `browser-pane` type documented on
// store/types.ts's AgentAction.browserPaneAction — nothing here changes any
// runtime gate (per-run human Review approval, exact-origin allowlist check
// before dispatch AND inside the injected script, unattended refusal).

/** What the deterministic browser-pane detector could resolve. `url` /
 *  `selector` stay undefined when not confidently extractable — the caller
 *  (parseAgentNL → detectAction) then authors a PARTIAL browser-pane action
 *  (empty allowlist / empty selector) whose missing halves are filled by
 *  lib/agent-slot-fill.ts's browserUrl/browserSelector questions before the
 *  draft can reach the confirm step. `fill` is deliberately NOT authorable
 *  from NL this pass (its free-form value is exactly the kind of payload the
 *  hand-edited-JSON path should keep owning until there's a concrete need). */
export interface BrowserPaneIntentDetection {
  kind: 'extractText' | 'click';
  /** Normalized (https-defaulted, credential/hash-free) target URL. */
  url?: string;
  /** CSS selector, verbatim from the user's own text. */
  selector?: string;
}

// Extraction-target nouns shared by the JP verb pattern and the JP selector
// pattern below, so "h1のテキストを取得して" resolves both from one vocabulary.
const BROWSER_EXTRACT_TARGET_WORDS = '(?:テキスト|内容|中身|文字|タイトル|見出し)';
// A bounded gap (never `.*`) between the target noun and the verb, so
// "タイトルをブラウザから取ってきて" still matches while the pattern can
// never bridge into an unrelated later clause.
const BROWSER_EXTRACT_VERB_JP_RE = new RegExp(
  `${BROWSER_EXTRACT_TARGET_WORDS}\\s*を?[^、。!?！？]{0,15}?(?:取得|抽出|取って|読み取|拾って)`,
);
// EN: verb…target within one clause, either order ("extract the text of h1" /
// "the h1 text, scrape it"). Bounded (no `.*`) so it can't bridge sentences.
const BROWSER_EXTRACT_VERB_EN_RE =
  /\b(?:extract|scrape|grab|fetch|read|pull|get)\b[^.。!?！？]{0,60}\b(?:text|title|heading|contents?)\b|\b(?:text|title|heading|contents?)\b[^.。!?！？]{0,30}\b(?:extract|scrape|grab)\b/i;
// クリック / click only — deliberately NOT タップ/tap, which reads as
// phone-UI automation vocabulary, not a WebView-page verb.
const BROWSER_CLICK_VERB_RE = /クリック|\bclick(?:s|ed|ing)?\b/i;

// Browser context cues. ブラウザ/browser is always a cue; ページ/サイト counts
// only in COMBINATION with a page-operation verb (both are required before
// detectBrowserPaneIntent returns anything at all, see its doc comment).
const BROWSER_CONTEXT_WORD_RE = /ブラウザ|\bbrowser\b/i;
const BROWSER_PAGE_WORD_RE = /ページ|サイト|\bpage\b|\bsite\b|\bwebsite\b|\bweb\s?page\b/i;

// Bare (scheme-less) domain, e.g. "example.com" / "news.example.co.jp/tech".
// The TLD alternation is a deliberate modest allowlist rather than a generic
// `[a-z]{2,}`: a generic tail would match every dotted filename in an
// utterance ("package.jsonを開いて" → "package.json" reads as domain "package"
// + TLD "json"), and a missed real TLD only costs the user one slot-fill
// question ("どのページ?") — the safe failure direction.
const BROWSER_BARE_DOMAIN_SOURCE =
  '(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:com|net|org|io|dev|app|co|jp|me|ai|info|xyz|blog|news|tech|cloud|gg|tv|fm|so|sh|ly|us|uk|de|fr|it|es|nl|se|ch|at|be|ca|au|nz|kr|cn|tw|hk|sg|in|br|ru|pl|edu|gov)\\b(?:/[\\w\\-./%?=&#~+]*)?';
// A bare domain is only trusted when it is BOUND to an open/access phrase —
// "example.comを開いて" / "open example.com" — mirroring how parseSchedule's
// weekday-run regex requires adjacency to the time before trusting a bare
// character run. A full http(s) URL (URL_RE) needs no such binding.
const BROWSER_OPEN_DOMAIN_JP_RE = new RegExp(
  `(${BROWSER_BARE_DOMAIN_SOURCE})\\s*(?:を開|にアクセス|を表示|を見て|のページ|というページ|のサイト|というサイト)`,
  'i',
);
const BROWSER_OPEN_DOMAIN_EN_RE = new RegExp(
  `\\b(?:open|go\\s+to|navigate\\s+to|visit)\\s+(?:https?://)?(${BROWSER_BARE_DOMAIN_SOURCE})`,
  'i',
);

/**
 * Normalize a user-stated browser target into an allowlist-ready URL string,
 * or null when it cannot be one. Scheme-less input gets `https://` prefixed
 * (never http); anything that then fails to parse as http(s), or carries
 * credentials or a hash fragment — the exact entry shapes
 * lib/browser-pane-automation.ts's isBrowserUrlAllowlisted refuses to match —
 * is rejected here instead of being registered as a permanently-dead
 * allowlist entry. Exported for lib/agent-conversational-registration.ts's
 * Tier 3 merge, which normalizes AFTER its verbatim-transcript check passes
 * (normalization is deterministic code's job; the verbatim gate runs on the
 * candidate exactly as proposed).
 */
export function normalizeBrowserPaneUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Any EXPLICIT scheme is parsed as-is (so ftp:// etc. fail the http(s)
  // check below instead of being mangled into "https://ftp://…", which URL()
  // would happily parse as host "ftp"); only a genuinely scheme-less input
  // gets the https default.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Pull the browser target URL out of an utterance (or a slot-fill answer):
 * a full http(s) URL anywhere, a bare domain bound to an open/access phrase,
 * or — the slot-fill-answer case — a message that IS just a domain/URL and
 * nothing else. Returns the normalized allowlist-ready form, or null.
 * Exported for lib/agent-slot-fill.ts's browserUrl answer parsing, so the
 * follow-up answer goes through the exact same extraction the original
 * utterance did.
 */
export function extractBrowserTargetUrl(text: string): string | null {
  const full = text.match(URL_RE);
  if (full) return normalizeBrowserPaneUrl(full[0]);
  const jp = text.match(BROWSER_OPEN_DOMAIN_JP_RE);
  if (jp) return normalizeBrowserPaneUrl(jp[1]);
  const en = text.match(BROWSER_OPEN_DOMAIN_EN_RE);
  if (en) return normalizeBrowserPaneUrl(en[1]);
  const bare = text.trim().match(new RegExp(`^(${BROWSER_BARE_DOMAIN_SOURCE})$`, 'i'));
  if (bare) return normalizeBrowserPaneUrl(bare[1]);
  return null;
}

// Bare CSS-selector token. Split by risk direction:
//  - extractText (read-only) additionally trusts a small common-tag whitelist
//    ("h1のテキスト" → h1) — a wrong guess extracts the wrong text, which the
//    human sees and rejects; nothing fires.
//  - click (a real page side effect) trusts ONLY a .class/#id token or an
//    explicitly quoted selector — a bare word like "button" is a LABEL guess,
//    not a selector the user wrote, so it stays unresolved and slot-fill asks.
const BROWSER_SELECTOR_CLASS_ID = '[.#][A-Za-z_][\\w-]*';
const BROWSER_SELECTOR_TAG =
  '(?:h[1-6]|title|main|article|header|footer|nav|table|thead|tbody|ul|ol|li|form|p|span|div|a|img|time|blockquote|pre|code)';
// Quoted selector (「.foo」 / "`div.a > h2`" etc.), bound to the following
// particle/verb so an unrelated quoted phrase (「◯◯というページ」's own
// quoting) never matches: the closing quote must lead directly into
// の/を/に/要素 (JP) or be the object of click (EN, handled separately).
const BROWSER_QUOTED_SELECTOR_JP_RE = /[「『"'`]([^「」『』"'`]{1,200})[」』"'`]\s*(?:の|を|に|要素)/;
const BROWSER_QUOTED_SELECTOR_EN_CLICK_RE = /\bclick(?:s|ed|ing)?\s+(?:on\s+)?(?:the\s+)?["'`]([^"'`]{1,200})["'`]/i;
const BROWSER_QUOTED_SELECTOR_EN_EXTRACT_RE =
  /\b(?:text|title|heading|contents?)\b[^.。!?！？]{0,20}(?:of|from|in)\s+(?:the\s+)?["'`]([^"'`]{1,200})["'`]|["'`]([^"'`]{1,200})["'`]\s*(?:の|element|selector)/i;

const BROWSER_JP_SELECTOR_BEFORE_TARGET_RE = new RegExp(
  `(${BROWSER_SELECTOR_CLASS_ID}|${BROWSER_SELECTOR_TAG})\\s*(?:要素|タグ)?\\s*の\\s*${BROWSER_EXTRACT_TARGET_WORDS}`,
);
const BROWSER_EN_SELECTOR_AFTER_TARGET_RE = new RegExp(
  `\\b(?:text|title|heading|contents?)\\b[^.。!?！？]{0,20}\\b(?:of|from|in)\\s+(?:the\\s+)?(${BROWSER_SELECTOR_CLASS_ID}|${BROWSER_SELECTOR_TAG})\\b`,
  'i',
);
const BROWSER_JP_CLICK_SELECTOR_RE = new RegExp(
  `(${BROWSER_SELECTOR_CLASS_ID})\\s*(?:ボタン|要素|タグ|リンク)?\\s*を\\s*(?:クリック|押)`,
);
const BROWSER_EN_CLICK_SELECTOR_RE = new RegExp(
  `\\bclick(?:s|ed|ing)?\\s+(?:on\\s+)?(?:the\\s+)?(${BROWSER_SELECTOR_CLASS_ID})\\b`,
  'i',
);

/** Resolve the CSS selector for a detected browser-pane intent, or undefined
 *  when nothing confidently selector-shaped was said (slot-fill asks then). */
function extractBrowserSelector(text: string, kind: 'extractText' | 'click'): string | undefined {
  if (kind === 'click') {
    const quotedJp = text.match(BROWSER_QUOTED_SELECTOR_JP_RE);
    if (quotedJp) return quotedJp[1].trim();
    const quotedEn = text.match(BROWSER_QUOTED_SELECTOR_EN_CLICK_RE);
    if (quotedEn) return quotedEn[1].trim();
    const jp = text.match(BROWSER_JP_CLICK_SELECTOR_RE);
    if (jp) return jp[1];
    const en = text.match(BROWSER_EN_CLICK_SELECTOR_RE);
    if (en) return en[1];
    return undefined;
  }
  const quotedJp = text.match(BROWSER_QUOTED_SELECTOR_JP_RE);
  if (quotedJp) return quotedJp[1].trim();
  const quotedEn = text.match(BROWSER_QUOTED_SELECTOR_EN_EXTRACT_RE);
  if (quotedEn) return (quotedEn[1] ?? quotedEn[2]).trim();
  const jp = text.match(BROWSER_JP_SELECTOR_BEFORE_TARGET_RE);
  if (jp) return jp[1];
  const en = text.match(BROWSER_EN_SELECTOR_AFTER_TARGET_RE);
  if (en) return en[1];
  // Read-only convenience defaults, checked LAST so an explicit selector
  // always wins: "(ページの)タイトル" / "the page title" → <title>,
  // "見出し" / "heading" → h1.
  if (/タイトル/.test(text) || /\btitle\b/i.test(text)) return 'title';
  if (/見出し/.test(text) || /\bheading\b/i.test(text)) return 'h1';
  return undefined;
}

/**
 * Detect a browser-pane page-operation request. Returns null unless the text
 * carries BOTH (a) an extract-text or click verb and (b) a browser context
 * cue (URL / bound bare domain / ブラウザ・browser / ページ・サイト mention).
 * When both verbs somehow appear, extract-text (read-only, the safer kind)
 * wins. Exported for tests and for lib/agent-draft-patch.ts's reuse of
 * detectAction (which calls this first).
 */
export function detectBrowserPaneIntent(text: string): BrowserPaneIntentDetection | null {
  const hasExtract = BROWSER_EXTRACT_VERB_JP_RE.test(text) || BROWSER_EXTRACT_VERB_EN_RE.test(text);
  const hasClick = BROWSER_CLICK_VERB_RE.test(text);
  if (!hasExtract && !hasClick) return null;
  const url = extractBrowserTargetUrl(text) ?? undefined;
  if (!url && !BROWSER_CONTEXT_WORD_RE.test(text) && !BROWSER_PAGE_WORD_RE.test(text)) {
    return null;
  }
  const kind: 'extractText' | 'click' = hasExtract ? 'extractText' : 'click';
  return { kind, url, selector: extractBrowserSelector(text, kind) };
}

/** Slice `text` down to the clause that actually names the delivery action —
 *  the part after the LAST "たら" marker when a conditional ("Xたら、Y") is
 *  present, else the whole text. Shared by detectAction's own keyword scans
 *  and by detectActionCaveat() below, so every action-phrase detector agrees
 *  on what counts as "the action" vs. "the condition". See the comment on
 *  detectAction's たら handling for the full rationale / known limitation. */
function actionDetectionScope(text: string): string {
  const talaIndex = text.lastIndexOf('たら');
  return talaIndex >= 0 ? text.slice(talaIndex + 2) : text;
}

// X-posting phrasing ("Xに投稿して" / "post to X" / "tweet this"). X posting is
// API-only now (social-post via a registered connector, see
// SOCIAL_PLATFORM_ALIASES's `x` entry below) — the old app.act UI-automation
// fallback this regex used to feed has been removed entirely. detectSocialPost's
// platform-alias matching already catches the overwhelming majority of this
// phrasing and resolves it to social-post (or a "register a connector first"
// draft+caveat with no connector); this regex now only backstops
// detectActionCaveat() for the narrow phrasings detectSocialPost's generic verb
// list doesn't cover (e.g. "Xに上げて"), so those still surface an explanatory
// caveat instead of silently becoming a plain, unexplained draft. Kept as its
// own named const (not inlined) since it's still reused verbatim by the tests.
const X_POST_RE = /Xに(?:自動)?投稿|Xに上げて|Xでポスト|Xにポスト|post(?:ing)?\s+to\s+x\b|tweet\s+this|\bxポスト/i;

// LINE-posting phrasing ("LINEに投稿して" / "send this to LINE"). LINE has no
// dispatch mechanism at all, so this falls through to `draft` with a caveat.
// Deliberately narrow (a literal 投稿/送信 verb, or "send ... to line") so it
// never collides with
// "LINEで知らせて/LINEで教えて", which already resolves to a real `notify`
// action via the notify-keyword branch in detectAction below.
const LINE_POST_RE = /LINEに(?:自動)?投稿|LINEに(?:メッセージを)?送(?:って|信)|send\s+(?:this|a\s+message)?\s*to\s+line\b|post(?:ing)?\s+to\s+line\b/i;

// "Articles" (X's long-form-post feature) mentioned near a posting verb
// ("Articles用の…投稿して") — not yet wired to any real dispatch (only plain
// /2/tweets posts exist, see lib/agent-executor.ts's dispatch_social_post
// `x)` case). Distinct word ("Articles", capitalized English) is low-
// collision enough to check for PRESENCE anywhere in the scope rather than
// requiring LINE_POST_RE's tight adjacency — found 2026-08-02 via an actual
// user utterance ("…Articles用の長文見解を投稿して下さい") that silently
// became a plain draft with zero caveat because it never named a platform.
const ARTICLES_POST_MENTION_RE = /\barticles?\b/i;
// Japanese uses the bare noun "記事" in many unrelated writing requests, so
// only the explicit Articles-style compounds are treated as a posting signal.
const ARTICLES_POST_MENTION_JP_RE = /記事として|記事用に|長文記事/;

function hasArticlesPostMention(text: string): boolean {
  return ARTICLES_POST_MENTION_RE.test(text) || ARTICLES_POST_MENTION_JP_RE.test(text);
}

/** Detect a delivery request for a not-yet-supported action (LINE-posting,
 *  X Articles, or an X-posting phrasing detectSocialPost's generic verb list
 *  didn't catch — see the *_RE consts above). Returns a user-facing warning
 *  string, or undefined when none applies. Callers should only surface this
 *  when `detectAction()` actually fell back to `draft` for the same text
 *  (see parseAgentNL). */
function detectActionCaveat(text: string): string | undefined {
  const actionScope = actionDetectionScope(text);
  if (LINE_POST_RE.test(actionScope)) {
    return 'LINEへの投稿にはまだ対応していないため、下書き（ファイル保存）として登録します';
  }
  if (hasArticlesPostMention(actionScope) && GENERIC_SOCIAL_POST_VERB_RE.test(actionScope)) {
    return 'X Articles（長文記事）への自動投稿にはまだ対応していないため、下書き（ファイル保存）として登録します';
  }
  if (X_POST_RE.test(actionScope)) {
    return SOCIAL_POST_NO_CONNECTOR_CAVEAT;
  }
  return undefined;
}

// ── social-post detection (2026-07-22 — see AgentSocialPostConfig/
// SocialConnectorMeta in store/types.ts) ──────────────────────────────────
//
// The 7 supported platforms, matched by their common EN name plus a JP/katakana
// transliteration. Deliberately name-based (not connector-label-based) so a
// platform mention resolves even before any connector has ever been registered
// — that's exactly the "no connectors yet" guidance case below.
const SOCIAL_PLATFORM_ALIASES: Record<SocialPlatform, string[]> = {
  discord: ['discord', 'ディスコード'],
  slack: ['slack', 'スラック'],
  telegram: ['telegram', 'テレグラム'],
  mastodon: ['mastodon', 'マストドン'],
  misskey: ['misskey', 'ミスキー'],
  wordpress: ['wordpress', 'ワードプレス'],
  bluesky: ['bluesky', 'ブルースカイ'],
  // x: real aliases (2026-08-01 — project-owner-approved API-only decision).
  // X posting is API-only: with a registered connector (lib/social-connectors.ts),
  // detectSocialPost resolves this directly to `social-post`. With NO connector
  // registered, detectSocialPost's needsSetup branch forces `draft` + a
  // "register a connector first" caveat — fail loud rather than silently
  // dropping the request.
  x: ['x', 'twitter', 'エックス', 'ツイッター'],
};
const SOCIAL_PLATFORMS = Object.keys(SOCIAL_PLATFORM_ALIASES) as SocialPlatform[];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Shared posting-verb vocabulary (JP + EN), mirroring the "投稿する/post/tweet/
// 呟く/シェアする" set called out in the spec. Used both bound to a platform name
// (SOCIAL_PLATFORM_RE, below — precise, mirrors X_POST_RE/LINE_POST_RE's
// "Xに投稿" shape) and bare (GENERIC_SOCIAL_POST_VERB_RE — looser, only used
// together with a matched connector LABEL, which is already a strong signal).
const SOCIAL_POST_VERB_JP = '(?:自動)?(?:投稿|ポスト|シェア|アップ|共有)|つぶや(?:く|いて)|呟(?:く|いて)';
const SOCIAL_POST_VERB_EN = 'post(?:ing)?|share|tweet';

/** "<platform>に/で(自動)?投稿/ポスト/シェア/…" or "post/share/tweet (this/it)?
 *  to/on <platform>" — same precise, verb-bound shape as X_POST_RE/LINE_POST_RE
 *  above, just parameterized per platform's alias list. An EMPTY aliases list
 *  (a platform intentionally not yet name-detectable — see x's comment below)
 *  must produce a regex that matches NOTHING: `(?:${''})` is an empty
 *  alternation, which matches the empty string, which would make the whole
 *  "<platform>に投稿" clause match on ANY text containing a bare "に投稿"/
 *  "で投稿" — i.e. every social-post utterance for every OTHER platform too.
 *  /(?!)/ is the standard "never matches" regex (a negative lookahead on
 *  nothing always fails).
 *
 *  A single-CHARACTER alias (x's 'x' — added 2026-08-01) is wrapped in `\b`
 *  word boundaries; unguarded it would match the bare letter "x" inside ANY
 *  word ("boxに投稿して" contains the substring "xに投稿"), the exact
 *  collision risk multiPostAliasSource's own `\bx\b` handling already avoids
 *  for the multi-target detector. Multi-character aliases (every other
 *  platform, plus 'twitter'/'エックス'/'ツイッター') have never needed this —
 *  left unguarded, matching detectMultiPostTargets' existing convention. */
function buildSocialPlatformRe(aliases: string[]): RegExp {
  if (aliases.length === 0) return /(?!)/;
  const alt = aliases
    .map((a) => (a.length === 1 ? `\\b${escapeRegExp(a)}\\b` : escapeRegExp(a)))
    .join('|');
  return new RegExp(
    `(?:${alt})(?:に|で)(?:${SOCIAL_POST_VERB_JP})` +
      `|(?:${SOCIAL_POST_VERB_EN})\\s+(?:this|it)?\\s*(?:to|on)\\s+(?:${alt})`,
    'i',
  );
}

const SOCIAL_PLATFORM_RE: Record<SocialPlatform, RegExp> = SOCIAL_PLATFORMS.reduce(
  (acc, platform) => {
    acc[platform] = buildSocialPlatformRe(SOCIAL_PLATFORM_ALIASES[platform]);
    return acc;
  },
  {} as Record<SocialPlatform, RegExp>,
);

// Bare posting verb (no platform bound) — only trusted when paired with an
// actual connector LABEL match (see detectSocialPost), so a stray "シェアして"
// alone never fires this.
const GENERIC_SOCIAL_POST_VERB_RE = new RegExp(
  `${SOCIAL_POST_VERB_JP}|\\b(?:${SOCIAL_POST_VERB_EN})\\b`,
  'i',
);

export interface SocialPostDetection {
  /** Best-guess platform, when exactly one alias-matched platform (or a
   *  single label-matched connector) was found. Undefined when multiple
   *  distinct platforms were named (rare; candidates/needsSetup still apply). */
  platform?: SocialPlatform;
  /** Set only when EXACTLY ONE registered connector matched — safe to
   *  auto-resolve into a real `social-post` action with no further question. */
  connectorId?: string;
  /** 2+ registered connectors matched (same platform, or platform+label) —
   *  genuinely ambiguous, must ask (see ParsedAgentDraft.socialPostCandidates). */
  candidates?: SocialConnectorMeta[];
  /** A social-post request was detected but there is no usable connector to
   *  target — either none are registered at all, or none match the platform/
   *  label that was named. The caller must NOT register a social-post action
   *  in this case (there is nothing to dispatch to); fall back to draft with
   *  user-facing guidance instead of silently pretending it worked. */
  needsSetup?: boolean;
  /** This request targets X Articles rather than a plain social post. */
  isArticle?: boolean;
}

function detectArticlePost(text: string, connectors: SocialConnectorMeta[]): SocialPostDetection | null {
  const scope = actionDetectionScope(text);
  if (!hasArticlesPostMention(scope) || !GENERIC_SOCIAL_POST_VERB_RE.test(scope)) return null;

  const candidates = connectors.filter((connector) => connector.platform === 'x');
  if (candidates.length === 1) {
    return { platform: 'x', connectorId: candidates[0].id, isArticle: true };
  }
  if (candidates.length >= 2) return { platform: 'x', candidates, isArticle: true };
  return { platform: 'x', needsSetup: true, isArticle: true };
}

/**
 * Detect a "post this to <platform>" (or "post this to <my connector's own
 * label>") request and resolve it against the caller-supplied list of
 * registered connectors (lib/agent-slot-fill.ts's SlotFillContext pattern —
 * this parser stays pure/offline; the caller reads useSettingsStore's
 * `socialConnectors` and passes them in, see parseAgentNL's `connectors` arg).
 * Returns null when no social-post intent is present in the text at all.
 */
function detectSocialPost(text: string, connectors: SocialConnectorMeta[]): SocialPostDetection | null {
  const scope = actionDetectionScope(text);
  const platforms = SOCIAL_PLATFORMS.filter((p) => SOCIAL_PLATFORM_RE[p].test(scope));

  // Ambiguity resolution also tries matching a registered connector's own
  // LABEL against the text (e.g. "会社Botに投稿して" naming the connector
  // directly rather than its platform) — only trusted alongside a generic
  // posting verb, since a bare label match with no verb at all is too weak a
  // signal (a label could coincidentally be an ordinary word).
  const lowerScope = scope.toLowerCase();
  const hasGenericVerb = GENERIC_SOCIAL_POST_VERB_RE.test(scope);
  const labelMatches = hasGenericVerb
    ? connectors.filter((c) => c.label.trim().length > 0 && lowerScope.includes(c.label.trim().toLowerCase()))
    : [];

  if (platforms.length === 0 && labelMatches.length === 0) return null;

  let candidates: SocialConnectorMeta[];
  if (platforms.length > 0) {
    candidates = connectors.filter((c) => platforms.includes(c.platform));
    for (const lm of labelMatches) {
      if (!candidates.some((c) => c.id === lm.id)) candidates.push(lm);
    }
  } else {
    candidates = labelMatches;
  }

  if (candidates.length === 0) {
    return { platform: platforms[0], needsSetup: true };
  }
  if (candidates.length === 1) {
    return { platform: candidates[0].platform, connectorId: candidates[0].id };
  }
  return { platform: platforms.length === 1 ? platforms[0] : undefined, candidates };
}

// Same "no i18n in this pure parser" convention LINE_POST_RE's caveat above
// already follows (detectActionCaveat's string is a fixed JP literal too) —
// this is a caveat surfaced verbatim in the chat/card, not a static UI label.
const SOCIAL_POST_NO_CONNECTOR_CAVEAT =
  'SNS投稿には登録済みのコネクタが必要です。まず Settings → Social Connectors でコネクタを登録してください。今回は下書き（ファイル保存）として登録します。';
const PRESET_DRAFT_ONLY_CAVEAT = '記事パイプラインは投稿しません。下書き（ファイル保存）として登録します。公開は手動です。';

// ── Multi-platform social-post detection (2026-07-28 — DEFERRED.md's "エージェ
// ント1件から複数プラットフォームへ同時配信できない" entry, authoring-side
// follow-up to backend commit e2b65e16a which added Agent.actions?: AgentAction[]
// but left NL detection untouched) ────────────────────────────────────────────
//
// detectSocialPost() above only ever binds ONE platform name directly to the
// posting verb ("<platform>に投稿"), so a LIST of platforms sharing a single
// verb ("ブルースカイとXに投稿して" / "post this to bluesky and x") only ever
// matched whichever platform happened to sit immediately before に/で — every
// other named platform in the list was silently dropped. This section adds a
// narrow, deliberately separate detector for exactly that list shape (2+
// platform names joined by と/、/,/・/&/"and" leading into ONE shared verb) and
// resolves it into a real `AgentAction[]` — one entry per platform — instead of
// forcing the whole request through the single-target path above.
//
// Deliberately scoped to the SAME word-list shape parseSchedule's own weekday
// "runs" regex already uses (see the `runs` match a few hundred lines up) —
// keep it simple, no general multi-clause NLU. X-posting is included as a
// target (it's the driving example in DEFERRED.md — "ブルースカイとXに同時投
// 稿") like every other platform — see MultiPostTarget's own doc comment.

/** A single entry in a detected multi-target post list. 'x' is a real
 *  SocialPlatform member (2026-08-01, the OAuth API connector), so this type
 *  alias is just SocialPlatform — kept as its own name because the doc
 *  comments throughout this section predate that. X-posting through THIS
 *  multi-target detector requires exactly ONE registered X connector to
 *  resolve, same as every other platform (see detectMultiSocialActions) —
 *  a named platform with zero or 2+ matching connectors abandons the whole
 *  multi-target list rather than silently registering a partial one. */
type MultiPostTarget = SocialPlatform;

// MUST be SOCIAL_PLATFORMS itself, not [...SOCIAL_PLATFORMS, 'x'] — 'x' is
// already a member of SOCIAL_PLATFORMS (SocialPlatform includes it), so the
// old spread-plus-literal form (written before 'x' was a real SocialPlatform)
// would double-count it: extractMultiPostTargets iterates this array and
// tests multiPostAliasSource('x') twice, matching the same run text twice
// and producing two 'social-post' actions for one "…とXに投稿して" mention.
const MULTI_POST_TARGETS: MultiPostTarget[] = SOCIAL_PLATFORMS;

/** Regex alternation source (no anchors/flags) for one target's aliases.
 *  Uses the SAME SOCIAL_PLATFORM_ALIASES table every other platform (and the
 *  single-target detectSocialPost path) already uses — until 2026-08-03 this
 *  hardcoded a bare "x" boundary for X instead, so "…とツイッターに投稿して"/
 *  "…and Twitter" never matched here even though the single-target path has
 *  recognized those same aliases since 2026-08-01. Wraps any single-character
 *  alias (i.e. the bare "x" alias itself) in \b...\b, mirroring
 *  buildSocialPlatformRe's own per-alias logic above — without it, the raw
 *  1-char "x" would false-positive match inside ordinary words/URLs
 *  ("example.com", "Excel", …) once folded into MULTI_POST_ALT's alternation. */
function multiPostAliasSource(target: MultiPostTarget): string {
  return SOCIAL_PLATFORM_ALIASES[target]
    .map((a) => (a.length === 1 ? `\\b${escapeRegExp(a)}\\b` : escapeRegExp(a)))
    .join('|');
}

const MULTI_POST_ALT = MULTI_POST_TARGETS.map((t) => `(?:${multiPostAliasSource(t)})`).join('|');

// JP: a run of 2+ target names joined by と/、/,/，/・/＆/& (mirrors
// parseSchedule's weekday `runs` regex), admitted ONLY when it leads DIRECTLY
// into (に|で) + a posting verb — the same "adjacency proves this is a real
// schedule/action, not an unrelated list" contract that regex already relies
// on. Captured via lookahead (not consumed) so the match is just the target
// list itself, same convention as the weekday `runs` regex.
const MULTI_POST_JP_RUN_RE = new RegExp(
  `(?:${MULTI_POST_ALT})(?:\\s*(?:と|、|,|，|・|＆|&)\\s*(?:${MULTI_POST_ALT}))+` +
    `(?=\\s*(?:に|で)\\s*(?:${SOCIAL_POST_VERB_JP}))`,
  'i',
);

// EN: "post/share/tweet (this/it)? to/on <target>(, <target>)*(,? and <target>)?"
const MULTI_POST_EN_RUN_RE = new RegExp(
  `(?:${SOCIAL_POST_VERB_EN})\\s+(?:this|it)?\\s*(?:to|on)\\s+` +
    `((?:${MULTI_POST_ALT})(?:\\s*(?:,|and|&)\\s*(?:${MULTI_POST_ALT}))+)`,
  'i',
);

/** Which MultiPostTarget(s) appear inside an already-matched list-run
 *  substring — mirrors the weekday-run extraction a few hundred lines up
 *  (test each candidate's own alias pattern against the run text, in a fixed
 *  canonical order so output is deterministic regardless of mention order). */
function extractMultiPostTargets(runText: string): MultiPostTarget[] {
  const found: MultiPostTarget[] = [];
  for (const target of MULTI_POST_TARGETS) {
    const re = new RegExp(multiPostAliasSource(target), 'i');
    if (re.test(runText)) found.push(target);
  }
  return found;
}

/** Detect a "post to A and B (and C…)" list naming 2+ distinct targets
 *  sharing one posting verb. Returns [] when fewer than 2 distinct targets
 *  are found (including the ordinary single-platform case, which stays on
 *  detectSocialPost's existing path unchanged). */
function detectMultiPostTargets(text: string): MultiPostTarget[] {
  const scope = actionDetectionScope(text);
  const jpMatch = scope.match(MULTI_POST_JP_RUN_RE);
  if (jpMatch) {
    const targets = extractMultiPostTargets(jpMatch[0]);
    if (targets.length >= 2) return targets;
  }
  const enMatch = scope.match(MULTI_POST_EN_RUN_RE);
  if (enMatch && enMatch[1]) {
    const targets = extractMultiPostTargets(enMatch[1]);
    if (targets.length >= 2) return targets;
  }
  return [];
}

/**
 * Resolve a detected multi-target post list into a real `AgentAction[]` — one
 * entry per target, each independently gated exactly like a single-target
 * `social-post` action already is (see store/types.ts's Agent.actions doc
 * comment — this is purely an authoring-side fan-out, no new dispatch/approval
 * logic). Every target (X included) requires exactly ONE registered connector
 * for that platform to auto-resolve — if ANY named platform has zero or 2+
 * matching connectors, the whole multi-target read is abandoned (returns
 * null) rather than silently registering a PARTIAL list the user didn't ask
 * for; the caller then falls back to the existing single-target
 * detectSocialPost() path unchanged (which itself may resolve, ask, or fall
 * back to draft+caveat for whatever single platform it can find — deliberately
 * NOT extended here to keep this addition narrowly scoped).
 */
function detectMultiSocialActions(text: string, connectors: SocialConnectorMeta[]): AgentAction[] | null {
  const targets = detectMultiPostTargets(text);
  if (targets.length < 2) return null;

  const actions: AgentAction[] = [];
  for (const target of targets) {
    const matches = connectors.filter((c) => c.platform === target);
    if (matches.length !== 1) return null;
    actions.push({
      type: 'social-post',
      socialPost: { platform: target, connectorId: matches[0].id, text: '{{result}}' },
    });
  }
  return actions.length >= 2 ? actions : null;
}

/**
 * The non-X platforms of a detected multi-target post list that could NOT be
 * resolved to exactly one registered connector (zero or 2+ matches). Empty
 * when the utterance is not a multi-target list at all. Companion to
 * detectMultiSocialActions: when that returns null because of one of these,
 * the caller can surface a caveat instead of letting the platform vanish
 * silently (2026-07-28 on-device finding: "毎朝8時にブルースカイとXに投稿して"
 * with no Bluesky connector registered produced an X-only registration with
 * ZERO visible trace of Bluesky being dropped — the single-target path
 * already refuses to drop silently via SOCIAL_POST_NO_CONNECTOR_CAVEAT, so
 * this closes the same gap for the multi-target path WITHOUT touching the
 * safe "exactly one connector or abandon" resolution rule itself).
 */
function detectUnresolvedMultiPostPlatforms(text: string, connectors: SocialConnectorMeta[]): SocialPlatform[] {
  const targets = detectMultiPostTargets(text);
  if (targets.length < 2) return [];
  return targets.filter(
    (target): target is SocialPlatform => target !== 'x' && connectors.filter((c) => c.platform === target).length !== 1,
  );
}

function multiSocialUnresolvedCaveat(platforms: SocialPlatform[]): string {
  return (
    `複数プラットフォーム投稿のうち ${platforms.join(' / ')} はコネクタが未登録` +
    '（または複数件登録されていて特定不可）のため、今回の登録では対象外です。' +
    'Settings → Social Connectors で該当プラットフォームのコネクタを1件だけ登録すると同時投稿できます。'
  );
}

/** Detect the delivery action. Default = draft. Never returns 'publish'.
 *  Exported (Phase C, 2026-07-22) so lib/agent-draft-patch.ts can apply the
 *  SAME action-type detector to a follow-up patch utterance during
 *  await-confirm — see that module's tryPatchAction for the "was this an
 *  explicit signal, not just the silent draft default" gating it layers on
 *  top of this function's own default-to-draft fallback. */
// ── ClosePaw hand-off (Phase 1, 2026-10-13) ─────────────────────────────
// Only an EXPLICIT mention of ClosePaw by name ever produces this action (a
// privilege-escalation guard in the same spirit as the cli branch below: a
// phone-operating agent is never inferred from generic task text). The
// result is still an ordinary intent action, so it goes through the confirm
// step at registration and the per-run human Review (never auto-accepted)
// before anything is fired.
const CLOSEPAW_NAME_RE = /close\s?paw|クローズポー/i;
const CLOSEPAW_EN_GOAL_RES: RegExp[] = [
  /\bhand(?:\s|-)?(?:it\s+)?off\s+to\s+close\s?paw\b\s*(?:[:：,]\s*)?(?:to\s+)?(.*)$/i,
  /\b(?:have|ask|let|tell|get|use)\s+close\s?paw\b\s*(?:to\s+)?(.*)$/i,
  /\bclose\s?paw\s*[:：]\s*(.*)$/i,
];
const CLOSEPAW_JA_GOAL_RE = /(?:close\s?paw|クローズポー)\s*(?:に頼んで|に依頼して|を使って|に任せて|で|に|へ)\s*[、,]?\s*(.*)$/i;

function trimClosePawGoal(raw: string): string {
  return raw
    .replace(/^[\s、,:：]+/, '')
    .replace(/[\s。．.!！]+$/, '')
    .trim();
}

/** Returns the ClosePaw goal when the utterance explicitly asks ClosePaw to
 *  do something, '' when ClosePaw is named without a usable goal, or null
 *  when ClosePaw is not mentioned at all. */
export function detectClosePawGoal(text: string): string | null {
  if (!CLOSEPAW_NAME_RE.test(text)) return null;
  for (const re of CLOSEPAW_EN_GOAL_RES) {
    const m = text.match(re);
    if (m) return trimClosePawGoal(m[1] ?? '');
  }
  const ja = text.match(CLOSEPAW_JA_GOAL_RE);
  if (ja) return trimClosePawGoal(ja[1] ?? '');
  return '';
}

/** The intent action for an explicit ClosePaw hand-off, or null. When the
 *  utterance names ClosePaw but no goal could be split off, the run result
 *  ({{result}}) becomes the goal — still shown verbatim at Review time. */
export function detectClosePawAction(text: string): AgentAction | null {
  const goal = detectClosePawGoal(text);
  if (goal === null) return null;
  return { type: 'intent', intentMode: 'closepaw', intentShareText: goal || '{{result}}' };
}

export function detectAction(text: string): AgentAction {
  const closePaw = detectClosePawAction(text);
  if (closePaw) return closePaw;

  // browser-pane (2026-08-05) — checked BEFORE the webhook branch on purpose:
  // an utterance like "https://example.com を開いてh1のテキストを取得して"
  // carries a URL (webhook's own strongest signal) but the page-operation
  // verb + browser cue detectBrowserPaneIntent requires make the intent
  // unambiguous. Utterances with a URL and NO extract/click verb ("…に
  // POSTして") never reach this branch and stay webhook, byte-identical.
  // A partially-resolved intent (missing URL or selector) is still authored
  // as a browser-pane action here — with an EMPTY allowlist/selector that
  // lib/agent-slot-fill.ts's browserUrl/browserSelector questions must fill
  // before the confirm step, and that lib/browser-pane-automation.ts /
  // lib/agent-browser-pane-review.ts refuse fail-closed at runtime if a
  // half-filled draft somehow slipped through anyway.
  const browserPane = detectBrowserPaneIntent(text);
  if (browserPane) {
    return {
      type: 'browser-pane',
      browserPaneAction:
        browserPane.kind === 'click'
          ? { kind: 'click', selector: browserPane.selector ?? '' }
          : { kind: 'extractText', selector: browserPane.selector ?? '' },
      browserPaneUrlAllowlist: browserPane.url ? [browserPane.url] : [],
    };
  }

  // webhook — an explicit URL is the strongest signal.
  const url = text.match(URL_RE);
  if (url || /webhook|フック/i.test(text)) {
    return { type: 'webhook', webhookUrl: url ? url[0] : undefined };
  }

  // cli — only on an explicit "run a command" intent (privilege escalation guard:
  // do NOT infer cli from generic task text). Command template is left for the
  // user to fill in the card; cli is never one-tap (§2.6).
  // 「シェルコマンド(を|で)」 added 2026-07-28 (bug #162 sixth-shape follow-up):
  // the on-device repro utterance 「シェルコマンドで/sdcard/…に書き込んで実行して」
  // matched NONE of the previous alternatives (「コマンド」 and 「実行」 are
  // separated by the object clause, and 「シェルで実行」 requires the literal
  // contiguous phrase), so an explicitly shell-worded task silently fell to the
  // draft default — where the local model then fabricated an execution
  // transcript instead of running anything. Naming 「シェルコマンド」 as the
  // instrument/object of the task IS an explicit run-a-command intent, so the
  // privilege-escalation guard is preserved; a mere mention like
  // 「シェルコマンドの使い方を教えて」 (の-genitive, not を/で) still does not
  // match.
  if (/コマンド(を)?実行|シェルコマンド(を|で)|シェルで実行|run (the )?command|execute (the )?command|run a command|\bwith a shell command\b|\busing a shell command\b/i.test(text)) {
    return { type: 'cli' };
  }

  // A conditional utterance ("Xたら、Y") names its trigger CONDITION before the
  // "たら" marker and its delivery ACTION after it -- e.g. "通知が来たらドラフトを
  // 作成して" (条件=通知, 動作=ドラフト) vs "下書きができたら通知して" (条件=下書き,
  // 動作=通知). "通知" and "下書き/ドラフト" are each both a NOTIFY-001
  // trigger-condition word AND a delivery-action keyword in this project, so
  // scanning the WHOLE string for either would misread whichever one happens to
  // describe the condition as if it were the delivery type. Restrict both
  // keyword scans below to the clause after the LAST "たら" when one is present
  // -- that's the only part of the sentence that actually names the delivery.
  // No "たら" at all (e.g. "毎日20時30分に通知して") scans the whole text, same
  // as before this fix.
  //
  // Known residual limitation (low severity -- always human-gated via the
  // confirm card's editable action picker before registration): a compound
  // utterance with a SECOND, trailing "たら" clause after the real delivery
  // verb truncates that verb out of scope, e.g. "毎朝ニュースが届いたら通知
  // して、余裕があったら要約も作って" falls to the default draft instead of
  // notify, because slicing after the LAST "たら" drops "通知して". Rare in
  // practice (needs two chained conditionals in one utterance); not fixed
  // here, no known simple fix without deeper clause parsing.
  const actionScope = actionDetectionScope(text);

  if (/ドラフト|下書き|\bdraft\b/i.test(actionScope)) {
    return { type: 'draft' };
  }

  // notify — explicit delivery-by-notification verbs.
  if (/通知|知らせ|教えて|リマインド|アラート|notify|alert|\bremind\b|tell me|push notification/i.test(actionScope.toLowerCase())) {
    return { type: 'notify' };
  }

  // default — draft (write the result to a file).
  return { type: 'draft' };
}

// Memory-write markers (JP/EN). Presence flips on memory.remember; the clause
// captured before the marker (JP) or after it (EN) becomes the remembered fact.
//
// Design 2-b ("keep an eye on X" commitment detection, 2026-08-28): 気にかけて
// (おいて) / 気にしておいて / 見ておいて and "keep an eye on" / "keep track of"
// were added to this SAME marker set on purpose — a prior design pass
// explicitly rejected free-form NL commitment detection (false-positive risk;
// see lib/agent-global-memory-intent.ts's module doc), so these are just a
// few more EXPLICIT phrases feeding the existing deterministic detector, not
// a new fuzzy path. They inherit every existing guard below unchanged
// (negation handling, looksLikeQuestion, the payload-quality bar in
// lib/agent-global-memory-intent.ts) — narrowness is not loosened.
const MEMORY_JP_RE = /(.+?)(?:を|って|と)?\s*(?:覚えておいて|覚えてて|覚えといて|記憶しておいて|メモしておいて|メモして|忘れないで|気にかけておいて|気にかけて|気にしておいて|見ておいて)/;
const MEMORY_EN_RE = /\b(?:remember|note|keep in mind|don'?t forget|keep (?:an eye on|track of))\b(?:\s+(?:that|to|this)?)?\s*[:：]?\s*(.+)/i;

// A NEGATED "remember" is a statement about NOT recalling ("I don't remember the
// password") — not a request to store. It must never write a memory note. Note
// "don't forget" is the opposite (an affirmative keep-this) and is handled apart.
const EN_NEGATED_REMEMBER = /\b(?:do(?:n'?t| not)|can'?t|cannot|could ?n'?t|wo ?n'?t|will not|never|did ?n'?t)\s+remember\b/i;
const JP_NEGATED_MEMORY = /覚えて(?:い)?ない|覚えてません|思い出せない|記憶にない/;

/**
 * Detect a "remember that …" request and extract the fact. Returns undefined
 * when absent.
 *
 * Exported (2026-07-29) so lib/agent-global-memory-intent.ts can reuse the
 * EXACT same memory-marker semantics — including the negated-"remember"
 * exclusions — for the user-scope (`_global`) write path. Reusing the function
 * rather than re-implementing the regexes is deliberate: a drift between the
 * per-agent and the global detector would mean a phrase that writes one scope
 * but not the other, which is precisely the class of surprise a global write
 * (visible to EVERY agent) must not have.
 */
export function detectMemory(text: string): AgentMemoryConfig | undefined {
  // JP imperative keep-this markers, excluding negated "don't remember" forms.
  const hasJp = !JP_NEGATED_MEMORY.test(text) &&
    /(?:覚えておいて|覚えてて|覚えといて|記憶して|メモして|忘れないで|気にかけておいて|気にかけて|気にしておいて|見ておいて)/.test(text);
  // EN: "keep in mind" / "don't forget" / "note that" / "keep an eye on" /
  // "keep track of" are always affirmative; bare "remember" counts only when
  // it is NOT negated.
  const hasEnAlways = /\b(?:keep in mind|don'?t forget|note that|keep (?:an eye on|track of))\b/i.test(text);
  const hasEnRemember = !EN_NEGATED_REMEMBER.test(text) && /\bremember\b/i.test(text);
  const hasEn = hasEnAlways || hasEnRemember;
  if (!hasJp && !hasEn) return undefined;

  let fact: string | undefined;
  if (hasJp) {
    const m = text.match(MEMORY_JP_RE);
    if (m && m[1]) fact = m[1].trim().replace(/^[「『]|[」』]$/g, '').trim();
  }
  if (!fact && hasEn) {
    const m = text.match(MEMORY_EN_RE);
    if (m && m[1]) fact = m[1].trim().replace(/^["']|["']$/g, '').trim();
  }
  return { remember: true, rememberFact: fact && fact.length > 0 ? fact : undefined };
}

// Tokens stripped when deriving a short display name.
const NAME_STRIP_RE = new RegExp(
  [
    '毎日', '毎朝', '毎晩', '毎夕', '毎週', '每週', '日次',
    '午前', '午後', '朝', '夜', '夕方', '晩', '深夜', '昼',
    '\\d+\\s*時(?:\\s*半|\\s*\\d+\\s*分)?', '\\d+\\s*分\\s*(?:ごと|おき|毎|間隔)?',
    // Weekday tokens (月曜日 / 月曜) — require 曜 so a bare 日月火水木金土 is NOT
    // stripped. Without it, '今日'→'今', '日本'→'本', '金融'→'融' all lost a char.
    '[日月火水木金土]曜日?',
    // Start-date-anchor phrases (see parseStartNotBefore) — same set matched
    // there, so "来週あたりから毎朝ニュースをチェックして" doesn't leak
    // "来週あたりから" into the derived name (2026-07-24 on-device finding).
    '来週(?:あたり|くらい)?から', '来月(?:あたり|くらい)?から', '明日から', '\\d{1,2}\\s*日から',
    '\\b(?:starting|from)\\s+next\\s+week\\b', '\\b(?:starting|from)\\s+next\\s+month\\b',
    '\\b(?:starting|from)\\s+tomorrow\\b',
    // Leading "run right now" clause (see parseSchedule's branch 0b) — same
    // 2026-07-24 on-device finding: "今すぐ" leaking into the derived name.
    '今すぐ', 'すぐに', 'すぐ', '直ちに', '即時', '即座に',
    '\\bright\\s+now\\b', '\\bright\\s+away\\b', '\\basap\\b',
    'を?(作って|作成して?|書いて|まとめて|要約して|送って|通知して|教えて|して)',
    // Memory markers (G2): "…と覚えておいて" etc. are the remember-fact trigger,
    // not the topic — they leaked into the derived display name.
    '覚えて(?:おいて|て|といて)', '記憶して', 'メモして', '忘れないで',
    '\\bremember(?:\\s+(?:that|to))?\\b', "\\bdon'?t\\s+forget(?:\\s+(?:that|to))?\\b",
    '\\bkeep\\s+in\\s+mind(?:\\s+that)?\\b', '\\bnote\\s+that\\b',
    'every\\s*day', 'everyday', 'daily', 'each\\s+day',
    'every\\s+\\d+\\s*(?:min|mins|minute|minutes|hours?)',
    '\\bat\\s+\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?',
    '\\b\\d{1,2}:\\d{2}\\s*(?:am|pm)?', '\\b\\d{1,2}\\s*(?:am|pm)\\b',
    'every\\s+(?:mon|tue|wed|thu|fri|sat|sun)\\w*',
    URL_RE.source,
  ].join('|'),
  'gi',
);

// Hard safety ceiling for the derived name — NOT a display-truncation device.
// 2026-08-13 on-device QA finding: this used to be 28 (with a trailing "…"
// appended below), and that 28-char cut was applied to the PERSISTED
// agent.name itself — the identity `@agent run <name>` / `stop` / `delete` /
// `history` / `edit` match against (store/agent-store.ts's getAgentByName,
// and now lib/agent-manager.ts's resolveAgentByNameLoose) — not merely to
// how the name is later shown. A long utterance ("when I get a notification
// from Gmail, notify me with a summary") therefore saved as "when I get a
// notification fr…", and the Sidebar row ALSO applies its own independent
// `numberOfLines={1}` ellipsis on top of that already-truncated stored
// string, so what the user could read/copy off-screen never reliably lined
// up with the true persisted name either — two independent, unaligned
// truncation points. Fix: separate identity from display. The stored name
// is no longer cut here for cosmetic reasons; Sidebar's existing
// `numberOfLines`/`ellipsizeMode` already does that job non-destructively at
// render time (components/layout/Sidebar.tsx). This constant only guards
// against a truly degenerate input (e.g. a multi-KB pasted block with no
// NAME_STRIP_RE-stoppable tokens) from flowing whole into chat bubbles,
// notification titles, and log lines — computeAgentSlug() (lib/agent-
// executor.ts) has its own independent 48-char cap for the on-disk filename,
// unaffected by this constant.
const DERIVED_NAME_SAFETY_CAP = 200;

/** Derive a human-friendly name (editable in the card). This is the value
 *  PERSISTED as Agent.name — the identity `@agent run/stop/delete/history/
 *  edit <name>` resolves against — so it must never be cosmetically
 *  shortened here; only the `DERIVED_NAME_SAFETY_CAP` safety ceiling applies
 *  (see that constant's doc comment for why). Any *display*-only truncation
 *  belongs in the UI layer (Sidebar row numberOfLines, etc.), not here. */
function deriveName(text: string): string {
  // 2026-07-27 on-device finding: an agent registered from "「API key:
  // sk-test-1234567890abcdef」という内容でメモを作成して" auto-named itself
  // literally to that quoted excerpt, so the raw secret ended up in
  // agent.name — the primary UI-facing surface (Sidebar rows, agent-detail
  // popups, confirm cards, run-log entries, completion-notification titles)
  // — AND, via computeAgentSlug() (lib/agent-executor.ts) slugifying that
  // name, in the saved-output .md FILENAME too. Redact secret-shaped
  // substrings from the raw utterance FIRST, before any stripping/capping
  // below, so a partial secret can't survive the safety-cap cut either.
  // Reuses lib/redact-secrets.ts's shared pattern list (same one
  // lib/debug-logger.ts and agent-executor.ts's generated-script
  // redact_secrets_text() already rely on) rather than a third divergent
  // regex set.
  const safeText = redactSecretsText(text);
  // 2026-07-24 on-device finding: "毎週月曜の朝にゴミ出しをリマインドして"
  // derived "の ゴミ出し リマインド" — の is a common connector left dangling
  // once NAME_STRIP_RE removes the weekday/time-of-day tokens straddling it
  // ("月曜の朝" → "の" once both neighbors are gone). Added to the same
  // particle-collapse class as に/を/は/が/で/へ/と — safe for a short
  // DISPLAY NAME the same way those already are (this never touches
  // derivePrompt's full-fidelity task text).
  let s = safeText.replace(NAME_STRIP_RE, ' ').replace(/[にをのはがでへと、。,.\s]+/g, ' ').trim();
  if (!s) s = safeText.trim();
  // Collapse whitespace only — see DERIVED_NAME_SAFETY_CAP's doc comment for
  // why this no longer cosmetically truncates with a trailing "…".
  s = s.replace(/\s+/g, ' ');
  if (s.length > DERIVED_NAME_SAFETY_CAP) s = s.slice(0, DERIVED_NAME_SAFETY_CAP).trim();
  return s || 'Agent';
}

/** Name from an explicit 「名前: X」 / 「X: …」 prefix — same secret redaction
 *  and safety cap as deriveName, but no particle stripping (it is the user's
 *  own label). */
function deriveNameFromLabel(label: string): string {
  const s = redactSecretsText(label).replace(/\s+/g, ' ').trim().slice(0, DERIVED_NAME_SAFETY_CAP).trim();
  return s || 'Agent';
}

/** Any hint at WHEN to run: time / frequency / weekday / interval / day word /
 *  time-of-day word. Deliberately broad — a false positive only means the
 *  schedule question is asked as before. */
const ANY_SCHEDULE_CUE_RE =
  /毎|ごと|おき|間隔|定期|日次|週次|月次|隔週|[日月火水木金土]曜|平日|週末|週\s*[0-9０-９一二三四五六七]|週に|月に|日に|[一二三四五六七八九十]+\s*時|[0-9０-９]+\s*(?:回|度)\s*(?:ずつ)?|\b(?:twice|thrice|once\s+(?:a|an|per|every)|\d+\s+times\s+(?:a|an|per)|times\s+a|per\s+(?:day|week|month|hour)|a\s+(?:day|week|month))\b|\d+\s*(?:時|分|秒)|[0-9０-９]{1,2}\s*[:：]\s*[0-9０-９]{2}|今日|明日|明後日|今夜|今晩|今週|来週|来月|今すぐ|すぐに|後で|あとで|朝|昼|夕方|夜|晩|深夜|午前|午後|\b(?:every|each|daily|weekly|monthly|hourly|nightly|weekdays?|weekends?|tomorrow|today|tonight|morning|evening|noon|midnight|now|asap|immediately|later|in\s+\d+|at\s+\d|\d+\s*(?:am|pm)|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?s?)\b/i;
const NOTIFICATION_TRIGGER_CUE_RE =
  /通知(?:が来たら|が届いたら|をトリガー|で起動)|(?:来たら|届いたら).*通知|when\s+i\s+(?:get|receive)\s+a\s+notification|notification\s+triggers?|triggered\s+by\s+a\s+notification/i;

/** true when the utterance says nothing at all about when to run. */
function isNoScheduleUtterance(text: string, sched: ScheduleResult): boolean {
  if (sched.confident || sched.schedule !== null) return false;
  if (sched.suggestedTime || sched.suggestedFrequency || sched.suggestedDowList) return false;
  // Review fix: checked on the FULL utterance — a lead-in like 「朝: …」「週末: …」
  // is a schedule cue, not something to strip first.
  return !ANY_SCHEDULE_CUE_RE.test(text) && !NOTIFICATION_TRIGGER_CUE_RE.test(text);
}

/** Build the prompt fed to the agent — the task minus the leading schedule phrase. */
function derivePrompt(text: string, schedule: ScheduleResult): string {
  // Keep it simple and faithful: strip a leading schedule clause when we recognised
  // one, otherwise pass the utterance through. Codex/LLM handles the rest.
  let s = text.trim();
  // One-shot timing ("In 5 minutes, …" / "…を5分後に" / "today at 14:55") was
  // located precisely by detectOneShotSchedule on this same trimmed text, so
  // remove exactly those spans (anywhere in the sentence) — a leading delay
  // clause would otherwise be read as a preamble and swallow step 1 of an
  // explicit "first … then … finally" chain.
  if (schedule.confident && schedule.oneShotStrip && schedule.oneShotStrip.length > 0) {
    const stripped = removeSpans(s, schedule.oneShotStrip);
    if (stripped) s = stripped;
  }
  if (schedule.confident) {
    s = s
      // Start-date-anchor clause ("来週あたりから" / "来月から" / "25日から" /
      // "starting next week" / … — same whitelist as parseStartNotBefore).
      // States WHEN the agent may first start, not what to do, so it's stripped
      // for the same reason the digit-time clauses below are. Not anchored to
      // the string start (the phrase can lead the utterance, as in the repro
      // "来週あたりから毎朝ニュースをチェックして", but doesn't have to) — an
      // optional trailing 、/, is consumed too so a leading clause doesn't
      // leave a stray comma. JP alternatives all require the literal から, so a
      // bare 来週/来月/明日 mention elsewhere in the prompt (not paired with
      // から) is left untouched.
      .replace(/(?:来週(?:あたり|くらい)?から|来月(?:あたり|くらい)?から|明日から|\d{1,2}\s*日から)\s*[、,]?\s*/g, '')
      .replace(/\b(?:starting|from)\s+(?:next\s+week|next\s+month|tomorrow)\b\s*[,]?\s*/gi, '')
      // Leading "run right now" clause (see parseSchedule's branch 0b) — the
      // 2026-07-24 finding: "今すぐデバイスの...教えて" left "今すぐ" stuck
      // to the front of the derived prompt. Anchored to the string START
      // (unlike the start-date strip above) since this is specifically the
      // LEADING-clause case; a mid-sentence "すぐ" mention is left alone.
      .replace(/^\s*(?:今すぐ|すぐに|すぐ|直ちに|即時|即座に)[、,。]?\s*/, '')
      .replace(/^\s*(?:right\s+now|right\s+away|immediately|asap)[,.:!]?\s*/i, '')
      // Pure interval schedule ("15分ごとに…" / "2時間ごとに…", NO 毎日/毎朝/…
      // recurrence marker) — 2026-07-24 fuzz-sweep gap 2. The marker-anchored
      // strip below only fires when one of the daily/weekly recurrence markers
      // is present; a bare interval phrase carries none at all, so it was
      // never removed. Anchored to the STRING START and requiring the exact
      // digit-prefixed interval token (mirrors parseSchedule's own
      // intervalJp/hourIntervalJp regexes above), so this can only match a
      // genuine LEADING interval clause — never arbitrary content. A
      // marker-led utterance never starts with a bare digit, so it's already
      // fully handled by the marker strip below and this new regex is a
      // guaranteed no-op for it (narrowing only, no regression risk).
      .replace(/^\s*\d+\s*分に\s*1\s*回\s*(?:に|の)?\s*/, '')
      .replace(/^\s*\d+\s*分\s*(?:ごと|おき|毎|間隔)\s*(?:に|の)?\s*/, '')
      .replace(/^\s*\d+\s*時間\s*(?:ごと|おき|毎)\s*(?:に|の)?\s*/, '')
      .replace(/^every\s+\d+\s*(?:min|mins|minute|minutes|hours?)\b\s*/i, '')
      // Strip the schedule clause IN PLACE (no leading `.*?`) so a topic BEFORE it
      // survives: "GitHub Trendingを毎日8時にまとめて" → "GitHub Trendingをまとめて",
      // not "まとめて". Bounded by 、。 so it never crosses a clause boundary.
      // 2026-07-24 fuzz-sweep finding: the 時 alternative used to match a BARE
      // "時" with no digit requirement, so a topic word containing 時 as an
      // ordinary character (時間/時々/時給/時計/一時/当時 — all common nouns,
      // not schedule times) anywhere after the marker got treated as the
      // schedule's own time and truncated the prompt at that point, e.g.
      // "毎週土曜の夜に読書の時間を作って" → prompt "間を作って" (real content
      // loss, not just a cosmetic label issue). Require a digit immediately
      // before 時, mirroring the digit-anchored convention NAME_STRIP_RE and
      // every other 時-matching regex in this file already follow (e.g.
      // extractTime's `(\d{1,2})\s*時`, the bare-run regex a few lines below).
      // Every existing schedule time in this codebase is always digit-prefixed
      // ("8時", "20時30分", "3時半"), so this can only narrow matches, never
      // widen them — no regression risk for any confident digit-time case.
      .replace(/(毎日|毎朝|毎晩|毎夕|毎週|每週|日次)[^、。]*?(\d{1,2}\s*時(?:半|\d+分)?|分\s*(?:ごと|おき|毎|間隔))\s*(に|の)?/, '')
      // Colon-form JP time list following a daily marker ("毎日朝8:00と夜21:00に…").
      // The 時-based strip above requires a literal 時 char and never matches this
      // colon form, so it survived untouched — this is the daily-multi companion.
      // Bounded by the same 、。 boundary chars as the 時-based strip above.
      .replace(
        /(毎日|毎朝|毎晩|毎夕|毎週|每週|日次)[^、。]*?\d{1,2}:\d{2}(?:\s*(?:と|・|、|,|，|および|＆|&)\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}:\d{2})*\s*(に|の)?/,
        '',
      )
      // 時-form JP multi-time LEFTOVER ("毎日朝8時と夜21時に…"). The 時-based strip
      // above is lazy and only consumes the FIRST 時 occurrence ("毎日朝8時"), leaving
      // a dangling "と夜21時に" (or, in a mixed 時+colon phrasing, "と夜21:00に")
      // continuation fragment in the string it hands to this replace. Anchored to the
      // START of the (already-reduced) string — it can only ever match a leftover
      // conjunction-prefixed time clause, never a legitimate prompt that happens to
      // begin with "と" on its own.
      .replace(
        /^\s*(?:と|・|、|,|，|および|＆|&)\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}\s*(?:時(?:半|\d{1,2}分)?|:\d{2})(?:\s*(?:と|・|、|,|，|および|＆|&)\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}\s*(?:時(?:半|\d{1,2}分)?|:\d{2}))*\s*(に|の)?/,
        '',
      )
      // No-毎週 multi-day path. Two narrow strips, each requiring a trailing 時 so a
      // non-schedule opener is untouched:
      //  (A) a leading 曜-qualified weekday clause ("月曜と金曜の朝8時に…").
      // Same 2026-07-24 fuzz-sweep digit-anchor fix as the base marker strip
      // above ("月曜の朝に読書の時間を作って" → prompt "間を作って" without
      // it) — a bare 時 inside an unrelated topic word (時間/時々/…) must not
      // be mistaken for the schedule's own time.
      .replace(
        /^[日月火水木金土]曜日?(?:\s*(?:と|・|、|,|，|および|＆|&)\s*[日月火水木金土]曜?日?)*\s*[^、。]*?\d{1,2}\s*時(?:半|\d+分)?\s*(?:に|の)?/,
        '',
      )
      //  (B) a leading bare run of 2+ weekday chars that leads DIRECTLY into the time
      //  ("火・金の朝8時に…"). Mirrors detection's adjacency so it can't eat an element
      //  pair (火・水の実験を…8時) that merely precedes an unrelated time downstream.
      .replace(
        /^[日月火水木金土]曜?日?(?:\s*[・、，,と＆&]\s*[日月火水木金土]曜?日?)+\s*(?:の|は|、|,)?\s*(?:朝|昼|夜|晩|夕|午前|午後)?\s*\d{1,2}\s*(?:時(?:半|\d+分)?|:\d{2})\s*(?:に|の)?/,
        '',
      )
      .replace(/^\s*((on\s+)?(mon|tue|wed|thu|fri|sat|sun)\w*(\s*(,|and|&)\s*(mon|tue|wed|thu|fri|sat|sun)\w*)*)\b[^.,]*?\b(at\s+\d|\d\s*(am|pm|:))[^,.]*[\s,]*/i, '')
      // v8.1.1 (2026-10-16 on-device): also consume a trailing "at 09:45" /
      // "at 9am" — "Every day at 09:45, research …" used to leave "at 09:45,"
      // at the front of the prompt, which the comma splitter then turned into
      // a bogus step 1. Only a real time is consumed: "HH:MM", or a bare hour
      // followed by am/pm (not "amazon") or by a comma / period / the end —
      // "Every day at 10 items from HN, …" keeps "10 items".
      .replace(
        /^\s*(every\s*day|everyday|daily|each\s+day|every\s+\d+\s*\w+)\b(?:\s+at\s+(?:\d{1,2}:\d{2}(?!\d)(?:\s*(?:a\.?m\.?|p\.?m\.?)(?![a-z]))?|\d{1,2}(?:\s*(?:a\.?m\.?|p\.?m\.?)(?![a-z])|(?=\s*[,.]|\s*$))))?[\s,]*/i,
        '',
      )
      .trim();

    // Bare time-of-day-WORD schedule ("毎朝十分に休憩を取るようにして" / "毎週
    // 土曜の夜に読書の時間を作って") — 2026-07-24 fuzz-sweep gap 1. None of the
    // digit-anchored strips above match here (by construction: schedule was
    // only resolved via TIME_OF_DAY_DEFAULTS because extractTime() found NO
    // digit anywhere in the text), so the marker clause was never removed.
    // Gated strictly behind schedule.assumedTimeOfDay so this can only ever
    // fire in exactly that resolved-via-bare-word case; the specific JP word
    // to match is read back off schedule.suggestedTime via
    // TIME_OF_DAY_ASSUMPTION_LABEL (the same table parseSchedule itself used
    // to resolve the default) instead of a loose union, so this can't
    // accidentally consume an unrelated occurrence of a different
    // time-of-day word elsewhere in the sentence. Anchored to the STRING
    // START — the recurrence marker (毎日/毎朝/毎晩/毎夕/毎週/每週/日次) must
    // lead the utterance for this to fire, mirroring the leading-clause
    // strips above; a marker that appears mid-sentence is left untouched
    // (narrower scope, no regression risk). The day-word group is OPTIONAL
    // so both shapes resolve correctly: a marker that already embeds the
    // word itself (毎朝 embeds 朝) is stripped alone, while a word-less
    // marker (毎日/毎週/每週/日次) additionally consumes the separate
    // trailing word ("毎週土曜の夜に" → marker+weekday+の+word+に, all one
    // match).
    if (schedule.assumedTimeOfDay && schedule.suggestedTime) {
      const word = TIME_OF_DAY_ASSUMPTION_LABEL[schedule.suggestedTime.hour];
      if (word) {
        s = s
          .replace(
            new RegExp(
              `^(?:毎日|毎朝|毎晩|毎夕|毎週|每週|日次)\\s*(?:[日月火水木金土]曜日?)?\\s*の?\\s*(?:${escapeRegExp(word)})?\\s*(?:に|の)?`,
            ),
            '',
          )
          .trim();
      }
    }
  }
  return s || text.trim();
}

/**
 * G6: an explicit "パイプライン" / "pipeline" request with a topic builds the
 * ready-made collection pipeline (search → primary source → summarize → char-limited
 * re-summarize) instead of the single-step parse. A topic before the keyword is
 * carried through ("量子コンピュータのパイプライン" → topic=量子コンピュータ). There is
 * no default topic. Returns null when the utterance names none or is not a
 * pipeline request, so the normal parse path runs.
 */
function detectPipelinePreset(text: string): PipelinePreset | null {
  if (!/パイプライン|pipeline/i.test(text)) return null;
  // Don't hijack the OTHER senses of "pipeline" into a data-collection preset:
  //  - DevOps / CI build pipelines (debugging, not scheduled collection)
  //  - "design / architect a pipeline" (engineering, not collection)
  if (
    /エラー|直し|直す|修正|\bfix\b|失敗|\bfail|デプロイ|deploy|\bci\b|\bcd\b|ci\/cd|cicd|ジョブ|\bjob\b|\bbuild\b|ビルド/i.test(text) ||
    /設計|構築|アーキ|\bdesign\b|\barchitect|\bdata pipeline\b|データパイプライン/i.test(text)
  ) {
    return null;
  }
  // An article pipeline comes from the user's own file (lib/agent-article-
  // pipeline-file.ts, read by the chat path), never from the collection preset.
  if (isArticlePipelineRequest(text)) return null;
  const m = text.match(
    /(.+?)(?:の|を|に関する)?\s*(?:最新の?)?\s*(?:ニュース|論文|情報|動向)?\s*(?:を)?\s*(?:パイプライン|pipeline)/i,
  );
  let topic = (m?.[1] ?? '').trim();
  topic = topic
    .replace(/[@＠]?agent\s*/gi, '')
    // Strip a leading schedule clause so "毎日8時に量子コンピュータ" → "量子コンピュータ".
    .replace(
      /^((?:毎日|毎週|毎朝|毎晩|毎夕|定期的?に?|\d+\s*時(?:\s*\d+\s*分)?|\d+\s*分(?:ごと|おき)?|[日月火水木金土]曜日?)\s*に?\s*)+/g,
      '',
    )
    .trim();
  if (topic.length < 2) return null;
  return buildCollectionPipeline({ topic });
}

// Explicit autonomous/unattended-execution intent — the ONLY way to set
// draft.autonomous=true outside the G6 "パイプライン" preset (which is
// hardcoded autonomous by design, a fixed-shape exception). Without this,
// there was no way to request autonomous execution for a hand-written
// multi-step instruction through the free-form/chat-native confirm path at
// all: AgentChatConfirm (used for social-post/tool-pinned drafts) has no
// toggle UI, unlike the older AgentConfirmCard's explicit Autonomous switch —
// found via on-device testing 2026-07-15 (a hand-authored Perplexity->
// local-LLM->Obsidian pipeline correctly tool-pinned and scheduled, but
// silently registered non-autonomous). Curated phrase list (not a loose
// regex on "自動"/"確認" alone) to avoid false positives on unrelated uses of
// those characters.
const AUTONOMOUS_INTENT_RE =
  /自律(?:的に|で|実行)|完全無人|人の確認(?:は)?なし|確認(?:は)?なしで|承認(?:は)?なしで|勝手に(?:投稿|実行|やって)|autonomous(?:ly)?|unattended|without\s+(?:approval|confirmation|review)|fully\s+automat(?:ed|ically)/i;

// Negation guard (same bug class independently found and fixed in the OLDER
// detectAutonomousExecutionIntent by f13f56160, 2026-07-11 — that fix never
// got ported to this newer, differently-shaped detector added 2026-07-15).
// A sentence like "don't send it without my approval" or JP
// "承認なしでは送信しないでください" legitimately contains an
// AUTONOMOUS_INTENT_RE-matching substring ("without my approval" /
// "承認なしで") but the wrapping negation reverses the meaning to "requires
// approval". Never resolve these to true — the unsafe direction.
const NEGATED_AUTONOMOUS_INTENT_EN_RE =
  /\b(?:don'?t|do not|never|shouldn'?t|please don'?t)\b[^.!?]{0,40}\b(?:send|post|automatic(?:ally)?)\b/i;
const NEGATED_AUTONOMOUS_INTENT_JP_RE =
  /(?:送信|実行|投稿|自動)[^。！？]{0,15}(?:しないで|しては(?:い)?けない)/;

/** Exported (Phase C, 2026-07-22) so lib/agent-draft-patch.ts can detect an
 *  explicit "run without approval" phrase in a follow-up patch utterance
 *  during await-confirm, the same way the initial parse does. See that
 *  module's tryPatchAutonomous for why only a `true` result is ever trusted
 *  as a patch signal (this function's `false` is ambiguous — "no signal" and
 *  "explicitly negated" both collapse to it, and neither should silently
 *  flip an already-true autonomous flag back off). */
export function detectAutonomousIntent(text: string): boolean {
  if (NEGATED_AUTONOMOUS_INTENT_EN_RE.test(text) || NEGATED_AUTONOMOUS_INTENT_JP_RE.test(text)) return false;
  // 2026-11-01 (build 2743): "run it without approval" / 承認なしで実行 is the
  // separate run-without-approval opt-in (detectRunWithoutApprovalIntent), not
  // a request for unattended execution - judge autonomy without it.
  return AUTONOMOUS_INTENT_RE.test(stripRunWithoutApprovalPhrases(text));
}

// ── Free-text agent-deletion intent (2026-08-29, DEFERRED.md follow-up:
// "自由文でのagent削除依頼のパーサー対応") ──────────────────────────────────
// A user typing plain language into the default companion chat — e.g. "この
// エージェント消して" / "〇〇というエージェントを削除して" / "delete the
// news agent" — used to fall straight through to the general LLM chat
// completion instead of the deterministic `@agent delete <name>` command
// path (lib/agent-manager.ts's parseAgentCommand). The ONLY existing
// mitigation was an advisory system-prompt line (lib/ai-pane-context.ts,
// "Agents CAN be deleted") telling the model not to hallucinate that agents
// are undeletable — advisory to an LLM, never a guarantee, and this is a
// DESTRUCTIVE action that must never be gated by a model's guess.
//
// Deliberately conservative — a false negative here is always safe (it just
// falls through to the unchanged LLM-advisory path); a false positive only
// risks one extra confirm-prompt interruption (the caller must still route
// any match through the SAME human confirm-then-delete flow
// `@agent delete <name>` already uses, never straight to deleteAgent()):
//   - only fires on an explicit deletion-intent phrase carrying the literal
//     word "agent"/"エージェント" — a bare "delete"/"削除" alone never
//     matches ("I deleted a file yesterday" / "削除する予定です" must not);
//   - a negated phrase ("don't delete the agent" / "削除しないでください")
//     never matches, same guard shape as detectAutonomousIntent above;
//   - a demonstrative form with no captured name ("delete this agent" /
//     "delete the agent" / "このエージェントを削除して") only resolves when
//     EXACTLY ONE agent is registered — with 0 (nothing to delete) or 2+
//     (can't tell which) there is nothing safe to guess, so it returns null;
//   - a named form resolves its captured candidate through the SAME tiered
//     exact/prefix/substring matcher lib/agent-manager.ts's
//     resolveAgentByNameLoose uses for the real `@agent delete <name>`
//     command, so an ambiguous candidate surfaces distinctly as
//     `{ ambiguous }` instead of ever guessing. The matcher is intentionally
//     RE-IMPLEMENTED here (matchAgentByLooseName) rather than imported from
//     lib/agent-manager.ts: that module pulls in native modules
//     (TerminalEmulatorModule, expo-notifications, expo-file-system) at its
//     top level, and lib/agent-nl-parser.ts is imported by many otherwise
//     lightweight pure-function test suites (agent-slot-fill.ts,
//     agent-plan-summary.ts, agent-llm-fallback.ts,
//     agent-global-memory-intent.ts, agent-conversational-registration.ts,
//     agent-draft-patch.ts, and this file's own tests) that would all
//     suddenly need those native mocks for no benefit. Keep this in sync
//     with resolveAgentByNameLoose's three-tier semantics if either changes.

const NEGATED_AGENT_DELETE_INTENT_EN_RE =
  /\b(?:don'?t|do not|never|shouldn'?t|please don'?t)\b[^.!?]{0,25}\b(?:delete|remove)\b/i;
const NEGATED_AGENT_DELETE_INTENT_JP_RE = /(?:消し|削除し)[^。！？]{0,10}(?:ないで|ては(?:い)?けない)/;

// Ordered patterns — checked top-to-bottom, first match wins. The more
// specific "という"/demonstrative forms are listed BEFORE the generic
// bare-name forms so they aren't swallowed as garbage "name" text (same
// "specific before broad" ordering rule as TIME_OF_DAY_DEFAULTS elsewhere in
// this file). A pattern with no capturing group signals a demonstrative
// (nameless) match; one with a capturing group supplies the name candidate.
const FREE_TEXT_AGENT_DELETE_PATTERNS: RegExp[] = [
  // JP: "〇〇というエージェントを削除して" — explicit naming marker.
  /(.{1,20}?)という\s*エージェント\s*を?\s*(?:消して|削除して|消去して|消したい|削除したい|やめて|止めて)/,
  // JP demonstrative: "このエージェントを消して" — no name to capture.
  /(?:この|その|あの)\s*エージェント\s*を?\s*(?:消して|削除して|消去して|消したい|削除したい|やめて|止めて)/,
  // JP bare: "〇〇エージェントを消して" (no という marker).
  /([^\s、。！？「」]{1,20}?)\s*エージェント\s*を?\s*(?:消して|削除して|消去して|消したい|削除したい|やめて|止めて)/,
  // EN demonstrative: "delete this/that/the agent" — no name to capture.
  /\b(?:delete|remove|get\s+rid\s+of)\s+(?:this|that|the)\s+agents?\b/i,
  // EN bare: "delete/remove/get rid of (the/my) X agent".
  /\b(?:delete|remove|get\s+rid\s+of)\s+(?:the\s+|my\s+)?([a-z0-9][a-z0-9 '-]{0,40}?)\s+agents?\b/i,
];

/** Returns `undefined` when no deletion-intent phrase matched at all (safe
 *  to fall through unchanged); `''` for a demonstrative match with no name
 *  captured; otherwise the trimmed captured name candidate. */
function extractFreeTextAgentDeleteCandidate(text: string): string | undefined {
  if (NEGATED_AGENT_DELETE_INTENT_EN_RE.test(text) || NEGATED_AGENT_DELETE_INTENT_JP_RE.test(text)) {
    return undefined;
  }
  for (const re of FREE_TEXT_AGENT_DELETE_PATTERNS) {
    const m = text.match(re);
    if (m) return (m[1] ?? '').trim();
  }
  return undefined;
}

/** Mirrors lib/agent-manager.ts's resolveAgentByNameLoose exactly (exact →
 *  prefix → substring, case-insensitive, stopping at the first tier that
 *  produces any match) — see this section's doc comment above for why it's
 *  duplicated here instead of imported. */
function matchAgentByLooseName(agents: Agent[], rawName: string): { agent: Agent | null; ambiguous?: Agent[] } {
  const query = rawName.trim();
  if (!query) return { agent: null };
  const queryLower = query.toLowerCase();

  const exact = agents.filter((a) => (a.name || '').trim().toLowerCase() === queryLower);
  if (exact.length === 1) return { agent: exact[0] };
  if (exact.length > 1) return { agent: null, ambiguous: exact };

  const queryPrefix = query.replace(/(?:…|\.{3})\s*$/, '').trim().toLowerCase();
  if (queryPrefix) {
    const prefixMatches = agents.filter((a) => (a.name || '').trim().toLowerCase().startsWith(queryPrefix));
    if (prefixMatches.length === 1) return { agent: prefixMatches[0] };
    if (prefixMatches.length > 1) return { agent: null, ambiguous: prefixMatches };
  }

  const substringMatches = agents.filter((a) => (a.name || '').trim().toLowerCase().includes(queryLower));
  if (substringMatches.length === 1) return { agent: substringMatches[0] };
  if (substringMatches.length > 1) return { agent: null, ambiguous: substringMatches };

  return { agent: null };
}

/**
 * Detect a free-text (non-`@agent delete <name>`) request to delete a
 * registered agent, and resolve it to a SPECIFIC agent when confidently
 * possible. Returns:
 *   - `{ agent }` — a single agent was confidently identified;
 *   - `{ ambiguous }` — the deletion intent is clear but the named
 *     candidate matches 2+ registered agents (caller should ask the user to
 *     be more specific, exactly like `@agent delete <name>`'s own
 *     ambiguous-name handling);
 *   - `null` — no deletion intent was detected, or the deletion intent
 *     couldn't be tied to any specific registered agent. ALWAYS safe to
 *     ignore (falls through to whatever the caller would otherwise do).
 *
 * Pure and deterministic — never calls an LLM, never deletes anything
 * itself. See this section's doc comment above for the full design
 * rationale (deliberately conservative on false positives).
 */
export function detectFreeTextAgentDeleteIntent(
  text: string,
  agents: Agent[],
): { agent: Agent } | { ambiguous: Agent[] } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidate = extractFreeTextAgentDeleteCandidate(trimmed);
  if (candidate === undefined) return null;

  if (candidate === '') {
    // Demonstrative/no-name form — only safe when exactly one agent exists;
    // 0 (nothing to delete) or 2+ (can't tell which) both fall through.
    return agents.length === 1 ? { agent: agents[0] } : null;
  }

  const resolution = matchAgentByLooseName(agents, candidate);
  if (resolution.agent) return { agent: resolution.agent };
  if (resolution.ambiguous && resolution.ambiguous.length > 0) return { ambiguous: resolution.ambiguous };
  return null;
}

/**
 * Parse an utterance into a structured agent draft. Pure & deterministic — safe to call
 * offline and in unit tests. Always returns a draft (never throws / never hard-blocks);
 * an unparseable schedule yields `schedule: null` + `scheduleConfident: false`.
 *
 * @param connectors Registered social connectors (useSettingsStore's `socialConnectors`,
 *   read by the caller — this function stays pure/offline, same pattern as
 *   lib/agent-slot-fill.ts's SlotFillContext). Used only to resolve a detected
 *   "post this to <platform>" intent into a real `social-post` action; omit/empty
 *   when the caller has no connectors to offer (the utterance then falls back to
 *   `draft` + a "register a connector first" caveat — see detectSocialPost).
 */
export function parseAgentNL(
  utterance: string,
  connectors: SocialConnectorMeta[] = [],
  /** An article pipeline built from the user's file. This parser stays pure, so
   *  the caller reads the file. */
  articlePreset?: PipelinePreset,
): ParsedAgentDraft {
  const rawText = utterance.trim();
  const startNotBefore = parseStartNotBefore(rawText);

  // G6: a "パイプライン" request becomes the multi-step collection preset. The
  // user's own schedule (if confidently parsed) overrides the preset's Mon/Fri.
  const preset = articlePreset ?? detectPipelinePreset(rawText);
  if (preset) {
    const presetSched = parseSchedule(rawText);
    // 「承認なしで実行」 / "run without approval" is an agent setting here too
    // (the general branch below), so a preset agent can opt out of the
    // per-run action tap like any other agent.
    const presetRunWithoutApprovalLevel = detectRunWithoutApprovalLevel(rawText);
    const presetSuggestion = suggestTool(preset.prompt);
    const detectedAction = detectAction(rawText);
    // A preset that fixes its action (the article pipeline only ever saves a
    // draft) still says so when the user asked for something else.
    const presetAction = preset.action ?? detectedAction;
    const presetActionCaveat = preset.action
      ? (detectedAction.type !== preset.action.type || /投稿|公開|\bpost\b|\bpublish\b/i.test(rawText) ? PRESET_DRAFT_ONLY_CAVEAT : undefined)
      : presetAction.type === 'draft' ? detectActionCaveat(rawText) : undefined;
    // Use the preset's Mon/Fri default ONLY when the user gave no schedule cue at
    // all. If they stated one that we couldn't confidently parse (e.g. "90分ごと"),
    // fall to manual selection rather than silently rewriting it to Mon/Fri.
    const hasScheduleCue = /毎日|毎週|毎朝|毎晩|毎夕|日次|[日月火水木金土]曜|\d+\s*時|\d+\s*分|ごと|おき|daily|weekly|every|hourly|\bmin/i.test(rawText);
    const usePresetDefault = !presetSched.confident && !hasScheduleCue;
    const schedule = presetSched.confident
      ? presetSched.schedule
      : usePresetDefault
      ? preset.schedule
      : null;
    return {
      name: deriveName(preset.name),
      prompt: preset.prompt,
      // The G6 preset's own steps stay plain strings here (its fixed
      // search→primary-source→summarize→re-summarize shape has no per-clause
      // tool mentions to detect) — normalize + extract the instruction so an
      // object-shaped preset step entry can't leak through un-normalized. The
      // Phase 6 tool-pin detector (detectToolPinnedSteps) only runs in the
      // non-preset branch below, on the user's own utterance text. A longform
      // preset's steps carry their pins and hand-offs, so they stay objects.
      orchestrationSteps: preset.orchestration.longform
        ? normalizeSteps(preset.orchestration)
        : normalizeSteps(preset.orchestration).map((s) => s.instruction),
      charLimit: preset.orchestration.charLimit,
      ...(preset.orchestration.longform ? { longform: true } : {}),
      ...(preset.output ? { presetOutput: preset.output, outputPath: preset.output.outputPath } : {}),
      schedule,
      scheduleConfident: presetSched.confident || usePresetDefault,
      scheduleLabel: presetSched.confident
        ? presetSched.label
        : usePresetDefault
        ? preset.scheduleLabel ?? '毎週 月・金 8:00'
        : presetSched.label,
      suggestedTime: presetSched.suggestedTime
        ? { hour: presetSched.suggestedTime.hour, minute: presetSched.suggestedTime.minute }
        : undefined,
      action: presetAction,
      tool: preset.tool ?? presetSuggestion.tool,
      toolLabel: preset.tool ? toolChoiceToLabel(preset.tool) : presetSuggestion.label ?? toolChoiceToLabel(presetSuggestion.tool),
      // A preset's own tool is stored as-is (RUN ON = Auto would otherwise
      // store `auto`, see resolveConfirmedToolAndRunOn).
      ...(preset.tool ? { toolExplicit: true } : {}),
      autonomous: preset.autonomous,
      ...(presetRunWithoutApprovalLevel !== 'off' ? { runWithoutApproval: true } : {}),
      ...(presetRunWithoutApprovalLevel === 'all' ? { runWithoutApprovalLevel: 'all' as const } : {}),
      memory: preset.memoryOff ? undefined : detectMemory(rawText),
      actionCaveat: presetActionCaveat,
      scheduleAssumed: presetSched.assumedTimeOfDay || undefined,
      oneShotImplicit: (presetSched.confident && presetSched.oneShotImplicit) || undefined,
      // 2026-07-24 fuzz-sweep gap 3: 'once' (run-now sentinel, see
      // parseSchedule's branch 0/0b doc comment) has no future "don't fire
      // before" concept at all — an immediate run fires immediately,
      // unconditionally. Carrying a populated startNotBefore alongside it is
      // not just inert: lib/agent-plan-summary.ts's next-fire-line branch
      // calls decodeCron(draft.schedule) whenever startNotBefore is set and
      // still in the future, and decodeCron('once') does not decode to a
      // real hour/minute the way every other schedule shape does — so
      // leaving startNotBefore populated here risks a nonsensical "次回実行"
      // line on a schedule that has no next-fire date to compute. Clearing
      // it is a narrowing-only change: every other schedule shape is
      // completely unaffected.
      startNotBefore: schedule === 'once' || isOneShotSchedule(schedule) ? undefined : startNotBefore || undefined,
      rawText,
    };
  }

  // Continuous mode: 「止めるまで続けて」/「30分おきに続けて」/"keep going …".
  // Its phrases (including an interval like 「1時間ごとに」) are removed before
  // the schedule / prompt / step parsing below, so the interval becomes the
  // loop's cooldown instead of a cron and never lands in the task text.
  const continuousIntent = parseContinuousIntent(rawText);
  const continuousText = continuousIntent ? stripContinuousPhrases(rawText, continuousIntent) || rawText : rawText;
  // 2026-11-01: 「承認なしで実行して」 / "Run it without approval" is a setting
  // of the agent (runWithoutApproval below), never part of its task: it must
  // not reach the derived name, the prompt or a step (on-device, build 2743).
  const runWithoutApprovalLevel = detectRunWithoutApprovalLevel(rawText);
  const runWithoutApproval = runWithoutApprovalLevel !== 'off';
  const workspaceRoot = deriveWorkspaceRootFromText(rawText);
  const workText = runWithoutApproval
    ? stripRunWithoutApprovalPhrases(continuousText) || continuousText
    : continuousText;
  const sched = parseSchedule(workText);

  // social-post (2026-07-22): checked before the generic detectAction() scan
  // so a confidently-resolved single-connector match always wins. Three
  // outcomes: (a) exactly one connector matched -> a real `social-post`
  // action, no caveat; (b) 2+ matched -> stays whatever detectAction()
  // resolves (normally draft) but socialPostCandidates is set so
  // lib/agent-slot-fill.ts's conversational slot-fill can ask which one;
  // (c) a platform/label was named but nothing usable is registered ->
  // forced to draft + a "register a connector first" caveat, never silently
  // dropped.
  // Multi-target list ("ブルースカイとXに投稿して" / "post this to bluesky and
  // x"): checked BEFORE the single-target detectSocialPost() scan below, since
  // a 2+-platform list this confidently resolves would otherwise only ever
  // bind to whichever single platform happens to sit immediately before the
  // verb (see detectMultiSocialActions's doc comment). Only short-circuits
  // detectSocialPost when it actually resolves (2+ distinct targets, each
  // with exactly one connector) — any other utterance computes
  // socialPostDetection exactly as before this change, so ordinary
  // single-platform behavior stays byte-identical.
  // ClosePaw hand-off: an explicit "have ClosePaw …" / 「ClosePawで…」 wins over
  // social-post detection (the goal may itself mention posting somewhere —
  // that is ClosePaw's job to carry out on the phone, not a connector's).
  const closePawAction = detectClosePawAction(rawText);
  const multiSocialActions = closePawAction ? null : detectMultiSocialActions(rawText, connectors);
  const socialPostDetection = closePawAction || multiSocialActions
    ? null
    : detectArticlePost(rawText, connectors) ?? detectSocialPost(rawText, connectors);
  let action: AgentAction;
  let actions: AgentAction[] | undefined;
  let actionCaveat: string | undefined;
  let socialPostCandidates: SocialConnectorMeta[] | undefined;
  if (closePawAction) {
    action = closePawAction;
  } else if (multiSocialActions) {
    action = multiSocialActions[0];
    actions = multiSocialActions;
  } else if (socialPostDetection?.connectorId && socialPostDetection.platform) {
    action = {
      type: 'social-post',
      socialPost: {
        platform: socialPostDetection.platform,
        connectorId: socialPostDetection.connectorId,
        text: '{{result}}',
        ...(socialPostDetection.isArticle
          ? {
              isArticle: true,
              // Keep authoring deterministic until product-level title extraction exists.
              title: 'X Article',
            }
          : {}),
      },
    };
  } else {
    action = detectAction(rawText);
    actionCaveat = action.type === 'draft' ? detectActionCaveat(rawText) : undefined;
    if (socialPostDetection?.needsSetup && !socialPostDetection.isArticle) {
      action = { type: 'draft' };
      actionCaveat = SOCIAL_POST_NO_CONNECTOR_CAVEAT;
    } else if (socialPostDetection?.candidates && socialPostDetection.candidates.length >= 2) {
      socialPostCandidates = socialPostDetection.candidates;
    }
    // Multi-target list named but not fully resolvable (see
    // detectUnresolvedMultiPostPlatforms): keep whatever action the fallback
    // chain above resolved — the "exactly one connector or abandon" rule is
    // deliberately untouched — but ALWAYS say which
    // platforms were dropped and why, mirroring the single-target path's
    // never-silently-dropped contract. An existing needsSetup caveat already
    // tells the user to register a connector, so it takes precedence.
    if (!actionCaveat) {
      const unresolvedMulti = detectUnresolvedMultiPostPlatforms(rawText, connectors);
      if (unresolvedMulti.length > 0) {
        actionCaveat = multiSocialUnresolvedCaveat(unresolvedMulti);
      }
    }
  }

  // 2026-10-30: a leading 「名前: X、」 / 「<label>: 」 prefix names the agent; it
  // is never part of the task (prompt) nor a step.
  const namePrefix = extractNamePrefix(rawText);
  const derivedPrompt = derivePrompt(workText, sched);
  const promptPrefix = extractNamePrefix(derivedPrompt);
  const prompt = promptPrefix ? promptPrefix.rest : derivedPrompt;
  const memory = detectMemory(rawText);
  // Trailing 「結果をメモとして保存して」 on a 'draft' agent: the save IS the
  // action — remember the user's word for it and drop it from the steps below.
  const saveActionLabel = action.type === 'draft' ? trailingSaveClauseLabel(prompt || workText) ?? undefined : undefined;
  // Phase 4: detect an explicit multi-step instruction (≥ 2 ordered parts) via
  // an explicit sequence marker (まず/次に/… , first/then/…, numbered list).
  const explicitSteps = parseStepsFromText(prompt || workText);
  // Phase 6: when there's no EXPLICIT marker, fall back to the narrower
  // tool-mention detector (plain て-form/comma chain naming a tool per clause,
  // e.g. "パープレで集めて、ローカルLLMで要約して、Xに投稿して"). Checked only when
  // explicitSteps didn't already find a confident split, so a marker-based
  // utterance is never double-processed by both detectors.
  //
  // Phase 6b (2026-07-17): an explicit-marker split (まず/次に/…, numbered,
  // EN first/then/…) used to hand its plain-string steps straight through
  // with NO per-clause tool-mention tagging at all — detectToolPinnedSteps
  // (which DOES tag) only ever ran on the OTHER branch. tagStepsWithToolMentions
  // applies the identical TOOL_MENTIONS matching to the explicit-marker steps
  // too, so both step-splitting paths honor a per-clause tool name the same
  // way. A `.tool` pin from either path is honored on BOTH the attended
  // ("Run Now") path and an unattended/scheduled fire (PlanSpec executor and
  // the codex-chain .sh) — see tagStepsWithToolMentions's doc comment in
  // agent-orchestration.ts for how the autonomous credential/consent gate
  // vets each pin.
  // 2026-10-30: an explicit parallel marker (「同時に」「並行して」, "in parallel")
  // that forms a group wins over the sequence splitter, which would drop the
  // marked clauses before the first 「最後に」/「その後」 (detectParallelSteps).
  const parallelSteps = detectParallelSteps(prompt || workText);
  let detectedSteps: Array<string | AgentOrchestrationStep> | undefined =
    parallelSteps ??
    (explicitSteps.length >= 2
      ? tagStepsWithToolMentions(explicitSteps)
      : detectToolPinnedSteps(prompt || workText) ?? undefined);
  // One step left = an ordinary single-prompt agent (the prompt keeps the
  // clause) on the CLI that step was pinned to.
  let foldedCli: ToolChoice | undefined;
  if (detectedSteps && detectedSteps.length >= 2) {
    const folded = foldReportBackClause(detectedSteps);
    if (folded.length === 1 && typeof folded[0] !== 'string') foldedCli = folded[0].tool;
    detectedSteps = folded.length >= 2 ? folded : undefined;
  }
  // Drop a trailing pure-delivery step ("通知して") when the resolved action is
  // already 'notify' — the action performs that delivery AFTER the chain, so
  // keeping the step as its own model call just makes the last step regenerate
  // (or, worse, verbatim-repeat) whatever the previous step produced, with no
  // real instruction of its own (2026-08-04 on-device repro: "…を集めて、…で
  // 要約して、通知して" kept all 3 clauses as steps; step 3 had no tool mention
  // and no actual work, and the final agent-level notify then delivered
  // whatever step 3's LLM call happened to hallucinate instead of step 2's real
  // summary). Mirrors lib/agent-conversational-registration.ts's Tier 3
  // sanitizeConversationalSteps, which already did this for the LLM-led path —
  // this was the missing Tier 1 counterpart: a plain conjunctive utterance
  // resolves fully deterministically (action.type + all steps) and only a
  // missing time routes it through Tier 2's single slot-fill question, so it
  // never reaches Tier 3's sanitizer at all. Only the LAST clause is checked
  // (mirrors detectToolPinnedSteps' leading-schedule-clause drop applying only
  // to clause 0) — a mid-chain "notify" mention is ambiguous and kept, same as
  // Tier 3's scoping rationale. If removing it would leave fewer than 2 steps,
  // drop the whole orchestration instead of stepless-chain — the agent falls
  // back to an ordinary single-prompt agent.
  if (action.type === 'notify' && detectedSteps && detectedSteps.length >= 2) {
    const last = detectedSteps[detectedSteps.length - 1];
    const lastInstruction = typeof last === 'string' ? last : last.instruction;
    if (isNotifyOnlyClause(lastInstruction)) {
      const trimmed = detectedSteps.slice(0, -1);
      detectedSteps = trimmed.length >= 2 ? trimmed : undefined;
    }
  }
  // Same absorption for a trailing save directive (2026-10-30): the agent's
  // own 'draft' action saves the final result, so 「結果をメモとして保存して」
  // must not run as a separate model call.
  if (saveActionLabel && detectedSteps && detectedSteps.length >= 2) {
    const last = detectedSteps[detectedSteps.length - 1];
    const lastInstruction = typeof last === 'string' ? last : last.instruction;
    if (saveOnlyClauseLabel(lastInstruction)) {
      const trimmed = detectedSteps.slice(0, -1);
      detectedSteps = trimmed.length >= 2 ? trimmed : undefined;
    }
  }
  // Parallel CLI steps Inc4 (2026-11-01): an explicit ClosePaw clause IS the
  // agent's action (closePawAction above — its goal runs from "ClosePaw" to
  // the end of the utterance), so neither that clause nor anything after it
  // runs as a model step (it would answer "ClosePawで…送って" as text). Same
  // "fewer than 2 steps → plain single-prompt agent" rule as above.
  if (closePawAction && detectedSteps && detectedSteps.length >= 2) {
    const at = detectedSteps.findIndex((s) => CLOSEPAW_NAME_RE.test(typeof s === 'string' ? s : s.instruction));
    if (at >= 0) {
      const trimmed = detectedSteps.slice(0, at);
      detectedSteps = trimmed.length >= 2 ? trimmed : undefined;
    }
  }
  // v1.1 api-call authoring: upgrade only explicit provider+API-call clauses,
  // after the established splitters have decided that this is genuinely a
  // multi-step utterance. This preserves bug #152's preamble-dropping behavior
  // and keeps an ordinary provider mention on the existing model-routing path.
  // detectApiCallSteps also leaves the final step untouched because the PlanSpec
  // executor intentionally consults step.apiCall on non-final steps only.
  // 2026-10-30: dropping a trailing step above can leave a parallel group
  // with one member or a marker on the new final step — prune again.
  const orchestrationSteps = detectedSteps ? detectApiCallSteps(pruneIneffectiveParallelGroups(detectedSteps)) : undefined;
  // 2026-10-15: a SINGLE-clause request that explicitly names the tool to use
  // ("パープレで最新のLLM論文をリサーチして要約して", "research X with
  // Perplexity") pins the agent-level tool to it — the same TOOL_MENTIONS
  // table the chain detectors above apply per clause (see
  // suggestToolForDraft). rawText is checked too: derivePrompt may have
  // stripped the mention out of `prompt`. A ≥2-step chain keeps today's
  // agent-level routing (its clauses carry their own `.tool` pins).
  const suggestion = foldedCli
    ? { tool: foldedCli, label: toolChoiceToLabel(foldedCli), explicit: true }
    : suggestToolForDraft(prompt || rawText, {
        mentionText: rawText,
        orchestrated: !!orchestrationSteps && orchestrationSteps.length >= 2,
        steps: orchestrationSteps,
      });

  // 2026-10-30: an utterance that names NO schedule at all defaults to a
  // manual-only agent instead of asking "いつ実行しますか？". Any partial
  // schedule signal (a time, a frequency, a weekday, a recurrence/one-shot
  // cue, a notification-trigger phrase) keeps the old behavior — those still
  // need the schedule question.
  const manualTrigger = !continuousIntent && (sched.manual === true || isNoScheduleUtterance(rawText, sched));
  // A loop never also carries a cron / suggested time: the intent wins.
  const continuousLabel = continuousIntent
    ? formatContinuousSummary({ cooldownMs: continuousIntent.cooldownMs, goalCheck: continuousIntent.goalCheck }, continuousTextLocale(rawText))
    : null;

  return {
    name: namePrefix
      ? deriveNameFromLabel(namePrefix.name)
      : deriveName(sched.oneShotStrip ? removeSpans(workText, sched.oneShotStrip) || workText : workText),
    prompt,
    orchestrationSteps,
    schedule: continuousIntent ? null : sched.schedule,
    scheduleConfident: continuousIntent ? true : sched.confident,
    scheduleLabel: continuousLabel ?? (manualTrigger ? manualScheduleLabel(rawText) : sched.label),
    ...(manualTrigger ? { trigger: 'manual' as const, ...(sched.manual ? {} : { triggerAssumed: true }) } : {}),
    ...(continuousIntent
      ? { continuous: { cooldownMs: continuousIntent.cooldownMs, ...(continuousIntent.goalCheck ? { goalCheck: true } : {}) } }
      : {}),
    ...(saveActionLabel ? { saveActionLabel } : {}),
    suggestedTime: !continuousIntent && sched.suggestedTime
      ? { hour: sched.suggestedTime.hour, minute: sched.suggestedTime.minute }
      : undefined,
    suggestedFrequency: continuousIntent ? undefined : sched.suggestedFrequency,
    suggestedDowList: continuousIntent ? undefined : sched.suggestedDowList,
    scheduleAssumed: (!continuousIntent && sched.assumedTimeOfDay) || undefined,
    oneShotImplicit: (!continuousIntent && sched.oneShotImplicit) || undefined,
    action,
    actions,
    tool: suggestion.tool,
    toolLabel: suggestion.label ?? toolChoiceToLabel(suggestion.tool),
    toolExplicit: suggestion.explicit || undefined,
    autonomous: detectAutonomousIntent(rawText),
    ...(runWithoutApproval ? { runWithoutApproval: true } : {}),
    ...(runWithoutApprovalLevel === 'all' ? { runWithoutApprovalLevel: 'all' as const } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    memory,
    actionCaveat,
    socialPostCandidates,
    // 2026-07-24 fuzz-sweep gap 3: see the identical guard + rationale on the
    // preset-branch return above — 'once' has no future "don't fire before"
    // concept, and leaving startNotBefore populated risks a nonsensical
    // next-fire-line in lib/agent-plan-summary.ts (decodeCron('once') isn't a
    // real cron shape). Narrowing-only: every other schedule shape unaffected.
    startNotBefore: continuousIntent || sched.schedule === 'once' || isOneShotSchedule(sched.schedule) ? undefined : startNotBefore || undefined,
    rawText,
  };
}
