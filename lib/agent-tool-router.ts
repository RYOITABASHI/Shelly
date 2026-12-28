/**
 * lib/agent-tool-router.ts — Selects the appropriate CLI/LLM for agent tasks.
 * When tool.type === 'auto', analyzes the prompt keywords and suggests.
 */
import { Agent, AgentOrchestrationStep, AgentRouteDecision, ToolChoice } from '@/store/types';
import { normalizeStep, planParallelGroups } from './agent-orchestration';
import { autonomousWebConsentCovers, consentSignalsFor, credentialClass } from './agent-credential-policy';
import { scanForSecrets } from './secret-guard';
import { detectExplicitToolUsage } from './agent-tool-mentions';
import { AGENT_CLI_WORKERS, cliIdOf } from './agent-cli-workers';
import { localModelKnownMissing } from './local-model-presence';
import { continuousExcludesPaidApi, guardContinuousTool, isPaidApiTool } from './agent-continuous';
import {
  scoreRoutes,
  detectRouteSignals,
  hasAny,
  CODE_KW as CODE_KEYWORDS,
  // NARROW set — matches what the Layer-2 scorer treats as academic-domain, NOT
  // the broad RESEARCH_KW (which includes generic citation words like 出典/引用/
  // 調べ). Using RESEARCH_KW here would route a plain "collect news with
  // sources" prompt to the paid Perplexity tier instead of Gemini — exactly the
  // bug agent-router-scoring.ts's ACADEMIC_WEB_KW comment documents avoiding.
  ACADEMIC_WEB_KW as ACADEMIC_KEYWORDS,
  TRANSFORM_KW as TRANSFORM_KEYWORDS,
} from './agent-router-scoring';

export interface ToolSuggestion {
  tool: ToolChoice;
  label: string;
  reason: string;
  keyword?: string;
  /** True when the tool was EXPLICITLY named by the user (suggestToolForDraft's
   *  single-clause pin), not inferred from keywords. Carried on the draft as
   *  `toolExplicit` so the confirm/persist boundary keeps the concrete tool
   *  instead of re-storing `auto` (resolveConfirmedToolAndRunOn). */
  explicit?: boolean;
}

export interface AgentRouteResolution {
  tool: ToolChoice;
  decision: AgentRouteDecision;
}

const WRITING_RE =
  /書いて|作文|下書き|文章|文面|挨拶|あいさつ|俳句|短歌|ひな形|雛形|テンプレ|アイデア|アイディア|考えて|提案|励まし|リマインド|思い出させ|\b(?:write|draft|compose|poem|haiku|story|template|ideas?|brainstorm|remind)\b/i;
