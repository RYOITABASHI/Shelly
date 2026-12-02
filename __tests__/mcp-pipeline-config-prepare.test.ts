// Direct-import tests for the UI-independent update_pipeline_config
// prepare (lib/mcp-pipeline-config-prepare.ts). No RN / Expo / settings
// store mocks: the reader, the settings and the revocation/deadline checks
// are injected fakes, so these tests also prove the module and its runtime
// dependency chain load in plain Node.

import { createHash } from 'node:crypto';
import {
  preparePipelineConfig,
  type PipelineConfigRead, type PipelineConfigSnapshot, type PreparePipelineConfigResult,
} from '@/lib/mcp-pipeline-config-prepare';
import { buildArticleDigestPipeline, buildArticlePipeline } from '@/lib/agent-pipeline-presets';
import { EXAMPLE_CONFIGS, EXAMPLE_DIGEST } from './fixtures/article-pipeline-config';

const home = '/data/home-root';
const target = `${home}/.shelly/agents/article-pipelines.json`;
const targetCheck = [
  `[ -L '${home}/.shelly' ]`,
  `[ -L '${home}/.shelly/agents' ]`,
  `[ -L '${target}' ]`,
  `[ -L '${target}.new' ]`,
  `[ -L '${target}.bak' ]`,
].join(' || ');
const stagedPath = '/sdcard/Download/config.json';
const RESULT_DEADLINE_MS = 1_790_000_000_000;

const a = EXAMPLE_CONFIGS['example-a'];
const b = EXAMPLE_CONFIGS['example-queue'];
const updated = { ...a, instructions: { ...a.instructions, research: '新しい指示' } };
// A digest whose only stream matches pipeline a's folder (the parse-time
// cross-check refuses streams and pipelines that do not name each other).
const digest = { ...EXAMPLE_DIGEST, streams: EXAMPLE_DIGEST.streams.slice(0, 1) };
const digestOther = { ...digest, footer: 'このノートは自動で作られます。改訂版。' };
const config = (pipelines: unknown[] = [a], topDigest?: unknown) =>
  JSON.stringify({ version: 1, pipelines, digest: topDigest });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const argsFor = (text: string, rebuild: { agentId: string; pipelineId: string }[] = []) =>
  ({ stagedPath, expectedSha256: sha256(text), expectedBytes: Buffer.byteLength(text), rebuild });

type ReadCall = { path: string; parentCheck: string; staged?: { bytes: number; sha256: string } };

interface FakeState {
  revoked: boolean;
  expired: boolean;
}

/** Hooks that run inside a read, before it returns (e.g. a revocation landing mid-read). */
interface FakeHooks {
  duringStagedRead?: (state: FakeState) => void;
  duringCurrentRead?: (state: FakeState) => void;
}

function makeInput(options: {
  args: Record<string, unknown>;
  stagedText?: string;
  /** The current config's text; null means "no current config". Defaults to config([a]). */
  currentText?: string | null;
  stagedResult?: PipelineConfigRead;
  currentResult?: PipelineConfigRead;
  stagedError?: Error;
  settings?: { agentVaultPath?: string; agentCustomPath?: string };
  state?: Partial<FakeState>;
  hooks?: FakeHooks;
}) {
  const calls: ReadCall[] = [];
  const state: FakeState = { revoked: false, expired: false, ...options.state };
  const stagedText = options.stagedText ?? config([updated]);
  const readConfig = jest.fn(async (path: string, parentCheck: string, staged?: { bytes: number; sha256: string }): Promise<PipelineConfigRead> => {
    calls.push({ path, parentCheck, staged });
    if (path === stagedPath) {
      options.hooks?.duringStagedRead?.(state);
      if (options.stagedError) throw options.stagedError;
      return options.stagedResult ?? { sha256: sha256(stagedText), text: stagedText };
    }
    options.hooks?.duringCurrentRead?.(state);
    if (options.currentResult) return options.currentResult;
    const currentText = options.currentText === undefined ? config() : options.currentText;
    if (currentText === null) return { sha256: null, text: null };
    return { sha256: sha256(currentText), text: currentText };
  });
  const getSettings = jest.fn(() => options.settings ?? { agentVaultPath: '/storage/example/Notes' });
  const input = {
    args: options.args,
    home,
    resultDeadlineMs: RESULT_DEADLINE_MS,
    readConfig,
    getSettings,
    checks: { isRevoked: () => state.revoked, isExpired: () => state.expired },
  };
  return { input, calls, state, getSettings, readConfig };
}

