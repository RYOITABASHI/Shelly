/**
 * lib/mcp-pipeline-config-prepare.ts — the UI-independent preparation half
 * of the MCP update_pipeline_config operation (stage 2, bundle 2g of the
 * MCP ingress front-independence plan).
 *
 * preparePipelineConfig validates the staged article pipeline config,
 * validates the rebuild pairs and builds their presets, and diffs the
 * staged config against the current one, producing the plain-data snapshot
 * the bridge seals into the shared install execution boundary
 * (lib/mcp-install-execution.ts). Everything environment-bound is injected
 * by the bridge: the config reader (a Node script run over the native
 * shell), the output-roots settings, and synchronous checks of the
 * bridge's queue epoch and the request's original approval deadline.
 *
 * Pure apart from the injected reads: it presents no approval and consumes
 * none, writes no audit, enqueues no write, swaps nothing and rebuilds
 * nothing. Refusal codes, messages and the order in which refusals are
 * returned match the bridge's previous inline flow exactly. Revocation and
 * deadline interruptions are reported distinctly from validation refusals
 * so the bridge can route them to its revoked() / timeout() responses;
 * unexpected exceptions propagate to the bridge's existing outer catch.
 */

import { ARTICLE_PIPELINE_FILE_MAX_BYTES, articleOutputRoots } from './agent-article-pipeline-file';
import {
  articleOutputFolderError, buildArticleDigestPipeline, buildArticlePipeline, parseArticlePipelineFile,
  type ArticlePipelineFile, type PipelinePreset,
} from './agent-pipeline-presets';
import { canonicalJson } from './mcp-request-auth';
import { shellQuote } from './mcp-ingress-gate';

export type PipelineConfigErrorCode = 'invalid_path' | 'invalid_digest' | 'invalid_size' | 'invalid_rebuild'
  | 'invalid_config' | 'invalid_current' | 'current_changed' | 'staged_missing' | 'size_mismatch' | 'digest_mismatch'
  | 'node_unavailable' | 'verify_failed' | 'syntax_error' | 'backup_failed'
  | 'denied' | 'native_error' | 'disabled' | 'revoked' | 'timeout' | 'halted';

export const PIPELINE_CONFIG_ERRORS: Record<string, string> = {
  staged_missing: 'staged config is missing or is not a regular, non-symlink file',
  size_mismatch: 'staged config size does not match expectedBytes',
  digest_mismatch: 'staged config digest does not match expectedSha256',
  invalid_config: 'staged config is invalid',
  invalid_current: 'current config could not be read or parsed',
  current_changed: 'current config changed while waiting for approval',
  node_unavailable: 'Node.js is unavailable',
  verify_failed: 'could not verify the config paths or temporary copy',
  syntax_error: 'temporary config failed the JSON syntax check',
  backup_failed: 'could not back up the previous config',
  timeout: 'timed out: the result window expired before the update could be applied',
};

/** The generic failure text for failures with no specific refusal code. */
export const PIPELINE_CONFIG_NATIVE_ERROR = 'could not update the article pipeline config';

/** Agent ids as the native audit accepts them (shared with the bridge). */
export const AUDIT_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type PipelineConfigRead = { error: string; sha256?: string } | { sha256: string; text: string } | { sha256: null; text: null };

export function pipelineConfigsById(file?: ArticlePipelineFile): Map<string, unknown> {
  const configs = new Map<string, unknown>(file?.pipelines.map((pipeline) => [pipeline.id, pipeline]));
  if (file?.digest) configs.set('digest', file.digest);
  return configs;
}

/** The injected config reader: the bridge's readPipelineConfig. */
export type PipelineConfigReader = (
  path: string, parentCheck: string, staged?: { bytes: number; sha256: string },
) => Promise<PipelineConfigRead>;

/** Read-only views of the bridge's live request state. */
export interface PipelineConfigPrepareChecks {
  /** True once the bridge's queue epoch has moved past this request. */
  isRevoked(): boolean;
  /** True once the request's original approval deadline has passed. */
  isExpired(): boolean;
}