// Anything the local model could only invent: files, commands, device state, live facts.
const NEEDS_TOOLS_RE =
  /[~\w.]*\/[\w.~-]+|https?:|`|\.\w{2,4}\b|ファイル|フォルダ|ディレクトリ|(?<!ブ)ログ|コマンド|スクリプト|実行|起動|再起動|削除|消して|移動|コピー|バックアップ|整理|インストール|更新|確認|チェック|監視|調べ|読んで|開いて|送信|送って|保存|ディスク|容量|バッテリー|電池|メモリ|ストレージ|カレンダー|予定[をはが]|メール|連絡先|写真|画像|スクショ|スクリーンショット|現在地|位置情報|天気|気温|株価|為替|価格|サイト|サーバ|\b(?:cpu|files?|folders?|director(?:y|ies)|logs?|commands?|scripts?|run|execute|delete|remove|move|copy|back ?up|save|install|update|check|monitor|read|open|send|disk|storage|battery|memory|calendar|schedule|e-?mails?|inbox|contacts?|photos?|images?|screenshots?|location|weather|temperature|stocks?|prices?|sites?|websites?|servers?|uptime|git|repo)\b/i;

/** A task whose whole result is text the model writes itself. Unsure = false. */
export function isPlainWriting(prompt: string): boolean {
  const { needsWeb, needsSearch, collects } = detectRouteSignals(prompt);
  return WRITING_RE.test(prompt) && !NEEDS_TOOLS_RE.test(prompt) && !needsWeb && !needsSearch && collects !== true;
}

export function suggestTool(prompt: string): ToolSuggestion {
  const lower = prompt.toLowerCase();

  // Priority 1: Academic
  const academicKeyword = hasAny(lower, ACADEMIC_KEYWORDS);
  if (academicKeyword) {
    return {
      tool: { type: 'perplexity', model: 'sonar-deep-research' },
      label: 'Perplexity API',
      reason: 'Academic/research content — Perplexity provides search-backed results with citations',
      keyword: academicKeyword,
    };
  }

  // Priority 2: Code/GitHub
  const codeKeyword = hasAny(lower, CODE_KEYWORDS);
  if (codeKeyword) {
    return {
      tool: { type: 'cli', cli: 'codex' },
      label: 'Codex CLI',
      reason: 'Code/GitHub tasks — Codex is the supported background CLI path',
      keyword: codeKeyword,
    };
  }

  // Priority 3: Text transformation
  const transformKeyword = hasAny(lower, TRANSFORM_KEYWORDS);
  if (transformKeyword) {
    return {
      tool: { type: 'local', model: 'Qwen3.5-0.8B-Q4_K_M' },
      label: 'Local LLM',
      reason: 'Text processing — local LLM is free and fast for transformation tasks',
      keyword: transformKeyword,
    };
  }

  // Default for writing: on-device, so the agent works without a network, an
  // account or a key. Not one the scorer finds too heavy, or without a model.
  if (isPlainWriting(prompt) && !localModelKnownMissing() && scoreRoutes(prompt).tool.type === 'local') {
    return {
      tool: { type: 'local' },
      label: 'Local LLM',
      reason: 'Writing — runs on this device, no network needed',
    };
  }

  return {
    tool: { type: 'gemini-api' },
    label: 'Gemini API',
    reason: 'General-purpose — Gemini API uses Google AI Studio quota without relying on the removed CLI path',
  };
}

/**
 * Tool selection for an agent DRAFT (NL registration / slot-fill / LLM
 * extraction merge): an explicit "use this tool" mention in a SINGLE-clause
 * request (lib/agent-tool-mentions.ts detectExplicitToolUsage — the same
 * TOOL_MENTIONS table multi-step chains use per clause) pins the agent-level
 * tool, overriding suggestTool's keyword tiers. The pin is persisted as the
 * agent's configured `tool`, so every executor (attended ladder, the
 * scheduled `.sh`, the PlanSpec executor) sees guard 'configured-tool' for it.
 *
 * `mentionText` — usually the draft's rawText — is checked too because
 * derivePrompt / an LLM-extracted prompt may have stripped the "パープレで"
 * phrase out of `prompt`. `orchestrated` (≥2 steps) skips the agent-level pin:
 * a chain already pins per step, and its agent-level tool (the default for
 * unpinned steps and the executor-routing input) keeps today's behavior.
 */
export function suggestToolForDraft(
  prompt: string,
  opts: {
    mentionText?: string;
    orchestrated?: boolean;
    /** The chain's steps (orchestrated drafts only) — see the all-local rule below. */
    steps?: ReadonlyArray<string | { tool?: ToolChoice; apiCall?: unknown }>;
  } = {},
): ToolSuggestion {
  // 2026-10-30: a chain whose EVERY step is pinned to the local LLM gets a
  // local agent-level tool too. The agent-level tool becomes plan.tool, and
  // native only autostarts llama-server for a local plan.tool
  // (ensureLocalLlmServerBeforePlanExecutor) — a keyword-scored cloud
  // agent-level tool would leave the executor's local steps with no server
  // (and keeps decideAttendedRoute from choosing the parallel executor route).
  const allLocal = opts.orchestrated ? localAgentToolForSteps(opts.steps) : undefined;
  if (allLocal) return allLocal;
  const onlyCli = opts.orchestrated ? soleCliSuggestion(opts.steps, `${opts.mentionText ?? prompt}`) : undefined;
  if (onlyCli) return onlyCli;
  if (!opts.orchestrated) {
    const pinned = detectExplicitToolUsage(prompt) ?? detectExplicitToolUsage(opts.mentionText);
    if (pinned) {
      return {
        tool: pinned,
        label: toolChoiceToLabel(pinned),
        reason: 'Explicitly named in the request — pinned over keyword routing',
        explicit: true,
      };
    }
  }
  return suggestTool(prompt);
}

/** A chain that starts on a CLI worker and names no other tool ("Codexで直して、
 *  要約して") gets that CLI as its agent-level tool, so the unpinned steps do not
 *  hand its results to an API the user never named. `request` must say to USE the
 *  CLI ("Codexの新機能を調べて、要約して" is about it). A step that quotes web text
 *  still runs on the local LLM (sourced chains, agent-executor.ts). Parallel
 *  fan-outs are decided earlier (cliFanOutLocalSuggestion). */
export function soleCliSuggestion(
  steps: ReadonlyArray<string | { tool?: ToolChoice; toolPinned?: boolean; apiCall?: unknown }> | null | undefined,
  request: string,
): ToolSuggestion | undefined {
  if (!steps || steps.length < 2) return undefined;
  const first = steps[0];
  const cli = typeof first === 'string' || first.toolPinned !== true ? undefined : cliIdOf(first.tool);
  if (!cli || cliIdOf(detectExplicitToolUsage(request)) !== cli) return undefined;
  for (const s of steps) {
    if (typeof s === 'string') continue;
    if (s.apiCall || (s.tool && cliIdOf(s.tool) !== cli)) return undefined;
  }
  const tool: ToolChoice = { type: 'cli', cli };
  return { tool, label: toolChoiceToLabel(tool), reason: 'The only tool named in the request', explicit: true };
}

/** The agent-level tool after the user changed step providers, or undefined when
 *  it stays. Only an explicit CLI is affected: `all` = the provider asked for
 *  every step ('auto' re-scores); otherwise the CLI stays while it is still the
 *  only one the chain names. */
export function retoolChainAfterStepPatch(
  draft: { tool?: ToolChoice; toolExplicit?: boolean; prompt: string; rawText: string },
  steps: ReadonlyArray<string | { tool?: ToolChoice; toolPinned?: boolean; apiCall?: unknown }>,
  all: ToolChoice | undefined,
): ToolSuggestion | undefined {
  const cli = draft.toolExplicit ? cliIdOf(draft.tool) : undefined;
  if (!cli) return undefined;
  if (all && all.type !== 'auto') {
    if (cliIdOf(all) === cli) return undefined;
    return { tool: all, label: toolChoiceToLabel(all), reason: 'Chosen for every step', explicit: true };
  }
  if (!all && cliIdOf(soleCliSuggestion(steps, draft.rawText)?.tool) === cli) return undefined;
  return localAgentToolForSteps(steps) ?? suggestTool(draft.prompt || draft.rawText);
}

/** Re-deriving the tool of an existing draft: a CLI the user already named stays
 *  unless the new text names another tool. */
export function keepNamedCli(
  suggestion: ToolSuggestion,
  draft: { tool?: ToolChoice; toolExplicit?: boolean },
): ToolSuggestion {
  if (suggestion.explicit || !draft.toolExplicit || !draft.tool || !cliIdOf(draft.tool)) return suggestion;
  return { tool: draft.tool, label: toolChoiceToLabel(draft.tool), reason: 'The tool named in the request', explicit: true };
}

/** The local agent-level tool for a chain of >= 2 steps that are ALL pinned
 *  to the local LLM (see suggestToolForDraft), else undefined. Exported for
 *  the draft paths that set the steps after the tool (conversational merge). */
export function allLocalStepSuggestion(
  steps: ReadonlyArray<string | { tool?: ToolChoice; apiCall?: unknown }> | null | undefined,
): ToolSuggestion | undefined {
  if (!steps || steps.length < 2) return undefined;
  const tools = steps.map((s) => (typeof s === 'string' || s.apiCall ? undefined : s.tool));
  if (!tools.every((t) => t?.type === 'local')) return undefined;
  const first = tools[0] as Extract<ToolChoice, { type: 'local' }>;
  const sameModel = tools.every((t) => (t as { model?: string }).model === first.model);
  const tool: ToolChoice = sameModel ? { ...first } : { type: 'local' };
  return { tool, label: toolChoiceToLabel(tool), reason: 'Every step was pinned to the local LLM', explicit: true };
}

/**
 * Parallel CLI steps Inc4 (docs/superpowers/specs/2026-11-01-parallel-cli-steps-plan.md):
 * a chain that pins some steps to a CLI worker (Codex / Claude Code) and
 * leaves the rest — always including the final step — unpinned or on the
 * local LLM ("in parallel, using Codex A, using Claude Code B, then combine
 * the two") gets a local agent-level tool — only when a CLI-pinned step is
 * in an effective parallel group (a serial chain keeps today's scoring). The agent-level tool is plan.tool and the
 * engine of the unpinned final step; a keyword-scored cloud / A-B tool there
 * would keep decideAttendedRoute off the parallel executor route (plan.tool
 * must be HTTP-dispatchable) and could silently send the aggregation to an
 * API the user never named. Any other pin (Perplexity, Gemini, an api-call
 * step) keeps today's scoring.
 */
export function cliFanOutLocalSuggestion(
  steps: ReadonlyArray<string | { tool?: ToolChoice; toolPinned?: boolean; apiCall?: unknown }> | null | undefined,
): ToolSuggestion | undefined {
  if (!steps || steps.length < 2) return undefined;
  let cliPins = 0;
  const localModels = new Set<string | undefined>();
  for (const s of steps) {
    if (typeof s === 'string') continue;
    if (s.apiCall) return undefined;
    if (!s.tool) continue;
    if (s.tool.type === 'local') {
      localModels.add((s.tool as { model?: string }).model);
      continue;
    }
    if (s.tool.type === 'cli' && cliIdOf(s.tool) && s.toolPinned === true) {
      cliPins++;
      continue;
    }
    return undefined;
  }
  const last = steps[steps.length - 1];
  if (typeof last !== 'string' && last.tool?.type === 'cli') return undefined;
  if (cliPins === 0) return undefined;
  // Only a fan-out: an EFFECTIVE parallel group (planParallelGroups — the
  // single authority on what runs in parallel) with a CLI-pinned member. A
  // serial "Codexで…、要約して" chain keeps today's scoring.
  const normalized = steps.map((s) => normalizeStep(s as string | AgentOrchestrationStep));
  const group = planParallelGroups(normalized).group;
  const cliInGroup = normalized.some((s, i) => group[i] !== undefined && s.tool?.type === 'cli');
  if (!cliInGroup) return undefined;
  const model = localModels.size === 1 ? [...localModels][0] : undefined;
  const tool: ToolChoice = model ? { type: 'local', model } : { type: 'local' };
  return {
    tool,
    label: toolChoiceToLabel(tool),
    reason: 'CLI-pinned steps with an unpinned final step: the rest runs on the local LLM',
    explicit: true,
  };
}

/** The local agent-level tool a chain's step pins call for (all-local, or
 *  CLI pins mixed with unpinned / local steps), else undefined. */
export function localAgentToolForSteps(
  steps: ReadonlyArray<string | { tool?: ToolChoice; toolPinned?: boolean; apiCall?: unknown }> | null | undefined,
): ToolSuggestion | undefined {
  return allLocalStepSuggestion(steps) ?? cliFanOutLocalSuggestion(steps);
}

function textForSecretScan(agent: Agent): string {
  return [
    agent.name,
    agent.description,
    agent.prompt,
    agent.outputTemplate,
    agent.action?.webhookUrl,
    agent.action?.command,
    agent.action?.intentTarget,
    agent.action?.intentShareText,
  ].filter(Boolean).join('\n');
}

function routeForTool(tool: ToolChoice): AgentRouteDecision['route'] {
  if (tool.type === 'local') return 'on-device';
  if (tool.type === 'ab-article-eval') return 'hybrid';
  return 'cloud';
}

function cloudFallbackTool(agent: Agent, routeText: string): ToolChoice {
  if (credentialClass(agent.tool) === 'api-key' && agent.tool.type !== 'auto') {
    return agent.tool;
  }
  const suggested = suggestTool(routeText);
  return credentialClass(suggested.tool) === 'api-key' ? suggested.tool : { type: 'gemini-api' };
}

function onDeviceFallbackTool(tool: ToolChoice): ToolChoice {
  if (tool.type === 'local') return tool;
  return { type: 'local', model: 'Qwen3.5-0.8B-Q4_K_M' };
}

/**
 * `routeTextOverride` (2026-08-03, see resolveEscalationLadder's doc comment in
 * lib/agent-escalation-ladder.ts for the full on-device bug write-up): the text
 * the keyword scorer / suggestTool judge the task by. An orchestration step's
 * `agent.prompt` is buildStepPrompt's COMPOSITE (base prompt + prior step
 * results + instruction), so keyword-matching it lets the previous step's
 * collected content (news text full of freshness/collection/research words)
 * hijack THIS step's tool selection. Chained-step callers pass the step's own
 * raw instruction. Absent/blank → `agent.prompt`, byte-identical to the old
 * behavior for every existing caller.
 *
 * SECURITY: the override affects tool SELECTION only. scanForSecrets below
 * deliberately keeps scanning the FULL agent text (textForSecretScan includes
 * agent.prompt — the composite actually sent to the backend), so a secret
 * carried in from a prior step's result still forces the on-device route.
 */
export function resolveAgentRoute(agent: Agent, routeTextOverride?: string): AgentRouteResolution {
  const resolved = resolveAgentRouteBase(agent, routeTextOverride);
  // Continuous mode at a ¥0 daily budget (lib/agent-continuous.ts): whatever
  // the route picked, a loop never runs on an API-key backend — local LLM, or
  // Codex for a web-mandatory task. Every other agent is untouched.
  if (!continuousExcludesPaidApi(agent) || !isPaidApiTool(resolved.tool)) return resolved;
  const routeText = routeTextOverride && routeTextOverride.trim() ? routeTextOverride : agent.prompt;
  const tool = guardContinuousTool(agent, resolved.tool, detectRouteSignals(routeText).needsWeb);
  return {
    tool,
    decision: {
      ...resolved.decision,
      route: routeForTool(tool),
      toolType: tool.type,
      toolLabel: toolChoiceToLabel(tool),
      why: `${resolved.decision.why} (continuous mode: ${resolved.tool.type} is a paid API and the daily budget is ¥0 → ${tool.type === 'local' ? 'local LLM' : 'Codex'}.)`,
    },
  };
}

function resolveAgentRouteBase(agent: Agent, routeTextOverride?: string): AgentRouteResolution {
  const routeText = routeTextOverride && routeTextOverride.trim() ? routeTextOverride : agent.prompt;
  const secret = scanForSecrets(textForSecretScan(agent));
  if (secret.hasSecret) {
    const tool = onDeviceFallbackTool(agent.tool);
    return {
      tool,
      decision: {
        route: 'on-device',
        toolType: tool.type,
        toolLabel: toolChoiceToLabel(tool),
        guard: 'secret',
        why: 'Secret guard matched task text; this run is forced to local/on-device and cloud fallback is disabled.',
        secretKinds: secret.kinds,
        noCloudFallback: true,
      },
    };
  }

  const runOn = agent.runOn ?? 'auto';
  if (runOn === 'on-device') {
    const tool = onDeviceFallbackTool(agent.tool);
    return {
      tool,
      decision: {
        route: 'on-device',
        toolType: tool.type,
        toolLabel: toolChoiceToLabel(tool),
        guard: 'manual-pin',
        why: 'Agent is manually pinned to on-device execution.',
      },
    };
  }

  if (runOn === 'cloud') {
    const tool = cloudFallbackTool(agent, routeText);
    return {
      tool,
      decision: {
        route: 'cloud',
        toolType: tool.type,
        toolLabel: toolChoiceToLabel(tool),
        guard: 'manual-pin',
        why: 'Agent is manually pinned to cloud execution.',
      },
    };
  }

  if (agent.autonomous && agent.tool.type === 'auto') {
    return {
      tool: agent.tool,
      decision: {
        route: 'cloud',
        toolType: agent.tool.type,
        toolLabel: toolChoiceToLabel(agent.tool),
        guard: 'autonomous-policy',
        why: 'Autonomous auto route resolves to the OAuth Codex driver path; API-key backends are refused.',
      },
    };
  }

  if (agent.tool.type === 'auto') {
    // Layer-2 (Phase 2b): after the hard guards, score candidate tools offline
    // and pick the best. Hard guards above already returned, so the scorer can
    // never override a forced-local secret-guard / pin / autonomous decision.
    // Scored against routeText (the step's own instruction on the orchestration
    // path), not the composite agent.prompt — see this function's doc comment.
    const scored = scoreRoutes(routeText);
    return {
      tool: scored.tool,
      decision: {
        route: routeForTool(scored.tool),
        toolType: scored.tool.type,
        toolLabel: scored.toolLabel,
        guard: scored.guard,
        keyword: scored.keyword,
        why: scored.why,
        score: { confidence: scored.confidence, candidates: scored.candidates },
      },
    };
  }

  return {
    tool: agent.tool,
    decision: {
      route: routeForTool(agent.tool),
      toolType: agent.tool.type,
      toolLabel: toolChoiceToLabel(agent.tool),
      guard: 'configured-tool',
      why: 'Agent uses its configured tool.',
    },
  };
}

/**
 * Check if a CLI tool is available in the system PATH.
 */
export async function checkToolAvailability(
  runCommand: (cmd: string) => Promise<string>
): Promise<Record<string, boolean>> {
  const tools = ['codex'];
  const results: Record<string, boolean> = {};

  for (const tool of tools) {
    try {
      const output = await runCommand(`which ${tool} 2>/dev/null && echo "found" || echo "notfound"`);
      results[tool] = output.trim().includes('found');
    } catch {
      results[tool] = false;
    }
  }

  // Check local LLM
  try {
    const output = await runCommand(
      [
        `(command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 http://127.0.0.1:8080/v1/models >/dev/null 2>&1 && echo found)`,
        `(command -v wget >/dev/null 2>&1 && wget -q -T 2 -O - http://127.0.0.1:8080/v1/models >/dev/null 2>&1 && echo found)`,
        `(command -v toybox >/dev/null 2>&1 && printf 'GET /v1/models HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' | toybox nc -w 2 127.0.0.1 8080 2>/dev/null | grep -q 'HTTP/1\\.[01] 200' && echo found)`,
        `echo notfound`,
      ].join(' || ')
    );
    results['local'] = !output.includes('notfound');
  } catch {
    results['local'] = false;
  }

  return results;
}

