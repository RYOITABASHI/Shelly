/**
 * Attended "Run now" route decision (DEFERRED.md「マルチエージェント MONITOR
 * ペイン…」 stage (4), design option B).
 *
 * The attended TS chain (lib/agent-manager.ts runAgentOrchestratedBody) is
 * serial by design. The unattended PlanSpec executor
 * (scripts/shelly-plan-executor.js runOrchestrationChain) already dispatches a
 * parallel group's branches for real (withBranchPermit + Promise.allSettled,
 * MAX_PARALLEL_BRANCHES), writes progress.jsonl and honors STOP-ALL in flight.
 * An attended run is handed to the executor ONLY when it would do the same
 * thing the serial chain would, just concurrently:
 *
 *  (a) planParallelGroups gives at least one EFFECTIVE group (>= 2 members) —
 *      otherwise there is nothing to parallelize and the serial chain (with
 *      its per-step escalation ladder and Codex reach) is strictly better;
 *  (b) per step, the provider the attended router would pick first
 *      (resolveEscalationLadder on the step's own instruction) is EXACTLY the
 *      executor's effective tool for that step as baked on disk
 *      (shelly-plan-executor.js effectiveStepTool: a dispatchable step.tool,
 *      else plan.tool) — same type and model. This rejects `tool: auto`
 *      steps the attended router sends elsewhere than plan.tool, and step pins
 *      buildAgentPlanSpec dropped for an autonomous agent. A CLI step
 *      (Codex / Claude Code pin, executor v19+ dispatchCliStep through the
 *      agent driver) is allowed when its disk pin is the same CLI, the
 *      attended first choice is that same CLI and the plan carries
 *      `cliWorker` (parallel CLI steps Inc3) — plan.tool itself must still
 *      be HTTP-dispatchable (it is the aggregation / fallback tool);
 *  (c) a step whose effective tool is local needs plan.tool to be local too:
 *      native only autostarts llama-server when plan.tool.type == 'local'
 *      (AgentRuntime.kt runPlanAgent → ensureLocalLlmServerBeforePlanExecutor);
 *  (d) the ON-DISK PlanSpec is current: it equals a fresh
 *      buildAgentPlanSpec(planAgent, <the opts materialize would use>) on every
 *      field except generatedAt, where planAgent is the caller's
 *      applyMemoryAndSkills(storedAgent) — exactly what materializeAgentBody
 *      builds the stored plan from. agent.prompt (with its baked recall /
 *      skill context) also drives plan.tool (auto scoring, secret scan),
 *      toolLadder, toolLadderExhaustedNote and the autonomous local model, so
 *      a prompt edit whose re-materialize failed must read as stale.
 *      The plan is NEVER rewritten for this route — alarms read that file, so
 *      widening it here would silently change what every later scheduled fire
 *      does.
 *
 * Pure apart from buildAgentPlanSpec's getHomePath(). The caller reads the
 * plan file and the ladder env.
 */
import type { Agent, ToolChoice } from '@/store/types';
import { normalizeSteps, planParallelGroups, type NormalizedStep } from './agent-orchestration';
import { resolveEscalationLadder, type LadderEnv } from './agent-escalation-ladder';
import { PLAN_SPEC_KIND, PLAN_SPEC_SCHEMA_VERSION, buildAgentPlanSpec, toPlanTool, type BuildAgentPlanSpecOptions } from './agent-plan-spec';
import { isResearchStep } from './agent-sources';

/** Mirror of scripts/shelly-plan-executor.js STEP_TOOL_DISPATCHABLE_TYPES. */
export const EXECUTOR_DISPATCHABLE_TOOL_TYPES: ReadonlySet<string> = new Set(['local', 'gemini-api', 'perplexity', 'cerebras', 'groq']);
/** Step tool types the executor runs through the agent driver (v19+,
 *  shelly-plan-executor.js isCliStep / dispatchCliStep — attended user runs
 *  only). Never valid as plan.tool: the final / aggregation fallback stays an
 *  HTTP-dispatchable provider. */
export const EXECUTOR_CLI_TOOL_TYPES: ReadonlySet<string> = new Set(['cli']);
/** CLI workers the executor's driver dispatch knows (shelly-plan-executor.js
 *  CLI_STEP_LABELS / driver --engine). */
