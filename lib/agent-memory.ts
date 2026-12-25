/**
 * lib/agent-memory.ts — Phase 1 persistent memory for the AI secretary.
 *
 * Gives agents a write/recall capability so the secretary is stateful across
 * runs. Memory notes are plain markdown files with YAML-ish frontmatter, one
 * fact per file, stored on-device under the app-private agents home
 * (authoritative, reliably readable via Expo FileSystem — the same path the
 * agent metadata reader uses) and best-effort mirrored into the Obsidian Vault
 * on /sdcard for human inspection.
 *
 * INVARIANTS (mirror the G1 security model):
 * - Memory is on-device only. A recalled note is injected into the run prompt
 *   via the EFFECTIVE-agent path in agent-manager, so it flows through the same
 *   secret-guard (lib/agent-tool-router.resolveAgentRoute scans agent.prompt)
 *   BEFORE any cloud route is chosen. A secret in memory forces local, exactly
 *   like a secret in the task text.
 * - Writes are crash-safe (set -e + heredoc marker + verified file size) and
 *   idempotent (the note id is a stable hash of agentId+type+text, so the same
 *   fact re-written lands on the same file instead of duplicating).
 *
 * Pure helpers (markdown build/parse, id, recall scoring, recall context,
 * digest) are deliberately IO-free so they are unit-testable offline.
 */
import * as FileSystem from 'expo-file-system/legacy';
import { getHomePath } from '@/lib/home-path';
import { tokenizeForMatch, tokenizeWithCounts } from '@/lib/agent-text-match';

export type MemoryNoteType = 'fact' | 'preference' | 'result';

/**
 * User-scope ("global") memory namespace. Notes stored under this pseudo-agent
 * id are recalled by EVERY agent, alongside that agent's own notes.
 *
 * Why a reserved agentId rather than a new field or a new directory tree: the
 * on-disk layout, the write command, the frontmatter parser, the id hashing and
 * the Obsidian mirror all key off agentId already, so reusing it makes global
 * notes work end-to-end with no format change and no migration — an existing
 * install simply has an empty _global/ dir. The leading underscore keeps it
 * outside the `agent-<random>` id space createAgent generates, so it can never
 * collide with a real agent, while still satisfying SAFE_ID_RE.
 */
export const GLOBAL_MEMORY_SCOPE = '_global';

/** True when a note belongs to the user-scope namespace rather than one agent. */
export function isGlobalMemoryScope(agentId: string): boolean {
  return agentId === GLOBAL_MEMORY_SCOPE;
}

/**
 * Namespace of the notes older builds saved from earlier chats. No new
 * notes are created here; stored notes stay readable, editable and
 * deletable in the Memory pane. Deliberately SEPARATE from `_global`, which is
 * fanned out to every registered agent's recall context: a `_companion` note
 * is read ONLY by the AI Pane's shared Local chat (hooks/use-ai-pane-dispatch.ts).
 */
export const COMPANION_MEMORY_SCOPE = '_companion';

/** True when a note belongs to the saved-chat-notes namespace. */
export function isCompanionMemoryScope(agentId: string): boolean {
  return agentId === COMPANION_MEMORY_SCOPE;
}

export interface MemoryNote {
  id: string;
  agentId: string;
  type: MemoryNoteType;
  /** ISO-8601 creation timestamp. */
  created: string;
  tags: string[];
  text: string;
}

/** Obsidian Vault folder for agent memory (mirrors the draft-action layout). */
export const VAULT_MEMORY_DIR = '90_Agent_Memory';
/** Default Obsidian Vault root used when OBSIDIAN_VAULT_PATH is unset (matches agent-executor). */
const DEFAULT_VAULT_PATH = '/sdcard/Documents/ObsidianVault';

const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
/** Keep recall cheap and the prompt small: a few short notes, not the whole log. */
export const DEFAULT_RECALL_LIMIT = 5;
const MAX_NOTE_CHARS = 1200;
const MAX_RECALL_NOTE_CHARS = 400;

function agentMemoryDir(agentId: string): string {
  return `${getHomePath()}/.shelly/agents/memory/${agentId}`;
}

