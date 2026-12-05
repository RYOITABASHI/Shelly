import type { Agent, AgentApiCallConfig, AgentRouteDecision, AgentSocialPostConfig, ToolChoice } from '@/store/types';
import { getHomePath } from '@/lib/home-path';
import { GROQ_DEFAULT_MODEL } from '@/lib/groq';
import { detectRouteSignals } from './agent-router-scoring';
import { outputLanguageDirective, taskTextForLanguage } from './agent-output-language';
import { autonomousPinRefusalReason, autonomousWebConsentCovers, consentSignalsFor, resolveForAutonomous } from './agent-credential-policy';
import { resolveAgentRoute, toolChoiceToLabel } from './agent-tool-router';
import {
  agentUsesStudioContext,
  computeAgentSlug,
  sanitizeOutputTemplate,
  selectAutonomousLocalModel,
} from './agent-executor';
import { evaluateAgentActionCommand } from './agent-action-safety';
import { isAgentIntentMode, sanitizeClosePawGoal } from './agent-intent-review';
import { buildAgentPolicy } from './agent-policy';
import { validateWorkspaceRoot } from './agent-boundary-policy';
import { clampCharLimit } from './agent-pipeline-presets';
import { defaultAgentWorkspace } from './agent-default-workspace';
import { isApiKeyStep, isOrchestrated, isolatedApiStepPolicy, normalizeSteps, resolveBudget, type NormalizedStep, type ResolvedBudget } from './agent-orchestration';
import { resolveEscalationLadder, type LadderEnv } from './agent-escalation-ladder';
import { applyContinuousProviderPolicy, continuousExcludesPaidApi, isPaidApiTool, normalizeContinuousConfig } from './agent-continuous';

// NOT bumped for the `steps` field added below (orchestration schema-plumbing
// increment 1, 2026-07-15). A bump here is load-bearing across THREE
// independently-hardcoded mirrors that must move in lockstep or every agent
// run (not just orchestrated ones) fail-closes:
//   1. scripts/shelly-plan-executor.js's own `const PLAN_SPEC_SCHEMA_VERSION`
//      (plain CommonJS, cannot import this .ts file) — strict `!==` check.
//   2. its byte-identical APK asset mirror under
//      modules/terminal-emulator/android/.../assets/shelly-plan-executor.js.
//   3. AgentRuntime.kt's `CURRENT_PLAN_SPEC_VERSION` — strict `!=` check that
//      writes a "stale PlanSpec" error + notification and refuses to launch.
// __tests__/plan-executor-parity.test.ts asserts all three stay equal to this
// constant. `steps` below is purely additive (existing validators here and in
// the JS/Kotlin mirrors only check specific known fields, never reject unknown
// extra keys), so it needs no version bump. The bump — plus updating all three
// mirrors together — is deferred to the increment that teaches those
// executors to actually walk the chain; see the North-Star orchestration
// investigation (2026-07-15) for the multi-increment plan this is step 1 of.
export const PLAN_SPEC_SCHEMA_VERSION = 1;
export const PLAN_SPEC_KIND = 'shelly.agent.plan';

export type PlanToolType =
  | 'local'
  | 'gemini-api'
  | 'perplexity'
  | 'cerebras'
  | 'groq'
  | 'unsupported';

export type PlanActionType = 'draft' | 'notify' | 'webhook' | 'cli' | 'intent' | 'dm-reply' | 'api-call' | 'social-post' | 'browser-pane' | '__suppressed__' | 'unsupported';

export interface PlanAction {
  type: PlanActionType;
  webhookUrl?: string;
  command?: string;
  intentMode?: 'launch' | 'share' | 'closepaw';
  intentTarget?: string;
  intentShareText?: string;
  dmPairingId?: string;
  dmReplyText?: string;
  apiCall?: AgentApiCallConfig;
  /** social-post (2026-07-22): platform/connectorId/text only — the
   *  connector's host/meta + secrets are resolved by the executor at run
   *  time from .env (SOCIAL_CONNECTOR_<ID>_*), never carried in the plan. */
  socialPost?: AgentSocialPostConfig;
  /** browser-pane (2026-08-04): mirrors AgentAction.browserPaneAction /
   *  browserPaneUrlAllowlist verbatim — see store/types.ts's doc comment for
   *  the attended-only rationale. scripts/shelly-plan-executor.js's own
   *  unattendedPreflightFailure refuses this type unattended exactly like
   *  intent/dm-reply, with NO Tier-B allowance. */
  browserPaneAction?:
    | { kind: 'click'; selector: string }
    | { kind: 'fill'; selector: string; value: string }
    | { kind: 'extractText'; selector: string };
  browserPaneUrlAllowlist?: string[];
  safety?: ReturnType<typeof evaluateAgentActionCommand>;
  unsupportedReason?: string;
}

