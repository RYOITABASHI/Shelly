/**
 * lib/agent-draft-patch.ts — Phase C (2026-07-22): partial-patch a pending
 * chat-native agent draft from a follow-up utterance during await-confirm.
 *
 * Background: chat-native confirm (Phase A/B, `433bdae93`) replaced
 * AgentConfirmCard's editable form with a plain-language summary + typed
 * confirm/cancel reply. That closed the "editing a card is a hassle" gap for
 * confirm/cancel, but reopened a NARROWER version of the SAME complaint for
 * partial edits: a reply that is neither a confirm phrase nor a cancel phrase
 * during await-confirm previously always fell through to "登録待ちの下書きが
 * あります" guidance + a bare re-post of the summary — there was no way to
 * fix just the time, just the name, etc. without cancelling and re-typing the
 * WHOLE utterance from scratch. This module is that missing piece.
 *
 * Design (per the Fable5 UX consult that scoped this phase): a regex-based
 * patch WILL occasionally misfire — text like "9時のニュースをまとめて" names
 * a time as part of the PROMPT content, not a schedule-change request. Making
 * that impossible in general is not achievable with a deterministic parser,
 * so the design goal is containment, not prevention:
 *   1. Never apply a patch silently — every hit is echoed back with a ★
 *      marker on the changed line(s) (see lib/agent-plan-summary.ts's
 *      summarizeAgentDraftAsText `changedFields` param) so a misread is easy
 *      to spot before it does anything.
 *   2. Never auto-register a patched draft — the caller (hooks/
 *      use-ai-pane-dispatch.ts's dispatch()) keeps `pendingAgentSession.phase`
 *      at `'await-confirm'` after applying a patch, exactly as if nothing had
 *      been said at all; a SEPARATE confirm phrase is still required. See
 *      applyPatchToPendingSession below, which hard-codes this invariant so
 *      the caller cannot accidentally skip it.
 *   3. "Say it again" always works — since nothing is silently applied and
 *      nothing is auto-registered, a wrong patch (or a non-patch that
 *      resembled one) costs the user one more typed correction, never a
 *      wrongly-registered agent.
 *
 * Each field detector below is deliberately narrow (an explicit change-intent
 * shape, not a loose keyword scan) for the same reason #1 above exists to
 * mitigate: the narrower the match, the fewer prompt-content false positives
 * reach the user's screen at all. See each function's own doc comment for its
 * specific false-positive guard.
 *
 * Pure, offline, unit-testable — same convention as lib/agent-nl-parser.ts /
 * lib/agent-slot-fill.ts. No store reads, no RN.
 */
import {
  ParsedAgentDraft,
  parseSchedule,
  detectAction,
  detectAutonomousIntent,
  fmtTime,
  JP_DOW_LABEL,
} from './agent-nl-parser';
import { decodeCron } from './agent-card-cron';
import { encodeAtOneShot, isOneShotSchedule, parseOneShotSchedule } from './agent-oneshot';
import { retoolChainAfterStepPatch, toolChoiceToLabel, type ToolSuggestion } from './agent-tool-router';
import { groupStepsForDisplay, normalizeStep, planParallelGroups } from './agent-orchestration';
import { withStepTool } from './agent-provider-overrides';
import { detectRoleOptOut, dropStepAssignments, revertRoleRouting, roleRoutingConflict } from './agent-role-router';
import type { Agent, AgentOrchestrationStep, ToolChoice } from '@/store/types';
// Type-only: erased at compile time — same "no RN in this pure module"
// convention lib/agent-plan-summary.ts already follows for ConfirmedAgentDraft.
import type { PendingAgentSession } from '@/store/ai-pane-store';

export interface DraftPatchResult {
  patchedDraft: ParsedAgentDraft;
  /** Field names touched by this patch — 'schedule' | 'name' | 'action' |
   *  'autonomous'. Feed straight into summarizeAgentDraftAsText's
   *  changedFields param so the re-posted summary marks exactly these lines. */
  changedFields: string[];
}

/** Convert persisted metadata into the same draft shape used by chat editing. */
export function agentToParsedAgentDraft(agent: Agent): ParsedAgentDraft {
  return {
    name: agent.name,
    prompt: agent.prompt,
    schedule: agent.schedule,
    scheduleConfident: true,
    scheduleLabel: agent.schedule ?? 'Manual only',
    action: agent.action ?? { type: 'draft' },
    tool: agent.tool,
    toolLabel: toolChoiceToLabel(agent.tool),
    autonomous: agent.autonomous,
    memory: agent.memory,
    orchestrationSteps: agent.orchestration?.steps,
    charLimit: agent.orchestration?.charLimit,
    ...(agent.orchestration?.longform ? { longform: true } : {}),
    notificationTrigger: agent.notificationTrigger ?? undefined,
    // 2026-10-30: a registered agent with no schedule and no trigger is a
    // manual-only agent — keep it one when edited (not a run-now one-shot).
    // Continuous mode: an edited loop stays a loop (cooldown / goalCheck kept;
    // the limits are re-filled from defaults only where absent).
    ...(agent.schedule === null && !agent.notificationTrigger && !agent.continuous ? { trigger: 'manual' as const } : {}),
    ...(agent.continuous
      ? {
          continuous: {
            cooldownMs: agent.continuous.cooldownMs,
            ...(agent.continuous.goalCheck ? { goalCheck: true } : {}),
            // Display only (the ¥0 paid-pin note); an edit keeps the budget
            // through mergeContinuousOnEdit, never from this field.
            ...(typeof agent.continuous.dailyBudgetJpy === 'number' && agent.continuous.dailyBudgetJpy > 0 ? { dailyBudgetJpy: agent.continuous.dailyBudgetJpy } : {}),
          },
        }
      : {}),
    rawText: agent.prompt,
  };
}

/** Single decision point for confirm: edit in place, or preserve creation. */
export async function persistAgentDraft<T, C, U>(args: {
  editingAgentId?: string;
  createParams: C;
  updatePartial: U;
  runCommand: (cmd: string) => Promise<string>;
  create: (params: C) => T;
  update: (agentId: string, partial: U, runCommand: (cmd: string) => Promise<string>) => Promise<T | null>;
}): Promise<{ agent: T | null; edited: boolean }> {
  if (args.editingAgentId) {
    return {
      agent: await args.update(args.editingAgentId, args.updatePartial, args.runCommand),
      edited: true,
    };
  }
  return { agent: args.create(args.createParams), edited: false };
}

// ── Schedule patch ──────────────────────────────────────────────────────────

// A bare time-of-day expression with only a short "change it to" filler
// around it, and NOTHING ELSE in the utterance. This is the gate that decides
// whether a non-confident parseSchedule() result (just a suggestedTime, no
// stated frequency) is trusted as a genuine "change the time" request rather
// than a time mentioned as part of unrelated prompt content — the exact
// "9時のニュースをまとめて" false-positive case the module doc comment above
// calls out. Requiring the WHOLE trimmed utterance to match this narrow shape
// (as opposed to searching for the shape anywhere in a longer string) is what
// keeps "9時のニュースをまとめて" out: the "の" right after "9時" is not part
// of this shape's allowed filler set, so the match fails on the FULL string
// and the bare-time merge branch below never fires for it. A full recurring
// restatement ("毎日9時にして") does not need this gate at all — it is caught
// by parseSchedule()'s own `confident: true` branch first (parseSchedule
// scans the whole string for its keywords, unanchored), so this narrow
// bare-time gate is only ever consulted for a genuinely time-only reply.
//
// 2026-07-24 fuzz-sweep finding: the trailing filler alternation required
// either a verb ("して"/"変更して"/…) or the full "でお願いします" phrase, so
// two extremely common terse corrections — a bare "20時で" and a leading
// "やっぱり9時" ("on second thought, 9") — fell through to "no patch" even
// though they are unambiguous time-change replies. Added a bare trailing "で"
// alternative and an optional leading "やっぱり|やっぱ" filler. Both additions
// stay INSIDE the existing whole-string anchor (^…$), so they can only ever
// match when the ENTIRE trimmed utterance is just [やっぱり] + a time + this
// short filler and nothing else — the exact same "must be the whole string"
// containment the "9時のニュースをまとめて" guard above already relies on, so
// this cannot newly false-positive on any longer sentence that happens to
// contain a time.
const JP_BARE_TIME_CHANGE_RE =
  /^(?:やっぱり|やっぱ)?\s*(?:午前|午後|朝|夜|夕方|晩|深夜|昼)?\s*\d{1,2}\s*時\s*(?:半|\d{1,2}\s*分)?\s*(?:に|へ)?\s*(?:して(?:ください)?|変更して(?:ください)?|変えて(?:ください)?|直して(?:ください)?|でお願いします?|お願いします?|で)?$/;
