/**
 * Plain words for the MCP approval dialog: what the caller is about to do, in
 * one sentence, and what that can cost. Display only — the gate has already
 * decided, and nothing here changes a decision.
 *
 * It must never understate: a wrong match may only make the wording more
 * alarming, a command with no known risk is still just "a command" (never
 * called safe), and the dialog always shows the exact command as well.
 */
import type { BoundarySignal } from '@/lib/agent-boundary-policy';

export interface ApprovalCopy {
  /** i18n key of the one-sentence title. */
  titleKey: string;
  /** i18n keys of the consequences, most serious first. */
  effectKeys: string[];
}

// Anywhere in the text, quoted or not: a false hit only overstates.
const DELETE_RE = /(^|[^\w.-])(rm|rmdir|unlink|shred)(?![\w.-])|\s-delete\b|\bgit\s+clean\b/;

export function commandApprovalCopy(command: string, signals: readonly BoundarySignal[] = []): ApprovalCopy {
  const has = (s: BoundarySignal) => signals.includes(s);
  const found: { title: string; effect: string }[] = [];
  if (has('secret-read')) found.push({ title: 'secret', effect: 'secret' });
  if (DELETE_RE.test(command)) found.push({ title: 'delete', effect: 'delete' });
  else if (has('destructive')) found.push({ title: 'dangerous', effect: 'destructive' });
  if (has('network-send')) found.push({ title: 'network', effect: 'network' });
  const effectKeys = found.map((f) => `mcp.approval_effect_${f.effect}`);
  if (has('opaque-script-exec') || has('indirect-exec')) effectKeys.push('mcp.approval_effect_hidden');
  return { titleKey: `mcp.approval_do_${found[0]?.title ?? 'run'}`, effectKeys };
}

/** i18n key for a command-safety level ("HIGH" …); undefined for an unknown one. */
export function riskLevelKey(level: string | undefined): string | undefined {
  return level && /^(CRITICAL|HIGH|MEDIUM|LOW|SAFE)$/.test(level) ? `mcp.approval_risk_${level.toLowerCase()}` : undefined;
}