export interface AgentPlanSpecV1 {
  kind: typeof PLAN_SPEC_KIND;
  schemaVersion: typeof PLAN_SPEC_SCHEMA_VERSION;
  generatedAt: number;
  agent: {
    id: string;
    name: string;
    autonomous: boolean;
    autonomyLevel: NonNullable<Agent['autonomyLevel']>;
    /** Per-agent override of AppSettings.defaultRequireActionApproval, baked
     *  at plan-build time (project owner directive 2026-07-14). Absent =
     *  scripts/shelly-plan-executor.js's requireActionApprovalTap falls back
     *  to the live global default (config.SHELLY_DEFAULT_REQUIRE_ACTION_APPROVAL,
     *  read from .env so toggling it doesn't require regenerating every plan). */
    requireActionApproval?: boolean;
  };
  prompt: string;
  tool: {
    type: PlanToolType;
    label: string;
    execution?: 'plan-executor';
    model?: string;
    authRef?: 'gemini' | 'perplexity' | 'cerebras' | 'groq';
    unsupportedReason?: string;
  };
  /** DEFERRED.md「PlanSpec executor 経由の無人発火は、品質ゲートでlocalが弾かれても
   *  エスカレーションラダーへ進まない」: ordered HTTP-dispatchable retry candidates
   *  AFTER `tool` above, from resolveEscalationLadder — computed ONCE here (the
   *  attended path's own single source of truth) so scripts/shelly-plan-executor.js
   *  never needs its own copy of the routing rules, only a plain array to walk.
   *  Non-HTTP-dispatchable entries (cli/codex — this executor cannot spawn a
   *  process) are already filtered out; when the underlying ladder's true next
   *  candidate was one of those, toolLadderExhaustedNote explains why retrying
   *  stopped instead of silently looking like the ladder was never checked.
   *  Always present (possibly empty) once schemaVersion >= this field's
   *  introduction; absent only on a plan loaded from a PRE-existing on-disk
   *  file written by an older app version — see the executor's own
   *  `plan.toolLadder || []` read for that fallback. */
  toolLadder?: AgentPlanSpecV1['tool'][];
  /** Present only when toolLadder was truncated because the underlying ladder
   *  continues into a tool this executor cannot dispatch (Codex) — appended to
   *  the failure message once toolLadder is exhausted, so the run log honestly
   *  says "needs Codex/attended run" instead of a bare unexplained failure. */
  toolLadderExhaustedNote?: string;
  action: PlanAction;
  /** Multi-action fan-out (2026-07-23, mirrors Agent.actions — see its own
   *  doc comment in store/types.ts): present ONLY when agent.actions has
   *  >= 2 entries; absent for every ordinary single-action agent, so writing
   *  this key is a no-op for their plan/behavior (purely additive, same
   *  precedent as `steps` above — no PLAN_SPEC_SCHEMA_VERSION bump needed).
   *  `action` above is still always populated (built from agent.action, the
   *  legacy single field — 'draft' when unset) purely so every existing
   *  reader that only knows about `action` keeps seeing a valid value; it is
   *  NOT dispatched when `actions` is present — see
   *  scripts/shelly-plan-executor.js's dispatchActionsTrusted, which checks
   *  `actions.length >= 2` before ever consulting `action` for dispatch. */
  actions?: PlanAction[];
  paths: {
    home: string;
    envFile: string;
    tmpDir: string;
    locksDir: string;
    logsDir: string;
    resultFile: string;
    lockFile: string;
    logDir: string;
  };
  output: {
    outputDir: string;
    outputNameTemplate: string;
    slug: string;
    useGlobalOutput: boolean;
    suggestedRoots: string[];
  };
  limits: {
    timeoutSeconds: number;
    maxConcurrent: number;
    charLimit?: number;
  };
  policy: ReturnType<typeof buildAgentPolicy>;
  routeDecision: AgentRouteDecision;
  /** Orchestration schema plumbing (Increment 1, 2026-07-15). Present ONLY
   *  when isOrchestrated(agent.orchestration) is true (≥2 real steps); absent
   *  for every single-step agent, so writing this key is a no-op for their
   *  behavior. `list`/`budget` are exactly what normalizeSteps()/
   *  resolveBudget() (the existing pure helpers agent-orchestration.ts
   *  already exports and runAgentOrchestrated() already uses for the manual
   *  "Run now" path) independently compute for the same agent — no logic is
   *  re-derived here.
   *  Consumed by scripts/shelly-plan-executor.js's runOrchestrationChain
   *  (Increment 2, `ac6a324f2`) whenever this key is present — the executor
   *  walks `list` under `budget` in-process rather than dispatching `prompt`
   *  as a single call. AgentRuntime.kt's shouldRunPlanExecutor() detects this
   *  key's presence on disk to route a scheduled/unattended fire to the plan
   *  executor instead of the legacy single-shot `.sh` script (North Star
   *  P0(c) fix) — see planSpecRequiresExecutor() there. Additive only:
   *  the key's absence still reduces to today's exact single-step behavior,
   *  which is why PLAN_SPEC_SCHEMA_VERSION was never bumped for this field
   *  (see the comment above PLAN_SPEC_SCHEMA_VERSION for why). */
  steps?: {
    list: NormalizedStep[];
    budget: ResolvedBudget;
    /** Review H-A (2026-10-15), autonomous plans only: index-aligned with
     *  `list`. For an API-key step (Perplexity / Gemini / Cerebras / Groq /
     *  OpenRouter pin), the executor builds its prompt from `base` (language
     *  directive + the user's task text — no memory recall) + the step's own
     *  instruction, with prior results only when `carry`; `blocked` fails the
     *  step with that message instead (it would need earlier output that may
     *  contain local data). null = the ordinary composed prompt. Additive: an
     *  executor older than CURRENT_EXECUTOR_VERSION 10 is refreshed natively
     *  before it can run such a plan. */
    isolation?: Array<{ base: string; carry: boolean } | { blocked: string } | null>;
    /** Judge evidence (2026-11-02, executor v27): the validated workspaceRoot
     *  a judge step's `handoff.candidateDirs` live under. Present only when a
     *  step has candidateDirs and the root validates; the executor re-checks
     *  it (absolute, inside home, physical paths) before reading anything. */
    candidateRoot?: string;
    /** Article pipeline (executor v28): Agent.orchestration.longform. Additive
     *  (no schema bump): an older executor is refreshed natively first. */
    longform?: boolean;
  };
  /** Continuous mode (Agent.continuous, lib/agent-continuous.ts): present only
   *  for a continuous agent. The executor (v14+) treats an UNATTENDED run of
   *  such a plan as one loop iteration: prior-iteration context in, checkpoint
   *  out, and no paid-API candidate at a ¥0 budget. Additive (no schema bump):
   *  an older executor is refreshed natively before it can run the plan. */
  continuous?: {
    goalCheck: boolean;
    dailyBudgetJpy: number;
    loopStartedAt?: number;
  };
  /** Parallel CLI steps Inc1 (2026-11-01, executor v19): present only when a
   *  step names a CLI worker (`{type:'cli', cli:'codex'|'claude'}`). What
   *  scripts/shelly-plan-executor.js's dispatchCliStep hands
   *  shelly-agent-driver.js: `cwd` = the validated workspaceRoot ('' = the
   *  executor's content-project default, like the .sh DRIVER_CWD), `policy` =
   *  buildAgentPolicy baked unattended:true; the executor always overrides
   *  `unattended` explicitly per run. Additive (no schema bump). */
  cliWorker?: {
    cwd: string;
    policy: ReturnType<typeof buildAgentPolicy>;
  };
}

