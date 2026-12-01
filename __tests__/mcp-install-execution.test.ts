/**
 * Contract tests for the shared install execution boundary
 * (lib/mcp-install-execution.ts, stage 2 bundle 2d). Fake executors stand in
 * for the three install-class operations' native/RN execution: prepare must
 * be side-effect free, a legitimate approval must hand the sealed inputs to
 * the executor exactly once, an approval minted for a different request or
 * operation must never execute the handle it is presented to, STOP-ALL
 * landing after approval must stop execution at commit and at the actual
 * execution start, and every other failure of the commit gate (no approval,
 * revocation, expiry, substitution, duplicate or concurrent commit) must
 * execute zero additional times, with results staying correlated to their
 * own request.
 */
import {
  prepareInstallExecution,
  type InstallApproval,
  type InstallExecutionBinding,
  type InstallExecutionGate,
  type InstallExecutionHandle,
} from '@/lib/mcp-install-execution';

const PRINCIPAL = '0123456789abcdef0123456789abcdef';
const DEADLINE = 2_000_000;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

type GateState = { revoked: boolean; halted: boolean; exec: boolean; now: number };

function fakeGate(initial: Partial<GateState> = {}) {
  const state: GateState = { revoked: false, halted: false, exec: true, now: 1_000_000, ...initial };
  const calls = { isRevoked: 0, halted: 0, execEnabled: 0, now: 0 };
  const gate: InstallExecutionGate = {
    isRevoked: () => { calls.isRevoked += 1; return state.revoked; },
    halted: () => { calls.halted += 1; return state.halted; },
    execEnabled: () => { calls.execEnabled += 1; return state.exec; },
    now: () => { calls.now += 1; return state.now; },
  };
  return { gate, state, calls };
}

/**
 * The approval the ladder would report for this handle after its approval
 * path legitimately produced it: the decision plus the handle's full
 * binding, claimed field for field.
 */
function approvalFor(
  handle: InstallExecutionHandle<unknown>,
  decision: InstallApproval['decision'] = 'once',
  expiresAtMs = DEADLINE,
): InstallApproval {
  const { requestId, principal, operation, target, normalizedArgs, approvalDeadlineMs } = handle.binding;
  return {
    decision, expiresAtMs, requestId, principal, operation, target,
    normalizedArgs, contentId: handle.contentId, approvalDeadlineMs,
  };
}

function stageInstallHandle(gate: InstallExecutionGate, requestId = 'call-stage-1') {
  const binding: InstallExecutionBinding = {
    requestId, principal: PRINCIPAL, operation: 'stage_install',
    target: '/storage/emulated/0/Download/test.apk',
    normalizedArgs: { path: '/storage/emulated/0/Download/test.apk', expectedSha256: SHA_B },
    approvalDeadlineMs: DEADLINE,
  };
  const snapshot = {
    path: '/storage/emulated/0/Download/test.apk', sha256: SHA_A, expectedSha256: SHA_B as string | null,
  };
  return { handle: prepareInstallExecution(gate, binding, SHA_A, snapshot), binding, snapshot };
}

function deliveryHandle(gate: InstallExecutionGate, requestId = 'call-delivery-1') {
  const binding: InstallExecutionBinding = {
    requestId, principal: PRINCIPAL, operation: 'update_delivery_script',
    target: '.env.article-delivery.js',
    normalizedArgs: { stagedPath: '/sdcard/Download/delivery.js', expectedSha256: SHA_A, expectedBytes: 25 },
    approvalDeadlineMs: DEADLINE,
  };
  const snapshot = {
    stagedPath: '/sdcard/Download/delivery.js', expectedSha256: SHA_A, expectedBytes: 25,
    targetName: '.env.article-delivery.js',
  };
  return { handle: prepareInstallExecution(gate, binding, SHA_A, snapshot), binding, snapshot };
}

