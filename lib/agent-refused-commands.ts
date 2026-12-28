/**
 * What the gate refused during a CLI worker's run, for the run's chat notice.
 * Read from the driver's own audit log and shown in the chat only: the run's
 * result text is also the body of drafts and webhooks, so it is never changed.
 */
import { shellQuote } from '@/lib/mcp-ingress-gate';
import { t } from '@/lib/i18n';
import type { AgentRunLog } from '@/store/types';

export interface RefusedCommand {
  command: string;
  signals: string[];
}

const MAX_SHOWN = 3;
const MAX_COMMAND_CHARS = 100;
/** Run logs are stamped in whole seconds. */
const CLOCK_SLACK_MS = 1_000;
const READ_TIMEOUT_MS = 3_000;
/** Control, bidirectional and zero-width characters: the command text comes from the worker. */
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]+/gu;

/** First match wins. */
const REASON_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['secret-read', 'agentplan.refused_secret'],
  ['destructive', 'agentplan.refused_destructive'],
  ['network-send', 'agentplan.refused_network'],
  ['opaque-script-exec', 'agentplan.refused_program'],
  ['leaves-root', 'agentplan.refused_outside'],
];

/** The newest refusals in every driver audit log of one agent (single step, and one file per CLI step). */
export function refusedCommandsReadCommand(agentId: string): string {
  return (
    `for f in "$HOME/.shelly/agents/logs/"${shellQuote(agentId)}/agent-driver-audit*.jsonl; do ` +
    `[ -f "$f" ] && tail -c 262144 "$f" | grep '"kind":"gate_decision"' | grep '"actionDecision":"decline"' | tail -n 20; done; true`
  );
}

/** Refusals that fall inside this run, oldest first, each command once. */
export function parseRefusedCommands(raw: string, log: Pick<AgentRunLog, 'timestamp' | 'durationMs'>): RefusedCommand[] {
  const from = log.timestamp - Math.max(0, log.durationMs || 0) - CLOCK_SLACK_MS;
  const to = log.timestamp + CLOCK_SLACK_MS;
  const found: Array<RefusedCommand & { at: number }> = [];
  for (const line of raw.split('\n')) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // the first line of a tail can be cut
    }
    if (entry?.kind !== 'gate_decision' || entry.actionDecision !== 'decline') continue;
    const at = Date.parse(entry.ts);
    if (!(at >= from && at <= to)) continue;
    const command = String(entry.command ?? '').replace(UNSAFE_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!command || found.some((item) => item.command === command)) continue;
    found.push({ at, command, signals: Array.isArray(entry.signals) ? entry.signals.map(String) : [] });
  }
  return found.sort((a, b) => a.at - b.at).map(({ command, signals }) => ({ command, signals }));
}

/** The lines under the result, or '' when nothing was refused. */
export function refusedCommandsNote(refused: RefusedCommand[]): string {
  if (refused.length === 0) return '';
  const lines = refused.slice(0, MAX_SHOWN).map(({ command, signals }) => {
    const chars = Array.from(command);
    const shown = chars.length > MAX_COMMAND_CHARS ? `${chars.slice(0, MAX_COMMAND_CHARS).join('')}…` : command;
    const key = REASON_KEYS.find(([signal]) => signals.includes(signal))?.[1] ?? 'agentplan.refused_other';
    return `・${shown}\n  ${t(key)}`;
  });
  if (refused.length > MAX_SHOWN) lines.push(t('agentplan.refused_more', { count: refused.length - MAX_SHOWN }));
  return `${t('agentplan.refused_title', { count: refused.length })}\n${lines.join('\n')}`;
}

/** Best effort: a missing or unreadable log means no note, never a failed notice. */
export async function readRefusedCommandsNote(
  log: AgentRunLog,
  run: (command: string, timeoutMs: number) => Promise<string>,
): Promise<string> {
  if (log.status !== 'success' && log.status !== 'error') return '';
  try {
    return refusedCommandsNote(parseRefusedCommands(await run(refusedCommandsReadCommand(log.agentId), READ_TIMEOUT_MS), log));
  } catch {
    return '';
  }
}