function snapshotOf(result: PreparePipelineConfigResult): PipelineConfigSnapshot {
  if (result.ok === true) return result.snapshot;
  throw new Error(`expected a snapshot, got ${JSON.stringify(result)}`);
}

describe('successful preparation', () => {
  it('ignores edits outside the web-search comparison fields', async () => {
    const stagedText = config([{ ...a, instructions: { ...a.instructions, write: 'Updated writing instructions' } }]);
    const { input } = makeInput({ args: argsFor(stagedText), stagedText });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.changedPipelineIds).toEqual([a.id]);
    expect(snapshot.webSearchChangedPipelineIds).toEqual([]);
  });

  it('seals the snapshot: pairs in input order, presets, diff, target and deadlines', async () => {
    const stagedText = config([updated, b]);
    const currentText = config([a]);
    const pairs = [
      { agentId: 'agent-9', pipelineId: b.id },
      { agentId: 'agent-1', pipelineId: a.id },
    ];
    const { input, calls, getSettings } = makeInput({ args: argsFor(stagedText, pairs), stagedText, currentText });
    const snapshot = snapshotOf(await preparePipelineConfig(input));

    expect(snapshot.stagedPath).toBe(stagedPath);
    expect(snapshot.expectedSha256).toBe(sha256(stagedText));
    expect(snapshot.expectedBytes).toBe(Buffer.byteLength(stagedText));
    expect(snapshot.target).toBe(target);
    expect(snapshot.targetCheck).toBe(targetCheck);
    expect(snapshot.previousSha256).toBe(sha256(currentText));
    expect(snapshot.changedPipelineIds).toEqual([a.id, b.id]);
    expect(snapshot.webSearchChangedPipelineIds).toEqual([a.id, b.id]);
    expect(snapshot.rebuildPairs).toEqual(pairs);
    expect(snapshot.rebuilds.map(({ agentId }) => agentId)).toEqual(['agent-9', 'agent-1']);
    expect(snapshot.rebuilds[0].preset).toEqual(buildArticlePipeline(b));
    expect(snapshot.rebuilds[1].preset).toEqual(buildArticlePipeline(updated));
    expect(snapshot.resultDeadlineMs).toBe(RESULT_DEADLINE_MS);

    // The only side effects are the two injected reads, in order, and the
    // single settings read at the rebuild-validation point.
    expect(calls).toEqual([
      { path: stagedPath, parentCheck: '[ -L /sdcard/Download ]', staged: { bytes: Buffer.byteLength(stagedText), sha256: sha256(stagedText) } },
      { path: target, parentCheck: targetCheck, staged: undefined },
    ]);
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps previousSha256 null and reports every id when there is no current config', async () => {
    const stagedText = config([a], digest);
    const { input } = makeInput({ args: argsFor(stagedText), stagedText, currentText: null });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.previousSha256).toBeNull();
    expect(snapshot.changedPipelineIds).toEqual([a.id, 'digest']);
  });

  it('builds the digest preset for a digest rebuild pair', async () => {
    const stagedText = config([a], digest);
    const pairs = [{ agentId: 'agent-1', pipelineId: 'digest' }];
    const { input } = makeInput({ args: argsFor(stagedText, pairs), stagedText, currentText: config([a]) });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.rebuildPairs).toEqual(pairs);
    expect(snapshot.rebuilds).toHaveLength(1);
    expect(snapshot.rebuilds[0].preset).toEqual(buildArticleDigestPipeline(digest));
    expect(snapshot.changedPipelineIds).toEqual(['digest']);
  });

  it('does not count a key-order-only change as a diff', async () => {
    const stagedText = config([a]);
    const reorderedPipeline = Object.fromEntries(Object.entries(a).reverse());
    const currentText = JSON.stringify({ pipelines: [reorderedPipeline], version: 1 });
    const { input } = makeInput({ args: argsFor(stagedText), stagedText, currentText });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.changedPipelineIds).toEqual([]);
    expect(snapshot.previousSha256).toBe(sha256(currentText));
  });

  it.each([
    ['update', config([updated]), config([a]), [a.id]],
    ['add', config([a, b]), config([a]), [b.id]],
    ['delete', config([a]), config([a, b]), [b.id]],
    ['digest added', config([a], digest), config([a]), ['digest']],
    ['digest removed', config([a]), config([a], digest), ['digest']],
    ['digest changed', config([a], digestOther), config([a], digest), ['digest']],
  ])('reports a %s in changedPipelineIds', async (_name, stagedText, currentText, changed) => {
    const { input } = makeInput({ args: argsFor(stagedText), stagedText, currentText });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.changedPipelineIds).toEqual(changed);
  });

  it('lets a non-queue pipeline save under the custom root', async () => {
    const customPipeline = { ...a, outputFolder: '/custom/root/SeriesA/' };
    const stagedText = config([customPipeline]);
    const pairs = [{ agentId: 'agent-1', pipelineId: a.id }];
    const { input } = makeInput({
      args: argsFor(stagedText, pairs), stagedText, currentText: config(),
      settings: { agentVaultPath: '/storage/example/Notes', agentCustomPath: '/custom/root' },
    });
    const snapshot = snapshotOf(await preparePipelineConfig(input));
    expect(snapshot.rebuilds).toHaveLength(1);
  });
});