function pipelineHandle(gate: InstallExecutionGate, requestId = 'call-pipeline-1') {
  const binding: InstallExecutionBinding = {
    requestId, principal: PRINCIPAL, operation: 'update_pipeline_config',
    target: '/home/.shelly/agents/article-pipelines.json',
    normalizedArgs: {
      stagedPath: '/sdcard/Download/pipelines.json', expectedSha256: SHA_A, expectedBytes: 100,
      rebuild: [{ agentId: 'agent-1', pipelineId: 'ai-steam' }],
    },
    approvalDeadlineMs: DEADLINE,
  };
  const snapshot = {
    stagedPath: '/sdcard/Download/pipelines.json', expectedSha256: SHA_A, expectedBytes: 100,
    target: '/home/.shelly/agents/article-pipelines.json', targetCheck: '[ -L /home/.shelly ]',
    previousSha256: SHA_B as string | null, changedPipelineIds: ['ai-steam'],
    rebuildPairs: [{ agentId: 'agent-1', pipelineId: 'ai-steam' }],
    rebuilds: [{ agentId: 'agent-1', preset: { name: 'Agent 1' } }],
    resultDeadlineMs: DEADLINE + 170_000,
  };
  return {
    handle: prepareInstallExecution(gate, binding, SHA_A, snapshot, { deferExecGate: true }),
    binding, snapshot,
  };
}

const factories = [
  ['stage_install', stageInstallHandle],
  ['update_delivery_script', deliveryHandle],
  ['update_pipeline_config', pipelineHandle],
] as const;

describe('prepare', () => {
  it.each(factories)('%s: seals the binding and snapshot without consulting the gate', (_op, make) => {
    const { gate, calls } = fakeGate();
    const { handle, binding, snapshot } = make(gate);
    expect(handle.binding).toEqual(binding);
    expect(handle.snapshot).toEqual(snapshot);
    expect(handle.contentId).toBe(SHA_A);
    expect(handle.consumed).toBe(false);
    expect(calls).toEqual({ isRevoked: 0, halted: 0, execEnabled: 0, now: 0 });
  });

  it('freezes the sealed snapshot and binding against later mutation', () => {
    const { gate } = fakeGate();
    const { handle } = pipelineHandle(gate);
    expect(Object.isFrozen(handle.snapshot)).toBe(true);
    expect(Object.isFrozen(handle.snapshot.rebuilds)).toBe(true);
    expect(Object.isFrozen(handle.snapshot.rebuilds[0].preset)).toBe(true);
    expect(Object.isFrozen(handle.binding)).toBe(true);
    expect(Object.isFrozen(handle.binding.normalizedArgs)).toBe(true);
  });
});

