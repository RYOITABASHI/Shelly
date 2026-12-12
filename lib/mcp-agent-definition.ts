/**
 * lib/mcp-agent-definition.ts — the RN execution of the MCP typed op
 * `put_agent_definition` (RS-3 fact sheet §3). The bridge
 * (lib/mcp-server-bridge.ts agentDefinitionTool) runs the decision ladder and
 * then calls executePutAgentDefinition once a rule or a tap authorized it.
 *
 * Fixed order; a failed step stops everything after it:
 *  create: (1) pick the id → (2) markAgentIngress(id, mcp, principal) — ok:false
 *          creates nothing → (3) createAgent({...definition, id, enabled:false})
 *          and persist it without an alarm → (4) the RS-1 provenance record
 *          (sha256 of the persisted metadata JSON); false leaves the agent
 *          disabled and answers failure → (5) only if `enabled: true` was asked
 *          and (2) and (4) succeeded (and the mark is still there): enable.
 *  update: (1) markAgentIngress(agentId) — ok:false changes nothing →
 *          (2) updateAgent → (3) the provenance record. A false record does
 *          NOT roll back (the change is already persisted); the result is a
 *          failure and the line is audited. `enabled` is applied only after
 *          (3) succeeded and only to an agent that is marked right now.
 * Enabling exists only on these paths. Deletion, unmarking, script writes and
 * the existing `shelly agent add` path are out of scope (unchanged).
 *
 * Idempotency (requestId, run_agent's window): an executed request's answer
 * is kept in memory for REQUEST_ID_WINDOW_MS per (principal, requestId); the
 * same arguments get the same answer with `existing: true`, other arguments
 * `invalid_params`. In memory only: an app restart forgets it.
 */
import type { Agent } from '@/store/types';
import { canonicalJson } from '@/lib/mcp-request-auth';
import { sha256Hex } from '@/lib/sha256';
import { newAgentIdFor } from '@/lib/id';
import {
  REQUEST_ID_WINDOW_MS,
  type AgentDefinition,
  type PutAgentDefinitionArgs,
} from '@/lib/mcp-typed-ops';
import type { AgentIngressSource, AgentIngressWriteResult } from '@/lib/agent-ingress-taint';
import type { WriteProvenanceInput } from '@/lib/mcp-write-provenance';

export type AgentDefinitionFailureCode =
  | 'unknown_agent'
  | 'policy_denied'
  | 'invalid_params'
  | 'mark_failed'
  | 'create_failed'
  | 'persist_failed'
  | 'provenance_failed'
  | 'enable_failed';

export type AgentDefinitionResult =
  | { ok: true; data: { agentId: string; sha256: string; marked: true; enabled: boolean; mode: 'create' | 'update'; existing?: true } }
  | { ok: false; code: AgentDefinitionFailureCode; error: string; agentId?: string };

/** What the executor touches. Production: defaultAgentDefinitionDeps(); tests inject fakes. */
export type AgentDefinitionDeps = {
  now(): number;
  existingAgentIds(): string[];
  getAgent(agentId: string): Agent | null;
  mark(agentId: string, source: AgentIngressSource, principal: string): Promise<AgentIngressWriteResult>;
  /** createAgent: adds to the store; throws on a taken / invalid preset id. */
  create(params: Record<string, unknown>): Agent;
  /** Persists a created agent (metadata, script) without arming its alarm. */
  persistNew(agent: Agent): Promise<void>;
  update(agentId: string, partial: Partial<Agent>): Promise<Agent | null>;
  /** The agent JSON as persisted on disk, or null. */
  readPersisted(agentId: string): Promise<Agent | null>;
  /** agent-manager agentMetadataJson: the one serialization of the metadata file. */
  serialize(agent: Agent): string;
  record(input: WriteProvenanceInput): Promise<boolean>;
  newInstanceId(): string;
  isMarked(agentId: string): Promise<boolean>;
  setEnabled(agentId: string, enabled: boolean): Promise<void>;
  /** An outcome line (mcp_agent_definition); best effort. */
  audit(code: string, agentId?: string): Promise<void>;
};

