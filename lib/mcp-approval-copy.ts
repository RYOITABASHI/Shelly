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
const DELETE_RE = /(^|[^\w.-])(rm|rmdir|unlink|shred|truncate)(?![\w.-])|\s--?(delete|remove)\b|\bgit\b[^\n;|&]*\sclean\b/;
// Throws away uncommitted work. Not every way to lose data can be matched.
const DISCARD_RE = /\bgit\b[^\n;|&]*\s(reset\s[^\n;|&]*--hard|checkout\s[^\n;|&]*--(\s|$)|restore\s)/;
// An absolute path (or `..`), other than the usual null sink.
const OUTSIDE_RE = /(^|[\s"'=:<>(])(\/(?!dev\/null\b)|\.\.(\/|\s|$))/;

export function commandApprovalCopy(command: string, signals: readonly BoundarySignal[] = []): ApprovalCopy {
  const has = (s: BoundarySignal) => signals.includes(s);
  const found: { title?: string; effect: string }[] = [];
  if (has('secret-read')) found.push({ title: 'secret', effect: 'secret' });
  if (DELETE_RE.test(command)) found.push({ title: 'delete', effect: 'delete' });
  else if (has('destructive') || DISCARD_RE.test(command)) found.push({ title: 'dangerous', effect: 'destructive' });
  // Never the title: `curl -o x; sh x` and `rsync --delete` do more than connect.
  if (has('network-send')) found.push({ effect: 'network' });
  const effectKeys = found.map((f) => `mcp.approval_effect_${f.effect}`);
  if (has('leaves-root') && OUTSIDE_RE.test(command)) effectKeys.push('mcp.approval_effect_outside');
  if (has('opaque-script-exec') || has('indirect-exec')) effectKeys.push('mcp.approval_effect_hidden');
  return { titleKey: `mcp.approval_do_${found.find((f) => f.title)?.title ?? 'run'}`, effectKeys };
}

/** i18n key for a command-safety level ("HIGH" …); undefined for an unknown one,
 *  and for SAFE: no matched pattern is not a reason to reassure anyone. */
export function riskLevelKey(level: string | undefined): string | undefined {
  return level && /^(CRITICAL|HIGH|MEDIUM|LOW)$/.test(level) ? `mcp.approval_risk_${level.toLowerCase()}` : undefined;
}