export interface PreparePipelineConfigInput {
  args: Record<string, unknown>;
  /** Trusted app home (the bridge's homeDir()). */
  home: string;
  /** The client result deadline, computed by the bridge; carried into the snapshot unchanged. */
  resultDeadlineMs: number;
  readConfig: PipelineConfigReader;
  /**
   * The output-roots settings. Called once, after the staged config parses
   * and before the rebuild pairs are validated — the point at which the
   * bridge used to read the settings store.
   */
  getSettings: () => { agentVaultPath?: string; agentCustomPath?: string };
  checks: PipelineConfigPrepareChecks;
}

/** Everything the swap and the rebuilds may act on, as plain data. */
export interface PipelineConfigSnapshot {
  stagedPath: string;
  expectedSha256: string;
  expectedBytes: number;
  target: string;
  targetCheck: string;
  /** The current config's digest, or null when there is no current config. */
  previousSha256: string | null;
  changedPipelineIds: string[];
  webSearchChangedPipelineIds: string[];
  /** The normalized rebuild pairs themselves, in input order. */
  rebuildPairs: { agentId: string; pipelineId: string }[];
  /** The presets built from the pairs, in the same order. */
  rebuilds: { agentId: string; preset: PipelinePreset }[];
  resultDeadlineMs: number;
}

export type PreparePipelineConfigResult =
  | { ok: true; snapshot: PipelineConfigSnapshot }
  | { ok: false; code: PipelineConfigErrorCode; error: string }
  | { ok: false; interruption: 'revoked' | 'timeout' };

const PIPELINE_CONFIG_NAME = 'article-pipelines.json';
const STAGED_PARENT_CHECK = '[ -L /sdcard/Download ]';

/** The bridge's shellRefusal mapping for reader outcomes, without the audit. */
function readerRefusal(code: string): PreparePipelineConfigResult {
  if (!Object.prototype.hasOwnProperty.call(PIPELINE_CONFIG_ERRORS, code)) {
    return { ok: false, code: 'native_error', error: PIPELINE_CONFIG_NATIVE_ERROR };
  }
  return { ok: false, code: code as PipelineConfigErrorCode, error: PIPELINE_CONFIG_ERRORS[code] };
}