const EN_BARE_TIME_CHANGE_RE =
  /^(?:change\s+(?:it\s+)?to\s+|make\s+it\s+|set\s+(?:it\s+)?to\s+)?(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s+instead)?[.!]?$/i;

function isBareTimeChangeUtterance(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return JP_BARE_TIME_CHANGE_RE.test(trimmed) || EN_BARE_TIME_CHANGE_RE.test(trimmed);
}

/** The subset of ParsedAgentDraft's schedule-related fields a schedule patch
 *  can rewrite. All keys are always present (even when `undefined`) in a
 *  returned patch so Object.assign correctly CLEARS a stale suggestedTime/
 *  suggestedFrequency/scheduleAssumed from the pre-patch draft, not just add
 *  new ones. */
type SchedulePatchFields = Pick<
  ParsedAgentDraft,
  'schedule' | 'scheduleConfident' | 'scheduleLabel' | 'suggestedTime' | 'suggestedFrequency' | 'suggestedDowList' | 'scheduleAssumed' | 'oneShotImplicit'
>;

/**
 * Try to derive a new schedule from a follow-up utterance. Two paths:
 *  (a) parseSchedule(utterance) is itself confident (a full restatement like
 *      "毎日9時にして" or "毎週月曜9時に変更して") — trust it outright, same
 *      as the initial parse would.
 *  (b) parseSchedule found a bare time only (no frequency stated) AND the
 *      utterance is narrowly shaped as JUST a time-change request (see
 *      isBareTimeChangeUtterance) AND the current draft already has a
 *      confident daily/weekly/custom(multi-day) cron to inherit the
 *      frequency from — merge the new time into the EXISTING frequency
 *      (decoded via lib/agent-card-cron.ts's decodeCron, the same codec
 *      AgentConfirmCard/agent-plan-summary already trust) rather than
 *      forcing the user to restate the whole schedule. Interval/hourly/
 *      daily-multi frequencies are deliberately NOT merged here (no single
 *      well-defined "just change the time" meaning for them) — the user
 *      falls back to a full restatement for those, same as before this
 *      module existed.
 * Returns null when neither path applies.
 */
function tryPatchSchedule(draft: ParsedAgentDraft, utterance: string): SchedulePatchFields | null {
  const parsed = parseSchedule(utterance);

  // A bare clock time ("9時にして" / "make it 9") now parses as an IMPLICIT
  // one-shot (lib/agent-oneshot.ts). Against a draft that already carries a
  // recurring cron, the user is changing the TIME of that recurrence, not
  // asking for a one-time run — keep the merge path (b) below for that. And
  // against a draft that is already a one-shot on a specific day ("tomorrow
  // at 8" → "make it 9"), keep that day.
  // An implicit one-shot from anything but a bare "change the time" reply is
  // a time mentioned inside content ("9時のニュースをまとめて") — never a
  // schedule change (the exact false positive isBareTimeChangeUtterance guards).
  if (parsed.oneShotImplicit && !isBareTimeChangeUtterance(utterance)) return null;
  const draftSpec = parseOneShotSchedule(draft.schedule);
  const draftIsRecurring = !!draft.schedule && draft.schedule !== 'once' && !draftSpec;
  const preferRecurringMerge = !!parsed.oneShotImplicit && draftIsRecurring && isBareTimeChangeUtterance(utterance);
  if (parsed.confident && parsed.oneShotImplicit && draftSpec?.kind === 'at' && draftSpec.dayOffset !== null && parsed.suggestedTime) {
    const t = parsed.suggestedTime;
    const schedule = encodeAtOneShot(t.hour, t.minute, draftSpec.dayOffset);
    return {
      schedule,
      scheduleConfident: true,
      scheduleLabel: schedule,
      suggestedTime: t,
      suggestedFrequency: undefined,
      suggestedDowList: undefined,
      scheduleAssumed: undefined,
      oneShotImplicit: undefined,
    };
  }

  if (parsed.confident && !preferRecurringMerge) {
    return {
      schedule: parsed.schedule,
      scheduleConfident: true,
      scheduleLabel: parsed.label,
      suggestedTime: parsed.suggestedTime,
      suggestedFrequency: parsed.suggestedFrequency,
      suggestedDowList: parsed.suggestedDowList,
      scheduleAssumed: parsed.assumedTimeOfDay || undefined,
      oneShotImplicit: parsed.oneShotImplicit || undefined,
    };
  }

  if (
    parsed.suggestedTime &&
    isBareTimeChangeUtterance(utterance) &&
    draftIsRecurring
  ) {
    const decoded = decodeCron(draft.schedule);
    const t = parsed.suggestedTime;
    if (decoded.frequency === 'daily') {
      return {
        schedule: `${t.minute} ${t.hour} * * *`,
        scheduleConfident: true,
        scheduleLabel: `毎日 ${fmtTime(t)}`,
        suggestedTime: t,
        suggestedFrequency: undefined,
        suggestedDowList: undefined,
        scheduleAssumed: undefined,
        oneShotImplicit: undefined,
      };
    }
    if (decoded.frequency === 'weekly' || decoded.frequency === 'custom') {
      const dowField = decoded.dowList || String(decoded.weekday);
      const dayLabel = dowField
        .split(',')
        .map((d) => JP_DOW_LABEL[parseInt(d, 10)] ?? d)
        .join('・');
      return {
        schedule: `${t.minute} ${t.hour} * * ${dowField}`,
        scheduleConfident: true,
        scheduleLabel: `毎週${dayLabel} ${fmtTime(t)}`,
        suggestedTime: t,
        suggestedFrequency: undefined,
        suggestedDowList: undefined,
        scheduleAssumed: undefined,
        oneShotImplicit: undefined,
      };
    }
    // interval / hourly / daily-multi: no single well-defined "just the
    // time" merge — fall through to null (no patch) below.
  }

  return null;
}

// ── Name patch ───────────────────────────────────────────────────────────