export type BuildAgentPlanSpecOptions = {
  suppressAction?: boolean;
  autonomousCloudConsent?: boolean;
  autonomousCloudStop?: boolean;
  /** DEFERRED.md「PlanSpec executor 経由の無人発火は、品質ゲートでlocalが弾かれても
   *  エスカレーションラダーへ進まない」: free-cloud key presence, used ONLY to bake
   *  toolLadder below (whether a Cerebras/Groq retry hop is worth including —
   *  mirrors lib/agent-manager.ts's ladderEnvFromDisk/LadderEnv exactly).
   *  Absent → defaults to true (fail-open to "try it"), matching
   *  ladderEnvFromDisk's own read-failure default. */
  hasCerebrasKey?: boolean;
  hasGroqKey?: boolean;
};

function planPaths(home: string, agentId: string) {
  const shellyDir = `${home}/.shelly`;
  const agentsDir = `${shellyDir}/agents`;
  const tmpDir = `${shellyDir}/tmp`;
  const locksDir = `${agentsDir}/locks`;
  const logsDir = `${agentsDir}/logs`;
  return {
    home,
    shellyDir,
    agentsDir,
    plansDir: `${agentsDir}/plans`,
    envFile: `${agentsDir}/.env`,
    tmpDir,
    locksDir,
    logsDir,
    resultFile: `${tmpDir}/agent-result-${agentId}.md`,
    lockFile: `${locksDir}/${agentId}.pid`,
    logDir: `${logsDir}/${agentId}`,
  };
}