/** The CreateAgentParams / Partial<Agent> for a checked definition (fields as given, nothing added but defaults). */
export function definitionToCreateParams(def: AgentDefinition, id: string): Record<string, unknown> {
  return {
    ...def,
    description: def.description ?? '',
    schedule: def.schedule ?? null,
    id,
    enabled: false,
    // Not a field MCP may set: a fixed per-agent location (the confirm path uses
    // the same directory form keyed by name; here by id). The run is tainted, so
    // its writes are refused anyway.
    outputPath: `$HOME/.shelly/agents/${id}/output.md`,
  };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** sha256 + byte length of the persisted metadata JSON (serialize(readPersisted(id))). */
async function persistedDigest(deps: AgentDefinitionDeps, agentId: string): Promise<{ sha256: string; bytes: number } | null> {
  try {
    const disk = await deps.readPersisted(agentId);
    if (!disk) return null;
    const json = deps.serialize(disk);
    return { sha256: sha256Hex(json), bytes: utf8Length(json) };
  } catch {
    return null;
  }
}

async function recordFor(
  deps: AgentDefinitionDeps, principal: string, callId: string | undefined, agentId: string,
): Promise<{ sha256: string } | null> {
  const digest = await persistedDigest(deps, agentId);
  if (!digest) return null;
  let instanceId: string;
  try {
    instanceId = deps.newInstanceId();
  } catch {
    return null;
  }
  const input: WriteProvenanceInput = {
    principal,
    ...(callId && /^[0-9A-Za-z-]{1,64}$/.test(callId) ? { callId } : {}),
    op: 'put_agent_definition',
    instanceId,
    state: 'unverifiable',
    targetKind: 'agent',
    agentId,
    sha256: digest.sha256,
    bytes: digest.bytes,
  };
  let ok = false;
  try {
    ok = await deps.record(input);
  } catch {
    ok = false;
  }
  return ok ? { sha256: digest.sha256 } : null;
}

async function applyEnabled(deps: AgentDefinitionDeps, agentId: string, enabled: boolean): Promise<boolean> {
  try {
    // Only an agent that is marked right now may be (re-)enabled over MCP.
    if (enabled && !(await deps.isMarked(agentId))) return false;
    await deps.setEnabled(agentId, enabled);
    return deps.getAgent(agentId)?.enabled === enabled;
  } catch {
    return false;
  }
}

export async function executePutAgentDefinition(
  args: PutAgentDefinitionArgs,
  principal: string,
  callId: string | undefined,
  deps: AgentDefinitionDeps,
): Promise<AgentDefinitionResult> {
  const fail = async (code: AgentDefinitionFailureCode, error: string, agentId?: string): Promise<AgentDefinitionResult> => {
    await deps.audit(code, agentId);
    return { ok: false, code, error, ...(agentId ? { agentId } : {}) };
  };

  if (args.mode === 'create') {
    // (1) the id the agent will get; (2) the mark under it, before it exists.
    const agentId = newAgentIdFor(deps.existingAgentIds(), deps.now());
    let marked: AgentIngressWriteResult;
    try {
      marked = await deps.mark(agentId, 'mcp', principal);
    } catch {
      marked = { ok: false, status: { status: 'unreadable', overflow: false, entries: [] } };
    }
    if (!marked.ok) return fail('mark_failed', 'the external-input mark could not be saved, so nothing was created');
    // (3) created disabled.
    let agent: Agent;
    try {
      agent = deps.create(definitionToCreateParams(args.definition, agentId));
    } catch {
      return fail('create_failed', 'the agent could not be created (its id was taken meanwhile); nothing was created, call again');
    }
    try {
      await deps.persistNew(agent);
    } catch {
      return fail('persist_failed', 'the agent could not be saved; it is kept disabled', agentId);
    }
    // (4) provenance of what was persisted.
    const rec = await recordFor(deps, principal, callId, agentId);
    if (!rec) return fail('provenance_failed', 'the provenance record could not be written; the agent was created but stays disabled', agentId);
    await deps.audit('created', agentId);
    // (5) enable only now.
    let enabled = false;
    if (args.enabled === true) {
      if (!(await applyEnabled(deps, agentId, true))) {
        return fail('enable_failed', 'the agent was created and recorded but could not be enabled; it stays disabled', agentId);
      }
      enabled = true;
      await deps.audit('enabled', agentId);
    }
    return { ok: true, data: { agentId, sha256: rec.sha256, marked: true, enabled, mode: 'create' } };
  }

  // update
  const agentId = args.agentId;
  const target = deps.getAgent(agentId);
  if (!target) return fail('unknown_agent', 'no agent with that id (see list_agents)');
  // An unattended autonomous / continuous agent is the owner's alone (the same
  // scope line that refuses autonomous:true and continuous in a definition).
  if (target.autonomous === true || target.continuous) {
    return fail('policy_denied', 'this agent is autonomous or continuous; only the owner changes it, in the app', agentId);
  }
  // (1) mark first; nothing changes without it.
  let marked: AgentIngressWriteResult;
  try {
    marked = await deps.mark(agentId, 'mcp', principal);
  } catch {
    marked = { ok: false, status: { status: 'unreadable', overflow: false, entries: [] } };
  }
  if (!marked.ok) return fail('mark_failed', 'the external-input mark could not be saved, so nothing was changed', agentId);
  // (2) the change.
  let updated: Agent | null;
  try {
    updated = await deps.update(agentId, { ...args.definition } as Partial<Agent>);
  } catch {
    return fail('persist_failed', 'the change could not be saved completely; check the agent in the app', agentId);
  }
  if (!updated) return fail('unknown_agent', 'no agent with that id (see list_agents)', agentId);
  // (3) provenance. Not rolled back on failure (the change is persisted).
  const rec = await recordFor(deps, principal, callId, agentId);
  if (!rec) return fail('provenance_failed', 'the change was saved but its provenance record could not be written', agentId);
  await deps.audit('updated', agentId);
  let enabled = deps.getAgent(agentId)?.enabled === true;
  if (args.enabled !== null && args.enabled !== enabled) {
    if (!(await applyEnabled(deps, agentId, args.enabled))) {
      return fail('enable_failed', `the change was saved and recorded but the agent could not be ${args.enabled ? 'enabled' : 'disabled'}`, agentId);
    }
    enabled = args.enabled;
    await deps.audit(enabled ? 'enabled' : 'disabled', agentId);
  }
  return { ok: true, data: { agentId, sha256: rec.sha256, marked: true, enabled, mode: 'update' } };
}

// ── requestId idempotency (in memory) ─────────────────────────────────────

type Remembered = { argsKey: string; at: number; result: Promise<AgentDefinitionResult> };
const remembered = new Map<string, Remembered>();

function argsKeyOf(args: PutAgentDefinitionArgs): string {
  return canonicalJson(args as unknown as Record<string, unknown>);
}

/**
 * The answer already given (or being given) to this (principal, requestId)
 * within the window: `same` for identical arguments, `conflict` for others,
 * null when the requestId is new. Expired entries are dropped.
 */
export function rememberedAgentDefinition(
  principal: string, args: PutAgentDefinitionArgs, now: number,
): { kind: 'same'; result: Promise<AgentDefinitionResult> } | { kind: 'conflict' } | null {
  for (const [k, v] of remembered) if (now - v.at > REQUEST_ID_WINDOW_MS) remembered.delete(k);
  if (!args.requestId) return null;
  const hit = remembered.get(`${principal}\u0000${args.requestId}`);
  if (!hit) return null;
  return hit.argsKey === argsKeyOf(args) ? { kind: 'same', result: hit.result } : { kind: 'conflict' };
}

/** Failures after which nothing was created or changed: a retry with the same requestId runs again. */
const NOTHING_WRITTEN: ReadonlySet<string> = new Set(['unknown_agent', 'policy_denied', 'mark_failed', 'create_failed']);

/** Remembers an execution started for (principal, requestId). */
export function rememberAgentDefinition(principal: string, args: PutAgentDefinitionArgs, now: number, result: Promise<AgentDefinitionResult>): void {
  if (!args.requestId) return;
  const key = `${principal}\u0000${args.requestId}`;
  const entry: Remembered = { argsKey: argsKeyOf(args), at: now, result };
  remembered.set(key, entry);
  void result.then((r) => {
    if ('code' in r && NOTHING_WRITTEN.has(r.code) && remembered.get(key) === entry) remembered.delete(key);
  }, () => {
    if (remembered.get(key) === entry) remembered.delete(key);
  });
}

export function __resetAgentDefinitionMemoryForTests(): void {
  remembered.clear();
}

/** The production dependencies (lazy imports: agent-manager is heavy). */
export async function defaultAgentDefinitionDeps(
  runCommand: (cmd: string) => Promise<string>,
  audit: (code: string, agentId?: string) => Promise<void>,
): Promise<AgentDefinitionDeps> {
  const manager = await import('@/lib/agent-manager');
  const { useAgentStore } = await import('@/store/agent-store');
  const taint = await import('@/lib/agent-ingress-taint');
  const provenance = await import('@/lib/mcp-write-provenance');
  return {
    now: () => Date.now(),
    existingAgentIds: () => useAgentStore.getState().agents.map((a) => a.id),
    getAgent: (id) => useAgentStore.getState().agents.find((a) => a.id === id) ?? null,
    mark: (id, source, principal) => taint.markAgentIngress(id, source, principal),
    create: (params) => manager.createAgent(params as Parameters<typeof manager.createAgent>[0]),
    persistNew: (agent) => manager.installAgentWithoutAlarm(agent, runCommand),
    update: (id, partial) => manager.updateAgent(id, partial, runCommand),
    readPersisted: (id) => manager.readAgentMetadataFromDisk(id, runCommand),
    serialize: (agent) => manager.agentMetadataJson(agent),
    record: (input) => provenance.recordWriteProvenance(input),
    newInstanceId: () => provenance.newProvenanceInstanceId(),
    isMarked: (id) => taint.isAgentIngressTainted(id),
    setEnabled: (id, enabled) => manager.setAgentEnabled(id, enabled, runCommand),
    audit,
  };
}