// "名前は◯◯にして" / "タイトルを◯◯に" / "エージェント名を◯◯に変更して" — an
// explicit rename marker (名前/タイトル/エージェント名/名称) followed by the
// new name, ending in a "change to" verb (に/にして/に変更して/に変えて) OR a
// polite request filler (でお願いします), immediately before a clause
// boundary (、。, or end of string) so a rename clause embedded earlier in a
// longer multi-field utterance ("名前は◯◯にして、9時にして") is still
// recognized (the lookahead, not a hard `$` anchor, is what makes that work).
//
// 2026-07-24 fuzz-sweep finding: the capture group used to be an unrestricted
// lazy `(.+?)`, which is free to cross a 、/, that appears BEFORE the actual
// rename verb — e.g. "名前はそのままで、9時にしてください" (intent: "leave
// the name alone, just change the time") lazily matched all the way out to
// the "9時に" ending and captured "そのままで、9時" as if THAT were the new
// name, silently renaming the agent to garbage while also (in the un-narrowed
// version) never even reaching the time correction the user actually asked
// for. Restricting the capture to `[^、,]+?` (no comma character permitted
// INSIDE the captured span) makes a rename clause stop at the first clause
// boundary the way every other field detector in this module already
// does — a real name essentially never needs a bare 、/, before the change
// verb, so this can only narrow which utterances match, never widen it.
const NAME_PATCH_JP_RE =
  /(?:名前|タイトル|エージェント名|名称)\s*(?:は|を)?\s*[「『]?([^、,]+?)[」』]?\s*(?:に(?:して(?:ください)?|変更して(?:ください)?|変えて(?:ください)?)?|でお願いします?)(?=[、。,]|$)/;
const NAME_PATCH_EN_RE =
  /\b(?:rename(?:\s+it)?\s+to|name\s+it|call\s+it|set\s+(?:the\s+)?name\s+to|title\s+it)\s+["']?(.+?)["']?(?=[,.!]|$)/i;

// 2026-07-24 fuzz-sweep finding (companion to the comma-narrowing above): even
// WITHOUT a comma in play, "名前はそのままでお願いします" ("please leave the
// name as it is") still hits the marker+ending shape and captures the literal
// placeholder word "そのまま" ("as-is"/"unchanged") as if it were the actual
// new name — the opposite of the user's stated intent. Same for "名前は変え
// ずに9時にして" ("without changing the name, make it 9") — the capture
// includes the trailing time fragment too ("変えずに9時"), so a plain equals
// check isn't enough; the guard below matches these as a PREFIX instead (^,
// no trailing $) so any capture that STARTS with one of these "leave it
// alone" markers is rejected regardless of what (if anything) follows. This
// stays narrowing/low-risk because every listed phrase is a negation/state-
// preservation word, never a plausible leading word of an actual new agent
// name (real names in this app are topics — "株価チェック", "ニュースまとめ"
// — never literally "そのまま…"/"変えずに…"/"same…"), and the EN alternatives
// are \b-bounded so they can't reject an unrelated name that merely starts
// with the same letters (e.g. "Sameday Digest" still passes — verified).
const NAME_PATCH_NO_CHANGE_PLACEHOLDER_RE =
  /^(?:その\s*まま|元\s*の\s*まま|変えな(?:い|くて)|変えずに?|\bsame\b|\bas[- ]?is\b|\bunchanged\b|\bno\s+change\b)/i;

/** Extract a new display name from a "rename it to X" style utterance.
 *  Returns null when no such marker is present, the captured name is
 *  empty/implausibly long (guards against a runaway lazy match swallowing an
 *  entire unrelated sentence when no clause boundary follows), or the
 *  capture is one of the "leave it as-is" placeholder phrases above (a
 *  negative statement about the name, not a new name). */
function tryPatchName(text: string): string | null {
  const jp = text.match(NAME_PATCH_JP_RE);
  if (jp?.[1]) {
    const name = jp[1].trim();
    if (name.length > 0 && name.length <= 40 && !NAME_PATCH_NO_CHANGE_PLACEHOLDER_RE.test(name)) return name;
  }
  const en = text.match(NAME_PATCH_EN_RE);
  if (en?.[1]) {
    const name = en[1].trim();
    if (name.length > 0 && name.length <= 40 && !NAME_PATCH_NO_CHANGE_PLACEHOLDER_RE.test(name)) return name;
  }
  return null;
}

// ── Action-type patch ───────────────────────────────────────────────────

// Same literal draft-keyword check detectAction() itself uses for its own
// explicit 'draft' branch (lib/agent-nl-parser.ts) — duplicated verbatim
// (not imported; it's a private module-level const there) ONLY to answer the
// narrow question "did detectAction's 'draft' result come from an EXPLICIT
// keyword, or from its silent default-to-draft fallback", which detectAction's
// return value alone can't distinguish. See tryPatchAction's doc comment for
// why that distinction matters.
const EXPLICIT_DRAFT_KEYWORD_RE = /ドラフト|下書き|\bdraft\b/i;

/**
 * Try to detect an explicit action-type change ("通知でいいや" → notify,
 * "ファイル保存で" → draft, "Webhookを呼んで" → webhook, …) by reusing
 * lib/agent-nl-parser.ts's own detectAction() — the exact same detector the
 * initial parse uses, so a patch can never disagree with what a fresh
 * utterance containing the same words would have produced.
 *
 * detectAction() DEFAULTS to `{ type: 'draft' }` when nothing else matches —
 * which means calling it on a totally unrelated follow-up ("9時にして", "了
 * 解", …) would otherwise ALWAYS look like "an explicit change to draft" and
 * silently downgrade e.g. a `notify` action on every unrelated reply. Guard:
 * a 'draft' result is only trusted when the EXPLICIT draft keyword regex
 * above actually matched — every OTHER action type detectAction() can return
 * (webhook/cli/notify) only ever comes from one of its own explicit
 * keyword/URL branches, never a silent default, so those
 * are trusted unconditionally.
 */
function tryPatchAction(draft: ParsedAgentDraft, text: string): ParsedAgentDraft['action'] | null {
  // An article pipeline only ever saves a draft (the executor refuses anything
  // else too).
  if (draft.longform) return null;
  const detected = detectAction(text);
  const isExplicitHit = detected.type !== 'draft' || EXPLICIT_DRAFT_KEYWORD_RE.test(text);
  if (!isExplicitHit) return null;
  if (detected.type === draft.action.type) return null; // no actual change
  return detected;
}

// ── Autonomous-toggle patch ─────────────────────────────────────────────

/**
 * Try to detect an explicit "run without approval" turn-ON request, via
 * lib/agent-nl-parser.ts's own detectAutonomousIntent() — same detector the
 * initial parse uses. Only a `true` result is ever trusted: detectAutonomousIntent
 * returns `false` for BOTH "no autonomous language at all" (the overwhelming
 * majority of replies) and "explicitly negated" ("承認なしでは送信しないで"),
 * and neither of those should silently flip an already-true autonomous flag
 * back off — there is no safe way to tell them apart from `false` alone, so
 * turning autonomous OFF via this patch mechanism is out of scope (same "no
 * silent downgrade of a set-once field" caution as tryPatchAction above).
 */
function tryPatchAutonomous(draft: ParsedAgentDraft, text: string): boolean | null {
  if (draft.autonomous === true) return null; // already on — nothing to change
  if (draft.longform) return null; // an article pipeline stays non-autonomous
  return detectAutonomousIntent(text) === true ? true : null;
}

// ── Step provider patch (「2番目をCodexで」/「全部ローカルで」) ─────────────────

// DEFERRED.md「タスクごとのプロバイダを自由に指定・途中で変更する」: change which
// provider runs a step by talking. The grammar is anchored to the WHOLE
// utterance (step reference + provider + a short "do it with" ending and
// nothing else), the same containment the bare-time gate above relies on, so
// a sentence that merely mentions a provider ("Geminiのニュースをまとめて")
// never patches anything. A reference that does not resolve to exactly the
// step(s) it names (out-of-range ordinal, a keyword matching 0 or 2+ steps)
// patches nothing.

type ProviderToken = ToolChoice;

const PROVIDER_JA_SRC =
  'ローカル\\s*(?:LLM|エルエルエム)?|local\\s*llm|local|パープレ(?:キシティ)?|perplexity|codex|コーデックス|gemini|ジェミニ|cerebras|セレブラス|groq|グロック|claude(?:\\s*code)?|クロード(?:\\s*コード)?|自動|おまかせ|お任せ|オート|auto';
const STEP_PROVIDER_JA_RE = new RegExp(
  `^(?:やっぱり|やっぱ)?\\s*(.*?)\\s*(は|を|も)?\\s*(${PROVIDER_JA_SRC})\\s*(?:で|に|を使って)\\s*(?:して|変えて|変更して|やって|実行して|動かして|お願い(?:します)?|頼む|頼みます)?\\s*(?:ください|下さい)?\\s*[。．.!！]?$`,
  'i',
);
const PROVIDER_EN_SRC = 'local(?:\\s+llm|\\s+model)?|locally|perplexity|codex|gemini|cerebras|groq|claude(?:\\s+code)?|auto(?:matic)?';
const STEP_PROVIDER_EN_RE = new RegExp(
  `^(?:please\\s+)?(?:(?:make|set|switch|change|move|put|run|do)\\s+)?(.+?)\\s+(?:(?:to|with|on|via|using|in)\\s+)?(?:the\\s+)?(${PROVIDER_EN_SRC})(?:\\s+instead)?(?:\\s+please)?[.!]?$`,
  'i',
);
const STEP_PROVIDER_EN_USE_FOR_RE = new RegExp(
  `^(?:please\\s+)?use\\s+(?:the\\s+)?(${PROVIDER_EN_SRC})\\s+for\\s+(.+?)(?:\\s+instead)?[.!]?$`,
  'i',
);

function providerToken(raw: string): ProviderToken | null {
  const s = raw.trim().toLowerCase();
  if (/^(?:ローカル|local)/i.test(s)) return { type: 'local' };
  if (/^(?:パープレ|perplexity)/.test(s)) return { type: 'perplexity' };
  if (/^(?:codex|コーデックス)$/.test(s)) return { type: 'cli', cli: 'codex' };
  if (/^(?:gemini|ジェミニ)$/.test(s)) return { type: 'gemini-api' };
  if (/^(?:cerebras|セレブラス)$/.test(s)) return { type: 'cerebras' };
  if (/^(?:groq|グロック)$/.test(s)) return { type: 'groq' };
  // Claude glibc S4: Claude Code is a CLI worker like Codex.
  if (/^(?:claude|クロード)/.test(s)) return { type: 'cli', cli: 'claude' };
  if (/^(?:自動|おまかせ|お任せ|オート|auto)/.test(s)) return { type: 'auto' };
  return null;
}

type StepRef =
  | { kind: 'all' }
  | { kind: 'ordinal'; n: number }
  | { kind: 'last' }
  | { kind: 'parallel'; n: number }
  | { kind: 'keyword'; keyword: string };

const KANJI_DIGITS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const EN_ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };

function parseCount(raw: string): number {
  const ascii = raw.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  if (/^\d{1,2}$/.test(ascii)) return parseInt(ascii, 10);
  if (/^\d{1,2}(?:st|nd|rd|th)$/i.test(ascii)) return parseInt(ascii, 10);
  if (EN_ORDINALS[ascii.toLowerCase()]) return EN_ORDINALS[ascii.toLowerCase()];
  if (raw === '十') return 10;
  if (/^十[一-九]$/.test(raw)) return 10 + KANJI_DIGITS[raw[1]];
  return KANJI_DIGITS[raw] ?? 0;
}

const JA_NUM = '[0-9０-９]{1,2}|[一二三四五六七八九十]{1,2}';
const JA_STEP_NOUN = '(?:の\\s*(?:ステップ|手順|タスク|処理|作業))?';
const JA_REF_ALL = /^(?:全部|全て|すべて|ぜんぶ|全ステップ)(?:の\s*(?:ステップ|手順|タスク|処理|作業))?$/;
const JA_REF_PARALLEL = new RegExp(`^(?:並列|パラレル|並行)(?:の|で)?\\s*(${JA_NUM})\\s*(?:番目|つ目|個目)${JA_STEP_NOUN}$`);
const JA_REF_ORDINAL = new RegExp(`^(${JA_NUM})\\s*(?:番目|つ目|個目)${JA_STEP_NOUN}$`);
const JA_REF_STEP_N = new RegExp(`^(?:ステップ|手順)\\s*(${JA_NUM})$`);
const JA_REF_FIRST_LAST = new RegExp(`^(最初|最後)${JA_STEP_NOUN}$`);
const JA_REF_KEYWORD = /^(.{1,20}?)\s*(?:の|する)\s*(?:ステップ|手順|ところ|部分|処理|タスク|作業)$/;
const EN_ORD = '(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\\d{1,2}(?:st|nd|rd|th))';
const EN_REF_ALL = /^(?:all|everything|every\s+step|all\s+(?:the\s+)?steps|all\s+of\s+(?:them|it)|it\s+all)$/i;
const EN_REF_PARALLEL = new RegExp(`^(?:the\\s+)?(${EN_ORD})\\s+parallel\\s+(?:step|branch|one|task)$`, 'i');
const EN_REF_ORDINAL = new RegExp(`^(?:the\\s+)?(${EN_ORD})\\s+(?:step|one|task)$`, 'i');
const EN_REF_STEP_N = /^step\s+(\d{1,2})$/i;
const EN_REF_LAST = /^(?:the\s+)?last\s+(?:step|one|task)$/i;
const EN_REF_KEYWORD = /^(?:the\s+)?(.{1,30}?)\s+step$/i;

function parseStepRefJa(ref: string): StepRef | null {
  const r = ref.trim();
  if (!r) return null;
  if (JA_REF_ALL.test(r)) return { kind: 'all' };
  let m = r.match(JA_REF_PARALLEL);
  if (m) return { kind: 'parallel', n: parseCount(m[1]) };
  m = r.match(JA_REF_ORDINAL) ?? r.match(JA_REF_STEP_N);
  if (m) return { kind: 'ordinal', n: parseCount(m[1]) };
  m = r.match(JA_REF_FIRST_LAST);
  if (m) return m[1] === '最後' ? { kind: 'last' } : { kind: 'ordinal', n: 1 };
  // A keyword needs a step noun (「要約のステップ」) — a bare 「<word>は」 is far
  // too often ordinary speech (「今日はローカルでお願い」).
  m = r.match(JA_REF_KEYWORD);
  if (m) return { kind: 'keyword', keyword: m[1].trim() };
  return null;
}

function parseStepRefEn(ref: string): StepRef | null {
  const r = ref.trim();
  if (!r) return null;
  if (EN_REF_ALL.test(r)) return { kind: 'all' };
  let m = r.match(EN_REF_PARALLEL);
  if (m) return { kind: 'parallel', n: parseCount(m[1]) };
  if (EN_REF_LAST.test(r)) return { kind: 'last' };
  m = r.match(EN_REF_ORDINAL) ?? r.match(EN_REF_STEP_N);
  if (m) return { kind: 'ordinal', n: parseCount(m[1]) };
  m = r.match(EN_REF_KEYWORD);
  if (m && !/^(?:this|that|next|current)$/i.test(m[1].trim())) return { kind: 'keyword', keyword: m[1].trim() };
  return null;
}

function parseStepProviderRequest(text: string): { ref: StepRef; provider: ProviderToken } | null {
  const t = text.trim();
  if (!t || t.length > 80) return null;
  const ja = t.match(STEP_PROVIDER_JA_RE);
  if (ja) {
    const provider = providerToken(ja[3]);
    const ref = provider ? parseStepRefJa(ja[1]) : null;
    if (provider && ref) return { ref, provider };
  }
  const useFor = t.match(STEP_PROVIDER_EN_USE_FOR_RE);
  if (useFor) {
    const provider = providerToken(useFor[1]);
    const ref = provider ? parseStepRefEn(useFor[2]) : null;
    if (provider && ref) return { ref, provider };
  }
  const en = t.match(STEP_PROVIDER_EN_RE);
  if (en) {
    const provider = providerToken(en[2]);
    const ref = provider ? parseStepRefEn(en[1]) : null;
    if (provider && ref) return { ref, provider };
  }
  return null;
}

