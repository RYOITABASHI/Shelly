/**
 * put_agent_definition (RS-3): argument validation (TS full check vs the
 * native coarse subset, shared fixture), the always-allow target forms, and
 * the RN execution order — the mark is written before anything is created or
 * changed, a failed provenance record never leads to enabling, an update
 * whose mark fails changes nothing. Dummy values only.
 */
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/debug-logger', () => ({ logInfo: () => {}, logWarn: () => {}, logError: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import type { Agent } from '@/store/types';
import {
  AGENT_DEFINITION_FIELDS,
  AGENT_DEFINITION_TARGET_RE,
  agentDefinitionRuleTarget,
  validatePutAgentDefinitionArgs,
  type PutAgentDefinitionArgs,
} from '@/lib/mcp-typed-ops';
import { isValidAlwaysAllowTarget, normalizeTarget, TYPED_OPS } from '@/lib/mcp-always-allow';
import {
  __resetAgentDefinitionMemoryForTests,
  executePutAgentDefinition,
  rememberAgentDefinition,
  rememberedAgentDefinition,
  type AgentDefinitionDeps,
} from '@/lib/mcp-agent-definition';
import { writeProvenancePayload, type WriteProvenanceInput } from '@/lib/mcp-write-provenance';
import { sha256Hex } from '@/lib/sha256';

const PRINCIPAL = 'a'.repeat(32);
const CALL_ID = '11111111-2222-3333-4444-555555555555';