/** Mirrors shelly-plan-executor.js STEP_TOOL_DISPATCHABLE_TYPES: a step pinned
 *  to anything else runs on the plan's agent-level tool. */
const PLAN_EXECUTOR_STEP_TOOL_TYPES: ReadonlySet<string> = new Set(['local', 'gemini-api', 'perplexity', 'cerebras', 'groq']);

export function getPlanSpecPath(agentId: string): string {
  return `${planPaths(getHomePath(), agentId).plansDir}/plan-agent-${agentId}.json`;
}

export function buildAgentPlanSpec(
  inputAgent: Agent,
  opts: BuildAgentPlanSpecOptions = {},
): AgentPlanSpecV1 {
  // Continuous mode at a ¥0 budget: no API-key tool / step pin reaches the plan.
  const agent = applyContinuousProviderPolicy(inputAgent);
  const continuousConfig = agent.continuous ? normalizeContinuousConfig(agent.continuous) : null;
  const home = getHomePath();
  const paths = planPaths(home, agent.id);
  const routeResolution = resolveAgentRoute(agent);
  const promptSignals = detectRouteSignals(agent.prompt);
  // Final review L2: the consent scope is judged on the user's TASK text, never
  // on prepended memory recall / skill context (which could otherwise supply
  // research words the user never wrote).
  const taskText = taskTextForLanguage(agent.prompt);
  const consentSignals = consentSignalsFor(agent, detectRouteSignals(taskText));
  let tool: ToolChoice = routeResolution.tool;
  let unsupportedToolReason: string | undefined;
  // Scoped above the `if (agent.autonomous)` block below so the per-step
  // resolution near `orchestrationSteps` (Phase 7, 2026-08-03) can reuse the
  // EXACT same web-consent exception the agent-level tool already gets —
  // two independently-computed copies of this condition would drift.
  // 2026-10-15: shared predicate (a Perplexity tool counts as web on its own —
  // see autonomousWebConsentCovers) so this matches generateRunScript and the
  // escalation ladder exactly.
  const consentWebTool = autonomousWebConsentCovers(tool, consentSignals, opts.autonomousCloudConsent);
  // Final review H2: consent that holds ONLY through the research-intent
  // extension (no web-mandatory signal) never carries memory/skill context:
  // the plan prompt is built from the task text alone.
  const researchOnlyConsent = agent.autonomous === true && consentWebTool && !consentSignals.needsWeb;

  if (agent.autonomous) {
    if (!consentWebTool) {
      const resolved = resolveForAutonomous(tool);
      if (resolved) {
        tool = resolved;
      } else {
        unsupportedToolReason = tool.type === 'perplexity' || tool.type === 'gemini-api'
          ? autonomousPinRefusalReason(tool, opts.autonomousCloudConsent)
          : `autonomous mode does not allow ${tool.type}`;
      }
    }
  }
  if (agent.autonomous && tool.type === 'local' && !tool.model) {
    tool = { ...tool, model: selectAutonomousLocalModel(agent.prompt) };
  }

  const toolSpec = toPlanTool(tool, unsupportedToolReason);
  const toolLabel = toolSpec.label;
  // DEFERRED.md「PlanSpec executor 経由の無人発火は...エスカレーションラダーへ進まない」:
  // the SAME ladder the attended path already trusts (resolveEscalationLadder),
  // computed once here and serialized as plain data — see AgentPlanSpecV1.toolLadder's
  // doc comment for why the executor gets no logic of its own. hasCerebrasKey/
  // hasGroqKey default true (see BuildAgentPlanSpecOptions doc comment);
  // Perplexity/Gemini key-presence is intentionally left unknown here (the
  // ladder itself treats that as "assume present", LadderEnv's own default).
  const ladderEnv: LadderEnv = {
    hasCerebrasKey: opts.hasCerebrasKey ?? true,
    hasGroqKey: opts.hasGroqKey ?? true,
    autonomousCloudConsent: opts.autonomousCloudConsent,
    autonomousCloudStop: opts.autonomousCloudStop,
  };
  const fullLadder = resolveEscalationLadder(agent, ladderEnv).tools;
  const toolLadder = fullLadder
    .filter((candidate) => candidate.type !== tool.type)
    .map((candidate) => toPlanTool(candidate))
    .filter((planTool) => planTool.type !== 'unsupported');
  const toolLadderExhaustedNote =
    fullLadder.some((candidate) => candidate.type !== tool.type && candidate.type === 'cli')
      ? 'Every HTTP-dispatchable backend in the escalation ladder failed. This agent’s ladder continues to Codex, which the unattended PlanSpec executor cannot dispatch (Codex requires a spawned CLI process) — run this agent attended (Run now / @agent) or resolve it to a Codex tool to reach that step.'
      : undefined;
  const routeDecision: AgentRouteDecision = {
    ...routeResolution.decision,
    toolType: tool.type,
    toolLabel,
    route: tool.type === 'local' ? 'on-device' : tool.type === 'ab-article-eval' ? 'hybrid' : 'cloud',
  };

  const actionType: NonNullable<Agent['action']>['type'] | '__suppressed__' =
    opts.suppressAction ? '__suppressed__' : (agent.action?.type ?? 'draft');
  const action: PlanAction = toPlanAction(actionType, agent.action);
  // Multi-action fan-out (mirrors lib/agent-executor.ts's generateRunScript
  // `useMultiActions` gate exactly): only when NOT a suppressed orchestration
  // step (a non-final step never dispatches any action, single or multi) AND
  // agent.actions has >= 2 entries. `action` above is left untouched either
  // way — see PlanAction's own doc comment for why it stays populated.
  const multiActions: PlanAction[] | undefined =
    !opts.suppressAction && agent.actions && agent.actions.length >= 2
      ? agent.actions.map((a) => toPlanAction(a.type, a))
      : undefined;

  const slug = computeAgentSlug(agent.name, agent.id);
  const outputNameTemplate = sanitizeOutputTemplate(agent.outputTemplate);
  const outputDir = agent.outputPath.replace(/^~/, home).replace(/^\$HOME/, home);
  const useGlobalOutput = !agentUsesStudioContext(agent);
  const charLimit =
    typeof agent.orchestration?.charLimit === 'number'
      ? clampCharLimit(agent.orchestration.charLimit)
      : undefined;
  // Phase 7 (2026-08-03): resolve each step's own tool pin through the SAME
  // resolveForAutonomous gate the agent-level `tool` above already goes
  // through, at this single plan-build chokepoint — never on-device. Before
  // this, a step.tool pin was written into the PlanSpec JSON completely
  // unvetted (a step could name an api-key-class tool like Perplexity/Gemini
  // even when the agent has no Autonomous Cloud consent), and the unattended
  // PlanSpec executor (scripts/shelly-plan-executor.js) simply ignored
  // step.tool outright rather than deal with that — see its own comment at
  // runOrchestrationChain. Now that this function only ever emits an
  // ALREADY-VETTED step.tool (or strips it), the executor can safely start
  // honoring it (see runOrchestrationChain's own comment for the consuming
  // half of this fix). A step whose tool the policy disallows unattended
  // does NOT block the chain or drop the step — it just falls back to the
  // step running with the agent-level `tool` instead, identical to how it
  // behaved before this pin existed.
  const droppedStepPinNotes: string[] = [];
  const resolveStepToolForPlan = (step: NormalizedStep): NormalizedStep => {
    if (!step.tool || !agent.autonomous) return step;
    // 2026-10-15: a step's own pin is judged by its OWN instruction only
    // (review M1) — the agent-level consentWebTool is false whenever the
    // agent-level tool isn't a web backend (e.g. local for "パープレで集めて、
    // ローカルLLMで要約して"), which used to strip a consented Perplexity step
    // pin, and a web-ish agent prompt must not cover a non-research step like
    // 「パープレで要約して」 (its prompt carries prior output / local context).
    // Final review L1: a notification-triggered agent gets no research-intent
    // extension per step either.
    if (autonomousWebConsentCovers(step.tool, consentSignalsFor(agent, detectRouteSignals(step.instruction)), opts.autonomousCloudConsent)) {
      return step;
    }
    const resolved = resolveForAutonomous(step.tool);
    if (resolved) return { ...step, tool: resolved };
    droppedStepPinNotes.push(autonomousPinRefusalReason(step.tool, opts.autonomousCloudConsent) + ' It runs on the agent-level tool instead.');
    const { tool: _dropped, ...rest } = step;
    return rest;
  };
  // Continuous mode at a ¥0 budget: a step the user pinned to a paid API keeps
  // it (applyContinuousProviderPolicy) and is marked `paidPin` so the executor
  // dispatches exactly that pinned tool for that step (never a paid ladder
  // rung) and books its spend apart from the ¥0 budget.
  const excludesPaid = continuousExcludesPaidApi(agent);
  const markPaidPin = (step: NormalizedStep): NormalizedStep =>
    excludesPaid && isPaidApiTool(step.tool) ? ({ ...step, paidPin: true } as NormalizedStep) : step;
  const resolvedStepList = isOrchestrated(agent.orchestration)
    ? normalizeSteps(agent.orchestration).map(resolveStepToolForPlan).map(markPaidPin)
    : [];
  // Review H-A: an autonomous plan's API-key steps get an isolated prompt
  // (or fail closed) — see AgentPlanSpecV1.steps.isolation.
  const isolationBase = outputLanguageDirective(agent.prompt) + taskTextForLanguage(agent.prompt);
  // Final review H2: judge isolation on each step's EFFECTIVE tool — the
  // executor runs an unpinned (or non-dispatchable-pinned) step on the
  // agent-level tool (shelly-plan-executor.js effectiveStepTool), so a chain
  // whose agent-level tool is Perplexity sends EVERY such step to it.
  // Executor v19: a CLI-pinned step runs on its own CLI worker (never on the
  // agent-level tool), so it is judged as itself — not as an isolated API
  // step whose output a later API-key step could carry.
  const effectiveSteps: NormalizedStep[] = resolvedStepList.map((step) =>
    step.tool && (PLAN_EXECUTOR_STEP_TOOL_TYPES.has(step.tool.type) || step.tool.type === 'cli') ? step : { ...step, tool },
  );
  // A voice step (executor v38) runs its writer on a text-only CLI worker, and
  // an editor on the assemble step (v44) may too.
  const hasCliStep = resolvedStepList.some((step) => step.tool?.type === 'cli' || step.local?.kind === 'voice' || (step.local?.kind === 'assemble' && step.local.editor?.engine.type === 'cli'));
  const safeWorkspaceRoot =
    agent.workspaceRoot &&
    validateWorkspaceRoot(agent.workspaceRoot, [
      home,
      '/data/user/0/dev.shelly.terminal/files/home',
      '/data/data/dev.shelly.terminal/files/home',
    ]).ok
      ? agent.workspaceRoot
      : '';
  const isolation = agent.autonomous
    ? effectiveSteps.map((step, index) => {
        if (!isApiKeyStep(step)) return null;
        const policy = isolatedApiStepPolicy(effectiveSteps, index);
        return 'blocked' in policy ? { blocked: policy.blocked } : { base: isolationBase, carry: policy.carry };
      })
    : [];
  const orchestrationSteps = isOrchestrated(agent.orchestration)
    ? {
        list: resolvedStepList,
        budget: resolveBudget(agent.orchestration),
        ...(isolation.some((x) => x !== null) ? { isolation } : {}),
        ...(safeWorkspaceRoot && resolvedStepList.some((s) => s.handoff?.candidateDirs) ? { candidateRoot: safeWorkspaceRoot } : {}),
        ...(agent.orchestration?.longform === true ? { longform: true } : {}),
      }
    : undefined;

  return {
    kind: PLAN_SPEC_KIND,
    schemaVersion: PLAN_SPEC_SCHEMA_VERSION,
    generatedAt: Date.now(),
    agent: {
      id: agent.id,
      name: agent.name,
      autonomous: agent.autonomous === true,
      autonomyLevel: agent.autonomyLevel ?? 'L2',
      requireActionApproval: agent.requireActionApproval,
    },
    prompt: buildExecutorPrompt(researchOnlyConsent ? taskText : agent.prompt),
    tool: toolSpec,
    toolLadder,
    ...(toolLadderExhaustedNote ? { toolLadderExhaustedNote } : {}),
    action,
    ...(multiActions ? { actions: multiActions } : {}),
    paths: {
      home: paths.home,
      envFile: paths.envFile,
      tmpDir: paths.tmpDir,
      locksDir: paths.locksDir,
      logsDir: paths.logsDir,
      resultFile: paths.resultFile,
      lockFile: paths.lockFile,
      logDir: paths.logDir,
    },
    output: {
      outputDir,
      outputNameTemplate,
      slug,
      useGlobalOutput,
      suggestedRoots: [
        `${home}/agent-output`,
        paths.tmpDir,
        `${home}/projects/shelly-content-studio`,
        outputDir,
        '/sdcard/Documents/ObsidianVault',
      ],
    },
    limits: {
      timeoutSeconds: 600,
      maxConcurrent: 2,
      ...(charLimit !== undefined ? { charLimit } : {}),
    },
    policy: buildAgentPolicy(agent, agent.workspaceRoot || home),
    // Review M1: a step pin dropped by the consent gate is never silent.
    routeDecision: droppedStepPinNotes.length > 0
      ? { ...routeDecision, why: `${routeDecision.why} ${droppedStepPinNotes.join(' ')}`.trim() }
      : routeDecision,
    ...(orchestrationSteps ? { steps: orchestrationSteps } : {}),
    ...(orchestrationSteps && hasCliStep
      // Never empty: the executor would run the worker in the home, and the
      // driver takes its cwd as the workspace root (lib/agent-default-workspace.ts).
      ? { cliWorker: { cwd: safeWorkspaceRoot || defaultAgentWorkspace(home), policy: buildAgentPolicy(agent, home, { unattended: true }) } }
      : {}),
    ...(continuousConfig
      ? {
          continuous: {
            goalCheck: continuousConfig.goalCheck === true,
            dailyBudgetJpy: continuousConfig.dailyBudgetJpy ?? 0,
            ...(continuousConfig.loopStartedAt ? { loopStartedAt: continuousConfig.loopStartedAt } : {}),
          },
        }
      : {}),
  };
}