export function toolChoiceToLabel(tool: ToolChoice): string {
  switch (tool.type) {
    case 'cli':
      return AGENT_CLI_WORKERS[cliIdOf(tool) ?? 'codex'].label;
    case 'gemini-api':
      return tool.model ? `Gemini API (${tool.model})` : 'Gemini API';
    case 'cerebras':
      return tool.model ? `Cerebras (${tool.model})` : 'Cerebras';
    case 'groq':
      return tool.model ? `Groq (${tool.model})` : 'Groq';
    case 'openrouter':
      return tool.model ? `OpenRouter (${tool.model})` : 'OpenRouter';
    case 'local':
      return 'Local LLM';
    case 'perplexity':
      return tool.model ? `Perplexity API (${tool.model})` : 'Perplexity API';
    case 'ab-article-eval':
      return `A/B Article Eval (${tool.localModel || 'local'} vs ${tool.codexCmd || 'codex'})`;
    case 'auto':
      return 'Auto';
  }
}

/**
 * Pick the tool an agent is STORED with when confirmed from the creation flow.
 * The SINGLE source of truth for the autonomous tool override — called by BOTH
 * the confirm card and the @agent submit handler so they can never disagree.
 *
 * Mirrors generateRunScript's autonomous resolution EXACTLY:
 *   - local stays local (an on-device transform is a valid autonomous path),
 *   - a web backend (gemini-api/perplexity) is kept ONLY with consent + needsWeb
 *     (the P1 path; generateRunScript bakes a Codex fallback for the fire),
 *   - everything else (auto, cli, or an api-key tool without consent/needsWeb) →
 *     the gated Codex driver.
 * The needsWeb gate is load-bearing: suggestTool defaults a general prompt to
 * gemini-api, so without it a non-web autonomous task would store gemini-api and
 * the runtime would REFUSE it (api-key backend not allowed when needsWeb is
 * false), dead-ending every scheduled fire in a refusal.
 */
