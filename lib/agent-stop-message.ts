/**
 * The fixed English lines the runtimes write when a person stopped a run
 * (AgentRuntime.kt, shelly-plan-executor.js, agent-manager.ts). They stay
 * English on disk, where code compares them; only the screen is translated.
 */
import type { AgentRunLog } from '@/store/types';

const STOP_MESSAGE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['All agents are stopped (global kill-switch is on).', 'agentplan.stopped_all'],
  ['Continuous run stopped by the user.', 'agentplan.stopped_continuous'],
];

/** The i18n key for a run whose whole result is a stop line, else null. */
export function stopMessageKey(log: Pick<AgentRunLog, 'status' | 'outputPreview' | 'errorMessage'> | null | undefined): string | null {
  if (log?.status !== 'skipped') return null;
  const text = (log.outputPreview || log.errorMessage || '').trim();
  return STOP_MESSAGE_KEYS.find(([message]) => message === text)?.[1] ?? null;
}