type Case = { name: string; args: Record<string, unknown>; ts: 'ok' | 'invalid_params'; native: 'ok' | 'invalid_params'; target?: string };
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'mcp-agent-definition-cases.json'), 'utf8')) as {
  definitionKeys: string[];
  cases: Case[];
};
const kt = (name: string) =>
  fs.readFileSync(path.join(__dirname, '..', 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator', name), 'utf8');

function argsOf(raw: Record<string, unknown>): PutAgentDefinitionArgs {
  const v = validatePutAgentDefinitionArgs(raw);
  if ('refusal' in v) throw new Error(v.refusal.message);
  return v.args;
}

describe('validatePutAgentDefinitionArgs (shared fixture)', () => {
  it('the definition allow-list is the fixture one', () => {
    expect([...AGENT_DEFINITION_FIELDS]).toEqual(fixture.definitionKeys);
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    const v = validatePutAgentDefinitionArgs(c.args);
    expect('refusal' in v ? v.refusal.code : 'ok').toBe(c.ts);
    if (!('refusal' in v) && c.target) expect(agentDefinitionRuleTarget(v.args)).toBe(c.target);
    if (c.target) expect(normalizeTarget('put_agent_definition', c.args)).toBe(c.target);
  });

  it('native never accepts less than TS in the unsafe direction', () => {
    for (const c of fixture.cases) {
      if (c.ts === 'ok') expect({ name: c.name, native: c.native }).toEqual({ name: c.name, native: 'ok' });
      if (c.native !== 'ok') expect({ name: c.name, ts: c.ts }).toEqual({ name: c.name, ts: 'invalid_params' });
    }
  });

  it('refuses autonomous true and continuous by name, and unknown fields', () => {
    const base = { name: 'a', prompt: 'p', tool: { type: 'auto' } };
    const msg = (def: Record<string, unknown>) => {
      const v = validatePutAgentDefinitionArgs({ mode: 'create', definition: { ...base, ...def } });
      return 'refusal' in v ? v.refusal.message : 'ok';
    };
    expect(msg({ autonomous: true })).toMatch(/autonomous: true is not accepted/);
    expect(msg({ autonomous: false })).toBe('ok');
    expect(msg({ continuous: { cooldownMs: 1 } })).toMatch(/continuous is not accepted/);
    expect(msg({ memory: { remember: true } })).toMatch(/unknown field memory/);
    expect(msg({ notificationTrigger: null })).toMatch(/unknown field notificationTrigger/);
  });

  it('keeps only the checked fields (a fresh object)', () => {
    const def = { name: 'a', prompt: 'p', tool: { type: 'groq', model: 'm-1' } };
    const a = argsOf({ mode: 'create', definition: def });
    expect(a.definition).toEqual(def);
    expect(a.definition.tool).not.toBe(def.tool);
  });
});

describe('always-allow targets', () => {
  it('put_agent_definition is a typed op with agentdef:new / agentdef:<id>', () => {
    expect(TYPED_OPS).toContain('put_agent_definition');
    expect(isValidAlwaysAllowTarget('put_agent_definition', 'agentdef:new')).toBe(true);
    expect(isValidAlwaysAllowTarget('put_agent_definition', 'agentdef:agent-abc')).toBe(true);
    expect(isValidAlwaysAllowTarget('put_agent_definition', 'agent:agent-abc')).toBe(false);
    expect(isValidAlwaysAllowTarget('put_agent_definition', 'agentdef:')).toBe(false);
    expect(isValidAlwaysAllowTarget('put_agent_definition', 'agentdef:a b')).toBe(false);
    expect(isValidAlwaysAllowTarget('run_agent', 'agentdef:new')).toBe(false);
  });

  it('Kotlin uses the same op name, keys, target regex and stages', () => {
    const core = kt('AgentDefinitionCore.kt');
    const store = kt('McpAlwaysAllowStore.kt');
    const decision = kt('IngressDecision.kt');
    expect(decision).toContain('const val OP_PUT_AGENT_DEFINITION = "put_agent_definition"');
    expect(decision).toMatch(/OP_PUT_AGENT_DEFINITION to setOf\(\s*Stage\.SETTING, Stage\.ARGS, Stage\.EPOCH, Stage\.STOP_ALL, Stage\.ALWAYS_ALLOW,?\s*\)/);
    expect(core).toContain('const val TARGET_NEW = "agentdef:new"');
    const keys = /val DEFINITION_KEYS[^=]*= setOf\(([^)]*)\)/.exec(core);
    expect(keys).not.toBeNull();
    expect([...keys![1].matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1])).toEqual(fixture.definitionKeys);
    expect(store).toContain(`IngressDecision.OP_PUT_AGENT_DEFINITION to Regex("${AGENT_DEFINITION_TARGET_RE.source}")`);
    expect(store).toMatch(/IngressDecision\.OP_PUT_AGENT_DEFINITION to IngressOrigin\.MCP/);
  });

  it('native only refuses or hands off (never executes, never matches a rule)', () => {
    const core = kt('AgentDefinitionCore.kt');
    expect(core).not.toMatch(/McpAlwaysAllowStore|matchRule|Execute/);
    const consumer = kt('McpTypedOpConsumer.kt');
    const proc = consumer.slice(consumer.indexOf('private fun processAgentDefinition'), consumer.indexOf('private fun agentDefRefuse'));
    expect(proc).toMatch(/AgentDefinitionCore\.decide\(request, agentDefSteps, now\)/);
    expect(proc).toMatch(/handOff\(request, name, claimed, outcome\.agentId, agentDef = true\)/);
  });

  it('the bridge reaches it only through a consumed handoff token and has no "Skip all approvals" step', () => {
    const bridge = fs.readFileSync(path.join(__dirname, '..', 'lib/mcp-server-bridge.ts'), 'utf8');
    expect(bridge).toMatch(/const TYPED_REQUEST_TOOLS: ReadonlySet<string> = new Set\(\[[^\]]*'put_agent_definition'/);
    const tool = bridge.slice(bridge.indexOf('async function agentDefinitionTool'), bridge.indexOf("const PIPELINE_CONFIG_AUDIT"));
    expect(tool).not.toMatch(/isApproveAllWithoutAskingOn/);
    // Policy deny before the rule; the rule only when the policy could be judged.
    expect(tool.indexOf('classifyRunAgentDeny(')).toBeLessThan(tool.indexOf('mcpAlwaysAllowMatches('));
    expect(tool).toMatch(/if \(deny\.ruleEligible && await mcpAlwaysAllowMatches\(/);
    expect(tool.indexOf('stopAllActive()')).toBeLessThan(tool.indexOf('classifyRunAgentDeny('));
  });
});

// ── Execution order ──────────────────────────────────────────────────────

type Fake = AgentDefinitionDeps & { calls: string[]; agents: Map<string, Agent>; disk: Map<string, Agent>; records: WriteProvenanceInput[]; audits: string[] };

function agentOf(params: Record<string, unknown>): Agent {
  return {
    id: params.id as string,
    name: params.name as string,
    description: (params.description as string) ?? '',
    prompt: params.prompt as string,
    schedule: (params.schedule as string | null) ?? null,
    tool: params.tool as Agent['tool'],
    outputPath: params.outputPath as string,
    outputTemplate: null,
    enabled: params.enabled !== false,
    lastRun: null,
    lastResult: null,
    createdAt: 1,
    version: 1,
  };
}

function fake(over: Partial<{ markOk: boolean; recordOk: boolean; marked: boolean; persistThrows: boolean }> = {}): Fake {
  const f = {
    calls: [] as string[],
    agents: new Map<string, Agent>(),
    disk: new Map<string, Agent>(),
    records: [] as WriteProvenanceInput[],
    audits: [] as string[],
  } as Fake;
  Object.assign(f, {
    now: () => 1_700_000_000_000,
    existingAgentIds: () => [...f.agents.keys()],
    getAgent: (id: string) => f.agents.get(id) ?? null,
    mark: async (id: string, source: string, principal: string) => {
      f.calls.push(`mark:${id}:${source}:${principal.slice(0, 4)}`);
      return { ok: over.markOk !== false, status: { status: 'ok', overflow: false, entries: [] } };
    },
    create: (params: Record<string, unknown>) => {
      f.calls.push(`create:${params.id}:enabled=${params.enabled}`);
      const a = agentOf(params);
      f.agents.set(a.id, a);
      return a;
    },
    persistNew: async (agent: Agent) => {
      f.calls.push(`persist:${agent.id}`);
      if (over.persistThrows) throw new Error('disk');
      f.disk.set(agent.id, JSON.parse(JSON.stringify(agent)));
    },
    update: async (id: string, partial: Partial<Agent>) => {
      f.calls.push(`update:${id}`);
      const cur = f.agents.get(id);
      if (!cur) return null;
      const next = { ...cur, ...partial };
      f.agents.set(id, next);
      f.disk.set(id, JSON.parse(JSON.stringify(next)));
      return next;
    },
    readPersisted: async (id: string) => f.disk.get(id) ?? null,
    serialize: (agent: Agent) => JSON.stringify(agent, null, 2),
    record: async (input: WriteProvenanceInput) => {
      f.calls.push(`record:${'agentId' in input ? input.agentId : ''}`);
      f.records.push(input);
      return over.recordOk !== false && writeProvenancePayload(input) !== null;
    },
    newInstanceId: () => `wp_${'b'.repeat(32)}`,
    isMarked: async () => over.marked !== false,
    setEnabled: async (id: string, enabled: boolean) => {
      f.calls.push(`enable:${id}:${enabled}`);
      const cur = f.agents.get(id)!;
      f.agents.set(id, { ...cur, enabled });
    },
    audit: async (code: string) => {
      f.audits.push(code);
    },
  });
  return f;
}

const CREATE = { mode: 'create', definition: { name: 'Digest', prompt: 'Summarize', tool: { type: 'gemini-api' } } };

describe('executePutAgentDefinition: create', () => {
  it('marks the pre-chosen id BEFORE createAgent, creates disabled, records, then enables', async () => {
    const f = fake();
    const r = await executePutAgentDefinition(argsOf({ ...CREATE, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r.ok).toBe(true);
    const id = (r as { data: { agentId: string } }).data.agentId;
    expect(id).toMatch(/^agent-[0-9a-z]+$/);
    expect(f.calls).toEqual([
      `mark:${id}:mcp:aaaa`,
      `create:${id}:enabled=false`,
      `persist:${id}`,
      `record:${id}`,
      `enable:${id}:true`,
    ]);
    expect(r).toEqual({ ok: true, data: { agentId: id, sha256: sha256Hex(JSON.stringify(f.disk.get(id), null, 2)), marked: true, enabled: true, mode: 'create' } });
    // The RS-1 line: put_agent_definition / agent / this agent, a valid closed shape.
    expect(f.records).toHaveLength(1);
    expect(writeProvenancePayload(f.records[0])).toMatchObject({ op: 'put_agent_definition', targetKind: 'agent', agentId: id, principal: PRINCIPAL, callId: CALL_ID, state: 'unverifiable' });
    expect(f.records[0].bytes).toBe(Buffer.byteLength(JSON.stringify(f.disk.get(id), null, 2), 'utf8'));
  });

  it('a failed mark creates nothing', async () => {
    const f = fake({ markOk: false });
    const r = await executePutAgentDefinition(argsOf({ ...CREATE, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'mark_failed' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatch(/^mark:/);
    expect(f.agents.size).toBe(0);
  });

  it('a mark that throws creates nothing', async () => {
    const f = fake();
    f.mark = async () => {
      throw new Error('keystore');
    };
    const r = await executePutAgentDefinition(argsOf(CREATE), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'mark_failed' });
    expect(f.agents.size).toBe(0);
  });

  it('a failed provenance record leaves the agent disabled and never enables it', async () => {
    const f = fake({ recordOk: false });
    const r = await executePutAgentDefinition(argsOf({ ...CREATE, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'provenance_failed' });
    expect(f.calls.some((c) => c.startsWith('enable:'))).toBe(false);
    const id = (r as { agentId: string }).agentId;
    expect(f.agents.get(id)?.enabled).toBe(false);
  });

  it('a failed persist never records nor enables', async () => {
    const f = fake({ persistThrows: true });
    const r = await executePutAgentDefinition(argsOf({ ...CREATE, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'persist_failed' });
    expect(f.calls.some((c) => c.startsWith('record:') || c.startsWith('enable:'))).toBe(false);
  });

  it('without enabled: true it stays disabled', async () => {
    const f = fake();
    const r = await executePutAgentDefinition(argsOf(CREATE), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: true, data: { enabled: false, marked: true } });
    expect(f.calls.some((c) => c.startsWith('enable:'))).toBe(false);
  });

  it('is not enabled when the agent does not read as marked at enable time', async () => {
    const f = fake({ marked: false });
    const r = await executePutAgentDefinition(argsOf({ ...CREATE, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'enable_failed' });
    expect(f.calls.some((c) => c.startsWith('enable:'))).toBe(false);
  });

  it('createAgent refusing the preset id stops before persist', async () => {
    const f = fake();
    f.create = () => {
      throw new Error('createAgent: the pre-chosen agent id is invalid or already used');
    };
    const r = await executePutAgentDefinition(argsOf(CREATE), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'create_failed' });
    expect(f.calls).toEqual([expect.stringMatching(/^mark:/)]);
  });
});

describe('executePutAgentDefinition: update', () => {
  const existing = (f: Fake) => {
    const a = agentOf({ id: 'agent-old1', name: 'Old', prompt: 'old', tool: { type: 'auto' }, outputPath: '$HOME/x', enabled: false });
    f.agents.set(a.id, a);
    f.disk.set(a.id, a);
  };

  it('a failed mark changes nothing', async () => {
    const f = fake({ markOk: false });
    existing(f);
    const r = await executePutAgentDefinition(argsOf({ mode: 'update', agentId: 'agent-old1', definition: { prompt: 'new' }, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'mark_failed' });
    expect(f.calls).toEqual(['mark:agent-old1:mcp:aaaa']);
    expect(f.agents.get('agent-old1')?.prompt).toBe('old');
  });

  it('marks, updates, records; enable only after the record', async () => {
    const f = fake();
    existing(f);
    const r = await executePutAgentDefinition(argsOf({ mode: 'update', agentId: 'agent-old1', definition: { prompt: 'new' }, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(f.calls).toEqual(['mark:agent-old1:mcp:aaaa', 'update:agent-old1', 'record:agent-old1', 'enable:agent-old1:true']);
    expect(r).toMatchObject({ ok: true, data: { agentId: 'agent-old1', marked: true, enabled: true, mode: 'update' } });
  });

  it('a failed record is a failure, the change is not rolled back, nothing is enabled', async () => {
    const f = fake({ recordOk: false });
    existing(f);
    const r = await executePutAgentDefinition(argsOf({ mode: 'update', agentId: 'agent-old1', definition: { prompt: 'new' }, enabled: true }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'provenance_failed', agentId: 'agent-old1' });
    expect(f.agents.get('agent-old1')?.prompt).toBe('new');
    expect(f.agents.get('agent-old1')?.enabled).toBe(false);
    expect(f.audits).toContain('provenance_failed');
  });

  it('an autonomous or continuous target is refused before any mark', async () => {
    for (const extra of [{ autonomous: true }, { continuous: { cooldownMs: 60_000, maxIterations: 3, maxWallMs: 1 } }]) {
      const f = fake();
      const a = { ...agentOf({ id: 'agent-auto1', name: 'A', prompt: 'p', tool: { type: 'auto' }, outputPath: '$HOME/x' }), ...extra } as Agent;
      f.agents.set(a.id, a);
      const r = await executePutAgentDefinition(argsOf({ mode: 'update', agentId: 'agent-auto1', definition: { prompt: 'x' }, enabled: true }), PRINCIPAL, CALL_ID, f);
      expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
      expect(f.calls).toEqual([]);
    }
  });

  it('an unknown agent is refused before any mark', async () => {
    const f = fake();
    const r = await executePutAgentDefinition(argsOf({ mode: 'update', agentId: 'agent-none', definition: { prompt: 'p' } }), PRINCIPAL, CALL_ID, f);
    expect(r).toMatchObject({ ok: false, code: 'unknown_agent' });
    expect(f.calls).toEqual([]);
  });
});

describe('requestId memory', () => {
  beforeEach(() => __resetAgentDefinitionMemoryForTests());

  it('same arguments → the same answer; other arguments → conflict; other client → new', async () => {
    const a = argsOf({ ...CREATE, requestId: 'req-0001-abcd' });
    const result = Promise.resolve({ ok: true as const, data: { agentId: 'agent-x', sha256: 'f'.repeat(64), marked: true as const, enabled: false, mode: 'create' as const } });
    expect(rememberedAgentDefinition(PRINCIPAL, a, 0)).toBeNull();
    rememberAgentDefinition(PRINCIPAL, a, 0, result);
    const same = rememberedAgentDefinition(PRINCIPAL, argsOf({ ...CREATE, requestId: 'req-0001-abcd' }), 1000);
    expect(same?.kind).toBe('same');
    expect(rememberedAgentDefinition(PRINCIPAL, argsOf({ ...CREATE, definition: { ...CREATE.definition, name: 'x' }, requestId: 'req-0001-abcd' }), 1000)).toEqual({ kind: 'conflict' });
    expect(rememberedAgentDefinition('c'.repeat(32), a, 1000)).toBeNull();
    // Past the 10-minute window it is forgotten.
    expect(rememberedAgentDefinition(PRINCIPAL, a, 11 * 60_000)).toBeNull();
  });

  it('a failure after which nothing was written is forgotten (a retry runs again); a provenance failure is kept', async () => {
    const a = argsOf({ ...CREATE, requestId: 'req-0002-abcd' });
    rememberAgentDefinition(PRINCIPAL, a, 0, Promise.resolve({ ok: false as const, code: 'mark_failed' as const, error: 'x' }));
    await new Promise((r) => setImmediate(r));
    expect(rememberedAgentDefinition(PRINCIPAL, a, 1)).toBeNull();
    rememberAgentDefinition(PRINCIPAL, a, 0, Promise.resolve({ ok: false as const, code: 'provenance_failed' as const, error: 'x', agentId: 'agent-x' }));
    await new Promise((r) => setImmediate(r));
    expect(rememberedAgentDefinition(PRINCIPAL, a, 1)?.kind).toBe('same');
  });
});