export function resolveAutonomousFinalTool(
  autonomous: boolean,
  scoredTool: ToolChoice,
  cloudConsent: boolean,
  needsWeb: boolean,
  /** Research intent: detectRouteSignals(prompt).needsSearch || .collects. Lets a
   *  consented Perplexity pin on a research task without a hard web signal
   *  (「パープレで量子計算について調べて」) be kept (review M1). */
  needsSearch = false,
): ToolChoice {
  if (!autonomous) return scoredTool;
  if (scoredTool.type === 'local') return scoredTool;
  // Same consent predicate as generateRunScript / buildAgentPlanSpec / the
  // escalation ladder (2026-10-15).
  return autonomousWebConsentCovers(scoredTool, { needsWeb, needsSearch }, cloudConsent) ? scoredTool : { type: 'cli', cli: 'codex' };
}

/**
 * The FULL tool + runOn pair an agent is PERSISTED with at the confirm/submit
 * boundary (hooks/use-ai-pane-dispatch.ts's confirmAgentDraftInner, and the
 * same hook's just-registered correction window when the autonomous toggle is
 * turned on). Pure and exported so the derivation is unit-testable and can
 * never drift between its two call sites.
 *
 * 2026-08-03 on-device bug (DEFERRED.md「会話型登録がステップピンを無視して
 * エージェント全体をローカル固定にする」): this boundary used to AUTO-DERIVE
 * `runOn: 'on-device'` whenever the resolved autonomous tool was local. That
 * synthesized value is indistinguishable from a runOn the user really picked
 * by hand, and resolveAgentRoute treats `runOn === 'on-device'` as a manual
 * hard pin that outranks EVERYTHING below it — including an orchestration
 * step's own explicit tool pin (`{...agent, tool: step.tool}` still carries
 * the agent's runOn). Net effect on device: a chain registered as
 * "Perplexityで集めて → ローカルLLMで要約して → 通知して" got agent-level
 * tool=local (suggestTool saw 「要約」 in the composite prompt) → runOn
 * 'on-device' auto-written → EVERY step forced to local/manual-pin, the
 * Perplexity-pinned collect step included — which then fabricated "news" with
 * invented URLs and logged success.
 *
 * The fix: runOn is a USER field — persist exactly what the confirm surface
 * handed us (`runOn` here; AgentConfirmCard passes the picker value for
 * non-autonomous and 'auto' for autonomous, draftToConfirmedAgentDraft always
 * passes 'auto') and never synthesize a pin the user didn't make. A local
 * tool needs no runOn pin to run locally: resolveAgentRoute's
 * 'configured-tool' branch already routes tool:local on-device. The router's
 * manual-pin precedence itself is intentionally UNCHANGED (see
 * store/types.ts's Agent.runOn doc comment and ab514e73a7): a runOn the user
 * really set still outranks step pins — it just has to actually come from
 * the user now.
 */
