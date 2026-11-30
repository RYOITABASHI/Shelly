/**
 * lib/mcp-install-execution.ts — the UI-independent prepare/commit contract
 * for the MCP install-class operations (stage_install,
 * update_delivery_script, update_pipeline_config). Stage 2, bundle 2d of
 * the MCP ingress front-independence plan: the three ladders in
 * lib/mcp-server-bridge.ts used to run validation, approval and execution as
 * one interleaved flow; this module owns the execution boundary they share.
 *
 * Pure: no native module, no store, no timers, no I/O. The bridge keeps the
 * presentation (approval dialog / lock-screen token), the stores and the
 * audit writes, and passes this module only the checks and the executor each
 * operation needs.
 *
 * Contract:
 * - `prepareInstallExecution` seals what the ladder already read, validated
 *   and summarized BEFORE approval is requested: the binding (request id,
 *   principal, operation, target, normalized arguments, the original
 *   approval deadline) and a deep-cloned, deep-frozen snapshot of the exact
 *   inputs execution may act on, identified by `contentId` (the prepared
 *   content's digest). Preparing has no side effects: it never presents
 *   approval, writes, creates an installer session, replaces, swaps or
 *   rebuilds, and it does not even consult the gate.
 * - `commit` is the only way from a prepared operation to execution. The
 *   approval it accepts is a claim about the whole binding: the ladder
 *   builds it from the decision its existing approval path legitimately
 *   produced for this request (there is no entry point here — or anywhere —
 *   that lets an outside caller assert an approval or start execution), and
 *   commit matches every claimed field against the sealed binding —
 *   request id, principal, operation, target, normalized arguments,
 *   prepared-content identifier and the original approval deadline — before
 *   the decision itself is even read. An approval minted for a different
 *   request or operation is refused as `approval_mismatch`. Commit then
 *   re-checks stop/revocation, STOP-ALL, the decision and the original
 *   approval expiry in the ladders' existing order, consumes the handle
 *   exactly once BEFORE any side effect can start, and runs the executor
 *   with the sealed snapshot — never with caller-presented inputs, so
 *   nothing validated at prepare time can be substituted afterwards. A
 *   denied, cancelled, expired, revoked, halted or gate-closed commit
 *   executes zero times; a duplicate or concurrent commit also executes
 *   zero additional times. The outcome is the executor's own result,
 *   correlated to the original request through the handle's binding
 *   (installer follow-ups keep using the session id inside that result).
 * - Execution does not always start in the same instant as commit: an
 *   operation with a serialized queue (update_pipeline_config) enters its
 *   executor at commit but reaches its first side effect only after the
 *   queue wait. `recheckAtExecutionStart` therefore re-runs the stop,
 *   STOP-ALL and approval-expiry checks at the moment execution actually
 *   starts, against the approval commit consumed. A caller whose start
 *   point is governed by a different deadline regime may leave the expiry
 *   facet out (`approvalExpiry: false`) and keep the stop facets.
 * - One operation declares a different exec-gate point: update_pipeline_
 *   config checks the gate inside its serialized write queue today, so its
 *   handle is prepared with `deferExecGate` and the executor performs that
 *   check at the existing point instead of at commit.
 */

export interface InstallExecutionBinding {
  /** The original queue request id (callId); responses and audit stay bound to it. */
  requestId: string;
  /** The verified ingress principal the request arrived under. */
  principal: string;
  /** The MCP tool name ('stage_install' | 'update_delivery_script' | 'update_pipeline_config'). */
  operation: string;
  /** The operation's target identity (resolved APK path, delivery target name, config target path). */
  target: string;
  /**
   * The request's normalized arguments as validated at prepare time (plain
   * data). For update_pipeline_config this includes the rebuild pairs
   * themselves ({agentId, pipelineId}), not just the presets built from
   * them. An approval must claim exactly these arguments to be this
   * request's approval.
   */
  normalizedArgs: unknown;
  /** The original approval deadline (acceptance-anchored, 300 s window); never extended. */
  approvalDeadlineMs: number;
}