function toFileUri(path: string): string {
  return path.startsWith('file://') ? path : `file://${path}`;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Stable, collision-resistant-enough short hash (djb2 → base36). No crypto dep. */
function shortHash(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

// NUL field delimiter, byte-identical to lib/memory/ranking.ts's deriveKey()
// (see memoryNoteId's doc comment below for why). Written as the \u0000
// escape, never as a literal embedded byte — an earlier version of this
// file had the raw byte typed directly into the template literal, which
// made `git diff`/ripgrep treat the whole file as binary and silently skip
// it on any text-based search (caught 2026-08-25 during a design review
// that grepped the repo and got zero hits from this file).
const ID_FIELD_SEP = '\u0000';

/**
 * Deterministic note id from agentId+type+text. Idempotent: re-remembering the
 * same fact overwrites the same file rather than piling up duplicates.
 *
 * The hash input joins fields with a NUL byte, not a space — DO NOT "clean
 * this up" to a space or any printable separator. NUL can't appear in
 * agentId/type/text, so it keeps the field boundaries injective (no
 * "ab"+"c" vs "a"+"bc" collision the way a space could). lib/memory/
 * ranking.ts's deriveKey() is intentionally byte-identical to this function
 * (same NUL delimiter, same djb2 shortHash) specifically so a MEMORY-001
 * migration's key reproduces the SAME id as this one — see
 * __tests__/memory/query-ranking.test.ts's "byte-identity with G2
 * memoryNoteId" test, which pins this exact parity and will fail loudly if
 * either side's separator ever drifts from the other.
 */
export function memoryNoteId(agentId: string, type: MemoryNoteType, text: string): string {
  return `${type}-${shortHash(`${agentId}${ID_FIELD_SEP}${type}${ID_FIELD_SEP}${text.trim()}`)}`;
}

/**
 * Build a memory note from raw inputs. Trims/bounds the text and normalizes tags
 * so the on-disk note is predictable. `created` defaults to now (override in tests).
 */
export function makeMemoryNote(params: {
  agentId: string;
  type: MemoryNoteType;
  text: string;
  tags?: string[];
  created?: string;
}): MemoryNote {
  const text = params.text.trim().slice(0, MAX_NOTE_CHARS);
  return {
    id: memoryNoteId(params.agentId, params.type, text),
    agentId: params.agentId,
    type: params.type,
    created: safeFrontmatterValue(params.created) ?? new Date().toISOString(),
    tags: normalizeTags(params.tags),
    text,
  };
}

/** Frontmatter is line-based — never let a value introduce a newline. */
function safeFrontmatterValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[\r\n]+/g, ' ').trim().slice(0, 40);
  return cleaned || undefined;
}

/** Serialize a note to markdown with a small, parseable frontmatter block. */
export function buildMemoryNoteMarkdown(note: MemoryNote): string {
  const fm = [
    '---',
    `agentId: ${note.agentId}`,
    `type: ${note.type}`,
    `created: ${note.created}`,
    `tags: [${note.tags.join(', ')}]`,
    '---',
    '',
  ].join('\n');
  return `${fm}${note.text}\n`;
}