function stepInstruction(step: string | AgentOrchestrationStep): string {
  return typeof step === 'string' ? step : step.instruction ?? '';
}

// Mirrors lib/agent-orchestration.ts ACTION_LIKE_CLAUSE_RE (not exported): a
// step that sends / posts / saves / notifies is never given a model provider
// by a blanket 「全部…で」.
const ACTION_LIKE_STEP_RE =
  /投稿|ポスト|つぶや|呟|シェア|共有|送信|送っ|送る|送り|転送|通知|お知らせ|保存|書き出|アップロード|webhook|ウェブフック|https?:\/\/|\b(?:post|tweet|send|share|notify|save|upload|publish|email|mail)\b/i;

/**
 * Step indices `ref` names. Ordinals (「N番目」, "step N", 「最初」「最後」) are
 * SUMMARY LINES — the summary shows one effective parallel group as ONE line
 * (groupStepsForDisplay), so 「2番目」 is whatever the user sees as line 2; a
 * line that is a parallel group is 'ambiguous' (ask 「並列のN番目」). 「並列の
 * N番目」 is the N-th step among the effective parallel members, in order.
 * null = does not resolve.
 */
function resolveStepRef(
  steps: ReadonlyArray<string | AgentOrchestrationStep>,
  ref: StepRef,
): number[] | { ambiguousLine: number } | null {
  switch (ref.kind) {
    case 'all':
      return steps.map((_, i) => i);
    case 'last':
      return steps.length ? [steps.length - 1] : null;
    case 'ordinal': {
      const lines = summaryLineSteps(steps);
      if (ref.n < 1 || ref.n > lines.length) return null;
      const line = lines[ref.n - 1];
      return isParallelLine(steps, line) ? { ambiguousLine: ref.n } : line;
    }
    case 'parallel': {
      const groups = planParallelGroups(steps.map(normalizeStep)).group;
      const members = steps.map((_, i) => i).filter((i) => groups[i] !== undefined);
      return ref.n >= 1 && ref.n <= members.length ? [members[ref.n - 1]] : null;
    }
    case 'keyword': {
      const kw = ref.keyword.toLowerCase();
      if (!kw) return null;
      const hits = steps.map((s, i) => (stepInstruction(s).toLowerCase().includes(kw) ? i : -1)).filter((i) => i >= 0);
      return hits.length === 1 ? hits : null;
    }
  }
}

function toolKey(tool: ToolChoice | undefined): string {
  return tool && tool.type !== 'auto' ? JSON.stringify(tool) : '';
}

/** Original step indices per summary line (a parallel line holds several).
 *  Agent roles Inc B: a review → revise loop's revise / later-round review steps
 *  have no summary line of their own — each joins the visible line of the
 *  step with the same role before it (the implement line / the round-1
 *  review line), so 「2番目をローカルで」 re-engines every round of it. */
export function summaryLineSteps(steps: ReadonlyArray<string | AgentOrchestrationStep>): number[][] {
  let next = 0;
  const lines = groupStepsForDisplay(steps).entries.map((entry) => entry.items.map(() => next++));
  const step = (i: number) => (typeof steps[i] === 'string' ? undefined : (steps[i] as AgentOrchestrationStep));
  const hidden = (i: number) => {
    const h = step(i)?.handoff;
    return !!h && (h.kind === 'revise' || (h.kind === 'review' && h.round >= 2));
  };
  if (!steps.some((_, i) => hidden(i))) return lines;
  const visible = lines.filter((l) => !(l.length === 1 && hidden(l[0])));
  for (const l of lines) {
    if (!(l.length === 1 && hidden(l[0]))) continue;
    const i = l[0];
    // Follow `of[0]` (the previous round of the same work) to the visible
    // step the loop started from: revise → implement, review r2 → review r1.
    let root = i;
    for (let guard = 0; guard < steps.length && hidden(root); guard++) {
      const prev = step(root)?.handoff?.of[0];
      if (typeof prev !== 'number' || prev >= root) break;
      root = prev;
    }
    const host = hidden(root) ? undefined : visible.find((v) => v.length >= 1 && v[0] === root);
    if (host) host.push(i);
    else visible.push(l); // no host line: keep it addressable on its own
  }
  return visible.sort((a, b) => a[0] - b[0]);
}

/** true when a summary line is an effective parallel group (vs a loop line). */
function isParallelLine(steps: ReadonlyArray<string | AgentOrchestrationStep>, line: readonly number[]): boolean {
  const groups = planParallelGroups(steps.map(normalizeStep)).group;
  return line.length > 1 && groups[line[0]] !== undefined;
}

/** The summary line (1-based) that shows step `index`. */
export function summaryLineOfStep(steps: ReadonlyArray<string | AgentOrchestrationStep>, index: number): number {
  const line = summaryLineSteps(steps).findIndex((members) => members.includes(index));
  return line >= 0 ? line + 1 : index + 1;
}

interface StepToolPatch {
  orchestrationSteps?: Array<string | AgentOrchestrationStep>;
  tool?: ToolChoice;
  /** New agent-level tool of a chain whose explicit CLI no longer applies. */
  chainTool?: ToolSuggestion;
  changedFields: string[];
}

export type StepProviderNotice = { kind: 'unsupported'; provider: string } | { kind: 'ambiguous'; line: number };

/**
 * The step provider change `text` asks for, against `draft`. Orchestrated
 * drafts patch step pins (`step:<index>` changed fields; 'auto' clears a pin;
 * an api-call step is never given a model provider). A single-step draft takes
 * 「全部」/「1番目」/「最後」 as its agent-level tool ('tool' changed field).
 * 'unsupported' = a provider this device cannot run (none today; Claude Code
 * became a CLI worker in Claude glibc S4).
 */
export function tryPatchStepTools(
  draft: ParsedAgentDraft,
  text: string,
): StepToolPatch | { notice: StepProviderNotice } | null {
  const req = parseStepProviderRequest(text);
  if (!req) return null;
  // An article pipeline has no CLI step (the executor refuses one too).
  if (draft.longform && req.provider.type === 'cli') return { changedFields: [] };
  const steps = draft.orchestrationSteps ?? [];
  if (steps.length >= 2) {
    const resolved = resolveStepRef(steps, req.ref);
    if (!resolved) return { changedFields: [] };
    if (!Array.isArray(resolved)) return { notice: { kind: 'ambiguous', line: resolved.ambiguousLine } };
    const indices = resolved;
    const tool = req.provider;
    const changedFields: string[] = [];
    const next = steps.map((step, i) => {
      if (!indices.includes(i)) return step;
      if (typeof step !== 'string' && (step.apiCall || step.local)) return step;
      // 「全部Codexで」 never pins a send / post / save / notify step.
      if (req.ref.kind === 'all' && tool.type !== 'auto' && ACTION_LIKE_STEP_RE.test(stepInstruction(step))) return step;
      const current = typeof step === 'string' ? undefined : step.tool;
      if (toolKey(current) === toolKey(tool)) return step;
      changedFields.push(`step:${i}`);
      // Agent roles (WP3): overriding a role step's engine drops its role
      // (the role's instructions were written for its own engine).
      if (typeof step !== 'string' && step.role) {
        const { role: _role, ...rest } = step;
        void _role;
        if (tool.type === 'auto') delete rest.toolPinned;
        return withStepTool(rest, tool);
      }
      return withStepTool(step, tool);
    });
    // The agent-level tool runs the unpinned steps: an explicit CLI there must
    // follow the switch, or "all with Gemini" would leave them on Codex.
    const chainTool = retoolChainAfterStepPatch(draft, next, req.ref.kind === 'all' ? tool : undefined);
    if (chainTool && !changedFields.length) changedFields.push('tool');
    return changedFields.length
      ? { orchestrationSteps: next, changedFields, ...(chainTool ? { chainTool } : {}) }
      : { changedFields: [] };
  }
  const single =
    req.ref.kind === 'all' || req.ref.kind === 'last' || (req.ref.kind === 'ordinal' && req.ref.n === 1);
  if (!single) return { changedFields: [] };
  if (toolKey(draft.tool) === toolKey(req.provider)) return { changedFields: [] };
  return { tool: req.provider, changedFields: ['tool'] };
}