/** The approval decision as the existing approval path reports it. */
export type InstallApprovalDecision = 'once' | 'always' | 'deny';

/**
 * An approval as the ladder reports it after its existing approval path
 * (dialog decision, or a verified lock-screen token for the same callId)
 * has legitimately produced it: the decision plus the full binding it was
 * given for. Commit accepts it only if every binding field matches the
 * prepared handle.
 */
export interface InstallApproval {
  decision: InstallApprovalDecision;
  /** When this approval stops counting (the ladders' installApprovalExpiresAt). */
  expiresAtMs: number;
  /** The request this approval was given for. */
  requestId: string;
  /** The principal the approval was given under. */
  principal: string;
  /** The operation the approval was given for. */
  operation: string;
  /** The target the approval was given for. */
  target: string;
  /** The normalized arguments the approval was given for (plain data). */
  normalizedArgs: unknown;
  /** The prepared-content identifier the approval was given for. */
  contentId: string;
  /** The original approval deadline the approval was given under. */
  approvalDeadlineMs: number;
}

export type InstallCommitRefusal =
  /** The handle was already spent by an earlier commit call (duplicate or concurrent). */
  | 'already_consumed'
  /** Stop/revocation landed before execution could start. */
  | 'revoked'
  /** STOP-ALL landed before execution could start. */
  | 'halted'
  /** The presented approval was not given for this handle's binding. */
  | 'approval_mismatch'
  /** The decision was not an approval (denied, cancelled, timed out at the dialog). */
  | 'not_approved'
  /** The approval arrived after the original approval expiry. */
  | 'expired'
  /** The exec/write gate was closed at commit time. */
  | 'disabled';

export type InstallCommitResult<Outcome> =
  | { committed: true; outcome: Outcome }
  | { committed: false; refusal: InstallCommitRefusal };

/** The live state commit re-checks immediately before execution. */
export interface InstallExecutionGate {
  /** Stop / revocation state (the bridge's queue epoch). */
  isRevoked(): boolean;
  /**
   * STOP-ALL state, read synchronously from the same in-memory flag
   * haltAllAgents flips first (before its sentinel write), so a halt that
   * lands after approval is visible here in the same instant.
   */
  halted(): boolean;
  /** The exec/write settings gate. */
  execEnabled(): boolean;
  /** Clock, injectable for tests. */
  now(): number;
}

export interface PrepareInstallExecutionOptions {
  /**
   * Skip the exec-gate check at commit; the executor performs it at the
   * operation's existing check point (update_pipeline_config: inside its
   * serialized write queue). Every other commit check still applies.
   */
  deferExecGate?: boolean;
}

export interface InstallExecutionStartOptions {
  /**
   * Also re-check the consumed approval's expiry at execution start
   * (default true). Leave it out when the operation's start point is
   * governed by a different deadline regime and only the stop facets
   * (revocation, STOP-ALL) should be re-checked there.
   */
  approvalExpiry?: boolean;
}

export interface InstallExecutionHandle<Snapshot> {
  /** The sealed binding this handle was prepared with. */
  readonly binding: Readonly<InstallExecutionBinding>;
  /** Identifier of the prepared content (its digest). */
  readonly contentId: string;
  /** The sealed snapshot the executor will receive. */
  readonly snapshot: Readonly<Snapshot>;
  /** Whether the single consumption has been spent. */
  readonly consumed: boolean;
  /**
   * Run the executor exactly once if the approval is legitimate and every
   * re-check passes. Executor exceptions propagate to the caller (the
   * handle stays consumed: side effects may already have started).
   */
  commit<Outcome>(
    approval: InstallApproval,
    execute: (snapshot: Readonly<Snapshot>) => Promise<Outcome>,
  ): Promise<InstallCommitResult<Outcome>>;
  /**
   * Re-run the stop facets (revocation, STOP-ALL) — and, unless left out,
   * the consumed approval's expiry — at the moment execution actually
   * starts, which a serialized queue can separate from commit by an
   * unbounded wait. Returns the refusal that must abort the start, or null
   * when execution may proceed. Only meaningful after a successful commit.
   */
  recheckAtExecutionStart(options?: InstallExecutionStartOptions): InstallCommitRefusal | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-clone plain data (objects, arrays, primitives) and deep-freeze the
 * clone, so later mutation of the caller's objects cannot change what
 * commit executes. Non-plain values (class instances, functions) are
 * carried by reference; snapshots are expected to be plain data.
 */
function sealValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => sealValue(item))) as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = sealValue(item);
    return Object.freeze(copy) as T;
  }
  return value;
}