describe('argument validation (no reads at all)', () => {
  it.each([
    ['invalid_path', { stagedPath: '/sdcard/Download/sub/config.json' }, 'stagedPath must name a .json file directly under /sdcard/Download'],
    ['invalid_path', { stagedPath: '/sdcard/Download/../config.json' }, 'stagedPath must name a .json file directly under /sdcard/Download'],
    ['invalid_digest', { expectedSha256: 'A'.repeat(64) }, 'expectedSha256 must be 64 lowercase hex digits'],
    ['invalid_digest', { expectedSha256: 'abc' }, 'expectedSha256 must be 64 lowercase hex digits'],
    ['invalid_size', { expectedBytes: 0 }, 'expectedBytes must be an integer from 1 to 262144'],
    ['invalid_size', { expectedBytes: 262145 }, 'expectedBytes must be an integer from 1 to 262144'],
    ['invalid_size', { expectedBytes: 1.5 }, 'expectedBytes must be an integer from 1 to 262144'],
    ['invalid_rebuild', { rebuild: 'agent-1' }, 'rebuild must be an array of agentId and pipelineId pairs'],
  ])('refuses %s with its exact message and zero reads', async (code, overrides, error) => {
    const text = config([updated]);
    const { input, calls, getSettings } = makeInput({ args: { ...argsFor(text), ...overrides }, stagedText: text });
    expect(await preparePipelineConfig(input)).toEqual({ ok: false, code, error });
    expect(calls).toEqual([]);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('refuses 34 rebuild pairs before any read', async () => {
    const text = config([updated]);
    const pairs = Array.from({ length: 34 }, (_, i) => ({ agentId: `agent-${i + 1}`, pipelineId: a.id }));
    const { input, calls, getSettings } = makeInput({ args: argsFor(text, pairs), stagedText: text });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_rebuild', error: 'rebuild must contain at most 33 pairs',
    });
    expect(calls).toEqual([]);
    expect(getSettings).not.toHaveBeenCalled();
  });
});

describe('competing refusals keep the current order', () => {
  it('invalid arguments beat an expired deadline', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({
      args: { ...argsFor(text), stagedPath: '/etc/config.json' }, stagedText: text, state: { expired: true },
    });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_path', error: 'stagedPath must name a .json file directly under /sdcard/Download',
    });
    expect(calls).toEqual([]);
  });

  it('an expired deadline before the staged read is a timeout interruption with zero reads', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({ args: argsFor(text), stagedText: text, state: { expired: true } });
    expect(await preparePipelineConfig(input)).toEqual({ ok: false, interruption: 'timeout' });
    expect(calls).toEqual([]);
  });

  it('an invalid staged config beats an invalid rebuild pair, and the current config is never read', async () => {
    const text = 'not json';
    const pairs = [{ agentId: '../x', pipelineId: a.id }];
    const { input, calls, getSettings } = makeInput({ args: argsFor(text, pairs), stagedText: text });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_config', error: 'staged config is invalid',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(stagedPath);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('an out-of-roots output folder beats an invalid current config, and the current config is never read', async () => {
    const outside = { ...a, outputFolder: '/elsewhere/out/' };
    const stagedText = config([outside]);
    const pairs = [{ agentId: 'agent-1', pipelineId: a.id }];
    const { input, calls } = makeInput({
      args: argsFor(stagedText, pairs), stagedText, currentText: 'not json',
    });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_rebuild', error: 'the requested pipeline output folder is outside the configured roots',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(stagedPath);
  });

  it('a revocation landing during the staged read beats an expired deadline', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({
      args: argsFor(text), stagedText: text,
      hooks: { duringStagedRead: (state) => { state.revoked = true; state.expired = true; } },
    });
    expect(await preparePipelineConfig(input)).toEqual({ ok: false, interruption: 'revoked' });
    expect(calls).toHaveLength(1);
  });

  it('a revocation landing during the current read is a revoked interruption', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({
      args: argsFor(text), stagedText: text, currentText: config(),
      hooks: { duringCurrentRead: (state) => { state.revoked = true; } },
    });
    expect(await preparePipelineConfig(input)).toEqual({ ok: false, interruption: 'revoked' });
    expect(calls).toHaveLength(2);
  });

  it('an expired deadline landing during the current read is a timeout interruption', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({
      args: argsFor(text), stagedText: text, currentText: config(),
      hooks: { duringCurrentRead: (state) => { state.expired = true; } },
    });
    expect(await preparePipelineConfig(input)).toEqual({ ok: false, interruption: 'timeout' });
    expect(calls).toHaveLength(2);
  });
});