function toPlanAction(
  actionType: NonNullable<Agent['action']>['type'] | '__suppressed__',
  action?: Agent['action'],
): PlanAction {
  switch (actionType) {
    case 'draft':
    case 'notify':
    case '__suppressed__':
      return { type: actionType };
    case 'webhook':
      return { type: 'webhook', webhookUrl: action?.webhookUrl };
    case 'cli':
      return {
        type: 'cli',
        command: action?.command,
        safety: evaluateAgentActionCommand(action?.command ?? ''),
      };
    case 'intent':
      return {
        type: 'intent',
        intentMode: action?.intentMode,
        intentTarget: action?.intentTarget,
        intentShareText: action?.intentShareText,
      };
    case 'dm-reply':
      return {
        type: 'dm-reply',
        dmPairingId: action?.dmPairingId,
        dmReplyText: action?.dmReplyText,
      };
    case 'api-call':
      return { type: 'api-call', apiCall: action?.apiCall };
    case 'social-post':
      return { type: 'social-post', socialPost: action?.socialPost };
    case 'browser-pane':
      return {
        type: 'browser-pane',
        browserPaneAction: action?.browserPaneAction,
        browserPaneUrlAllowlist: action?.browserPaneUrlAllowlist,
      };
    default:
      return {
        type: 'unsupported',
        webhookUrl: action?.webhookUrl,
        command: action?.command,
        safety: evaluateAgentActionCommand(action?.command ?? ''),
        unsupportedReason: `PlanSpec executor does not support ${actionType} actions yet`,
      };
  }
}