/**
 * Structural equality over plain data (the shape normalized arguments
 * take): primitives by Object.is, arrays element-wise in order, plain
 * objects by key set and per-key value. Anything else must be the same
 * reference to count as equal.
 */
function plainDataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b)
      && a.length === b.length
      && a.every((item, index) => plainDataEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return aKeys.length === bKeys.length
      && aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && plainDataEqual(a[key], b[key]));
  }
  return false;
}

/** Whether the presented approval claims exactly the handle's binding. */
function approvalMatchesBinding(
  approval: InstallApproval,
  binding: Readonly<InstallExecutionBinding>,
  contentId: string,
): boolean {
  return approval.requestId === binding.requestId
    && approval.principal === binding.principal
    && approval.operation === binding.operation
    && approval.target === binding.target
    && approval.approvalDeadlineMs === binding.approvalDeadlineMs
    && approval.contentId === contentId
    && plainDataEqual(approval.normalizedArgs, binding.normalizedArgs);
}

/**
 * Seal the validated inputs of one install-class request into a single-use
 * execution handle. Pure: performs no I/O and consults no gate.
 */
export function prepareInstallExecution<Snapshot>(
  gate: InstallExecutionGate,
  binding: InstallExecutionBinding,
  contentId: string,
  snapshot: Snapshot,
  options: PrepareInstallExecutionOptions = {},
): InstallExecutionHandle<Snapshot> {
  const sealedBinding = sealValue({ ...binding });
  const sealedSnapshot = sealValue(snapshot);
  let consumed = false;
  let consumedApproval: InstallApproval | null = null;

  const handle: InstallExecutionHandle<Snapshot> = {
    binding: sealedBinding,
    contentId,
    snapshot: sealedSnapshot,
    get consumed() {
      return consumed;
    },
    async commit(approval, execute) {
      // The whole gate runs synchronously, before the first await, so a
      // concurrent commit always observes the consumption. Consumption is
      // spent by the first commit call whatever its outcome: an approval
      // for this request can never be replayed.
      if (consumed) return { committed: false, refusal: 'already_consumed' };
      consumed = true;
      if (gate.isRevoked()) return { committed: false, refusal: 'revoked' };
      if (gate.halted()) return { committed: false, refusal: 'halted' };
      if (!approvalMatchesBinding(approval, sealedBinding, contentId)) {
        return { committed: false, refusal: 'approval_mismatch' };
      }
      if (approval.decision !== 'once' && approval.decision !== 'always') {
        return { committed: false, refusal: 'not_approved' };
      }
      if (gate.now() >= approval.expiresAtMs) return { committed: false, refusal: 'expired' };
      if (!options.deferExecGate && !gate.execEnabled()) {
        return { committed: false, refusal: 'disabled' };
      }
      consumedApproval = approval;
      const outcome = await execute(sealedSnapshot);
      return { committed: true, outcome };
    },
    recheckAtExecutionStart(startOptions = {}) {
      if (gate.isRevoked()) return 'revoked';
      if (gate.halted()) return 'halted';
      if (startOptions.approvalExpiry !== false) {
        if (!consumedApproval) return 'not_approved';
        if (gate.now() >= consumedApproval.expiresAtMs) return 'expired';
      }
      return null;
    },
  };
  return handle;
}
