/**
 * The file a CLI worker made, for the "Open" link under the run's result.
 * `savedPath` in the run log only names what Shelly itself saved, so a page
 * that Codex wrote had no way in from the chat.
 */
import { defaultAgentWorkspace } from '@/lib/agent-default-workspace';
import { KNOWN_APP_HOME_PATHS } from '@/lib/agent-workspace-from-request';
import { detectFileType, shellEscape } from '@/lib/preview-file-detector';
import type { Agent, AgentRunLog } from '@/store/types';

type AgentRequest = Pick<Agent, 'prompt' | 'workspaceRoot' | 'orchestration'>;

const MAX_CANDIDATES = 8;
const READ_TIMEOUT_MS = 3_000;
/** Run logs are stamped in whole seconds. */
const CLOCK_SLACK_MS = 2_000;
/** A path or a bare file name with an extension. Japanese text may follow it without a space. */
const PATH_RE = /(^|[^\w.@+\-/~$}])((?:\.\/|~\/|\$HOME\/|\$\{HOME\}\/|\/)?[A-Za-z0-9_@+-][\w.@+\-/]*\.[A-Za-z0-9]{1,8})(?![A-Za-z0-9])/g;

function withoutTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '');
}

/** One spelling for the app home, which Android reaches by two paths. */
function canonical(path: string, home: string): string {
  const alias = KNOWN_APP_HOME_PATHS.find((known) => path === known || path.startsWith(`${known}/`));
  return alias ? home + path.slice(alias.length) : path;
}

function workspaceOf(agent: AgentRequest, home: string): string {
  return canonical(withoutTrailingSlash(agent.workspaceRoot?.trim() || defaultAgentWorkspace(home)), home);
}

/** Files named in the request, then in the result, that lie inside the agent's workspace. */
export function madeFileCandidates(agent: AgentRequest, resultText: string, homePath: string): string[] {
  const home = withoutTrailingSlash(homePath);
  const root = workspaceOf(agent, home);
  const request = [agent.prompt, ...(agent.orchestration?.steps ?? []).map((step) => (typeof step === 'string' ? step : step.instruction))].join('\n');
  const found = new Set<string>();
  for (const match of `${request}\n${resultText}`.matchAll(PATH_RE)) {
    const named = match[2].replace(/^\.\//, '').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
    const path = named.startsWith('/') ? canonical(named, home) : `${root}/${named}`;
    if (!path.startsWith(`${root}/`)) continue;
    if (path.slice(root.length + 1).split('/').some((part) => part === '' || part.startsWith('.'))) continue;
    if (detectFileType(path) === 'plaintext') continue; // nothing here can show it
    found.add(path);
  }
  return [...found].slice(0, MAX_CANDIDATES);
}

/** Prints `<mtime seconds> <path>` for each candidate that is really a file inside the workspace. */
export function madeFileProbe(candidates: string[], root: string): string {
  return (
    `w=$(readlink -f ${shellEscape(root)}); for f in ${candidates.map(shellEscape).join(' ')}; do ` +
    `[ -n "$w" ] && [ -f "$f" ] || continue; r=$(readlink -f "$f"); ` +
    `case "$r" in "$w"/*) echo "$(stat -c %Y "$f") $f";; esac; done; true`
  );
}

/** The first candidate written during the run. */
export function pickMadeFile(
  output: string,
  candidates: string[],
  log: Pick<AgentRunLog, 'timestamp' | 'durationMs'>,
): string | undefined {
  const from = log.timestamp - Math.max(0, log.durationMs || 0) - CLOCK_SLACK_MS;
  const written = new Set<string>();
  for (const line of output.split('\n')) {
    const match = /^(\d+) (\/.+)$/.exec(line.trim());
    const at = match ? Number(match[1]) * 1000 : NaN;
    if (match && at >= from && at <= log.timestamp + CLOCK_SLACK_MS) written.add(match[2]);
  }
  return candidates.find((path) => written.has(path));
}

/** Best effort: no file, or no answer in time, means no link. */
export async function findMadeFile(
  agent: AgentRequest | undefined,
  log: AgentRunLog,
  homePath: string,
  run: (command: string, timeoutMs: number) => Promise<string>,
): Promise<string | undefined> {
  if (!agent || log.status !== 'success' || log.savedPath?.trim()) return undefined;
  const candidates = madeFileCandidates(agent, log.outputPreview ?? '', homePath);
  if (candidates.length === 0) return undefined;
  const root = workspaceOf(agent, withoutTrailingSlash(homePath));
  try {
    return pickMadeFile(await run(madeFileProbe(candidates, root), READ_TIMEOUT_MS), candidates, log);
  } catch {
    return undefined;
  }
}