export function toPlanTool(tool: ToolChoice, unsupportedReason?: string): AgentPlanSpecV1['tool'] {
  if (unsupportedReason) {
    return { type: 'unsupported', label: toolChoiceToLabel(tool), unsupportedReason };
  }
  switch (tool.type) {
    case 'local':
      return {
        type: 'local', label: toolChoiceToLabel(tool), model: tool.model || 'Qwen3.5-0.8B-Q4_K_M',
        ...(tool.execution === 'plan-executor' ? { execution: tool.execution } : {}),
      };
    case 'gemini-api':
      return { type: 'gemini-api', label: toolChoiceToLabel(tool), model: tool.model || 'gemini-2.5-flash', authRef: 'gemini' };
    case 'perplexity':
      return { type: 'perplexity', label: toolChoiceToLabel(tool), model: tool.model || 'sonar', authRef: 'perplexity' };
    case 'cerebras':
      return { type: 'cerebras', label: toolChoiceToLabel(tool), model: tool.model || 'gpt-oss-120b', authRef: 'cerebras' };
    case 'groq':
      return { type: 'groq', label: toolChoiceToLabel(tool), model: tool.model || GROQ_DEFAULT_MODEL, authRef: 'groq' };
    default:
      return {
        type: 'unsupported',
        label: toolChoiceToLabel(tool),
        unsupportedReason: `PlanSpec executor does not support ${tool.type} tools yet`,
      };
  }
}