describe('commit with a legitimate approval', () => {
  it('stage_install: hands the sealed digest and expected digest to the installer exactly once', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const install = jest.fn(async (snapshot: Readonly<{ path: string; sha256: string; expectedSha256: string | null }>) => {
      expect(snapshot).toBe(handle.snapshot);
      return { sessionId: 42, status: 'success', sha256: snapshot.sha256 };
    });
    const result = await handle.commit(approvalFor(handle), install);
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0][0]).toEqual({
      path: '/storage/emulated/0/Download/test.apk', sha256: SHA_A, expectedSha256: SHA_B,
    });
    // The outcome stays correlated to this request and its installer session.
    expect(result).toEqual({ committed: true, outcome: { sessionId: 42, status: 'success', sha256: SHA_A } });
    expect(handle.binding.requestId).toBe('call-stage-1');
    expect(handle.consumed).toBe(true);
  });

  it('update_delivery_script: hands the sealed staged path, size and digest to the replacement exactly once', async () => {
    const { gate } = fakeGate();
    const { handle } = deliveryHandle(gate);
    const replace = jest.fn(async (_snapshot: Readonly<{
      stagedPath: string; expectedSha256: string; expectedBytes: number; targetName: string;
    }>) => ({ status: 'updated' }));
    const result = await handle.commit(approvalFor(handle), replace);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0][0]).toEqual({
      stagedPath: '/sdcard/Download/delivery.js', expectedSha256: SHA_A, expectedBytes: 25,
      targetName: '.env.article-delivery.js',
    });
    expect(result).toEqual({ committed: true, outcome: { status: 'updated' } });
  });

  it('update_pipeline_config: hands the sealed swap inputs and rebuild pairs to the executor exactly once', async () => {
    const { gate } = fakeGate();
    const { handle } = pipelineHandle(gate);
    const swap = jest.fn(async (_snapshot: Readonly<{
      stagedPath: string; expectedSha256: string; expectedBytes: number; previousSha256: string | null;
      changedPipelineIds: string[]; resultDeadlineMs: number;
      rebuildPairs: { agentId: string; pipelineId: string }[];
      rebuilds: { agentId: string; preset: { name: string } }[];
    }>) => ({ status: 'updated', rebuilt: ['agent-1'], rebuildFailed: [] as { agentId: string; reason: string }[] }));
    const result = await handle.commit(approvalFor(handle), swap);
    expect(swap).toHaveBeenCalledTimes(1);
    expect(swap.mock.calls[0][0]).toMatchObject({
      stagedPath: '/sdcard/Download/pipelines.json', expectedSha256: SHA_A, expectedBytes: 100,
      previousSha256: SHA_B, changedPipelineIds: ['ai-steam'], resultDeadlineMs: DEADLINE + 170_000,
    });
    expect(swap.mock.calls[0][0].rebuilds).toEqual([{ agentId: 'agent-1', preset: { name: 'Agent 1' } }]);
    // The normalized rebuild pairs themselves are sealed in the snapshot too.
    expect(swap.mock.calls[0][0].rebuildPairs).toEqual([{ agentId: 'agent-1', pipelineId: 'ai-steam' }]);
    expect(result).toEqual({
      committed: true, outcome: { status: 'updated', rebuilt: ['agent-1'], rebuildFailed: [] },
    });
  });

  it('treats a stray "always" decision as an approval, as the ladders do', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle, 'always'), execute)).toEqual({ committed: true, outcome: 'ran' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('update_pipeline_config: the exec gate is deferred to the executor, not checked at commit', async () => {
    const { gate, state, calls } = fakeGate();
    const { handle } = pipelineHandle(gate);
    state.exec = false; // the executor performs this check at its own point
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: true, outcome: 'ran' });
    expect(calls.execEnabled).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('the approval is bound to the whole handle', () => {
  it('an approval minted for another request of the same operation never executes this handle', async () => {
    const { gate } = fakeGate();
    const a = stageInstallHandle(gate, 'call-A');
    const b = stageInstallHandle(gate, 'call-B');
    const execute = jest.fn(async () => 'ran');
    expect(await b.handle.commit(approvalFor(a.handle), execute))
      .toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
    // Handle A still executes with its own approval; nothing crossed.
    expect(await a.handle.commit(approvalFor(a.handle), execute)).toEqual({ committed: true, outcome: 'ran' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('an approval minted for a different operation never executes this handle', async () => {
    const { gate } = fakeGate();
    const stage = stageInstallHandle(gate);
    const delivery = deliveryHandle(gate);
    const execute = jest.fn(async () => 'ran');
    expect(await delivery.handle.commit(approvalFor(stage.handle), execute))
      .toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(factories)('%s: an approval claiming different normalized arguments never executes', async (_op, make) => {
    const { gate } = fakeGate();
    const { handle } = make(gate);
    const forged = approvalFor(handle);
    forged.normalizedArgs = { forged: true };
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(forged, execute)).toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('an approval claiming different prepared content never executes', async () => {
    const { gate } = fakeGate();
    const { handle } = deliveryHandle(gate);
    const forged = approvalFor(handle);
    forged.contentId = SHA_B;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(forged, execute)).toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('an approval claiming a different original deadline never executes', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const forged = approvalFor(handle);
    forged.approvalDeadlineMs = DEADLINE + 60_000;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(forged, execute)).toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('a mismatched approval is refused before its decision is read', async () => {
    const { gate } = fakeGate();
    const a = stageInstallHandle(gate, 'call-A');
    const b = stageInstallHandle(gate, 'call-B');
    const execute = jest.fn(async () => 'ran');
    // Even a denial belonging to another request reports the mismatch, not
    // the denial: the claim is not this handle's approval at all.
    expect(await b.handle.commit(approvalFor(a.handle, 'deny'), execute))
      .toEqual({ committed: false, refusal: 'approval_mismatch' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('STOP-ALL at the boundary', () => {
  it.each(factories)('%s: a halt landing after approval but before commit never executes', async (_op, make) => {
    const { gate, state } = fakeGate();
    const { handle } = make(gate);
    state.halted = true; // STOP-ALL lands between the tap and commit
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: false, refusal: 'halted' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('a halt is reported before a denial, matching the stop-check order', async () => {
    const { gate, state } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    state.halted = true;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle, 'deny'), execute))
      .toEqual({ committed: false, refusal: 'halted' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('commit refusals execute zero times', () => {
  it.each(factories)('%s: a denied approval never executes', async (_op, make) => {
    const { gate } = fakeGate();
    const { handle } = make(gate);
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle, 'deny'), execute))
      .toEqual({ committed: false, refusal: 'not_approved' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(factories)('%s: an approval at or after its expiry never executes', async (_op, make) => {
    const { gate, state } = fakeGate();
    const { handle } = make(gate);
    state.now = DEADLINE;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: false, refusal: 'expired' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(factories)('%s: revocation before commit never executes', async (_op, make) => {
    const { gate, state } = fakeGate();
    const { handle } = make(gate);
    state.revoked = true;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: false, refusal: 'revoked' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('revocation is reported before a denial, matching the ladders’ check order', async () => {
    const { gate, state } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    state.revoked = true;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle, 'deny'), execute)).toEqual({ committed: false, refusal: 'revoked' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['stage_install', stageInstallHandle],
    ['update_delivery_script', deliveryHandle],
  ])('%s: a closed exec gate at commit never executes', async (_op, make) => {
    const { gate, state } = fakeGate();
    const { handle } = make(gate);
    state.exec = false;
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: false, refusal: 'disabled' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('single consumption and input identity', () => {
  it('a duplicate commit executes nothing more', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: true, outcome: 'ran' });
    expect(await handle.commit(approvalFor(handle), execute))
      .toEqual({ committed: false, refusal: 'already_consumed' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('a refused commit still spends the handle: the approval cannot be replayed', async () => {
    const { gate } = fakeGate();
    const { handle } = deliveryHandle(gate);
    const execute = jest.fn(async () => 'ran');
    expect(await handle.commit(approvalFor(handle, 'deny'), execute))
      .toEqual({ committed: false, refusal: 'not_approved' });
    expect(await handle.commit(approvalFor(handle), execute))
      .toEqual({ committed: false, refusal: 'already_consumed' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('concurrent commits execute exactly once', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    let release!: () => void;
    const execute = jest.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return 'ran';
    });
    const first = handle.commit(approvalFor(handle), execute);
    const second = handle.commit(approvalFor(handle), execute);
    release();
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r.committed)).toEqual([{ committed: true, outcome: 'ran' }]);
    expect(results.filter((r) => !r.committed))
      .toEqual([{ committed: false, refusal: 'already_consumed' }]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('mutating the caller’s objects after prepare cannot substitute the committed inputs', async () => {
    const { gate } = fakeGate();
    const { handle, snapshot } = pipelineHandle(gate);
    snapshot.stagedPath = '/sdcard/Download/evil.json';
    snapshot.expectedSha256 = 'f'.repeat(64);
    snapshot.rebuilds.push({ agentId: 'agent-2', preset: { name: 'Agent 2' } });
    snapshot.rebuilds[0].preset.name = 'Forged';
    const execute = jest.fn(async (sealed: Readonly<{ stagedPath: string; expectedSha256: string }>) => sealed);
    const result = await handle.commit(approvalFor(handle), execute);
    expect(result.committed).toBe(true);
    if (result.committed) {
      expect(result.outcome.stagedPath).toBe('/sdcard/Download/pipelines.json');
      expect(result.outcome.expectedSha256).toBe(SHA_A);
    }
    expect(handle.snapshot.rebuilds).toEqual([{ agentId: 'agent-1', preset: { name: 'Agent 1' } }]);
  });

  it('an executor failure propagates and the handle stays consumed', async () => {
    const { gate } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const execute = jest.fn(async () => { throw new Error('native down'); });
    await expect(handle.commit(approvalFor(handle), execute)).rejects.toThrow('native down');
    expect(handle.consumed).toBe(true);
    expect(await handle.commit(approvalFor(handle), execute))
      .toEqual({ committed: false, refusal: 'already_consumed' });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('correlation between concurrent requests', () => {
  it('two stage_install requests never cross results or installer sessions', async () => {
    const { gate } = fakeGate();
    const a = stageInstallHandle(gate, 'call-A');
    const b = stageInstallHandle(gate, 'call-B');
    const installA = jest.fn(async () => ({ sessionId: 101, requestId: a.handle.binding.requestId }));
    const installB = jest.fn(async () => ({ sessionId: 202, requestId: b.handle.binding.requestId }));
    const resultB = await b.handle.commit(approvalFor(b.handle), installB);
    const resultA = await a.handle.commit(approvalFor(a.handle), installA);
    expect(resultA).toEqual({ committed: true, outcome: { sessionId: 101, requestId: 'call-A' } });
    expect(resultB).toEqual({ committed: true, outcome: { sessionId: 202, requestId: 'call-B' } });
    expect(installA).toHaveBeenCalledTimes(1);
    expect(installB).toHaveBeenCalledTimes(1);
  });
});

describe('execution-start re-check', () => {
  it('a clear start passes for every operation', async () => {
    const { gate } = fakeGate();
    for (const [, make] of factories) {
      const { handle } = make(gate);
      const execute = jest.fn(async () => {
        expect(await handle.recheckAtExecutionStart()).toBeNull();
        return 'ran';
      });
      expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: true, outcome: 'ran' });
    }
  });

  it('update_pipeline_config: a halt landing during the queue wait stops the swap', async () => {
    const { gate, state } = fakeGate();
    const { handle } = pipelineHandle(gate);
    const swap = jest.fn(async () => 'swapped');
    const result = await handle.commit(approvalFor(handle), async () => {
      state.halted = true; // STOP-ALL lands while this request waits in the queue
      // The pipeline start point re-checks the stop facets only; its
      // approval/result deadline regime is the caller's existing one.
      const refusal = await handle.recheckAtExecutionStart({ approvalExpiry: false });
      if (refusal) return { started: false, refusal };
      await swap();
      return { started: true, refusal: null };
    });
    expect(result).toEqual({ committed: true, outcome: { started: false, refusal: 'halted' } });
    expect(swap).not.toHaveBeenCalled();
  });

  it('update_pipeline_config: the approval expiring during the queue wait stops the swap', async () => {
    const { gate, state } = fakeGate();
    const { handle } = pipelineHandle(gate);
    const swap = jest.fn(async () => 'swapped');
    const result = await handle.commit(approvalFor(handle), async () => {
      state.now = DEADLINE; // the queue wait outlasts the approval window
      const refusal = await handle.recheckAtExecutionStart();
      if (refusal) return { started: false, refusal };
      await swap();
      return { started: true, refusal: null };
    });
    expect(result).toEqual({ committed: true, outcome: { started: false, refusal: 'expired' } });
    expect(swap).not.toHaveBeenCalled();
  });

  it('stage_install: the approval expiring before execution starts stops the install', async () => {
    const { gate, state } = fakeGate();
    const { handle } = stageInstallHandle(gate);
    const install = jest.fn(async () => 'installed');
    const result = await handle.commit(approvalFor(handle), async () => {
      state.now = DEADLINE;
      const refusal = await handle.recheckAtExecutionStart();
      if (refusal) return { started: false, refusal };
      await install();
      return { started: true, refusal: null };
    });
    expect(result).toEqual({ committed: true, outcome: { started: false, refusal: 'expired' } });
    expect(install).not.toHaveBeenCalled();
  });

  it('revocation landing before execution starts is reported by the re-check', async () => {
    const { gate, state } = fakeGate();
    const { handle } = deliveryHandle(gate);
    const execute = jest.fn(async () => {
      state.revoked = true;
      return handle.recheckAtExecutionStart();
    });
    expect(await handle.commit(approvalFor(handle), execute)).toEqual({ committed: true, outcome: 'revoked' });
  });
});