/** Parse a memory-note markdown string back into a MemoryNote, or null if malformed. */
export function parseMemoryNoteMarkdown(content: string): MemoryNote | null {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return null;
  const [, frontmatter, body] = match;
  const fields: Record<string, string> = {};
  for (const line of frontmatter.split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const agentId = fields.agentId;
  const type = fields.type as MemoryNoteType;
  if (!agentId || !SAFE_ID_RE.test(agentId)) return null;
  if (type !== 'fact' && type !== 'preference' && type !== 'result') return null;
  const tags = (fields.tags ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const text = body.trim();
  if (!text) return null;
  return {
    id: memoryNoteId(agentId, type, text),
    agentId,
    type,
    created: fields.created || new Date(0).toISOString(),
    tags: normalizeTags(tags),
    text,
  };
}

/**
 * Crash-safe shell command that writes a memory note to the authoritative
 * app-private dir and best-effort mirrors it into the Obsidian Vault. Uses the
 * same defensive pattern as deleteAgent: `set -e`, heredoc with a unique marker
 * (no injection / no premature EOF), and a post-write `[ -s ]` assert so a
 * silent failure surfaces loudly instead of pretending success.
 */
export function buildMemoryWriteCommand(note: MemoryNote): string {
  if (!SAFE_ID_RE.test(note.agentId)) {
    throw new Error(`refusing memory write for unsafe agentId: ${note.agentId}`);
  }
  if (!SAFE_ID_RE.test(note.id)) {
    throw new Error(`refusing memory write for unsafe note id: ${note.id}`);
  }
  const dir = agentMemoryDir(note.agentId);
  const file = `${dir}/${note.id}.md`;
  const marker = `SHELLY_MEMORY_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const markdown = buildMemoryNoteMarkdown(note);
  return [
    `set -e`,
    `mkdir -p ${shellQuote(dir)}`,
    `cat > ${shellQuote(file)} <<'${marker}'`,
    markdown.replace(/\n$/, ''),
    marker,
    // Fail loud if the write did not land (the "rm -f exits 0 silently" lesson).
    `[ -s ${shellQuote(file)} ] || { echo "memory write failed: ${note.id}" >&2; exit 1; }`,
    // Best-effort Obsidian mirror — never fails the write if the Vault is absent.
    `__vault="\${OBSIDIAN_VAULT_PATH:-${DEFAULT_VAULT_PATH}}"`,
    `if [ -d "$__vault" ]; then`,
    `  mkdir -p "$__vault/${VAULT_MEMORY_DIR}/${note.agentId}" 2>/dev/null || true`,
    `  cp ${shellQuote(file)} "$__vault/${VAULT_MEMORY_DIR}/${note.agentId}/${note.id}.md" 2>/dev/null || true`,
    `fi`,
  ].join('\n');
}

/**
 * Persist a memory note. Throws if the verified write fails (caller decides
 * whether to surface or swallow). On-device only — no network.
 */
export async function writeMemoryNote(
  runCommand: (cmd: string) => Promise<string>,
  note: MemoryNote
): Promise<void> {
  await runCommand(buildMemoryWriteCommand(note));
}

/** Read all memory notes for an agent (newest first). Reads via Expo FileSystem. */
export async function readMemoryNotes(agentId: string): Promise<MemoryNote[]> {
  if (!SAFE_ID_RE.test(agentId)) return [];
  try {
    const dirUri = toFileUri(agentMemoryDir(agentId));
    const info = await FileSystem.getInfoAsync(dirUri);
    if (!info.exists || !info.isDirectory) return [];
    const names = await FileSystem.readDirectoryAsync(dirUri);
    const notes: MemoryNote[] = [];
    for (const name of names.filter((n) => n.endsWith('.md'))) {
      try {
        const content = await FileSystem.readAsStringAsync(`${dirUri}/${name}`);
        const note = parseMemoryNoteMarkdown(content);
        if (note) notes.push(note);
      } catch {
        // Skip malformed or concurrently-written notes.
      }
    }
    return notes.sort((a, b) => b.created.localeCompare(a.created));
  } catch {
    return [];
  }
}

/** Count an agent's memory notes (cheap path for the sidebar badge). */
export async function countMemoryNotes(agentId: string): Promise<number> {
  return (await readMemoryNotes(agentId)).length;
}

/**
 * Delete one G2 note file (Memory Workbench delete/edit support). Idempotent —
 * a missing file is a successful no-op. Returns false only when the filesystem
 * actively failed, i.e. the on-disk note may still exist and would resurrect
 * through the per-session MEMORY-001 mirror-import. An unsafe agentId/noteId
 * can never name an on-disk note (buildMemoryWriteCommand refuses them at
 * write time), so there is nothing to delete and no path is ever built from
 * unvalidated input. Never throws.
 */
export async function deleteMemoryNoteFile(agentId: string, noteId: string): Promise<boolean> {
  if (!SAFE_ID_RE.test(agentId) || !SAFE_ID_RE.test(noteId)) return true;
  try {
    const fileUri = `${toFileUri(agentMemoryDir(agentId))}/${noteId}.md`;
    await FileSystem.deleteAsync(fileUri, { idempotent: true });
    return true;
  } catch {
    return false;
  }
}

/** Read the user-scope notes every agent recalls. */
export async function readGlobalMemoryNotes(): Promise<MemoryNote[]> {
  return readMemoryNotes(GLOBAL_MEMORY_SCOPE);
}

/** Read the notes saved from earlier chats — only the shared Local chat reads these. */
export async function readCompanionMemoryNotes(): Promise<MemoryNote[]> {
  return readMemoryNotes(COMPANION_MEMORY_SCOPE);
}

/** Build a user-scope note. Same normalization as makeMemoryNote. */
export function makeGlobalMemoryNote(params: {
  type: MemoryNoteType;
  text: string;
  tags?: string[];
  created?: string;
}): MemoryNote {
  return makeMemoryNote({ ...params, agentId: GLOBAL_MEMORY_SCOPE });
}

// Shared with skill matching: Latin word tokens + CJK character bigrams, so
// Japanese tasks (no word spaces) score real overlap instead of zero.
const tokenize = tokenizeForMatch;

// Okapi BM25 tuning constants (textbook defaults — k1 in the usual 1.2-2.0
// range, b=0.75 is the standard length-normalization weight). Not exposed as
// settings: these are corpus-shape constants, not a user preference, and
// tuning them per-install would make recall quality nondeterministic across
// devices for no real benefit at this corpus size (a handful to a few dozen
// short notes per agent, not a real-world search corpus).
const BM25_K1 = 1.5;
const BM25_B = 0.75;
/** A tag match is a stronger, more deliberate relevance signal than incidental
 *  body-text overlap — the note (or its author) explicitly labeled it. Scaled
 *  to sit comfortably above a typical single-term BM25 contribution so tags
 *  keep outweighing body overlap the same way the old "+2 per tag" scoring
 *  did, without hardcoding an exact ratio to BM25's now-variable per-term
 *  score. */
const TAG_MATCH_WEIGHT = 3;
/** Recency multiplier half-life. Deliberately gentle (90 days, not 7 or 30):
 *  a saved preference or fact should still surface months later if it's the
 *  best match, not get crushed toward zero just for being old — see the
 *  multiplier's floor below. */
const RECENCY_HALF_LIFE_DAYS = 90;
const MS_PER_DAY = 86_400_000;

/**
 * Rank memory notes for a task. Offline, on-device Okapi BM25 over each
 * note's text (tags scored as an additional explicit-relevance bonus, not
 * folded into the BM25 term set) plus a gentle recency multiplier — full
 * external-embedding semantic retrieval is parked, see DEFERRED.md's Stage 2.
 *
 * Replaces the original Phase 1 scoring (flat "+2 per matching tag, +1 per
 * matching body token", ties broken by recency) with real term weighting: a
 * token that appears in most of the agent's notes (e.g. "エージェント",
 * "毎週" for a scheduling-heavy agent) now contributes almost nothing to the
 * score, the way it should, instead of counting the same as a rare, genuinely
 * distinguishing term. BM25 needs the reference corpus (this agent's OTHER
 * notes) to compute that weighting, which is exactly the `notes` array
 * already passed in — no new IO, no new caller-visible shape.
 *
 * A note's AGE never hard-excludes it and never dominates a real relevance
 * match — the recency multiplier only ever narrows the score into (0.5, 1],
 * so an old note that's still the best match always outranks a new note
 * that's a worse match. When every note scores 0 relevance (no term overlap
 * at all, or an empty/unusable task text), the multiplier can't do anything
 * either — 0 * anything is still 0 — so those notes tie on score and the sort
 * falls back to `index`, i.e. whichever order the CALLER listed them in.
 * Exactly the original function's behavior (which had the same index
 * tiebreak on a tag/keyword-overlap tie), and exactly why every real caller
 * passes notes in readMemoryNotes's own newest-first order rather than an
 * arbitrary one — this function does not independently re-sort by recency,
 * it relies on that input order for the zero-relevance case.
 */
export function recallMemoryNotes(
  notes: MemoryNote[],
  taskText: string,
  limit = DEFAULT_RECALL_LIMIT,
  now: number = Date.now()
): MemoryNote[] {
  if (notes.length === 0 || limit <= 0) return [];
  const taskTokens = tokenize(taskText);

  const docs = notes.map((note) => {
    const termCounts = tokenizeWithCounts(note.text);
    let length = 0;
    for (const count of termCounts.values()) length += count;
    return { note, termCounts, length };
  });
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;

  // Document frequency, computed ONLY over the query's own tokens (the sole
  // inputs BM25's IDF term ever consults) — no need to tally every distinct
  // token across every note.
  const docFreq = new Map<string, number>();
  for (const token of taskTokens) {
    let count = 0;
    for (const d of docs) if (d.termCounts.has(token)) count++;
    docFreq.set(token, count);
  }
  const idf = (token: string): number => {
    const n = docFreq.get(token) ?? 0;
    // Robertson-Spärck Jones IDF with a +1 floor: a term present in every
    // note still contributes a small positive weight instead of going
    // negative (the classic unfloored BM25 IDF can, for a term in > half the
    // corpus — routine here with only a handful of notes).
    return Math.log((docs.length - n + 0.5) / (n + 0.5) + 1);
  };

  const scored = docs.map(({ note, termCounts, length }, index) => {
    let bm25 = 0;
    for (const token of taskTokens) {
      const tf = termCounts.get(token) ?? 0;
      if (tf === 0) continue;
      const numerator = tf * (BM25_K1 + 1);
      const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * (length / avgLength));
      bm25 += idf(token) * (numerator / denominator);
    }
    let tagBonus = 0;
    for (const tag of note.tags) if (taskTokens.has(tag)) tagBonus += TAG_MATCH_WEIGHT;

    const parsedCreated = Date.parse(note.created || '');
    const ageDays = Number.isFinite(parsedCreated) ? Math.max(0, (now - parsedCreated) / MS_PER_DAY) : 0;
    const recency = 0.5 + 0.5 * Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);

    return { note, score: (bm25 + tagBonus) * recency, index };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // notes arrive newest-first, so the smaller index is the more recent note.
    return a.index - b.index;
  });
  return scored.slice(0, limit).map((s) => s.note);
}

function recallLine(note: MemoryNote): string {
  const text = note.text.replace(/\s+/g, ' ').slice(0, MAX_RECALL_NOTE_CHARS);
  return `- [${note.type}] ${text}`;
}

/**
 * Build the recall block prepended to a run prompt. Returns '' when there is
 * nothing to recall so the prompt is unchanged for memory-less agents.
 *
 * Global (user-scope) notes are split into their own section rather than mixed
 * into the list: it tells the model which facts are about THIS job and which
 * are standing user preferences, and — deliberately — it leaves the per-line
 * `- [type] text` format byte-identical, which the MEMORY-001 parity checks in
 * lib/memory/wiring.ts depend on.
 */
export function buildRecallContext(notes: MemoryNote[]): string {
  const own = notes.filter((n) => !isGlobalMemoryScope(n.agentId));
  const global = notes.filter((n) => isGlobalMemoryScope(n.agentId));
  if (own.length === 0 && global.length === 0) return '';
  const blocks: string[] = [];
  if (own.length > 0) {
    blocks.push(
      [
        '# Remembered context (on-device memory)',
        'These facts were saved from earlier runs or by the user. Use them if relevant.',
        ...own.map(recallLine),
      ].join('\n')
    );
  }
  if (global.length > 0) {
    blocks.push(buildGlobalRecallContext(global));
  }
  return blocks.join('\n\n');
}

/**
 * The user-scope section on its own. Exported so a caller that produced the
 * agent-scoped block by another route (e.g. the MEMORY-001 engine, which has no
 * concept of `_global` yet) can still append shared context.
 */
export function buildGlobalRecallContext(notes: MemoryNote[]): string {
  const global = notes.filter((n) => isGlobalMemoryScope(n.agentId));
  if (global.length === 0) return '';
  return [
    '# Shared context (applies to every agent)',
    'Standing user preferences and facts. Use them if relevant.',
    ...global.map(recallLine),
  ].join('\n');
}

/**
 * The saved-chat-notes section — injected ONLY into the shared Local chat's
 * system prompt (see hooks/use-ai-pane-dispatch.ts's call site), never into a
 * registered agent's run prompt. Its own block because its notes were written
 * automatically, unlike the human-confirmed `_global` ones.
 */
export function buildCompanionRecallContext(notes: MemoryNote[]): string {
  const companion = notes.filter((n) => isCompanionMemoryScope(n.agentId));
  if (companion.length === 0) return '';
  return [
    '# Notes from earlier conversations',
    'Use a note only when it is relevant to the question.',
    ...companion.map(recallLine),
  ].join('\n');
}

/** Condense a run result into a one-line memory digest (bounded). */
export function extractRunDigest(resultText: string): string {
  return resultText
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);
}