export const EXECUTOR_CLI_ENGINES: ReadonlySet<string> = new Set(['codex', 'claude']);
/** Mirror of AgentRuntime.kt PLAN_EXECUTOR_ACTIONS (native refuses anything else). */
export const EXECUTOR_ACTION_TYPES: ReadonlySet<string> = new Set([
  'draft', 'notify', 'webhook', 'cli', 'intent', 'dm-reply', 'api-call', 'social-post', 'browser-pane', '__suppressed__',
]);

export type AttendedRoute =
  /** `cliSteps`: steps the executor runs through the agent driver. */
  | { route: 'executor'; reason: string; groupCount: number; cliSteps: number }
  | { route: 'serial'; reason: string };

function serial(reason: string): AttendedRoute {
  return { route: 'serial', reason };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function typeOf(v: unknown): string | undefined {
  return isRecord(v) && typeof v.type === 'string' ? v.type : undefined;
}

function modelOf(v: unknown): string | undefined {
  return isRecord(v) && typeof v.model === 'string' && v.model ? v.model : undefined;
}

function cliOf(v: unknown): string | undefined {
  return isRecord(v) && typeof v.cli === 'string' && v.cli ? v.cli : undefined;
}

/** A `{type:'cli', cli:'codex'|'claude'}` tool the executor can drive. */
function isExecutorCliTool(v: unknown): boolean {
  const type = typeOf(v);
  const cli = cliOf(v);
  return !!type && EXECUTOR_CLI_TOOL_TYPES.has(type) && !!cli && EXECUTOR_CLI_ENGINES.has(cli);
}

/** Number of effective (>= 2 member) groups in a planParallelGroups result. */
export function effectiveGroupCount(group: (string | undefined)[]): number {
  const seen = new Set<string>();
  group.forEach((g, i) => {
    if (g !== undefined && group.indexOf(g) !== i) seen.add(g);
  });
  return seen.size;
}

/** The buildAgentPlanSpec opts materializeAgentBody uses for the STORED plan
 *  (install / post-run restore, no runOpts): consent + key flags from disk for
 *  an autonomous agent, nothing otherwise. */
export function storedPlanSpecOpts(agent: Agent, env: LadderEnv): BuildAgentPlanSpecOptions {
  if (!agent.autonomous) return {};
  return {
    autonomousCloudConsent: env.autonomousCloudConsent,
    autonomousCloudStop: env.autonomousCloudStop,
    hasCerebrasKey: env.hasCerebrasKey,
    hasGroqKey: env.hasGroqKey,
  };
}

/** JSON-normalized plan without the one field that legitimately varies
 *  between two materializations of the same agent (the build time). */
function normalizedPlan(plan: unknown): unknown {
  const clone = JSON.parse(JSON.stringify(plan)) as Record<string, unknown>;
  delete clone.generatedAt;
  return clone;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** First top-level key whose normalized value differs (for the log line). */
function firstDiffKey(a: unknown, b: unknown): string {
  if (!isRecord(a) || !isRecord(b)) return '(root)';
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  return keys.find((k) => stableStringify(a[k]) !== stableStringify(b[k])) ?? '(none)';
}

/** The tool the ATTENDED serial chain would try first for `step`. */
function attendedPrimaryTool(agent: Agent, step: NormalizedStep, env: LadderEnv): ToolChoice | undefined {
  const stepAgent: Agent = {
    ...agent,
    orchestration: undefined,
    tool: step.tool ?? agent.tool,
    toolPinned: step.tool && step.toolPinned === true ? true : undefined,
  };
  return resolveEscalationLadder(stepAgent, env, step.instruction).tools[0];
}

export function decideAttendedRoute(args: {
  /** The EFFECTIVE agent for this run (skill steps already rehydrated). */
  agent: Agent;
  /** Raw text of `.shelly/agents/plans/plan-agent-<id>.json` ('' when absent). */
  planText: string;
  env: LadderEnv;
  /** The agent materialize builds the STORED plan from: the caller's
   *  applyMemoryAndSkills(storedAgent) (recall + skill context baked into
   *  the prompt). Defaults to `agent` (no memory / no skill). */
  planAgent?: Agent;
}): AttendedRoute {
  const { agent, planText, env } = args;
  const planAgent = args.planAgent ?? agent;
  const steps = normalizeSteps(agent.orchestration);
  if (steps.length < 2) return serial('not a multi-step chain');
  const groupCount = effectiveGroupCount(planParallelGroups(steps).group);
  if (groupCount === 0) return serial('no effective parallel group');
  if (steps.some((s) => s.apiCall)) return serial('api-call step (attended path refuses it)');

  // ── the on-disk plan must parse, be this agent, and be current ───────────
  let plan: unknown;
  try {
    plan = JSON.parse(String(planText || '').trim());
  } catch {
    return serial('on-disk PlanSpec missing or unreadable');
  }
  if (!isRecord(plan)) return serial('on-disk PlanSpec missing or unreadable');
  if (plan.kind !== PLAN_SPEC_KIND || plan.schemaVersion !== PLAN_SPEC_SCHEMA_VERSION) {
    return serial('on-disk PlanSpec has a different kind/schema');
  }
  if (!isRecord(plan.agent) || plan.agent.id !== agent.id) return serial('on-disk PlanSpec agent id mismatch');
  let fresh: unknown;
  try {
    fresh = buildAgentPlanSpec(planAgent, storedPlanSpecOpts(planAgent, env));
  } catch (error) {
    return serial(`could not rebuild the PlanSpec to compare (${error instanceof Error ? error.message : String(error)})`);
  }
  const diskNorm = normalizedPlan(plan);
  const freshNorm = normalizedPlan(fresh);
  if (stableStringify(diskNorm) !== stableStringify(freshNorm)) {
    return serial(`on-disk PlanSpec is stale (differs in "${firstDiffKey(diskNorm, freshNorm)}")`);
  }

  // ── executor-side dispatchability ────────────────────────────────────────
  const planTool = plan.tool;
  const planToolType = typeOf(planTool);
  if (!planToolType || !EXECUTOR_DISPATCHABLE_TOOL_TYPES.has(planToolType)) {
    return serial(`on-disk PlanSpec tool ${planToolType ?? 'missing'} is not executor-dispatchable`);
  }
  const action = typeOf(plan.action);
  if (!action || !EXECUTOR_ACTION_TYPES.has(action)) return serial(`on-disk PlanSpec action ${action ?? 'missing'} unsupported by the executor`);
  if (Array.isArray(plan.actions)) {
    for (const a of plan.actions) {
      const t = typeOf(a);
      if (!t || !EXECUTOR_ACTION_TYPES.has(t)) return serial(`on-disk PlanSpec fan-out action ${t ?? 'missing'} unsupported by the executor`);
    }
  }
  const list = isRecord(plan.steps) && Array.isArray(plan.steps.list) ? (plan.steps.list as unknown[]) : null;
  if (!list || list.length !== steps.length) return serial('on-disk PlanSpec steps do not match the agent (stale)');
  // Isolation-blocked steps fail closed in the executor; keep those serial
  // too so the attended run never fails where the serial chain would not.
  const isolation = isRecord(plan.steps) && Array.isArray(plan.steps.isolation) ? (plan.steps.isolation as unknown[]) : [];
  if (isolation.some((x) => isRecord(x) && typeof x.blocked === 'string')) {
    return serial('on-disk PlanSpec isolation blocks a step');
  }

  // ── sourced chain: no CLI step after web research (review H1) ────────────
  // A step after a web research step of a sourced chain gets untrusted web
  // text (research results / evidence) in its prompt. The serial chain runs
  // such a step text-only (runLadderAttempts textOnly drops cli/auto → local);
  // the executor would hand it to an exec-capable CLI worker. Research is
  // judged like BOTH chains do (executor: effective tool, CLI never research;
  // attended: step tool ?? agent tool) — either one counts.
  const firstResearch = steps.findIndex((s, idx) => {
    if (idx === steps.length - 1 || s.apiCall) return false;
    const disk = list[idx];
    const diskTool = isRecord(disk) ? disk.tool : undefined;
    const diskType = typeOf(diskTool);
    const executorType = diskType && EXECUTOR_DISPATCHABLE_TOOL_TYPES.has(diskType) ? diskType : planToolType;
    const executorResearch = !(diskType && EXECUTOR_CLI_TOOL_TYPES.has(diskType)) && isResearchStep(s.instruction, executorType);
    const attendedResearch = isResearchStep(s.instruction, (s.tool ?? agent.tool)?.type);
    return executorResearch || attendedResearch;
  });
  if (firstResearch !== -1) {
    const lateCli = steps.findIndex((s, idx) => idx > firstResearch && !!s.tool && EXECUTOR_CLI_TOOL_TYPES.has(s.tool.type));
    if (lateCli !== -1) {
      return serial(
        `step ${lateCli + 1} is a CLI step after web research step ${firstResearch + 1} (its input would carry web text; the serial chain runs it text-only)`,
      );
    }
  }

  // ── per step: attended provider == executor effective provider ───────────
  let cliSteps = 0;
  for (let i = 0; i < steps.length; i++) {
    const n = i + 1;
    const disk = list[i];
    if (!isRecord(disk)) return serial(`on-disk PlanSpec step ${n} unreadable`);
    if (disk.apiCall) return serial(`on-disk PlanSpec step ${n} is an api-call step`);
    // Parallel CLI steps Inc3: a step pinned to a CLI worker the executor
    // drives (Codex / Claude Code) runs there through shelly-agent-driver.js
    // — the same gate the serial chain's CLI step goes through — when the
    // attended router would also pick exactly that CLI first (a pinned CLI
    // runs alone attended, lib/agent-escalation-ladder.ts) and the plan
    // carries the cliWorker block the executor builds the driver argv from.
    if (steps[i].tool && EXECUTOR_CLI_TOOL_TYPES.has(steps[i].tool!.type)) {
      const stepCli = (steps[i].tool as { cli?: string }).cli;
      if (!stepCli || !EXECUTOR_CLI_ENGINES.has(stepCli)) {
        return serial(`step ${n} is pinned to cli:${stepCli ?? '?'} (the executor drives codex / claude only)`);
      }
      if (!isExecutorCliTool(disk.tool) || cliOf(disk.tool) !== stepCli) {
        return serial(`on-disk PlanSpec step ${n} lost its cli:${stepCli} pin (executor would not run that CLI)`);
      }
      if (!isRecord(plan.cliWorker) || !isRecord(plan.cliWorker.policy) || typeof plan.cliWorker.cwd !== 'string') {
        return serial(`on-disk PlanSpec has no cliWorker block for step ${n}'s cli:${stepCli}`);
      }
      let primary: ToolChoice | undefined;
      try {
        primary = attendedPrimaryTool(agent, steps[i], env);
      } catch {
        return serial(`step ${n}: route could not be resolved`);
      }
      if (!primary || primary.type !== 'cli' || primary.cli !== stepCli) {
        const got = primary ? (primary.type === 'cli' ? `cli:${primary.cli}` : primary.type) : 'nothing';
        return serial(`step ${n} provider drift: attended ${got} vs executor cli:${stepCli}`);
      }
      cliSteps += 1;
      continue;
    }
    if (steps[i].tool && !EXECUTOR_DISPATCHABLE_TOOL_TYPES.has(steps[i].tool!.type)) {
      return serial(`step ${n} is pinned to ${steps[i].tool!.type} (not executor-dispatchable)`);
    }
    const diskStepType = typeOf(disk.tool);
    if (steps[i].tool && diskStepType === undefined) {
      return serial(`step ${n}'s ${steps[i].tool!.type} pin was dropped from the PlanSpec (autonomous policy) — executor would run plan.tool`);
    }
    if (diskStepType !== undefined && !EXECUTOR_DISPATCHABLE_TOOL_TYPES.has(diskStepType)) {
      return serial(`on-disk PlanSpec step ${n} tool ${diskStepType} would be silently re-routed by the executor`);
    }
    const effective = diskStepType !== undefined ? disk.tool : planTool;
    const effectiveType = typeOf(effective)!;
    if (effectiveType === 'local' && planToolType !== 'local') {
      return serial(`step ${n} runs on local but plan.tool is ${planToolType} (native only autostarts llama-server for a local plan.tool)`);
    }
    let primary: ToolChoice | undefined;
    try {
      primary = attendedPrimaryTool(agent, steps[i], env);
    } catch {
      return serial(`step ${n}: route could not be resolved`);
    }
    if (!primary || !EXECUTOR_DISPATCHABLE_TOOL_TYPES.has(primary.type)) {
      return serial(`step ${n} routes to ${primary?.type ?? 'nothing'} attended (not executor-dispatchable)`);
    }
    const attended = toPlanTool(primary);
    const effectiveModel = modelOf(effective) ?? modelOf(toPlanTool({ type: effectiveType } as ToolChoice));
    if (attended.type !== effectiveType || (attended.model ?? undefined) !== effectiveModel) {
      return serial(
        `step ${n} provider drift: attended ${attended.type}${attended.model ? `/${attended.model}` : ''} vs executor ${effectiveType}${effectiveModel ? `/${effectiveModel}` : ''}`,
      );
    }
  }
  return {
    route: 'executor',
    reason: `${groupCount} effective parallel group(s), every step's provider matches the executor, on-disk PlanSpec current, cli=${cliSteps}`,
    groupCount,
    cliSteps,
  };
}

/**
 * Article pipeline Run now (2026-11-09). A longform chain, or any chain with
 * a `local` step, has exactly one runner: the PlanSpec executor
 * (shelly-plan-executor.js runOrchestrationChain). The serial chain has no
 * `local` step and its per-step .sh cannot carry longform text, so Run now
 * hands such an agent to the SAME native launch a schedule fire uses — with
 * the on-disk plan as is (never rewritten) — instead of refusing it.
 */
export function isExecutorOnlyChain(agent: Pick<Agent, 'orchestration'> | undefined): boolean {
  if (!agent?.orchestration) return false;
  return agent.orchestration.longform === true || normalizeSteps(agent.orchestration).some((s) => !!s.local);
}

export function isLocalPlanAgent(agent: Pick<Agent, 'tool'>): boolean {
  return agent.tool?.type === 'local' && agent.tool.execution === 'plan-executor';
}

export type ExecutorOnlyRoute =
  /** `cliSteps`: steps the executor runs through the agent driver (stats only). */
  | { ok: true; cliSteps: number }
  | { ok: false; reason: string };

/**
 * Whether the on-disk PlanSpec is THIS executor-only chain, so the native
 * launch runs what the schedule would run and nothing else. No freshness
 * comparison: a schedule fire reads the same file as is, and the executor
 * re-validates it (longformPlanRefusal / textOnlyPlanRefusal /
 * normalizeStepLocal) before any step. This only refuses a plan that is
 * missing, another agent's, or not this chain's shape (e.g. a plain plan left
 * behind, which native would otherwise run as a different chain).
 */
export function decideExecutorOnlyRoute(args: { agent: Agent; planText: string }): ExecutorOnlyRoute {
  const { agent, planText } = args;
  const steps = normalizeSteps(agent.orchestration);
  let plan: unknown;
  try {
    plan = JSON.parse(isLocalPlanAgent(agent) ? planText : String(planText || '').trim());
  } catch {
    return { ok: false, reason: 'on-disk PlanSpec missing or unreadable' };
  }
  if (!isRecord(plan)) return { ok: false, reason: 'on-disk PlanSpec missing or unreadable' };
  if (plan.kind !== PLAN_SPEC_KIND || plan.schemaVersion !== PLAN_SPEC_SCHEMA_VERSION) {
    return { ok: false, reason: 'on-disk PlanSpec has a different kind/schema' };
  }
  if (!isRecord(plan.agent) || plan.agent.id !== agent.id) return { ok: false, reason: 'on-disk PlanSpec agent id mismatch' };
  if (isLocalPlanAgent(agent)) {
    const fresh = buildAgentPlanSpec(agent);
    if (fresh.routeDecision.guard !== 'configured-tool' || fresh.tool.type !== 'local' ||
        fresh.action.type !== 'draft' || fresh.actions || fresh.steps || fresh.agent.autonomous) {
      return { ok: false, reason: 'expected a configured single-step local draft' };
    }
    if (stableStringify(normalizedPlan(plan)) !== stableStringify(normalizedPlan(fresh))) {
      return { ok: false, reason: 'on-disk local PlanSpec differs from the registered agent' };
    }
    return { ok: true, cliSteps: 0 };
  }
  const diskSteps = isRecord(plan.steps) ? plan.steps : null;
  const list = diskSteps && Array.isArray(diskSteps.list) ? (diskSteps.list as unknown[]) : null;
  if (!diskSteps || !list || list.length !== steps.length) {
    return { ok: false, reason: 'on-disk PlanSpec steps do not match the agent' };
  }
  if ((agent.orchestration?.longform === true) !== (diskSteps.longform === true)) {
    return { ok: false, reason: 'on-disk PlanSpec longform flag does not match the agent' };
  }
  for (let i = 0; i < steps.length; i++) {
    const disk = list[i];
    if (!isRecord(disk)) return { ok: false, reason: `on-disk PlanSpec step ${i + 1} unreadable` };
    if (!!steps[i].local !== (disk.local !== undefined && disk.local !== null)) {
      return { ok: false, reason: `on-disk PlanSpec step ${i + 1} local kind does not match the agent` };
    }
  }
  const cliSteps = list.filter((s) => isRecord(s) && EXECUTOR_CLI_TOOL_TYPES.has(typeOf(s.tool) ?? '')).length;
  return { ok: true, cliSteps };
}