/** A step-provider edit that patches nothing but deserves a reply: a provider
 *  this device cannot run yet (Claude Code), or 「N番目」 naming a summary line
 *  that is a parallel group (ask which member). The caller says so. */
export function detectStepProviderNotice(draft: ParsedAgentDraft, utterance: string): StepProviderNotice | null {
  const text = utterance.trim();
  if (!text || text.startsWith('@')) return null;
  const r = tryPatchStepTools(draft, text);
  return r && 'notice' in r ? r.notice : null;
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Apply whatever field-level patches `utterance` implies to `draft`. Runs
 * every detector (schedule / name / action / autonomous) independently, so a
 * single utterance naming more than one field ("名前は株価まとめにして、毎日
 * 9時に実行して") patches all of them at once. Returns null when NONE of the
 * detectors found anything to change — the caller should fall back to its
 * existing "登録待ちの下書きがあります" guidance in that case, exactly as if
 * this function didn't exist.
 *
 * Pure: never mutates `draft`, never registers anything, never decides
 * confirm/cancel. See the module doc comment's safety design — the CALLER is
 * responsible for keeping the surrounding session in `await-confirm` after
 * applying a patch (see applyPatchToPendingSession below for the version of
 * that contract hooks/use-ai-pane-dispatch.ts should actually call).
 */
export function applyDraftPatch(draft: ParsedAgentDraft, utterance: string): DraftPatchResult | null {
  const text = utterance.trim();
  if (!text) return null;
  // "@…" is this project's established "fresh command, not a reply to
  // whatever is pending" marker (same precedent as pendingAgentSession's own
  // "@" branch in hooks/use-ai-pane-dispatch.ts and this module's OWN
  // applyCorrectionToJustRegisteredAgent below, which already guards this
  // exact case). applyCorrectionToJustRegisteredAgent enforces it itself;
  // applyPatchToPendingSession previously relied ENTIRELY on its caller to
  // filter "@…" out first — today that caller does, but nothing in this
  // module stopped a fresh "@agent 名前は◯◯にして"-shaped command from being
  // misread as a literal rename patch if ever called directly or from a
  // future call site that forgot the same guard (confirmed via direct call:
  // applyDraftPatch(draft, '@agent 名前は株価まとめにして') renamed the draft
  // before this fix). Hoisting the check here, additive/narrowing only (it
  // can only turn an existing match into `null`, never the reverse), closes
  // that gap for both of this module's public entry points at once.
  if (text.startsWith('@')) return null;

  // Agent roles (WP3): "without roles" / 「ロールなしで」 on a routed draft
  // restores the draft as it was before routing (other patches stay).
  if (draft.roleRouting && detectRoleOptOut(text)) {
    return { patchedDraft: revertRoleRouting(draft), changedFields: ['roleRouting'] };
  }

  // Step provider edit: the grammar is whole-utterance, so when it matches it
  // is the ONLY thing this reply says — no other detector runs (「2番目を
  // Codexで」 must never also read as an action / schedule change).
  const stepToolsRaw = tryPatchStepTools(draft, text);
  if (stepToolsRaw && 'notice' in stepToolsRaw) return null;
  const stepTools = stepToolsRaw as StepToolPatch | null;
  if (stepTools && stepTools.changedFields.length === 0) return null;
  if (stepTools) {
    // A single-step routed agent's engine change drops the role entirely
    // (its prompt carried the role block for the old engine).
    let patchedDraft: ParsedAgentDraft = stepTools.tool && draft.roleRouting ? revertRoleRouting(draft) : { ...draft };
    if (stepTools.orchestrationSteps) {
      patchedDraft.orchestrationSteps = stepTools.orchestrationSteps;
      const overridden = stepTools.changedFields
        .map((f) => (f.startsWith('step:') ? Number(f.slice(5)) : NaN))
        .filter((n) => Number.isInteger(n));
      patchedDraft = dropStepAssignments(patchedDraft, overridden);
    }
    if (stepTools.tool) {
      patchedDraft.tool = stepTools.tool;
      patchedDraft.toolLabel = toolChoiceToLabel(stepTools.tool);
      patchedDraft.toolExplicit = stepTools.tool.type !== 'auto' || undefined;
      patchedDraft.toolPatched = true;
    }
    if (stepTools.chainTool) {
      patchedDraft.tool = stepTools.chainTool.tool;
      patchedDraft.toolLabel = stepTools.chainTool.label ?? toolChoiceToLabel(stepTools.chainTool.tool);
      patchedDraft.toolExplicit = stepTools.chainTool.explicit || undefined;
      patchedDraft.toolPatched = true;
    }
    return { patchedDraft, changedFields: stepTools.changedFields };
  }

  const changedFields: string[] = [];
  const patched: ParsedAgentDraft = { ...draft };

  const schedulePatch = tryPatchSchedule(draft, text);
  if (schedulePatch) {
    Object.assign(patched, schedulePatch);
    changedFields.push('schedule');
  }

  const namePatch = tryPatchName(text);
  if (namePatch && namePatch !== draft.name) {
    patched.name = namePatch;
    changedFields.push('name');
  }

  const actionPatch = tryPatchAction(draft, text);
  if (actionPatch) {
    patched.action = actionPatch;
    // The old actionCaveat (e.g. a "LINE posting not supported yet" note, or
    // a "register a social connector first" note) almost certainly no longer
    // applies to the NEW action type — drop it rather than leave a stale
    // caveat attached to an action it wasn't computed for. A fresh caveat
    // for the new action type is out of scope for this lightweight patch
    // (matches the module's "don't over-engineer" scope boundary); the
    // confirm-time summary will simply show the new action with no caveat.
    patched.actionCaveat = undefined;
    changedFields.push('action');
  }

  const autonomousPatch = tryPatchAutonomous(draft, text);
  if (autonomousPatch !== null) {
    patched.autonomous = autonomousPatch;
    changedFields.push('autonomous');
  }

  if (changedFields.length === 0) return null;
  // Agent roles (WP3): a schedule / autonomy change that makes the routed
  // agent unattended with Codex / Claude Code roles (or autonomous) can't
  // keep its routing — restore the unrouted steps, said by the ★ line.
  if (roleRoutingConflict(patched)) {
    return { patchedDraft: revertRoleRouting(patched), changedFields: [...changedFields, 'roleRouting'] };
  }
  return { patchedDraft: patched, changedFields };
}

export interface PendingSessionPatchResult {
  session: PendingAgentSession;
  changedFields: string[];
  /** true when the utterance resolved to parseSchedule's 'once' ("run now")
   *  sentinel WHILE the pending draft already had a real recurring schedule
   *  to protect — mirrors RegisteredAgentCorrectionResult.runNowRequested
   *  below (added 2026-07-27 for the already-registered correction window;
   *  see that field's doc comment and applyCorrectionToJustRegisteredAgent's
   *  "bug fix" writeup for the shared root cause). When true, 'schedule' is
   *  deliberately EXCLUDED from `changedFields` and `session.draft` keeps the
   *  ORIGINAL recurring schedule; `session.draft.runOnceOnConfirm` is also
   *  set to `true` (see ParsedAgentDraft's doc comment) so that whichever
   *  confirm path the user eventually takes fires one ADDITIONAL runAgentNow
   *  right after registration, without ever touching the persisted cron. */
  runNowRequested: boolean;
}

/**
 * hooks/use-ai-pane-dispatch.ts's ONE call site for applying a patch to a
 * live `pendingAgentSession` — deliberately hard-codes `phase: 'await-confirm'`
 * on the returned session regardless of what applyDraftPatch found, so the
 * hard "never auto-register a patched draft" invariant (module doc comment,
 * point 2) cannot be accidentally dropped at a future call site: nothing
 * short of a SEPARATE, subsequent confirm-phrase reply can ever register the
 * patched draft, no matter what requireRegistrationConfirm/autonomous default
 * is in effect. `createdAt` is refreshed the same way the existing
 * neither-confirm-nor-cancel re-ask branch already does, so a patch reply
 * also resets the session's staleness clock. Returns null (session
 * untouched) when applyDraftPatch found nothing to change, so the caller can
 * fall through to its existing guidance branch unchanged.
 *
 * bug fix (2026-07-28, docs/superpowers/DEFERRED.md's "「今」/「今すぐ」が
 * 保留下書きへのパッチ・登録済みエージェントへの補正として schedule:'once' を
 * 無条件に信頼する" entry): this function used to trust ANY confident
 * parseSchedule() result from applyDraftPatch outright — including a bare
 * "今"/"今すぐ" resolving to the 'once' ("run now") sentinel — even when
 * `session.draft.schedule` already carried a real recurring cron (e.g. a
 * multi-turn draft that already resolved "毎週月曜の朝に…" to a weekly
 * schedule, still sitting in await-confirm; or a Sidebar edit session whose
 * draft was seeded from an already-registered agent's real cron). A
 * conversational "今" sent for ANY reason while that draft was still pending
 * — including one meant for a completely different question — would
 * silently overwrite the recurring schedule with a one-shot the moment the
 * draft was eventually confirmed. 2026-07-27's fix already closed the
 * identically-shaped gap for the ALREADY-REGISTERED correction window
 * (applyCorrectionToJustRegisteredAgent below); this closes the same gap one
 * layer earlier, for a draft that has not been registered yet at all, for
 * consistency.
 *
 * Fix: mirrors applyCorrectionToJustRegisteredAgent's own guard exactly —
 * when the patch resolves to 'once' AND `session.draft.schedule` is already
 * a real (non-null, non-'once') recurring cron, 'schedule' is stripped back
 * out of `changedFields` and the returned draft's schedule-related fields are
 * reverted to the session's ORIGINAL values, so a re-posted summary never
 * shows a misleading "★実行タイミング: 今すぐ" line while the real cron
 * survives unchanged. `runNowRequested` is set instead, and the returned
 * draft carries `runOnceOnConfirm: true` (see ParsedAgentDraft) so the intent
 * is not lost — it survives all the way to confirmAgentDraft via
 * draftToConfirmedAgentDraft/ConfirmedAgentDraft, which fires the additional
 * run right after this draft is eventually registered. When
 * `session.draft.schedule` has NO real schedule to protect yet (still
 * null/manual, or already 'once'), the patch proceeds exactly as before —
 * there is nothing destructive to guard against, and this is also the shape
 * a legitimate still-unregistered draft's very FIRST "今" reply needs (e.g.
 * answering the initial "いつ実行しますか？" slot-fill question with "今" —
 * that resolves to a one-shot 'once' schedule exactly as before this fix,
 * since there is no pre-existing recurring schedule for this guard to
 * protect).
 */
export function applyPatchToPendingSession(
  session: PendingAgentSession,
  utterance: string,
): PendingSessionPatchResult | null {
  const result = applyDraftPatch(session.draft, utterance);
  if (!result) return null;

  // See the "bug fix" doc comment above — this is the guard that keeps a
  // "今"/"今すぐ" reply from silently wiping the pending draft's own
  // already-recurring schedule instead of just flagging a run-now-on-confirm
  // intent that leaves the schedule alone.
  const scheduleWouldWipeRecurring =
    result.changedFields.includes('schedule') &&
    result.patchedDraft.schedule === 'once' &&
    !!session.draft.schedule &&
    session.draft.schedule !== 'once' &&
    // A pending ONE-SHOT ("5分後に…") is not a recurrence to protect: "今すぐ"
    // replaces it with run-now. Keeping it AND flagging runOnceOnConfirm would
    // run the agent twice (now, and again at the one-shot instant).
    !isOneShotSchedule(session.draft.schedule);

  const patchedDraft: ParsedAgentDraft = scheduleWouldWipeRecurring
    ? {
        ...result.patchedDraft,
        schedule: session.draft.schedule,
        scheduleConfident: session.draft.scheduleConfident,
        scheduleLabel: session.draft.scheduleLabel,
        suggestedTime: session.draft.suggestedTime,
        suggestedFrequency: session.draft.suggestedFrequency,
        suggestedDowList: session.draft.suggestedDowList,
        scheduleAssumed: session.draft.scheduleAssumed,
        runOnceOnConfirm: true,
      }
    : result.patchedDraft;
  const changedFields = scheduleWouldWipeRecurring
    ? result.changedFields.filter((field) => field !== 'schedule')
    : result.changedFields;

  return {
    session: {
      ...session,
      draft: patchedDraft,
      phase: 'await-confirm',
      createdAt: Date.now(),
    },
    changedFields,
    runNowRequested: scheduleWouldWipeRecurring,
  };
}

/** Partial<Agent>-shaped subset applyCorrectionToJustRegisteredAgent can fill
 *  in without any external input. Deliberately excludes `autonomous` (an
 *  autonomous-toggle correction also needs a tool/runOn recompute — see
 *  resolveAutonomousFinalTool in lib/agent-tool-router.ts — which needs live
 *  settings, specifically cloud consent, that this pure module has no
 *  business reading; see the doc comment below). Typed loosely (not
 *  `Partial<Agent>` from '@/store/types') to avoid pulling a heavier,
 *  RN-adjacent type graph into this "no RN" module for 3 fields. */
export interface RegisteredAgentPatch {
  schedule?: string | null;
  name?: string;
  action?: ParsedAgentDraft['action'];
}

export interface RegisteredAgentCorrectionResult {
  patchedDraft: ParsedAgentDraft;
  changedFields: string[];
  agentPartial: RegisteredAgentPatch;
  /** true when the utterance also carried an explicit autonomous-ON signal
   *  (i.e. 'autonomous' is in changedFields) — the caller (hooks/
   *  use-ai-pane-dispatch.ts) is responsible for that one field's separate
   *  tool/runOn resolution; this function only flags that it's needed. */
  autonomousTurnedOn: boolean;
  /** true when the utterance resolved to parseSchedule's 'once' ("run now")
   *  sentinel WHILE the agent already had a real recurring schedule to
   *  protect (see the on-device bug this field exists to fix, documented on
   *  applyCorrectionToJustRegisteredAgent below). When true, 'schedule' is
   *  deliberately EXCLUDED from both `changedFields` and `agentPartial` —
   *  the persisted cron is left untouched — and the caller is expected to
   *  fire a one-off runAgentNow for the agent instead, as an ADDITIONAL
   *  action rather than a schedule replacement. */
  runNowRequested: boolean;
  /** true for a step-provider edit (changedFields `step:<i>` / 'tool'):
   *  nothing is persisted (agentPartial is empty); the caller opens an edit
   *  session on the agent with `patchedDraft` and waits for a confirm reply. */
  confirmEditRequired?: boolean;
}

/**
 * hooks/use-ai-pane-dispatch.ts's pure decision core for the "correct the
 * agent I just registered" routing block (2026-07-23,
 * store/ai-pane-store.ts's JustRegisteredAgentRef) — mirrors
 * applyPatchToPendingSession's role for the OTHER (pendingAgentSession,
 * Phase C) routing block just above: the hook itself only wires this
 * function's result to store reads/writes, lib/agent-manager.ts's
 * updateAgent, and message posting; every actual ROUTING DECISION (is the
 * correction window still live? does an "@…" fresh command bypass it? did
 * the utterance patch anything at all?) lives here instead, so it is
 * unit-testable without any RN/store/native-module setup — the same
 * "extract the pure decision core" reasoning that already applies to
 * applyPatchToPendingSession above.
 *
 * Returns null in every case the caller must stay COMPLETELY silent for (no
 * message, no store write) per the task's own "ヒットしない限り一切介入し
 * ない" requirement:
 *  - the correction window (`now - createdAt`) has expired (`staleMs`);
 *  - the utterance is a fresh "@…" command (same bypass precedent as
 *    pendingAgentSession's own "@" branch — passed through untouched,
 *    intentionally NOT treated as "no patch found" so a caller can tell the
 *    two apart if it ever needs to, even though today's caller treats them
 *    identically: do nothing, don't touch the reference);
 *  - applyDraftPatch itself found nothing to change.
 *
 * bug fix (2026-07-27, on-device repro at versionCode 1988 — see
 * docs/superpowers/DEFERRED.md's "「今」/「今すぐ」が保留下書きへのパッチ・
 * 登録済みエージェントへの補正として schedule:'once' を無条件に信頼する"
 * entry for the original write-up): a schedule patch that resolves to
 * parseSchedule's 'once' ("run now") sentinel used to be normalized straight
 * into `agentPartial.schedule: null` below, UNCONDITIONALLY — including when
 * `draftSnapshot` already carried a real recurring cron. Repro: register
 * "毎日9時にニュースをまとめてファイルに保存して" (confirmed in Sidebar as
 * "0 9 * * *"), then within the correction window reply "今すぐ実行して" —
 * the Sidebar schedule column silently flipped to "manual" even though the
 * chat reply still showed the OLD "毎日08:00" summary (summarizeAgentDraftAsText
 * marks 'schedule' as unchanged in that stale-looking reply because the
 * REGRESSION was in what got persisted, not what got summarized). "今すぐ
 * 実行して" about an EXISTING recurring agent means "also run it right now",
 * not "replace the recurring schedule with nothing" — those are different
 * user intents that a single 'once' sentinel can't distinguish on its own,
 * so the distinguishing signal has to come from whether `draftSnapshot`
 * already had a real schedule to protect.
 *
 * Fix: when the patch resolves to 'once' AND `draftSnapshot.schedule` is
 * already a real (non-null, non-'once') recurring cron, 'schedule' is
 * stripped back out of both `changedFields` and `agentPartial` — the
 * persisted cron is left completely untouched — and `runNowRequested` is
 * set instead, so the caller can fire a one-off runAgentNow as an ADDITIONAL
 * action. `patchedDraft.schedule`-shaped fields are reverted to the
 * snapshot's ORIGINAL values in this case too, so a re-posted summary (built
 * from `changedFields`, which no longer contains 'schedule') never shows a
 * misleading "★実行タイミング: 今すぐ" line while the real cron survives
 * unchanged. When `draftSnapshot` has NO real schedule to protect (already
 * null/manual, or already 'once'), the patch proceeds exactly as before —
 * there is nothing destructive to guard against, and this is also the shape
 * a legitimate still-unregistered draft's "今" reply needs (handled by
 * applyPatchToPendingSession above, which does not call this function at
 * all and is intentionally left unmodified by this fix).
 */
export function applyCorrectionToJustRegisteredAgent(
  draftSnapshot: ParsedAgentDraft,
  utterance: string,
  createdAt: number,
  staleMs: number,
  now: number = Date.now(),
): RegisteredAgentCorrectionResult | null {
  if (now - createdAt > staleMs) return null;
  if (utterance.trim().startsWith('@')) return null;

  const result = applyDraftPatch(draftSnapshot, utterance);
  if (!result) return null;

  // A provider edit (「2番目をCodexで」) is an edit of the registered agent's
  // plan: never applied straight away — the caller re-opens it as an edit
  // draft awaiting the user's plain-chat confirm.
  if (result.changedFields.some((f) => f === 'tool' || f.startsWith('step:'))) {
    return {
      patchedDraft: result.patchedDraft,
      changedFields: result.changedFields,
      agentPartial: {},
      autonomousTurnedOn: false,
      runNowRequested: false,
      confirmEditRequired: true,
    };
  }

  // See the "bug fix" doc comment above — this is the guard that keeps a
  // "今すぐ実行して" reply from silently wiping an existing recurring
  // schedule instead of just running the agent once, right now.
  const scheduleWouldWipeRecurring =
    result.changedFields.includes('schedule') &&
    result.patchedDraft.schedule === 'once' &&
    !!draftSnapshot.schedule &&
    draftSnapshot.schedule !== 'once' &&
    !isOneShotSchedule(draftSnapshot.schedule);
  // A registered ONE-SHOT answered with "今すぐ": cancel the pending one-shot
  // (schedule → null below) and run now instead — never both.
  const onceReplacesOneShot =
    result.changedFields.includes('schedule') &&
    result.patchedDraft.schedule === 'once' &&
    isOneShotSchedule(draftSnapshot.schedule);

  const patchedDraft: ParsedAgentDraft = scheduleWouldWipeRecurring
    ? {
        ...result.patchedDraft,
        schedule: draftSnapshot.schedule,
        scheduleConfident: draftSnapshot.scheduleConfident,
        scheduleLabel: draftSnapshot.scheduleLabel,
        suggestedTime: draftSnapshot.suggestedTime,
        suggestedFrequency: draftSnapshot.suggestedFrequency,
        suggestedDowList: draftSnapshot.suggestedDowList,
        scheduleAssumed: draftSnapshot.scheduleAssumed,
      }
    : result.patchedDraft;
  const changedFields = scheduleWouldWipeRecurring
    ? result.changedFields.filter((field) => field !== 'schedule')
    : result.changedFields;

  const agentPartial: RegisteredAgentPatch = {};
  if (changedFields.includes('schedule')) {
    // 'once' is parseSchedule's "run now, don't schedule" sentinel — same
    // normalization draftToConfirmedAgentDraft applies (lib/agent-plan-
    // summary.ts, see its own comment) so a corrected agent is never
    // persisted with a literal 'once' schedule cronToIntervalMs can't parse.
    // Only reached when scheduleWouldWipeRecurring is false — i.e. there was
    // no real recurring schedule to protect in the first place, so
    // normalizing to null here is a no-op / genuinely intended (a still-
    // manual agent gaining an explicit 'once' request that this function's
    // caller doesn't otherwise act on).
    agentPartial.schedule = patchedDraft.schedule === 'once' ? null : patchedDraft.schedule;
  }
  if (changedFields.includes('name')) {
    agentPartial.name = patchedDraft.name;
  }
  if (changedFields.includes('action')) {
    agentPartial.action = patchedDraft.action;
  }

  return {
    patchedDraft,
    changedFields,
    agentPartial,
    autonomousTurnedOn: changedFields.includes('autonomous'),
    runNowRequested: scheduleWouldWipeRecurring || onceReplacesOneShot,
  };
}
