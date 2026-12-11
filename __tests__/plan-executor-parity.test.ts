jest.mock('@/lib/home-path', () => ({
  getHomePath: () => '/home/shelly-test',
}));

import * as fs from 'fs';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { buildAgentPlanSpec, PLAN_SPEC_KIND, PLAN_SPEC_SCHEMA_VERSION } from '@/lib/agent-plan-spec';
import {
  DEFAULT_MAX_STEPS as TS_DEFAULT_MAX_STEPS,
  HARD_MAX_STEPS as TS_HARD_MAX_STEPS,
  DEFAULT_TOTAL_TIMEOUT_MS as TS_DEFAULT_TOTAL_TIMEOUT_MS,
  HARD_TOTAL_TIMEOUT_MS as TS_HARD_TOTAL_TIMEOUT_MS,
} from '@/lib/agent-orchestration';
import type { Agent } from '@/store/types';

// Capture output through files so this test also runs without child-process pipes.
function runNode(args: string[], options: { env: NodeJS.ProcessEnv }) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'executor-parity-'));
  const stdoutPath = path.join(dir, 'stdout');
  const stderrPath = path.join(dir, 'stderr');
  try {
    const stdout = fs.openSync(stdoutPath, 'w');
    try {
      const stderr = fs.openSync(stderrPath, 'w');
      try {
        const result = spawnSync(process.execPath, args, { ...options, stdio: ['ignore', stdout, stderr] });
        return { ...result, stdout: fs.readFileSync(stdoutPath, 'utf8'), stderr: fs.readFileSync(stderrPath, 'utf8') };
      } finally {
        fs.closeSync(stderr);
      }
    } finally {
      fs.closeSync(stdout);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('shelly-plan-executor.js parity', () => {
  const root = path.resolve(__dirname, '..');
  const scriptCopy = path.join(root, 'scripts', 'shelly-plan-executor.js');
  const assetCopy = path.join(root, 'modules/terminal-emulator/android/src/main/assets/shelly-plan-executor.js');
  const homeInitializer = fs.readFileSync(
    path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/HomeInitializer.kt'),
    'utf8',
  );
  const agentRuntime = fs.readFileSync(
    path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/AgentRuntime.kt'),
    'utf8',
  );
  const terminalSessionService = fs.readFileSync(
    path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/TerminalSessionService.kt'),
    'utf8',
  );

  it('scripts/ copy and the APK asset are byte-identical', () => {
    expect(fs.readFileSync(assetCopy, 'utf8')).toBe(fs.readFileSync(scriptCopy, 'utf8'));
  });

  it('extracts the plan executor asset into Shelly HOME', () => {
    expect(homeInitializer).toContain('shelly-plan-executor.js');
    expect(homeInitializer).toContain('.shelly-plan-executor.js');
  });

  it('keeps schema version lockstep across TS, JS, and native gate', () => {
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    expect(executorSrc).toContain(`const PLAN_SPEC_SCHEMA_VERSION = ${PLAN_SPEC_SCHEMA_VERSION}`);
    expect(agentRuntime).toContain(`private const val CURRENT_PLAN_SPEC_VERSION = ${PLAN_SPEC_SCHEMA_VERSION}`);
  });

  it('keeps executor script version lockstep across JS and the native gate', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const executor = require(scriptCopy);
    const version = executor.EXECUTOR_SCRIPT_VERSION;
    expect(version).toBe(85);
    expect(fs.readFileSync(scriptCopy, 'utf8')).toContain(`SHELLY_PLAN_EXECUTOR_SCRIPT_VERSION=${version}`);
    expect(agentRuntime).toContain(`private const val CURRENT_EXECUTOR_VERSION = ${version}`);
    expect(agentRuntime).toContain('executorVersion != CURRENT_EXECUTOR_VERSION');
  });

  it.each([
    ['Asia/Tokyo', '2026-12-01_070000.md'],
    ['Invalid/Zone', '2026-11-30_220000.md'],
  ])('uses the spawner timezone for draft destinations (%s)', (zone, expected) => {
    const child = runNode(['-e', `
      const executor = require(process.argv[1]);
      const plan = { agent: { id: 'agent-test' }, output: { outputDir: '/drafts', outputNameTemplate: '{date}_{time}' } };
      const now = new Date('2026-11-30T22:00:00Z');
      console.log(executor.resolveDraftDestination({}, plan, {}, now).dest);
    `, scriptCopy], { env: { ...process.env, TZ: 'UTC', SHELLY_TIME_ZONE: zone } });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe(path.join('/drafts', expected));
  });

  it('keeps single-step broker filenames unchanged and discriminates later orchestration steps', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const executor = require(scriptCopy);
    expect(executor.brokerStepSuffix(undefined)).toBe('');
    expect(executor.brokerStepSuffix({ stepIndex: 0 })).toBe('');
    expect(executor.brokerStepSuffix({ stepIndex: 1 })).toBe('-1');
    expect(executor.brokerStepSuffix({ stepIndex: 2 })).toBe('-2');
  });

  it('keeps orchestration budget constants lockstep between lib/agent-orchestration.ts and the JS chain-mode port (Increment 2)', () => {
    // Unlike the schema-version check above (TS vs. Kotlin source text, since
    // Kotlin isn't require()-able from Jest), both sides here are plain JS/TS
    // reachable from a single Jest test — so this asserts numeric equality
    // directly against the executor's chain-mode port
    // (scripts/shelly-plan-executor.js's DEFAULT_MAX_STEPS/HARD_MAX_STEPS/
    // DEFAULT_TOTAL_TIMEOUT_MS/HARD_TOTAL_TIMEOUT_MS) rather than pattern-
    // matching source text. A future edit to either copy's bounds that isn't
    // mirrored in the other fails this test immediately.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const executor = require(scriptCopy);
    expect(executor.DEFAULT_MAX_STEPS).toBe(TS_DEFAULT_MAX_STEPS);
    expect(executor.HARD_MAX_STEPS).toBe(TS_HARD_MAX_STEPS);
    expect(executor.DEFAULT_TOTAL_TIMEOUT_MS).toBe(TS_DEFAULT_TOTAL_TIMEOUT_MS);
    expect(executor.HARD_TOTAL_TIMEOUT_MS).toBe(TS_HARD_TOTAL_TIMEOUT_MS);
  });

  it('gates the canary by both flag and target agent id, OR routes via the on-disk orchestration steps (North Star P0(c) fix)', () => {
    expect(agentRuntime).toContain('SHELLY_PLAN_EXECUTOR');
    expect(agentRuntime).toContain('SHELLY_PLAN_EXECUTOR_AGENT_ID');
    expect(agentRuntime).toContain('flags["SHELLY_PLAN_EXECUTOR_AGENT_ID"] == agentId');
    // 2026-07-16: the canary flag pair is still an OR-branch shortcut, but a
    // scheduled agent with real orchestration.steps configured no longer
    // needs it — planSpecRequiresExecutor() reads the on-disk PlanSpec's
    // `steps.list` directly, which is additive-only (absent for every
    // non-orchestrated agent, so their gate behavior is unchanged).
    expect(agentRuntime).toContain('planSpecRequiresExecutor(homeDir, agentId)');
    const missingHash = agentRuntime.indexOf('if (localPlanSha256 == null && mcpLocalPlanPinSha == null && hasLocalPlanRegistration(homeDir, agentId))');
    expect(missingHash).toBeGreaterThan(-1);
    expect(missingHash).toBeLessThan(agentRuntime.indexOf('if (localPlanSha256 != null || mcpLocalPlanPinSha != null || shouldRunPlanExecutor(homeDir, agentId))'));
    expect(agentRuntime).toContain('optJSONObject("steps")?.optJSONArray("list")');
    expect(agentRuntime).toContain('tool?.optString("type") == "local" && tool.optString("execution") == "plan-executor"');
    // Adversarial review finding (2026-07-16, Codex): an orchestrated agent
    // whose resolved tool the PlanSpec executor can't run (e.g. autonomous
    // "auto" resolving to Codex CLI — buildAgentPlanSpec marks tool.type
    // "unsupported" for anything beyond local/gemini-api/perplexity/
    // cerebras/groq) must NOT be routed here — the plan executor refuses
    // unsupported tools before running any step, which would make such an
    // agent unrunnable instead of falling back to the legacy .sh script
    // (which supports every tool type). Assert the tool-type guard exists.
    expect(agentRuntime).toContain('tool?.optString("type") != "unsupported"');
  });

  it('checks the validated Local LLM snapshot before parsing a replacement or calling a broker', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'local-plan-identity-'));
    try {
      const file = path.join(dir, 'plan.json');
      const checked = JSON.stringify({
        kind: PLAN_SPEC_KIND, schemaVersion: PLAN_SPEC_SCHEMA_VERSION,
        agent: { id: 'local-fixture', autonomous: false }, routeDecision: { guard: 'configured-tool' }, toolLadder: [], tool: { type: 'local', execution: 'plan-executor' }, prompt: '点検\uFFFD', action: { type: 'draft' },
      }) + '\n';
      const digest = createHash('sha256').update(checked).digest('hex');
      fs.writeFileSync(file, 'unparseable replacement');
      const args = [scriptCopy, '--plan-file', file, '--local-plan-sha256', digest, '--home', dir, '--agent-id', 'wrong-id'];
      const execOptions = { env: { ...process.env, SHELLY_RUN_ORIGIN: 'user' } };
      const changed = runNode(args, execOptions);
      expect(changed.status).toBe(47);
      expect(changed.stderr).toContain('the checked Local LLM plan changed');
      // Invalid UTF-8 and a literal replacement character decode to the
      // same string on the bridge. Only the validated UTF-8 bytes may run.
      const [prefix, suffix] = checked.split('\uFFFD');
      fs.writeFileSync(file, Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]));
      expect(runNode(args, execOptions).stderr).toContain('the checked Local LLM plan changed');
      fs.writeFileSync(file, checked);
      const original = runNode(args, execOptions);
      expect(original.stderr).toContain('plan agent id mismatch');
      const generic = [scriptCopy, '--plan-file', file, '--home', dir, '--agent-id', 'local-fixture'];
      for (const invocation of [generic, [...generic, '--local-plan-sha256', digest, '--unattended', '1']]) {
        const refused = runNode(invocation, execOptions);
        expect(refused.status).toBe(47);
        expect(refused.stderr).toContain('requires its checked attended launch');
      }
      const mcpOptions = { ...execOptions, env: { ...execOptions.env,
        SHELLY_RUN_ORIGIN: 'event', SHELLY_INGRESS_TAINTED: '1', SHELLY_INGRESS_TAINTED_REASON: 'mcp',
      } };
      const mcpArgs = [...args, '--unattended', '1', '--local-plan-mcp-pin'];
      expect(runNode([...mcpArgs, digest], mcpOptions).stderr)
        .toContain('plan agent id mismatch');
      const mismatchedPin = runNode([...mcpArgs, 'a'.repeat(64)], mcpOptions);
      expect(mismatchedPin.status).toBe(47);
      expect(mismatchedPin.stderr).toContain('requires its checked attended launch');
      fs.writeFileSync(file, checked + '\n');
      expect(runNode([...mcpArgs, digest], mcpOptions).stderr)
        .toContain('the checked Local LLM plan changed');

      for (const patch of [{ steps: {} }, { actions: [] }, { agent: { id: 'local-fixture', autonomous: true } },
        { action: { type: 'notify' } }, { routeDecision: { guard: 'secret' } }, { toolLadder: [{ type: 'groq' }] }]) {
        const outside = JSON.stringify({ ...JSON.parse(checked), ...patch });
        fs.writeFileSync(file, outside);
        const hash = createHash('sha256').update(outside).digest('hex');
        const refused = runNode([...generic, '--local-plan-sha256', hash], execOptions);
        expect(refused.status).toBe(47);
        expect(refused.stderr).toContain('expected a configured single-step');
        const mcpRefused = runNode([
          ...generic, '--local-plan-sha256', hash, '--local-plan-mcp-pin', hash, '--unattended', '1',
        ], mcpOptions);
        expect(mcpRefused.status).toBe(47);
        expect(mcpRefused.stderr).toContain('expected a configured single-step');
      }
      expect(fs.existsSync(path.join(dir, '.shelly'))).toBe(false);
      fs.writeFileSync(file, checked);
      const agentsDir = path.join(dir, '.shelly/agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(path.join(agentsDir, '.halted'), '');
      const stopped = runNode([...generic, '--local-plan-sha256', digest,
        '--local-plan-mcp-pin', digest, '--unattended', '1'], mcpOptions);
      expect(stopped.status).toBe(0);
      const audit = fs.readFileSync(path.join(agentsDir, 'logs/local-fixture/plan-executor-audit.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      expect(audit).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'plan_start', origin: 'event', ingressTaintReason: 'mcp' }),
        expect.objectContaining({ event: 'plan_finish', status: 'skipped' }),
      ]));

    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes native trust state separately from the untrusted plan file', () => {
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    expect(agentRuntime).toContain('definition?.optJSONObject("agent")?.optString("id")');
    expect(agentRuntime).toContain('PlanSpec agent id mismatch');
    expect(agentRuntime).toContain('--agent-id');
    expect(agentRuntime).toContain('--unattended 1');
    expect(agentRuntime).toContain('--trusted-autonomous-agent-id');
    expect(agentRuntime).toContain('--trusted-autonomous-action');
    expect(agentRuntime).toContain('--trusted-tool-type');
    expect(executorSrc).toContain('trustedNativeLowRiskAction(args, plan, actionType)');
    expect(executorSrc).toContain("trustedTool !== '' && trustedTool === plan.tool.type");
    expect(executorSrc).not.toContain('if (!plan.agent.autonomous) requestActionApproval');
    expect(executorSrc).not.toContain('plan.paths && plan.paths.home');
  });

  it('derives unattended mode from scheduled service extras before launching the agent', () => {
    // PR #122 (widget one-tap run) split this into a named `scheduled` check
    // and marks a widget-triggered manual run unattended too (`scheduled ||
    // manual`), so a widget tap keeps per-action approval fail-closed exactly
    // like an AlarmManager fire, even though it carries no interval/cron.
    expect(terminalSessionService).toContain('val intervalMs = intent.getLongExtra(EXTRA_INTERVAL_MS, 0L)');
    expect(terminalSessionService).toContain('val scheduled = intervalMs > 0 || !cron.isNullOrBlank()');
    expect(terminalSessionService).toContain('val notificationTriggered = intent.getBooleanExtra(EXTRA_NOTIFICATION_TRIGGER, false)');
    expect(terminalSessionService).toContain(
      'val unattended = scheduled || manual || (notificationTriggered && !isAppUiForeground())',
    );
    // NOTIFY-001 Increment 3 extended the call with notification text/package
    // params (null for widget/alarm runs) — extended in lockstep. MCP typed
    // ops added the run ticket handle/principal (null unless runAgentForMcp).
    expect(terminalSessionService).toContain(
      'runAgentInBackground(agentId, tainted, unattended, manual, widgetAgent?.name, notificationText, notificationPackage, intervalMs, cron, origin, mcpRunHandle, mcpPrincipal, occurrenceToStart,',
    );
    expect(terminalSessionService).toContain('tainted = tainted');
    expect(terminalSessionService).toContain('unattended = unattended');
  });

  it('launches the executor via linker64 node with SHELLY_LIB_DIR and version gates', () => {
    // Startup contract: bionic node under the dynamic linker, lib dir exported,
    // and the schema-version gate that refuses a stale on-disk PlanSpec.
    expect(agentRuntime).toContain('/system/bin/linker64');
    expect(agentRuntime).toContain('"$libPath/node"');
    expect(agentRuntime).toContain('export SHELLY_LIB_DIR=');
    expect(agentRuntime).toContain('planVersion != CURRENT_PLAN_SPEC_VERSION');
    expect(agentRuntime).toContain('executorVersion != CURRENT_EXECUTOR_VERSION');
  });

  it('never falls back to the .sh runner once the PlanSpec path is chosen', () => {
    // shouldRunPlanExecutor => `return runPlanAgent(...)`, so the flag-gated canary
    // returns its own result and can never source run-agent-<id>.sh on failure.
    expect(agentRuntime).toContain('return runPlanAgent(');
  });

  it('does not pass LD_PRELOAD to the leaf node (bionic OpenSSL crash guard)', () => {
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    // The exec wrapper preload is only for shell/codex exec, not the pure-node
    // broker/executor: explicitly clear it before launching bionic node.
    expect(agentRuntime).toContain('unset LD_PRELOAD && /system/bin/linker64');
    expect(agentRuntime).not.toContain('export LD_PRELOAD');
    expect(executorSrc).toContain('delete env.LD_PRELOAD');
  });

  it('resets the per-run CAP budget envelope at run start (wall-time-budget guard)', () => {
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    // The broker budget file is keyed per-agent and persists; without a per-run
    // reset the wall-time budget runs from the first-ever run and every later run
    // fails rc=42 "wall-time budget exhausted" (found in device-verify). Match the
    // .sh path which rm's it at run start.
    expect(executorSrc).toMatch(/fs\.rmSync\(path\.join\(paths\.tmpDir, `cap-budget-\$\{plan\.agent\.id\}\.json`\)/);
  });

  it('honors the STOP-ALL kill-switch in both the native gate and the executor', () => {
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    expect(agentRuntime).toContain('.shelly/agents/.halted');
    expect(executorSrc).toContain('paths.haltSentinel');
    expect(executorSrc).toContain("haltSentinel: path.join(agentsDir, '.halted')");
  });

  it('threads notification taint into the PlanSpec executor path, not just the legacy .sh path', () => {
    // Companion to notify-listener/parity.test.ts's "threads notification taint
    // into the legacy generated-agent broker path": that test only covers the
    // .sh branch of AgentRuntime.runAgent. Before this fix, runAgent's
    // shouldRunPlanExecutor branch called runPlanAgent(...) WITHOUT the
    // `tainted` value it already has in scope, so a notification-triggered
    // (tainted=true) run silently lost its taint on the PlanSpec path and
    // classifyEgress's tainted-secret-spend gate (shelly-capability-broker.js)
    // never applied once SHELLY_PLAN_EXECUTOR flips on.
    const executorSrc = fs.readFileSync(scriptCopy, 'utf8');
    // NOTIFY-001 Increment 3 extended the call with notificationText/Package
    // (still tainted-first) — extended in lockstep.
    expect(agentRuntime).toContain('return runPlanAgent(appContext, homeDir, libDir, bashPath, agentId, tainted, unattended, notificationText, notificationPackage, runOrigin, ingressReason, mcpActionsPreapproved, onExecutionStart, scheduledAtMs, refireOf, recoveryLaunchId, mcpHaltGeneration, localPlanSha256, mcpLocalPlanPinSha)');
    expect(agentRuntime).toMatch(/private fun runPlanAgent\(\s*context: Context,\s*homeDir: File,\s*libDir: File,\s*bashPath: String,\s*agentId: String,\s*tainted: Boolean,\s*unattended: Boolean/);
    // The env-var builder exports SHELLY_CAP_TAINTED=1 right after the other
    // CAP-001 flags (SHELLY_CAP_BROKER/FS/EXEC), guarded by the same `tainted`
    // param the legacy .sh path already gates its own export on.
    expect(agentRuntime).toMatch(/export SHELLY_CAP_BROKER=1 SHELLY_CAP_FS=1 SHELLY_CAP_EXEC=1"\)\s*\n\s*if \(tainted\) \{\s*\n\s*append\(" && export SHELLY_CAP_TAINTED=1"\)\s*\n\s*\}/);
    // JS-side contract: the executor must actually read the env var and forward
    // --tainted to the broker's http.request op (shelly-capability-broker.js
    // parses `args.tainted === '1'` and feeds it into classifyEgress), mirroring
    // the legacy .sh's http_post_json which always forwards
    // "${SHELLY_CAP_TAINTED:-0}" via --tainted. Without this, exporting the env
    // var alone would be inert dead code.
    expect(executorSrc).toContain("tainted: process.env.SHELLY_CAP_TAINTED === '1'");
    expect(executorSrc).toContain("if (opts.tainted) args.push('--tainted', '1');");
  });

  describe('orchestration `steps` field (increment 1) does not trip the version-mismatch gate', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { validatePlan } = require(scriptCopy);

    function baseAgent(overrides: Partial<Agent> = {}): Agent {
      return {
        id: 'agent-plan-parity',
        name: 'Plan Parity',
        description: 'plan',
        prompt: 'say hello',
        schedule: null,
        tool: { type: 'local' },
        autonomous: true,
        autonomyLevel: 'L1',
        workspaceRoot: '/tmp/work',
        outputPath: '~/agent-output',
        outputTemplate: null,
        action: { type: 'draft' },
        enabled: true,
        lastRun: null,
        lastResult: null,
        createdAt: 1,
        version: 1,
        ...overrides,
      };
    }

    // (c) the native-equivalent gate (this file's own validatePlan, which is
    // byte-identical to the APK asset mirror and mirrors AgentRuntime.kt's
    // strict `planVersion != CURRENT_PLAN_SPEC_VERSION` check) must still
    // ACCEPT both shapes this increment can now produce: the pre-existing
    // "old" shape (no `steps` key) and the "new" shape (orchestrated, with a
    // `steps` key) — both still declare schemaVersion 1, so the executor's
    // strict equality check passes for both, and the extra unknown `steps`
    // key on the new shape is not rejected by validatePlan's field checks.
    it('accepts a pre-existing (non-orchestrated) PlanSpec unchanged', () => {
      const plan = JSON.parse(JSON.stringify(buildAgentPlanSpec(baseAgent())));
      expect(plan.schemaVersion).toBe(PLAN_SPEC_SCHEMA_VERSION);
      expect(plan.steps).toBeUndefined();
      expect(() => validatePlan(plan)).not.toThrow();
    });

    it('accepts a new orchestrated PlanSpec carrying the additive `steps` key', () => {
      const plan = JSON.parse(
        JSON.stringify(
          buildAgentPlanSpec(baseAgent({ orchestration: { steps: ['collect', 'summarize', 'post'] } })),
        ),
      );
      expect(plan.schemaVersion).toBe(PLAN_SPEC_SCHEMA_VERSION);
      expect(plan.steps).toBeDefined();
      expect(plan.steps.list).toHaveLength(3);
      expect(() => validatePlan(plan)).not.toThrow();
    });
  });
});