export async function preparePipelineConfig(input: PreparePipelineConfigInput): Promise<PreparePipelineConfigResult> {
  const { args, home, resultDeadlineMs, readConfig, getSettings, checks } = input;
  const { stagedPath, expectedSha256, expectedBytes, rebuild } = args;
  if (typeof stagedPath !== 'string' || !/^\/sdcard\/Download\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(stagedPath)
    || stagedPath.includes('..') || /[\x00-\x1f\x7f]/.test(stagedPath)) {
    return { ok: false, code: 'invalid_path', error: 'stagedPath must name a .json file directly under /sdcard/Download' };
  }
  if (typeof expectedSha256 !== 'string' || expectedSha256.length !== 64 || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    return { ok: false, code: 'invalid_digest', error: 'expectedSha256 must be 64 lowercase hex digits' };
  }
  if (typeof expectedBytes !== 'number' || !Number.isInteger(expectedBytes) || expectedBytes < 1
    || expectedBytes > ARTICLE_PIPELINE_FILE_MAX_BYTES) {
    return { ok: false, code: 'invalid_size', error: `expectedBytes must be an integer from 1 to ${ARTICLE_PIPELINE_FILE_MAX_BYTES}` };
  }
  if (!Array.isArray(rebuild)) {
    return { ok: false, code: 'invalid_rebuild', error: 'rebuild must be an array of agentId and pipelineId pairs' };
  }
  // Native audit caps each outcome ID array at 33. Rebuilt and failed agents
  // are disjoint subsets of the pairs, so this keeps every terminal audit valid.
  if (rebuild.length > 33) {
    return { ok: false, code: 'invalid_rebuild', error: 'rebuild must contain at most 33 pairs' };
  }

  if (checks.isExpired()) return { ok: false, interruption: 'timeout' };
  const staged = await readConfig(stagedPath, STAGED_PARENT_CHECK, { bytes: expectedBytes, sha256: expectedSha256 });
  if (checks.isRevoked()) return { ok: false, interruption: 'revoked' };
  if (checks.isExpired()) return { ok: false, interruption: 'timeout' };
  if ('error' in staged) return readerRefusal(staged.error);
  if (staged.sha256 !== expectedSha256) return { ok: false, code: 'native_error', error: PIPELINE_CONFIG_NATIVE_ERROR };

  const parsed = parseArticlePipelineFile(staged.text);
  if ('error' in parsed) return { ok: false, code: 'invalid_config', error: PIPELINE_CONFIG_ERRORS.invalid_config };
  const nextConfigs = pipelineConfigsById(parsed.file);
  const roots = articleOutputRoots(getSettings(), home);
  const rebuilds: { agentId: string; preset: PipelinePreset }[] = [];
  // The normalized rebuild pairs themselves, kept alongside the presets
  // built from them: the execution binding and the sealed snapshot carry
  // the pairs, not just their derived execution inputs.
  const rebuildPairs: { agentId: string; pipelineId: string }[] = [];
  for (const pair of rebuild) {
    if (typeof pair?.agentId !== 'string' || !AUDIT_AGENT_ID_RE.test(pair.agentId) || /\s/.test(pair.agentId)
      || typeof pair.pipelineId !== 'string' || !nextConfigs.has(pair.pipelineId)) {
      return { ok: false, code: 'invalid_rebuild', error: 'each rebuild must pair a valid agent id with a pipeline or digest in the new config' };
    }
    const pipeline = parsed.file.pipelines.find((p) => p.id === pair.pipelineId);
    const config = pipeline ?? parsed.file.digest!;
    if (articleOutputFolderError(config.outputFolder, roots, pipeline ? pipeline.queue === true : true)) {
      return { ok: false, code: 'invalid_rebuild', error: 'the requested pipeline output folder is outside the configured roots' };
    }
    const preset = pipeline ? buildArticlePipeline(pipeline) : buildArticleDigestPipeline(parsed.file.digest!);
    rebuilds.push({ agentId: pair.agentId, preset });
    rebuildPairs.push({ agentId: pair.agentId, pipelineId: pair.pipelineId });
  }

  const shellyDir = `${home}/.shelly`;
  const agentsDir = `${shellyDir}/agents`;
  const target = `${agentsDir}/${PIPELINE_CONFIG_NAME}`;
  const targetCheck = [shellyDir, agentsDir, target, `${target}.new`, `${target}.bak`]
    .map((path) => `[ -L ${shellQuote(path)} ]`).join(' || ');
  const old = await readConfig(target, targetCheck);
  if (checks.isRevoked()) return { ok: false, interruption: 'revoked' };
  if (checks.isExpired()) return { ok: false, interruption: 'timeout' };
  if ('error' in old) return readerRefusal(old.error);
  const previousSha256 = old.sha256;
  let previousFile: ArticlePipelineFile | undefined;
  if (old.text !== null) {
    const previous = parseArticlePipelineFile(old.text);
    if ('error' in previous) return { ok: false, code: 'invalid_current', error: PIPELINE_CONFIG_ERRORS.invalid_current };
    previousFile = previous.file;
  }
  const oldConfigs = pipelineConfigsById(previousFile);
  const changedPipelineIds = [...new Set([...nextConfigs.keys(), ...oldConfigs.keys()])]
    .filter((id) => canonicalJson(nextConfigs.get(id)) !== canonicalJson(oldConfigs.get(id)));

  const previousPipelines = new Map(previousFile?.pipelines.map((entry) => [entry.id, entry]));
  const webSearchChangedPipelineIds = parsed.file.pipelines.filter((entry) => {
    const previous = previousPipelines.get(entry.id);
    if (!previous) return entry.instructions.research !== undefined;
    return changedPipelineIds.includes(entry.id) && [
      [entry.instructions.research, previous.instructions.research],
      [entry.fetchSources, previous.fetchSources],
      [entry.engines, previous.engines],
      [entry.materials, previous.materials],
      [entry.prompt, previous.prompt],
    ].some(([next, old]) => canonicalJson(next) !== canonicalJson(old));
  }).map(({ id }) => id);

  return {
    ok: true,
    snapshot: {
      stagedPath, expectedSha256, expectedBytes, target, targetCheck, previousSha256,
      changedPipelineIds, webSearchChangedPipelineIds, rebuildPairs, rebuilds, resultDeadlineMs,
    },
  };
}