function buildExecutorPrompt(prompt: string): string {
  // 2026-10-15: same output-language directive as generateRunScript (judged
  // on the task segment, never on prepended memory/skill context).
  const languageDirective = outputLanguageDirective(prompt);
  const signals = detectRouteSignals(prompt);
  if (!signals.needsWeb) return languageDirective + prompt;
  return languageDirective + [
    'You are a research-collection agent. Execute this task now.',
    'Return only a Markdown bullet list with real primary-source URLs.',
    '',
    'Task:',
    prompt,
  ].join('\n');
}

/** Structural check of an intent action (mirrors both executors' own runtime
 *  refusals). Returns a failure reason, or null when valid. A missing
 *  intentMode is tolerated here (legacy plans; the executors refuse it). */
export function validatePlanIntentAction(action: Pick<PlanAction, 'intentMode' | 'intentTarget' | 'intentShareText'>): string | null {
  const mode = action.intentMode as unknown;
  if (mode === undefined || mode === null || mode === '') return null;
  if (!isAgentIntentMode(mode)) return 'plan intent mode is invalid';
  if (mode === 'closepaw' && !sanitizeClosePawGoal(action.intentShareText)) {
    return 'plan ClosePaw goal is empty';
  }
  return null;
}

export function validateAgentPlanSpec(value: unknown): { ok: true; spec: AgentPlanSpecV1 } | { ok: false; reason: string } {
  if (!value || typeof value !== 'object') return { ok: false, reason: 'plan is not an object' };
  const spec = value as Partial<AgentPlanSpecV1>;
  if (spec.kind !== PLAN_SPEC_KIND) return { ok: false, reason: 'plan kind mismatch' };
  if (spec.schemaVersion !== PLAN_SPEC_SCHEMA_VERSION) return { ok: false, reason: 'plan schema version mismatch' };
  if (!spec.agent || typeof spec.agent.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(spec.agent.id)) {
    return { ok: false, reason: 'plan agent id is invalid' };
  }
  if (typeof spec.prompt !== 'string') return { ok: false, reason: 'plan prompt is invalid' };
  if (!spec.tool || typeof spec.tool.type !== 'string') return { ok: false, reason: 'plan tool is invalid' };
  if (!spec.action || typeof spec.action.type !== 'string') return { ok: false, reason: 'plan action is invalid' };
  if (spec.action.type === 'intent') {
    const intentFailure = validatePlanIntentAction(spec.action);
    if (intentFailure) return { ok: false, reason: intentFailure };
  }
  if (!spec.paths || typeof spec.paths.home !== 'string') return { ok: false, reason: 'plan paths are invalid' };
  if (
    spec.limits &&
    spec.limits.charLimit !== undefined &&
    (typeof spec.limits.charLimit !== 'number' || !Number.isFinite(spec.limits.charLimit))
  ) {
    return { ok: false, reason: 'plan char limit is invalid' };
  }
  return { ok: true, spec: spec as AgentPlanSpecV1 };
}