export function resolveConfirmedToolAndRunOn(opts: {
  autonomous: boolean;
  /** The confirm surface's runOn value ('auto' unless the user picked a pin). */
  runOn: 'auto' | 'on-device' | 'cloud';
  /** The draft's scored/suggested tool (confirmed.tool). */
  tool: ToolChoice;
  cloudConsent: boolean;
  needsWeb: boolean;
  /** Research intent (detectRouteSignals(prompt) needsSearch or collects), see
   *  resolveAutonomousFinalTool. Absent = false (Perplexity needs needsWeb). */
  needsSearch?: boolean;
  /** 2026-10-15: the draft's tool was EXPLICITLY named by the user
   *  (ParsedAgentDraft.toolExplicit — e.g. 「パープレで…」). A non-autonomous
   *  RUN ON = Auto agent then keeps that concrete tool instead of being stored
   *  as `auto` (which re-scored by keywords on every run and silently ignored
   *  the named tool, attended and scheduled alike). */
  toolExplicit?: boolean;
}): { tool: ToolChoice; runOn: 'auto' | 'on-device' | 'cloud' } {
  const tool: ToolChoice = opts.autonomous
    ? resolveAutonomousFinalTool(true, opts.tool, opts.cloudConsent, opts.needsWeb, opts.needsSearch === true)
    : opts.runOn === 'auto' && !(opts.toolExplicit && opts.tool.type !== 'auto')
    ? { type: 'auto' }
    : opts.tool;
  return { tool, runOn: opts.runOn };
}