describe('reader outcomes and rebuild validation', () => {
  it('maps a known staged reader error to its code and message', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({ args: argsFor(text), stagedText: text, stagedResult: { error: 'staged_missing' } });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'staged_missing', error: 'staged config is missing or is not a regular, non-symlink file',
    });
    expect(calls).toHaveLength(1);
  });

  it('falls back to native_error for an unknown staged reader error', async () => {
    const text = config([updated]);
    const { input } = makeInput({ args: argsFor(text), stagedText: text, stagedResult: { error: 'weird_code' } });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'native_error', error: 'could not update the article pipeline config',
    });
  });

  it('refuses as native_error when the returned digest does not match the expected digest', async () => {
    const text = config([updated]);
    const { input, calls, getSettings } = makeInput({
      args: argsFor(text), stagedText: text, stagedResult: { sha256: 'b'.repeat(64), text },
    });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'native_error', error: 'could not update the article pipeline config',
    });
    expect(calls).toHaveLength(1);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('maps a known current reader error to its code and message', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({ args: argsFor(text), stagedText: text, currentResult: { error: 'verify_failed' } });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'verify_failed', error: 'could not verify the config paths or temporary copy',
    });
    expect(calls).toHaveLength(2);
  });

  it('refuses an unparseable current config as invalid_current', async () => {
    const text = config([updated]);
    const { input, calls } = makeInput({ args: argsFor(text), stagedText: text, currentText: 'not json' });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_current', error: 'current config could not be read or parsed',
    });
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ agentId: '../x', pipelineId: 'example-a' }],
    [{ agentId: 'agent 1', pipelineId: 'example-a' }],
    [{ agentId: 'agent-1', pipelineId: 'unknown' }],
  ])('refuses an invalid rebuild pair %j before reading the current config', async (pair) => {
    const text = config([updated]);
    const { input, calls, getSettings } = makeInput({ args: argsFor(text, [pair]), stagedText: text });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_rebuild',
      error: 'each rebuild must pair a valid agent id with a pipeline or digest in the new config',
    });
    expect(calls).toHaveLength(1);
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it('refuses a queue pipeline whose folder is only under the custom root', async () => {
    const queuedOutside = { ...b, outputFolder: '/custom/root/SeriesB/' };
    const stagedText = config([queuedOutside]);
    const pairs = [{ agentId: 'agent-1', pipelineId: b.id }];
    const { input, calls } = makeInput({
      args: argsFor(stagedText, pairs), stagedText, currentText: config(),
      settings: { agentVaultPath: '/storage/example/Notes', agentCustomPath: '/custom/root' },
    });
    expect(await preparePipelineConfig(input)).toEqual({
      ok: false, code: 'invalid_rebuild', error: 'the requested pipeline output folder is outside the configured roots',
    });
    expect(calls).toHaveLength(1);
  });

  it('propagates a reader exception instead of converting it to a refusal', async () => {
    const text = config([updated]);
    const { input } = makeInput({ args: argsFor(text), stagedText: text, stagedError: new Error('shell died') });
    await expect(preparePipelineConfig(input)).rejects.toThrow('shell died');
  });
});