/**
 * What a draft's engine will actually be once it is STORED (the same
 * resolveConfirmedToolAndRunOn / resolveAutonomousFinalTool derivation the
 * confirm boundary uses), for every confirmation surface — the chat summary,
 * the in-app card and the `shelly agent add` summary file.
 *
 * - `label`: the stored engine's label (`Auto` for a keyword-routed,
 *   non-autonomous RUN ON=Auto draft, which re-scores each run).
 * - `pinned`: the user named the tool (draft.toolExplicit).
 * - `substitution`: an autonomous draft whose NAMED API-key backend
 *   (Perplexity, Gemini, …) will NOT be kept and is stored as the Codex driver
 *   instead — with the reason — so the user is never surprised by a silent
 *   provider swap. `reason` is 'no-consent' (Autonomous Cloud consent is off)
 *   or 'scope' (consent is on but covers that backend only for web/research
 *   tasks).
 */
export interface DraftToolDisclosure {
  storedTool: ToolChoice;
  label: string;
  pinned: boolean;
  substitution?: { from: string; to: string; reason: 'no-consent' | 'scope' };
}

export function describeDraftTool(
  draft: { tool: ToolChoice; toolExplicit?: boolean; autonomous?: boolean; prompt?: string; notificationTrigger?: { packageNames?: string[] } | null },
  cloudConsent: boolean,
): DraftToolDisclosure {
  const sig = consentSignalsFor(draft, detectRouteSignals(draft.prompt ?? ''));
  const { tool: storedTool } = resolveConfirmedToolAndRunOn({
    autonomous: draft.autonomous === true,
    runOn: 'auto',
    tool: draft.tool,
    cloudConsent,
    needsWeb: sig.needsWeb,
    needsSearch: sig.needsSearch || sig.collects === true,
    toolExplicit: draft.toolExplicit,
  });
  const out: DraftToolDisclosure = {
    storedTool,
    label: toolChoiceToLabel(storedTool),
    pinned: draft.toolExplicit === true,
  };
  if (
    draft.autonomous === true &&
    draft.toolExplicit === true &&
    credentialClass(draft.tool) === 'api-key' &&
    storedTool.type !== draft.tool.type
  ) {
    out.substitution = {
      from: toolChoiceToLabel(draft.tool),
      to: toolChoiceToLabel(storedTool),
      reason: cloudConsent ? 'scope' : 'no-consent',
    };
  }
  return out;
}
