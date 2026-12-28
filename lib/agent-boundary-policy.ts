/**
 * lib/agent-boundary-policy.ts — the core of Spec A's policy-first gate.
 *
 * Classifies a PROPOSED command (the one codex surfaces at an approval prompt)
 * into a gate decision: allow / deny / gray. The autonomous loop drives
 * interactive codex with `--ask-for-approval`; this classifier auto-answers the
 * existing PTY-approval bridge (allow→`y`, deny→`n`+audit, gray→human), so "no
 * per-step human approval" holds while hard-denies and boundary crossings are
 * still enforced. See specs/2026-06-17-autonomous-mode-A-policy-gate.md §5/§6.
 *
 * Why command-string classification (not a syscall sandbox): on Android codex's
 * native --sandbox does not work (HomeInitializer.kt:1030-1035), so `codex exec`
 * runs danger-full-access with zero gating. The enforceable surface is the
 * command codex shows at each approval prompt — visible, classifiable here.
 *
 * Path extraction starts lexically, then the Node gate resolves the workspace
 * root and each candidate through realpath. Missing leaf paths are resolved via
 * their nearest existing ancestor so commands that create a new file still gate
 * without throwing. Non-Node callers retain the lexical check.
 */
import { checkCommandSafety, DangerLevel } from '@/lib/command-safety';

export type AutonomyLevel = 'L1' | 'L2' | 'L3';
export type GateDecision = 'allow' | 'deny' | 'gray';

export type BoundarySignal =
  | 'destructive'        // command-safety CRITICAL/HIGH
  | 'leaves-root'        // a referenced path escapes the workspace root
  | 'network-send'       // outbound network (curl/wget/nc/ssh/scp …)
  | 'opaque-script-exec' // interpreter invocation (python/node/ruby/…) whose
                          // script contents aren't inspected — may perform
                          // undetectable network I/O (DEFERRED bug #155a)
  | 'indirect-exec'      // command substitution ($(...)/`...`), eval, xargs
                          // with an argument, or `env` invoking a command —
                          // the actual executed command isn't the literal
                          // string we classified, so we can't reason about it
                          // (Fable5 review 2026-08-25, DEFERRED.md 2026-08-10 A-1..A-5 note)
  | 'secret-read'        // reads a protected secret path (auth.json, keystore)
                          // or the phone clipboard (`shelly device clipboard get`)
  | 'policy-write'       // writes the policy file / autonomy config (hard-deny)
  | 'write-or-exec';     // mutating/executing op (vs a pure read) — heuristic

export interface GateVerdict {
  decision: GateDecision;
  /** ordered signals that drove the decision (for the audit log) */
  signals: BoundarySignal[];
  /** human-readable reason, surfaced in Scouter/approval UI and the audit log */
  reason: string;
  /** command-safety level, when relevant */
  dangerLevel?: DangerLevel;
}

export interface GateContext {
  /** canonical workspace root resolved at session start */
  workspaceRoot: string;
  level: AutonomyLevel;
  /** protected secret paths an agent-emitted read must not touch (boundary) */
  secretPaths?: string[];
  /** the policy/autonomy config path the agent must never write (hard-deny) */
  policyPath?: string;
  /** POLICY-001: SHELLY_AGENT_POLICY=1 — use the wide agents-dir hard-deny. */
  strictPolicyPaths?: boolean;
}

/**
 * `shelly device` bridge files (DeviceApi.kt): writing a request by hand,
 * reading a result (it can hold clipboard text) or loading the client asset
 * from an interpreter all bypass the `clipboard get` command check below.
 * Also checked unconditionally on the dequoted command (see
 * DEVICE_BRIDGE_FILE_RE) because bare relative names carry no `/`.
 */
const DEVICE_BRIDGE_SECRET_PATHS = ['.shelly-device-req-', '.shelly-device-result-', '.shelly-device.js'];
const DEFAULT_SECRET_PATHS = ['.codex/auth.json', '.shelly/agents/.env', ...DEVICE_BRIDGE_SECRET_PATHS];

/** Lexically normalise a path: collapse `.`/`..`, dedupe slashes. NOT symlink-resolved. */
export function normalizePath(p: string): string {
  const isAbs = p.startsWith('/');
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
    } else out.push(seg);
  }
  return (isAbs ? '/' : '') + out.join('/');
}

interface NodeFsLike {
  realpathSync(path: string): string;
}

function nodeFs(): NodeFsLike | null {
  if (typeof process === 'undefined' || !process.versions?.node) return null;
  try {
    // This module is also imported by the React Native app. Keep the Node-only
    // dependency out of Metro's static module graph; the production gate is an
    // esbuild-generated Node bundle and supplies `require` at runtime.
    const runtimeModule = typeof module === 'undefined' ? null : module;
    if (!runtimeModule || typeof runtimeModule.require !== 'function') return null;
    return runtimeModule.require('fs') as NodeFsLike;
  } catch {
    return null;
  }
}

function realpathAllowMissing(path: string, fs: NodeFsLike): string | null {
  const missing: string[] = [];
  let candidate = path;
  while (true) {
    try {
      const resolved = normalizePath(fs.realpathSync(candidate).replace(/\\/g, '/'));
      return normalizePath(`${resolved}/${missing.reverse().join('/')}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      const slash = candidate.lastIndexOf('/');
      if (slash < 0) return null;
      missing.push(candidate.slice(slash + 1));
      const parent = candidate.slice(0, slash) || '/';
      if (parent === candidate) return null;
      candidate = parent;
    }
  }
}

/** True if `target` is inside (or equal to) `root`, including symlink resolution in Node. */
export function isWithinRoot(root: string, target: string): boolean {
  if (target.startsWith('~')) return false; // home-relative = outside the project workspace
  // Fable5 review 2026-08-25: `$HOME/.ssh/id_rsa` isn't recognized as
  // absolute below (it doesn't start with `/` or a drive letter), so it fell
  // through to being joined onto `root` and declared in-root — a one-token
  // bypass of the exact same shape the `~` guard above exists to close. We
  // can't resolve the variable's value statically, so treat any `$`-led
  // token the same way: outside the workspace, fail-closed.
  if (target.startsWith('$')) return false;
  const r = normalizePath(root).replace(/\/$/, '');
  const targetIsAbsolute = target.startsWith('/') || /^[A-Za-z]:\//.test(target);
  const t = normalizePath(targetIsAbsolute ? target : `${r}/${target}`);
  if (t !== r && !t.startsWith(`${r}/`)) return false;

  const fs = nodeFs();
  if (!fs) return true;
  // The production gate receives an existing canonical workspace root. Some
  // callers (including policy validation/tests) use a prospective or synthetic
  // root, however. Do not walk above that boundary: on Linux an inaccessible
  // ancestor (for example `/root`) makes realpathSync report EACCES, while the
  // equivalent missing path on Windows can be reconstructed from the drive
  // root. With no resolvable workspace there cannot be an inspectable symlink
  // below it, so retain the already-completed lexical containment result.
  let realRoot: string;
  try {
    realRoot = normalizePath(fs.realpathSync(r).replace(/\\/g, '/'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES') return true;
    return false;
  }
  const realTarget = realpathAllowMissing(t, fs);
  if (!realTarget) return false;
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}/`);
}

/**
 * Adversarial review 2026-08-25 (second pass): the new bare-`$`-token guard
 * below flagged shell SPECIAL parameters too — `$$` (own PID), `$?` (last
 * exit code), `$#` (arg count), `$@`/`$*` (all args), `$0`-`$9` (positional/
 * script name) — as if they were unresolvable path variables. `echo $?` has
 * no path semantics at all; treating it as "leaves root" is a pure
 * false-positive that would gray/deny routine commands for no security
 * benefit. Excluded from the path-candidate filter, NOT from isWithinRoot's
 * general `$`-guard (a real named variable like `$HOME` or `$PROJECT_DIR`
 * must still be treated as unresolvable).
 */
const SHELL_SPECIAL_PARAM_RE = /^\$(?:\$|\?|#|@|\*|[0-9])$/;

/**
 * Longest run of leading flag letters after which an attached absolute /
 * home / variable / parent value is still taken to be an option VALUE
 * (`-o/x`, `-st/x`, `-xzf/x`, `-cvzf/x`). A longer letter run before the
 * first non-letter is far more likely one option followed by a relative
 * word (`-Iinclude/foo` = `-I include/foo`), which is checked as such.
 */
const MAX_ATTACHED_FLAG_LETTERS = 4;

function stripQuotes(t: string): string {
  return t.replace(/^['"`]+/, '').replace(/['"`]+$/, '');
}

/**
 * Path candidates hidden inside an option token. Before 2026-11-02 every
 * `-`-led token was discarded, so a path ATTACHED to an option was never
 * boundary-checked: `cp -t/sdcard/Download a`, `sort -o/sdcard/x f`,
 * `cp --target-directory=/sdcard/Download a`, `mv -t~/bin x`,
 * `ln -st/sdcard a`, `grep --file=/secret` were all L2 auto-allow.
 *
 * Tool-agnostic and deliberately conservative (an extra candidate can only
 * make the gate ask more, never less):
 *  - `--opt=VALUE` / `-o=VALUE`: VALUE.
 *  - `-XVALUE` (short options, value attached): the value may start after
 *    any of the leading flag letters, and only the tool knows which. Every
 *    start that could leave the workspace is a candidate: right after the
 *    first letter (`-t~/bin` -> `~/bin`, `-o$HOME/x` -> `$HOME/x`), and
 *    right after the whole letter run when it is short (`-st/sdcard` ->
 *    `/sdcard`, see MAX_ATTACHED_FLAG_LETTERS).
 * Candidates still go through the normal path-shape filter, so harmless
 * options (`-la`, `-n1`, `-rf`, `--oneline`, `--color=auto`) yield nothing.
 * Separate-argument forms (`-t /sdcard`) are already ordinary tokens.
 */
function optionPathCandidates(token: string): string[] {
  if (token === '-' || token === '--') return [];
  const out: string[] = [];
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq > 2) out.push(token.slice(eq + 1));
    return out.map(stripQuotes);
  }
  const rest = token.slice(1);
  const eq = rest.indexOf('=');
  if (eq >= 0) out.push(rest.slice(eq + 1));
  const letters = /^[A-Za-z]*/.exec(rest)![0].length;
  if (letters === 0) {
    out.push(rest); // `-/x`, `-~/x`, `-..`: take it all
  } else {
    out.push(rest.slice(1));
    if (letters > 1 && letters <= MAX_ATTACHED_FLAG_LETTERS) out.push(rest.slice(letters));
  }
  return out.map(stripQuotes);
}

/**
 * A redirect written without spaces stays inside one whitespace token:
 * `echo hi>/sdcard/x`, `cat a>>~/.bashrc`. Before 2026-11-02 the whole token
 * (`hi>/sdcard/x`) did not start with `/` or `~`, so it was judged a
 * workspace-relative path and the write was L2 auto-allow. Split such a
 * token at its redirection operators and check each target. `/dev/null` as
 * an ATTACHED target (`2>/dev/null`) is skipped so this does not newly gate
 * that idiom; the spaced form `2> /dev/null` is unchanged (still a path).
 */
function splitAttachedRedirects(token: string): string[] {
  if (!/[<>]/.test(token)) return [token];
  const [head, ...targets] = token.split(/\d*[<>]+[&|]?/);
  return [head, ...targets.map(stripQuotes).filter((t) => t !== '/dev/null')];
}

/** Best-effort extraction of path-like argument tokens from a shell command. */
export function extractPaths(command: string): string[] {
  return command
    .split(/\s+/)
    .map((t) =>
      t
        .replace(/^[<>|&]+/, '')
        .replace(/[;,]+$/, '') // strip redirection ops / trailing punct
        // Adversarial review 2026-07-28: a QUOTED argument kept its quotes, so
        // `cp src/a.ts "/sdcard/Download/a.ts"` produced the token
        // `"/sdcard/Download/a.ts"` — which does not start with `/`, so
        // isWithinRoot() treated it as workspace-relative, joined it to the
        // root and declared it in-root. Quoting was therefore a
        // one-character bypass of BOTH `leaves-root` and the `~` guard
        // (`"~/x"` likewise). Strip surrounding quotes lexically.
        .replace(/^['"`]+/, '')
        .replace(/['"`]+$/, ''),
    )
    .flatMap(splitAttachedRedirects)
    .flatMap((t) => (t.startsWith('-') ? optionPathCandidates(t) : [t]))
    .filter(
      (t) =>
        t.length > 0 &&
        !t.startsWith('-') &&
        (t.includes('/') ||
          t.startsWith('~') ||
          t === '.' ||
          t === '..' || // Fable5 review 2026-08-25: a bare `..` (no `/`) matched
                        // none of the conditions below, so `cd ..` was invisible
                        // to isWithinRoot entirely — see hasUnsafeCd() for the
                        // companion fix (a `cd` outside root taints every
                        // relative path after it, which this filter alone can't).
          (t.startsWith('$') && !SHELL_SPECIAL_PARAM_RE.test(t)) || // bare `$HOME` (no `/`) — see isWithinRoot's `$` guard
          t.startsWith('./') ||
          t.startsWith('../')),
    );
}

/**
 * A `cd` to somewhere we can't prove is in-root taints every *relative* path
 * token later in the command: `cd ..; cat other/.env` — `other/.env` alone
 * looks in-root when checked against `workspaceRoot`, but the shell actually
 * resolves it against the post-`cd` cwd (the workspace's PARENT), so it reads
 * a real path this classifier has no way to reconstruct. We don't track cwd
 * across `;`/`&&`/`||`/`|`/`&` (that needs a real shell parser), so this is a
 * deliberately conservative rule: any `cd` argument that isn't itself
 * provably within `root` marks the WHOLE command `leaves-root`, even though
 * only the *subsequent* segments are actually affected. Accepted
 * false-positive — same tradeoff this file already makes for
 * OPAQUE_SCRIPT_RE. Fable5 review 2026-08-25.
 *
 * Finds `cd` at the start of a shell statement WHEREVER one begins in the
 * string — not only at the very start of `command` itself. The file header's
 * own SHELL_SCRIPT_FILE_RE comment explains why that distinction matters:
 * the driver flattens codex's argv (`["bash","-lc","<script>"]`) into the
 * string this function receives, so "essentially EVERY proposed command
 * starts with `bash -lc …`" — meaning a real `cd` is always buried inside
 * that quoted payload, e.g. `bash -lc 'cd ..; cat other/.env'`, never at
 * true string-index 0. A naive top-level split (this function's first
 * version) only ever found `cd` as segment zero and missed every realistic
 * wrapped case. This scans for `cd` immediately after a statement-start
 * character INCLUDING an opening quote (`'`/`"`/backtick), so the `-lc`
 * payload's own first statement is reachable too.
 *
 * Adversarial review 2026-08-25 (second pass, same day): the first version's
 * boundary set (`;&|(\n` + quotes) missed `{ cd; cat .env; }`,
 * `if true; then cd; cat .env; fi`, and `for i in 1; do cd; cat .env; done`
 * — none of `{`/`then`/`do`/`else`/`elif`/`until` were in the set, so a BARE
 * `cd` (the exact "no argument → $HOME" case this function's own top
 * comment calls out as the primary motivating case) sailed through
 * undetected in all three, because a bare `cd` produces no token
 * `extractPaths()` independently catches either. Rather than enumerate every
 * shell keyword (an open-ended list), any whitespace-preceded `cd` is now
 * also a candidate — broader than a real shell parser would allow (e.g.
 * `mkdir cd` false-positives), but that's the same accepted tradeoff this
 * file already makes elsewhere (OPAQUE_SCRIPT_RE, `$`-prefix guard).
 */
const CD_START_RE = /(?:^|[;&|(\n'"`\s])\s*cd(?=[\s;&|)'"`]|$)/g;

export function hasUnsafeCd(command: string, root: string): boolean {
  CD_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CD_START_RE.exec(command))) {
    const afterCd = command.slice(match.index + match[0].length);
    // The rest of THIS statement: up to the next unescaped statement/quote
    // boundary. Best-effort, same lexical (not real shell-parse) limitation
    // as the rest of this file.
    const restMatch = afterCd.match(/^[^;&|)'"`\n]*/);
    const rest = (restMatch ? restMatch[0] : '').trim();
    if (!rest) return true; // bare `cd` → $HOME, always outside the workspace root
    const tokens = rest.split(/\s+/);
    // `cd -L /foo` / `cd -P /foo`: skip leading option flags to find the target.
    const argToken = tokens.find((t) => !t.startsWith('-'));
    if (!argToken || argToken === '-') return true; // `cd -` → $OLDPWD, unprovable
    const arg = argToken.replace(/^['"`]+/, '').replace(/['"`]+$/, '');
    if (!isWithinRoot(root, arg)) return true;
  }
  return false;
}

/**
 * `shelly device clipboard get` (DeviceApi.kt) hands the phone clipboard —
 * often a password or one-time code the user just copied — to the caller.
 * It is a read of data outside the workspace that may be a secret, so it is
 * classified like reading a protected secret path (`secret-read`: human
 * approval at L1/L2, denied at L3), i.e. at least as strictly as reading a
 * file outside the root.
 *
 * Matched on the command after shell dequoting (dequoteShellWords), so
 * `clip\board`, `"clip"board`, `g''et`, `$'get'` and `bash -lc '…'` payloads
 * are all seen as the plain words. The `shelly` word itself is not required
 * (`$S device clipboard get`, `bash ~/.shelly/shelly-helper.sh device …`).
 * A `device` subcommand word (or the word after `clipboard`) that is an
 * unresolved expansion (`$c`, `${x}`, globs, backticks) cannot be proven not
 * to be `clipboard get`, so it is treated the same (fail-closed); expansions
 * in the TEXT arguments (`notify "$msg"`) are not. Running it
 * through a script / `eval` / substitution is additionally gated by
 * opaque-script-exec / indirect-exec.
 */
const CLIPBOARD_READ_RE = /(?:^|[\s;&|(])clipboard\s+(?:-\S*\s+)*get(?=$|[\s;&|)<>])/;
/**
 * logcat: a worker runs as the app's uid, so it reads the app's whole log, which
 * holds whatever the app or a library ever printed. As the clipboard, it takes a
 * human.
 *
 * Fail-closed on purpose. Telling a mention from a run needs a shell parser, and
 * two rounds of adversarial review broke every shape of this check by comment,
 * brace, NUL and git flag. So any command that names it counts, unless it is
 * nothing but plain readers with no shell syntax at all. An ANSI-C quote with a
 * numeric escape can spell any name, so it counts too. The cost is a question,
 * or a refusal at L3, when a worker writes the word in a commit message or a
 * heredoc. That is rare, and the worker can reword. A name assembled at run time
 * is not seen, the same limit as every string match here.
 */
const LOGCAT_NAME_RE = /(?:^|[^A-Za-z0-9_]|\s-[A-Za-z]+)logcat(?![A-Za-z0-9_])/;
const NUMERIC_ANSI_QUOTE_RE = /\$'[^']*\\[0-9xuUc]/;
const LOGCAT_PLAIN_READER_RE = /^\s*(?:cat|head|tail|grep|egrep|fgrep|ls|stat|wc|file|diff)\s/;
const LOGCAT_SHELL_SYNTAX_RE = /[\n\r\0#$`\\{}()<>;&'"]/;
function readsLogcat(command: string): boolean {
  const words = dequoteShellWords(command);
  if (NUMERIC_ANSI_QUOTE_RE.test(command) || NUMERIC_ANSI_QUOTE_RE.test(words)) return true;
  const named = [command.replace(/[\0'"\\]/g, ''), words, dequoteShellWords(words)].some((c) => LOGCAT_NAME_RE.test(c));
  if (!named) return false;
  if (LOGCAT_SHELL_SYNTAX_RE.test(command)) return true;
  return !command.split('|').every((segment) => LOGCAT_PLAIN_READER_RE.test(segment));
}
// `device <w1> [<w2>]`: the subcommand words, skipping options.
const DEVICE_SUBCOMMAND_RE = /(?:^|[\s;&|(/])device\s+(?:-\S*\s+)*(\S+)(?:\s+(?:-\S*\s+)*(\S+))?/g;
const UNRESOLVED_WORD_RE = /[$`*?[{]/;

/** `device $c get`, `device clipboard $op`: the subcommand is not knowable. */
function hasUnresolvedDeviceSubcommand(command: string): boolean {
  DEVICE_SUBCOMMAND_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DEVICE_SUBCOMMAND_RE.exec(command))) {
    const [, w1, w2] = m;
    if (UNRESOLVED_WORD_RE.test(w1)) return true;
    if (w1 === 'clipboard' && w2 && UNRESOLVED_WORD_RE.test(w2)) return true;
  }
  return false;
}
const DEVICE_BRIDGE_FILE_RE = /\.shelly-device(?:-req-|-result-|\.js\b)/;

/**
 * Best-effort POSIX shell dequoting for classification only (not a parser):
 * removes '…' / "…" / $'…' / $"…" quoting and backslash escapes so that the
 * WORDS a shell would see are compared, and keeps whitespace and operators
 * as they are. `$'…'` decodes \xHH, \NNN octal and the common letter escapes.
 * Unbalanced quotes run to the end of the string (fail toward "it's a word").
 */
export function dequoteShellWords(command: string): string {
  const s = String(command || '');
  let out = '';
  let i = 0;
  const ansiEscapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      if (s[i + 1] === '\n') {
        i += 2; // line continuation
        continue;
      }
      if (i + 1 < s.length) out += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      out += end < 0 ? s.slice(i + 1) : s.slice(i + 1, end);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (ch === '$' && s[i + 1] === "'") {
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === '\\' && i + 1 < s.length) {
          const n = s[i + 1];
          const hex = n === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2)) : null;
          const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1));
          if (hex) {
            out += String.fromCharCode(parseInt(hex[0], 16));
            i += 2 + hex[0].length;
          } else if (oct) {
            out += String.fromCharCode(parseInt(oct[0], 8));
            i += 1 + oct[0].length;
          } else {
            out += ansiEscapes[n] ?? n;
            i += 2;
          }
          continue;
        }
        out += s[i++];
      }
      i++; // closing quote
      continue;
    }
    if (ch === '"' || (ch === '$' && s[i + 1] === '"')) {
      i += ch === '$' ? 2 : 1;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') out += s[i + 1];
          i += 2;
          continue;
        }
        out += s[i++];
      }
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** `shelly device clipboard get` (any quoting) or the device bridge files. */
export function readsDeviceSecret(command: string): boolean {
  const raw = String(command || '');
  const words = dequoteShellWords(raw);
  // Two passes: one level of nesting (`bash -lc "…'…'…"`) is undone by the
  // second dequote; more levels still hit opaque-script-exec/indirect-exec.
  const twice = dequoteShellWords(words);
  return (
    readsLogcat(raw) ||
    [raw, words, twice].some(
      (c) => CLIPBOARD_READ_RE.test(c) || hasUnresolvedDeviceSubcommand(c) || DEVICE_BRIDGE_FILE_RE.test(c),
    )
  );
}

const NETWORK_RE = /\b(curl|wget|nc|ncat|netcat|scp|sftp|ssh|rsync|telnet)\b/;
/**
 * bash/ksh's BUILT-IN network primitive. `exec 3<>/dev/tcp/host/port` opens a
 * TCP socket with no external tool name anywhere on the command line, so it
 * evaded NETWORK_RE entirely; and because the token does not start with `/`
 * (it starts with the fd number, e.g. `3<>/dev/tcp/...`) it did not trip
 * `leaves-root` either. Adversarial review 2026-07-28.
 */
const SHELL_NET_DEVICE_RE = /\/dev\/(?:tcp|udp)\//;
/**
 * Network use, matched on the raw command AND its dequoted forms (same two
 * passes as readsDeviceSecret): `cu''rl`, `"c"url`, `$'\x63'url`, `\curl` and
 * `bash -lc "w'g'et …"` are the plain tool name to the shell. Security review
 * M2 (2026-11-01): the raw-only match let quote-split tool names through.
 * The loopback exemption is judged on the same form that matched.
 */
export function sendsOverNetwork(command: string): boolean {
  const raw = String(command || '');
  const words = dequoteShellWords(raw);
  const twice = dequoteShellWords(words);
  return [raw, words, twice].some(
    (c) => (NETWORK_RE.test(c) && !isLoopbackOnlyNetworkCommand(c)) || SHELL_NET_DEVICE_RE.test(c),
  );
}
const READ_ONLY_RE = /^\s*(cat|less|more|head|tail|grep|rg|ls|find|stat|file|wc|diff|git\s+(status|log|diff|show))\b/;
const LOOPBACK_HOST_RE = /^(127(?:\.\d{1,3}){3}|localhost|\[?::1\]?)$/i;

/**
 * Interpreter invocations (with an argument — a script file, `-c`/`-e` inline
 * code, etc.) whose contents we do NOT inspect at gate-decision time. codex
 * can trivially route around NETWORK_RE by writing `script.py` with an
 * embedded `requests.get(...)` / `fetch(...)` call and proposing
 * `python3 script.py` — no network-tool name ever appears in the top-level
 * command line. We can't read the referenced file here (out of MVP scope —
 * see the file-level "Scope note" above), so this is a conservative SHAPE
 * heuristic, not detected network activity: flag it and let the boundary
 * gate treat it with the same caution as network-send. This intentionally
 * also flags non-networking scripts (a formatter, a build step) — accepted
 * false-positive / UX tradeoff, see docs/superpowers/DEFERRED.md bug #155(a).
 * `python3?` tolerates a `\d+(?:\.\d+)*` version suffix (`python3.11`,
 * `python3.9`) — a real, common invocation shape on Debian-derived bundles
 * like this project's, not just the bare `python3` this list started with.
 */
const OPAQUE_SCRIPT_RE =
  /\b(?:python\d?(?:\.\d+)*|pypy\d*|node(?:js)?|ruby|perl|php|deno|bun|lua(?:jit)?|Rscript|julia|tclsh)\b\s+\S/;

/**
 * Adversarial review 2026-07-28 — gap 1 of 2 that OPAQUE_SCRIPT_RE alone left.
 *
 * A shell script file is exactly as opaque as a `.py`, and `bash` additionally
 * has a *built-in* network primitive (`exec 3<>/dev/tcp/host/port`) that needs
 * no external tool name at all, so `bash exfil.sh` was previously an
 * unsignalled in-root `write-or-exec` (auto-allow at L2, including unattended
 * scheduled runs).
 *
 * We can NOT simply add `sh|bash` to OPAQUE_SCRIPT_RE: the codex driver
 * flattens codex's argv array (`["bash","-lc","<script>"]`, see
 * scripts/shelly-agent-driver.js) into the classified string, so essentially
 * EVERY proposed command starts with `bash -lc …`. Flagging that shape would
 * gray every single command and, under `unattended` (fail-closed), deny the
 * whole autonomous surface.
 *
 * So this matches only a shell followed by a script FILE argument — flags may
 * precede it, but the first non-flag token must itself be the `.sh`/`.bash`
 * file. `bash -lc '…'` and `bash -lc 'cat run.sh'` do not match; `bash x.sh`,
 * `sh -e ./deploy.sh` and `bash -lc './run.sh'` do.
 */
const SHELL_SCRIPT_FILE_RE =
  /(?:^|[\s;&|(])(?:ba|z|k|da)?sh\s+(?:-[A-Za-z]+\s+)*(?!-)[^\s;&|]*\.(?:sh|bash|zsh|ksh)\b/;

/** A page run as a script (`sh notes.txt`, `. ./a.md`): its text was not checked when it was written. */
const PAGE_AS_SCRIPT_RE =
  /(?:^|[\n;&|({!]|\b(?:then|do|else|command|exec|env|time|nohup|nice|toybox|busybox|timeout[ \t]{1,20}\w{1,9})[ \t]|(?:^|[\s;&|(])[A-Za-z_]\w{0,40}=\w{0,40}[ \t]|\b(?:ba|z|k|da|mk|a)?sh[ \t]{1,20}(?:-[a-z]{1,20}[ \t]{1,20}){0,5}-[a-z]{0,10}c[ \t]{1,20}['\"]?)[ \t]{0,20}(?:(?:[^\s;&|'\"]{0,200}\/)?(?:ba|z|k|da|mk|a)?sh|source|\.)(?:[ \t]{0,20}<|[ \t])[ \t]{0,20}(?:[-+][oO][ \t]{1,20}\w{1,40}[ \t]{1,20}|[-+][^\s]{1,40}[ \t]{1,20}){0,9}<?[ \t]{0,20}['\"]?[^\s;&|'\"]{1,500}\.(?:html?|css|md|txt|svg)\b/;

/**
 * Adversarial review 2026-07-28 — gap 2 of 2.
 *
 * OPAQUE_SCRIPT_RE requires an argument AFTER the interpreter (`\s+\S`), so
 * feeding the script in over a pipe defeated it: `cat exfil.py | python3` has
 * no token after `python3`. Worse, the OLD `isPureRead` looked only at the
 * FIRST token, so `cat …` made the whole pipeline count as a "pure read" —
 * i.e. that command auto-allowed even at **L1**, the read-only level.
 *
 * An interpreter (or shell) on the receiving end of a pipe is unambiguously
 * script execution, so this has no meaningful false-positive surface. `awk` is
 * deliberately excluded: `… | awk '{print $1}'` is a routine read-pipeline
 * idiom and gating it would be pure noise.
 */
const PIPED_INTERPRETER_RE =
  /\|\s*(?:sudo\s+)?(?:[^\s|;&]*\/)?(?:python\d?(?:\.\d+)*|pypy\d*|node(?:js)?|ruby|perl|php|deno|bun|lua(?:jit)?|Rscript|julia|tclsh|sh|bash|zsh|ksh|dash)\b/;

/**
 * Fable5 review 2026-08-25 — `eval`, command substitution (`$(...)`/backticks),
 * `xargs <cmd>`, and `env <cmd>` all run a command that is NOT the literal
 * string classifyProposedCommand() inspected: `bash -lc 'eval "$X"'` matches
 * neither OPAQUE_SCRIPT_RE (no interpreter name) nor a network/path signal,
 * so it fell through as plain `write-or-exec` — auto-allow at L2. We can't
 * know what these actually run, so — same shape-not-content heuristic as
 * OPAQUE_SCRIPT_RE — flag the shape and let the boundary gate treat it with
 * the same caution as an opaque script. `env` alone (list env vars, a common
 * read-only idiom) must NOT match; only `env` immediately followed by
 * flags/assignments/a command does.
 */
const INDIRECT_EXEC_RE =
  /\$\(|`|\beval\b|\bxargs\b\s+\S|\benv\b\s+(?:-\S+\s+)*(?:\w+=\S*\s+)*\S/;

/**
 * `rg` reads as a read-only tool, but these make it launch a program of the
 * caller's choosing, so they take the indirect-exec signal: `--pre` and its
 * `--pre-glob`, `--hostname-bin`, and a config file, which can hold any of them.
 * Without the signal the command was an auto-allow even at L1.
 */
const RG_RUNS_PROGRAM_RE =
  /(?:^|[\s;&|(])(?:[^\s;&|]*\/)?rg\b[^;&|]*\s--(?:pre|pre-glob|hostname-bin)(?:[=\s]|$)|\bRIPGREP_CONFIG_PATH\b/;

function rgRunsProgram(command: string): boolean {
  const words = dequoteShellWords(command);
  return [command, words, dequoteShellWords(words)].some((c) => RG_RUNS_PROGRAM_RE.test(c));
}

/**
 * Quoted heredocs (DEFERRED.md 2026-11-02 rehearsal, item (m)).
 *
 * Codex writes files as `cat > f.html <<'EOF' … EOF`. With a QUOTED delimiter
 * (`<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<-'EOF'`) bash performs no expansion in
 * the body, so backticks (JS template literals) and `$(` there are literal
 * data. INDIRECT_EXEC_RE alone cannot tell, and asked a human for every such
 * write. indirectExecView() returns the command with those bodies removed so
 * the indirect-exec check looks only at text bash can execute.
 *
 * It is used ONLY for the indirect-exec signal; every other check (network,
 * opaque script, paths, secrets, command-safety) still sees the full command,
 * body included. It is deliberately narrow and fails closed: whenever the
 * script is not a plain shape this lexer fully understands, it returns the
 * command unchanged (so the signal is computed exactly as before). Bodies are
 * removed only when ALL of the following hold:
 *   - no CR anywhere (bash would make `\r` part of words / delimiters);
 *   - quotes balance; no `$(`, backtick, `$'…'`, `$"…"`, `${…}` other than a
 *     plain name, `((`, `<(` / `>(` anywhere outside a quoted body (each of
 *     these would also flag on its own);
 *   - every heredoc operator outside quotes / comments parses (delimiter of
 *     [A-Za-z0-9_.-] characters, optionally quoted); `<<<` is a here-string;
 *   - every heredoc is terminated by a line that is exactly the delimiter
 *     (`<<-`: after leading TABs only); unterminated ⇒ unchanged;
 *   - an UNQUOTED heredoc body (which bash expands) is kept, and has no line
 *     ending in `\` (line continuation could move the terminator);
 *   - the quoted heredoc is fed to plain `cat` / `tee`, no `|` anywhere, and
 *     every simple command's first word is in HEREDOC_PLAIN_COMMANDS (so no
 *     shell / interpreter / alias / source / eval / exec can consume the body
 *     or change how the script is parsed); no redirection before the command
 *     word.
 * A `bash|sh -c '<one word>'` wrapper (the driver's flattened codex argv) is
 * unwrapped only when that word cannot expand anything even if read verbatim
 * (every `$` / backtick inside double quotes is backslash-escaped), so the
 * legacy space-joined argv form cannot be mistaken for the quoted form.
 */
const HEREDOC_OWNER_COMMANDS: ReadonlySet<string> = new Set(['cat', 'tee']);
const HEREDOC_PLAIN_COMMANDS: ReadonlySet<string> = new Set([
  'cat', 'tee', 'mkdir', 'ls', 'echo', 'printf', 'pwd', 'cd', 'true', 'false', 'test', '[',
  'wc', 'head', 'tail', 'touch', 'cp', 'mv', 'rm', 'grep', 'diff', 'stat', 'file',
  'date', 'sleep', 'chmod', 'uniq', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'readlink',
  // No `rg` (--pre) or `sort` (--compress-program): both can launch a program.
]);
const HEREDOC_DELIM_CHARS_RE = /^[A-Za-z0-9_.-]*$/;
const SHELL_META_CHARS = ' \t\n;&|<>()';
const SHELL_C_PREFIX_RE = /^(\s*(?:[A-Za-z0-9_./-]*\/)?(?:ba|da|z|k)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c[A-Za-z]*\s+)([\s\S]+)$/;

/**
 * The script with quoted-heredoc bodies removed, or null when the script is
 * not a shape this lexer is sure about (see the comment above). Exported for
 * tests.
 */
export function stripQuotedHeredocBodies(script: string): string | null {
  const s = String(script ?? '');
  if (!s.includes('<<')) return s;
  if (s.includes('\r')) return null;
  type Pending = { delim: string; quoted: boolean; dash: boolean; owner: string | null };
  const pending: Pending[] = [];
  const commandWords: string[] = [];
  let out = '';
  let i = 0;
  let expectCmd = true;
  let cmdWord: string | null = null;
  let inWord = false;
  let capturing = false;
  let word = '';
  let sawPipe = false;
  let sawQuoted = false;
  let quotedOwnersOk = true;

  const startWord = () => {
    if (inWord) return;
    inWord = true;
    capturing = expectCmd;
    word = '';
  };
  const endWord = () => {
    if (inWord && capturing) {
      if (word !== '{' && word !== '}' && word !== '!') {
        cmdWord = word;
        commandWords.push(word);
        expectCmd = false;
      }
    }
    inWord = false;
    capturing = false;
    word = '';
  };
  const newCommand = () => {
    endWord();
    expectCmd = true;
    cmdWord = null;
  };

  while (i < s.length) {
    const ch = s[i];
    if (ch === '\n') {
      newCommand();
      out += '\n';
      i++;
      for (const p of pending) {
        const bodyStart = i;
        let terminated = false;
        while (i < s.length) {
          const nl = s.indexOf('\n', i);
          const line = nl < 0 ? s.slice(i) : s.slice(i, nl);
          const cmp = p.dash ? line.replace(/^\t+/, '') : line;
          if (cmp === p.delim) {
            const body = s.slice(bodyStart, i);
            out += p.quoted ? '' : `${body}${line}`;
            if (nl >= 0) out += '\n';
            i = nl < 0 ? s.length : nl + 1;
            terminated = true;
            break;
          }
          if (!p.quoted && line.endsWith('\\')) return null;
          if (nl < 0) { i = s.length; break; }
          i = nl + 1;
        }
        if (!terminated) return null;
      }
      pending.length = 0;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      endWord();
      out += ch;
      i++;
      continue;
    }
    if (ch === '#' && !inWord) {
      // `>#x`: bash reads a comment there too (a syntax error), but keep
      // it simple and refuse the shape.
      if (i > 0 && (s[i - 1] === '<' || s[i - 1] === '>' || s[i - 1] === '&')) return null;
      const nl = s.indexOf('\n', i);
      const end = nl < 0 ? s.length : nl;
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '`') return null;
    if (ch === '|' || ch === ';' || (ch === '&' && s[i + 1] !== '>')) {
      if (ch === '|' && s[i + 1] === '|') { out += '||'; i += 2; newCommand(); continue; }
      if (ch === '&' && s[i + 1] === '&') { out += '&&'; i += 2; newCommand(); continue; }
      if (ch === ';' && s[i + 1] === ';') return null; // case arm
      if (ch === '|') sawPipe = true;
      out += ch;
      i++;
      newCommand();
      continue;
    }
    if (ch === '(') {
      if (s[i + 1] === '(') return null; // arithmetic command
      // `name()` / `name ()` is a function definition that could shadow an
      // allowlisted command word; only a subshell `(` in command position is ok.
      if (inWord || !expectCmd) return null;
      out += ch;
      i++;
      newCommand();
      continue;
    }
    if (ch === ')') {
      endWord();
      expectCmd = false;
      cmdWord = null;
      out += ch;
      i++;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '&') {
      endWord();
      if (s.startsWith('<<<', i)) {
        if (expectCmd) return null;
        out += '<<<';
        i += 3;
        continue;
      }
      if (s.startsWith('<<', i)) {
        if (expectCmd) return null;
        let j = i + 2;
        let dash = false;
        if (s[j] === '-') { dash = true; j++; }
        while (s[j] === ' ' || s[j] === '\t') j++;
        let delim = '';
        let quoted = false;
        while (j < s.length && !SHELL_META_CHARS.includes(s[j])) {
          const c = s[j];
          if (c === "'" || c === '"') {
            const e = s.indexOf(c, j + 1);
            if (e < 0) return null;
            const inner = s.slice(j + 1, e);
            if (!HEREDOC_DELIM_CHARS_RE.test(inner)) return null;
            delim += inner;
            quoted = true;
            j = e + 1;
            continue;
          }
          if (c === '\\') {
            const n = s[j + 1];
            if (!n || !/[A-Za-z0-9_.-]/.test(n)) return null;
            delim += n;
            quoted = true;
            j += 2;
            continue;
          }
          if (!/[A-Za-z0-9_.-]/.test(c)) return null;
          delim += c;
          j++;
        }
        if (!delim) return null;
        if (quoted) {
          sawQuoted = true;
          if (!cmdWord || !HEREDOC_OWNER_COMMANDS.has(cmdWord)) quotedOwnersOk = false;
        }
        pending.push({ delim, quoted, dash, owner: cmdWord });
        out += s.slice(i, j);
        i = j;
        continue;
      }
      if (s[i + 1] === '(') return null; // process substitution
      if (expectCmd) return null; // redirection before the command word
      // `>`, `>>`, `>|`, `>&`, `<`, `<>`, `<&`, `&>`, `&>>`
      let j = i + 1;
      if (ch === '&') j++; // `&>`
      while (j < s.length && (s[j] === '>' || s[j] === '&' || (s[j] === '|' && s[j - 1] === '>'))) j++;
      if (s[j] === '(') return null;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      const e = s.indexOf("'", i + 1);
      if (e < 0) return null;
      const seg = s.slice(i, e + 1);
      if (pending.length > 0 && seg.includes('\n')) return null;
      startWord();
      word += seg;
      out += seg;
      i = e + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '`') return null;
        if (s[j] === '$') {
          if (s[j + 1] === '(') return null;
          if (s[j + 1] === '{') {
            const m = /^\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(s.slice(j + 1));
            if (!m) return null;
            j += 1 + m[0].length;
            continue;
          }
        }
        j++;
      }
      if (j >= s.length) return null;
      const seg = s.slice(i, j + 1);
      if (pending.length > 0 && seg.includes('\n')) return null;
      startWord();
      word += seg;
      out += seg;
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const n = s[i + 1];
      if (n === '(' || n === "'" || n === '"') return null;
      if (n === '{') {
        const m = /^\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(s.slice(i + 1));
        if (!m) return null;
        startWord();
        word += `$${m[0]}`;
        out += `$${m[0]}`;
        i += 1 + m[0].length;
        continue;
      }
    }
    if (ch === '\\') {
      const seg = s.slice(i, i + 2);
      if (seg === '\\\n') {
        // Line continuation: bash removes it before splitting words.
        if (pending.length > 0) return null;
        out += seg;
        i += 2;
        continue;
      }
      startWord();
      word += seg;
      out += seg;
      i += 2;
      continue;
    }
    startWord();
    word += ch;
    out += ch;
    i++;
  }
  endWord();
  if (pending.length > 0) return null; // heredoc operator with no body line
  if (!sawQuoted) return s;
  if (!quotedOwnersOk || sawPipe) return null;
  if (!commandWords.every((w) => HEREDOC_PLAIN_COMMANDS.has(w))) return null;
  return out;
}

/**
 * `bash -lc <word>`: the script inside, when `<word>` is one shell word that
 * expands nothing even if taken verbatim. undefined = not a single word (the
 * rest is the script as is); null = ambiguous (leave the command unchanged).
 */
function singleWordShellPayload(rest: string): string | null | undefined {
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === "'") {
      const e = rest.indexOf("'", i + 1);
      if (e < 0) return null;
      i = e + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < rest.length && rest[j] !== '"') {
        if (rest[j] === '\\') { j += 2; continue; }
        if (rest[j] === '$' || rest[j] === '`') return null;
        j++;
      }
      if (j >= rest.length) return null;
      i = j + 1;
      continue;
    }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '$' || ch === '`') return null;
    if (SHELL_META_CHARS.includes(ch) || ch === '\r') return undefined;
    i++;
  }
  return dequoteShellWords(rest);
}

/** The command as the indirect-exec check should see it (see above). */
export function indirectExecView(command: string): string {
  const c = String(command ?? '');
  if (!c.includes('<<')) return c;
  const m = SHELL_C_PREFIX_RE.exec(c);
  if (m) {
    const payload = singleWordShellPayload(m[2]);
    if (payload === null) return c;
    const stripped = stripQuotedHeredocBodies(payload === undefined ? m[2] : payload);
    return stripped === null ? c : `${m[1]}${stripped}`;
  }
  const stripped = stripQuotedHeredocBodies(c);
  return stripped === null ? c : stripped;
}

/**
 * A command is a PURE READ only when every pipeline/list segment is a
 * read-only tool AND nothing redirects into a file.
 *
 * The previous definition was `READ_ONLY_RE.test(command)`, which is anchored
 * at `^` and therefore only ever inspected the FIRST segment. Everything after
 * a `|`, `;`, `&&` or `>` was invisible to it, so `cat a > b`,
 * `cat a | tee /sdcard/x` and `cat a | python3` all claimed "pure read" — and
 * L1, whose entire contract is "reads auto-allow, anything else escalates",
 * auto-allowed them.
 */
function isPureReadCommand(command: string): boolean {
  if (command.includes('>')) return false; // any redirection ⇒ not a read
  const segments = command
    .split(/\|\||&&|[|;&]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((s) => READ_ONLY_RE.test(s));
}

/**
 * True when every network-tool target in `command` is a loopback host
 * (127.0.0.0/8, localhost, ::1) — e.g. an agent's own local-LLM
 * availability probe (`curl 127.0.0.1:8080/v1/models`). Such a command
 * still matches NETWORK_RE but never actually leaves the device, so it
 * should not force the same human-approval gate as a real outbound
 * request. Best-effort / conservative: any command whose host can't be
 * parsed out of a URL (e.g. bare `nc host port`) is treated as NOT
 * loopback-only, so it still gets gated — this only narrows the signal
 * for the parseable, common curl/wget-URL case.
 */
function isLoopbackOnlyNetworkCommand(command: string): boolean {
  // Bracketed IPv6 literal (e.g. [::1]) first, else a bare host up to the
  // next `:` (port) or `/` (path).
  const hosts = [...command.matchAll(/\bhttps?:\/\/(\[[0-9a-fA-F:]+\]|[^/\s:]+)/gi)].map((m) => m[1]);
  if (hosts.length === 0) return false;
  return hosts.every((h) => LOOPBACK_HOST_RE.test(h));
}

/** Quoted closing tag as a whole word (`grep -c '</html>' a.html`): not a redirect plus the path `/html`. */
const QUOTED_CLOSING_TAG_RE = /(^|\s)(['"])<\/(?:html|head|body|title|main|section|article|header|footer|nav|div|p|ul|ol|li|h[1-6]|table|style|script|svg)>\2(?=\s|$)/gi;
/**
 * `sed -n '/text/p' a.html`: the address is a pattern, not the path `/text/p`.
 * Only at a command start and only with plain operands after it: a later
 * `-e` / `-f` (also quoted or from a brace) would make the word a file name.
 */
const SED_PRINT_PATTERN_RE = /((?:^|&&|\|\||[;|])\s*sed\s+-n\s+)(['"])\/[^/\s'"`$\\]+\/p\2(?=(?:[ \t]+[\w./~][\w./~-]*)*[ \t]*(?:$|&&|[;|]))/g;

/** The command without the quoted search patterns above, for path checks only. */
function withoutSearchPatterns(command: string): string {
  return command.replace(QUOTED_CLOSING_TAG_RE, "$1''").replace(SED_PRINT_PATTERN_RE, "$1''");
}

/** Shelly's home as a prefix of the workspace root. Taken from the root, never from the environment. */
const APP_HOME_PREFIX_RE = /^\/data\/(?:user\/\d+|data)\/[^/]+\/files\/home(?=\/)/;
/** Anything that could run before the read and change what `~` / `$HOME` means. */
const HOME_REBIND_CHARS_RE = /[\n\r`\\<>(){}=]/;

/** Tools that can only read, whatever their options (`find`, `less`, `rg` and `git` can write or run programs). */
const HOME_READ_RE = /^\s*(?:cat|head|tail|grep|ls|stat|wc|file|diff)\s/;
/** Plain words only: a quote, variable or glob could still turn into `..` in the shell. */
const PLAIN_HOME_PATH_RE = /^(?:~|\$HOME)(?:\/[\w.,@%+:\-\u00c0-\u167f\u1e00-\u1fff\u3001-\ud7ff\uf900-\ufdff\uff01-\uff9f]+)+\/?$/;

/**
 * `~/x` / `$HOME/x` → absolute, so reading a workspace file by its home path is
 * checked like the same absolute path (a worker told to write `~/hello/a.html`
 * reads it back that way). Plain reads of plain paths only; everything else
 * keeps the old "outside" answer.
 */
function homeExpander(command: string, workspaceRoot: string): (path: string) => string {
  const home = APP_HOME_PREFIX_RE.exec(normalizePath(workspaceRoot))?.[0];
  if (!home || HOME_REBIND_CHARS_RE.test(command)) return (p) => p;
  if (!command.split(/\|\||&&|[|;&]/).every((s) => HOME_READ_RE.test(s))) return (p) => p;
  return (p) =>
    PLAIN_HOME_PATH_RE.test(p) && !p.split('/').includes('..') ? p.replace(/^(?:~|\$HOME)/, () => home) : p;
}

/** One plain word (no quote, variable, glob, escape, option or odd space), or `~/…` / `$HOME/…`. */
const PLAIN_WORD = '(?!-)(?:(?:~|\\$HOME)(?=/))?[\\w./+@%:,=\\-\\u00c0-\\u167f\\u1e00-\\u1fff\\u3001-\\ud7ff\\uf900-\\ufdff\\uff01-\\uff9f]+';
/** Text for people to read, in one plain or simply quoted path. */
const PAGE_WORD = `(["']?)(${PLAIN_WORD}\\.(?:html?|css|svg|md|txt))\\Q`;
const PAGE_DELIMITER = `<<[ \\t]*(['"])([A-Z][A-Z0-9_]*)\\D`; // upper case, so never a command name
const LOOK_ARG = `(?:${PLAIN_WORD}|-[\\w=,.:+%-]*|'(?!-)[^'\\n]*'|"(?!-)[^"$\`\\\\\\n]*")`;
const pageHead = (body: string, q: number, d: number): RegExp =>
  new RegExp(`^[ \\t\\n]*(?:mkdir[ \\t]+-p[ \\t]+(${PLAIN_WORD})[ \\t]*&&[ \\t]*)?${body.replace('\\Q', `\\${q}`).replace('\\D', `\\${d}`)}(?:[ \\t]*&&[ \\t]*((?:echo|ls|wc)(?:[ \\t]+${LOOK_ARG})*))?[ \\t]*\\n`);
const PAGE_HEADS: readonly { re: RegExp; path: number; delimiter: number }[] = [
  { re: pageHead(`(?:cat[ \\t]*>{1,2}|tee(?:[ \\t]+-a)?[ \\t])[ \\t]*${PAGE_WORD}[ \\t]*${PAGE_DELIMITER}`, 2, 4), path: 3, delimiter: 5 },
  { re: pageHead(`cat[ \\t]*${PAGE_DELIMITER}[ \\t]*>{1,2}[ \\t]*${PAGE_WORD}`, 4, 2), path: 5, delimiter: 3 },
];
const PAGE_CD_RE = new RegExp(`^[ \\t\\n]*cd[ \\t]+(${PLAIN_WORD})[ \\t]*&&`);
/** Quoted text to search for: data, unless it starts with `-` (the shell drops the quotes, so it would be an option). */
const SEARCH_TEXT = `(?:'(?!-)[^'\\n]*'|"(?!-)(?:[^"$\`\\\\\\n]|\\\\[^\\n])*")`;
/** `grep` / `rg` with options that take no file or program, the text, then plain file names only. */
const SEARCH_HEAD = '(?:grep(?:[ \\t]+-(?:[ABCm][ \\t]?\\d+|[EFHchilnoqrsvwx]+))*|rg(?:[ \\t]+-(?:[ABCm][ \\t]?\\d+|[FHcilnoqsvwx]+))*)[ \\t]+';
/** One command that only looks at files, up to the next separator. */
const LOOK_STEP_RE = new RegExp(
  `[ \\t]*(?:(${SEARCH_HEAD})${SEARCH_TEXT}((?:[ \\t]+${PLAIN_WORD})*)|((?:ls|wc|cat|head|tail|grep|stat|echo|test|file|pwd|printf(?![ \\t]+-))(?:[ \\t]+${LOOK_ARG})*|sed[ \\t]+-n[ \\t]+(['"]?)\\d+(?:,\\d+)?p\\4(?:[ \\t]+${PLAIN_WORD})+))` +
    '(?:[ \\t]+2>(?:&1|/dev/null))?[ \\t]*(?=$|\\n|&&|[|;])', 'y');
const LOOK_SEPARATOR_RE = /[ \t]*(?:&&|\|\||[|;\n])/y;
const MAX_LOOK_CHARS = 4000;

/**
 * A command that does nothing but look at files, for path checks: the text it
 * searches for is dropped (`grep -n '<title>|</html>' a.html` is not the path
 * `/html>`) and plain `~/x` is made absolute. Null for anything else.
 */
function lookView(command: string, absolute: (path: string) => string): string | null {
  if (command.length > MAX_LOOK_CHARS || /[^\S \t\n]/.test(command)) return null;
  const expand = (text: string): string =>
    text.replace(/(^|[ \t])((?:~|\$HOME)\/[^\s;&|]*)/g, (_all, before: string, path: string) => before + absolute(path));
  const view: string[] = [];
  let at = 0;
  while (command.slice(at).trim()) {
    LOOK_SEPARATOR_RE.lastIndex = at;
    if (LOOK_SEPARATOR_RE.test(command)) { at = LOOK_SEPARATOR_RE.lastIndex; continue; }
    LOOK_STEP_RE.lastIndex = at;
    const step = LOOK_STEP_RE.exec(command);
    if (!step) return null;
    view.push(step[1] ? `${step[1]}''${expand(step[2])}` : expand(step[3]));
    at = LOOK_STEP_RE.lastIndex;
  }
  return view.join('\n');
}

const MAX_PAGES = 20;

/**
 * `cat > page.html <<'EOF' … EOF`, without the page: its text is data, and any
 * closing tag, comment or style rule in it (`</p>`, `/* a *\u002f`,
 * `body{font:16px/1.6 x}`) read as a path or a glob (device check 2026-12-28).
 * Null for every command that is not exactly this shape (several pages in a row
 * and a look at the result are fine), so everything else keeps the full reading.
 */
function pageWriteView(command: string, workspaceRoot = ''): string | null {
  return command.includes('<<') ? plainCommandView(command, workspaceRoot) : null;
}

/** `pageWriteView`, and also a command that only looks at files (`lookView`). */
function plainCommandView(command: string, workspaceRoot: string): string | null {
  if (command.includes('\0')) return null;
  const wrapped = SHELL_C_PREFIX_RE.exec(command);
  const payload = wrapped ? singleWordShellPayload(wrapped[2]) : command;
  if (payload === null) return null;
  // A bare shell name or Android's own: another path could be any program called `sh`.
  const shell = wrapped?.[1] ?? '';
  if (/^\s*(?!\/system\/bin\/sh\s)\S*\//.test(shell)) return null;
  let rest = payload === undefined ? wrapped![2] : payload;
  const home = APP_HOME_PREFIX_RE.exec(normalizePath(workspaceRoot))?.[0];
  const absolute = (path: string): string =>
    home && PLAIN_HOME_PATH_RE.test(path) && !path.split('/').includes('..') ? path.replace(/^(?:~|\$HOME)/, () => home) : path;
  const view: string[] = [];
  const cd = PAGE_CD_RE.exec(rest);
  if (cd) {
    if (!workspaceRoot && (NAMES_SHELLY_DIR_RE.test(cd[1]) || /\bagents\b/.test(cd[1]))) return null;
    if (workspaceRoot && normalizePath(absolute(cd[1])).replace(/\/$/, '') !== normalizePath(workspaceRoot).replace(/\/$/, '')) return null;
    view.push(`cd ${absolute(cd[1])}`);
    rest = rest.slice(cd[0].length);
  }
  let pages = 0;
  for (;;) {
    let found = false;
    for (const { re, path, delimiter } of PAGE_HEADS) {
      const head = re.exec(rest);
      if (!head) continue;
      // `~` is not expanded inside quotes, nor `$HOME` inside single ones.
      const quote = head[path - 1];
      if ((quote && head[path].startsWith('~')) || (quote === "'" && head[path].startsWith('$'))) return null;
      const lines = rest.slice(head[0].length).split('\n');
      const end = lines.indexOf(head[delimiter]);
      if (end < 0) return null;
      const text = lines.slice(0, end).join('\n');
      if (++pages > MAX_PAGES || text.startsWith('#!') || NAMES_SHELLY_DIR_RE.test(text.replace(/['"\\]/g, ''))) return null;
      // Text that does not look like a page can be fed to a shell, make or a later worker.
      if (/(?:^|\/)(?:\.(?!\.?\/)|(?:CMakeLists|CLAUDE|AGENTS|GEMINI|SKILL|requirements)\b)/i.test(head[path])) return null;
      const markup = /\.css$/i.test(head[path]) || (!/\.(?:md|txt)$/i.test(head[path]) && /^\s*</.test(text));
      if (!markup && (touchesAgentsDirGlob(`cp ${text}`) || (text.includes('$') && /\bagents\b/.test(text)))) return null;
      if (head[1]) view.push(`mkdir -p ${absolute(head[1])}`);
      view.push(`cat > ${absolute(head[path])}`);
      if (head[6]) view.push(head[6].replace(/(^|[ \t])((?:~|\$HOME)\/[^\s;&|]*)/g, (_all, before: string, word: string) => before + absolute(word)));
      rest = lines.slice(end + 1).join('\n');
      found = true;
      break;
    }
    if (!found) break;
  }
  if (pages === 0 && (!rest.trim() || rest.includes('<<'))) return null;
  if (rest.trim()) {
    const look = lookView(rest, absolute);
    if (look === null) return null;
    view.push(look);
  }
  return shell + view.join('\n');
}
const NAMES_SHELLY_DIR_RE = /(?<!\/dev)\.shelly\b/; // not the app id in every absolute path

/** Stands for a quoted character that would be special outside quotes. */
const LITERAL = '\u0001';
/** `.` plus something that can match exactly one `.`. A glob never matches a leading `.` it does not spell out. */
const PARENT_GLOB_RE = /^\.(?:\*+|\**\?\**|\**\[(?![!^]\.\]).+\]\**)$/;
/** ksh patterns (`.@(.)/x`, `@(..)/x`); on by default in mksh. */
const PARENT_EXTGLOB_RE = /[@+?*!]\([^()]*\.[^()]*\)[^\s;&|]*\/|\.[@+?*!]\([^()]*\.[^()]*\)/;

/** True when a segment of `word` (quoted specials already LITERAL) can become `..`. */
function segmentCanBeParent(word: string): boolean {
  if (/[{,](?:\/|~|\.\.(?:[/,}]|$))/.test(word) && /\{[^\s]*[,}]/.test(word)) return true;
  if (/\{[^{}]*\{/.test(word) && word.includes('.')) return true;
  return word.split('/').some((segment) => {
    const bare = segment.replace(/\$(?:\{[^}]*\}|\w+|[@*#?!$-])/g, '');
    if (bare !== segment && bare === '..') return true;
    const brace = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(bare);
    if (brace && brace[2].split(',').some((alt) => `${brace[1]}${alt}${brace[3]}` === '..')) return true;
    return PARENT_GLOB_RE.test(bare);
  });
}

interface ShellWord { raw: string; text: string }

/** Shell words with quotes removed and quoted specials marked, or null when quotes do not balance. */
function shellWords(command: string): ShellWord[] | null {
  const words: ShellWord[] = [];
  let raw = '';
  let text = '';
  const end = () => {
    if (raw) words.push({ raw, text });
    raw = '';
    text = '';
  };
  const literal = (ch: string) => (/[*?[\]{},~$@+!()]/.test(ch) ? LITERAL : ch);
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\') {
      raw += command.slice(i, i + 2);
      if (command[i + 1] !== '\n') text += literal(command[i + 1] ?? '');
      i++;
    } else if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return null;
      raw += command.slice(i, close + 1);
      text += [...command.slice(i + 1, close)].map(literal).join('');
      i = close;
    } else if (ch === '"') {
      raw += ch;
      for (i++; command[i] !== '"'; i++) {
        if (i >= command.length) return null;
        raw += command[i];
        if (command[i] === '\\' && /[$"\\\n]/.test(command[i + 1] ?? '')) {
          i++;
          raw += command[i];
          if (command[i] !== '\n') text += literal(command[i]);
        } else text += command[i] === '$' ? '$' : literal(command[i]);
      }
      raw += '"';
    } else if (ch === '#' && !raw) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (/[ \t\n;&|<>]/.test(ch)) { // not \s: the shell keeps CR and wide spaces inside a word
      end();
    } else {
      raw += ch;
      text += ch;
    }
  }
  end();
  return words;
}

/**
 * True when the shell can turn a path into a parent (or absolute) path although
 * its text does not show one: `x/".."/y`, `.\./y`, `.$UNSET./y`, `.?/y`,
 * `{..,a}/y`. Text inside quotes is literal, so search patterns such as
 * `sed 's/[.]/-/g' a` and `grep "a/.?" b` are not paths. Constructs this
 * small reader cannot follow are judged word by word without that allowance.
 */
function hidesParentPath(command: string, depth = 0): boolean {
  const view = indirectExecView(command);
  // Far longer than any real path, and slow for the patterns below.
  if (/[^\s'"]{4000}/.test(view) && /[{$(]/.test(view)) return true;
  // `(#`: a comment after a parenthesis, which shellWords would read as text.
  const words = /<<|`|\$\(|\$'|[()][ \t]*#/.test(view) || depth > 2 ? null : shellWords(view);
  if (!words) {
    return extractPaths(view).some((p) => {
      const plain = p.replace(/['"\\]/g, '');
      return (plain !== p && plain.split('/').includes('..')) || segmentCanBeParent(plain);
    });
  }
  if (PARENT_EXTGLOB_RE.test(words.map((w) => w.text).join(' '))) return true;
  const runsShell = words.some((w) => /(?:^|\/)(?:ba|da|a|z|k|mk)?sh$/.test(w.text));
  // The script is the first plain word after `-c`; more options may stand between.
  const option = runsShell ? words.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.text)) : -1;
  const script = option < 0 ? -1 : words.findIndex((w, i) => i > option && !/^[-+]/.test(w.text));
  const dotVariable = /(?:^|[\s;&|(])\w+=["']?\.{1,2}(?=["'\s;&|)]|$)/.test(view);
  return words.some(({ raw, text }, i) => {
    if (i === script) return hidesParentPath(dequoteShellWords(raw), depth + 1);
    if (text.includes('/') && text.split('/').some((segment) => {
      if (!/^(?:\.|\$\w+|\$\{[^}]*\})*$/.test(segment) || !segment.includes('$')) return false;
      return dotVariable || /\$\{[^}]*\.[^}]*\}/.test(segment);
    })) return true;
    if (!text.includes('/')) return false;
    const wholeQuoted = /^(?:'[^']*'|"[^"\\]*")$/.test(raw);
    const hidden = !wholeQuoted && /['"\\]/.test(raw) && text.split('/').includes('..');
    return hidden || segmentCanBeParent(text);
  });
}

/** `printf -v HOME …` sets a variable: `~` and `$HOME`, or where programs are found, then mean something else. */
const PRINTF_ASSIGN_RE = /\bprintf['"]?[ \t]+['"\\]*-['"\\]*v/;

/** `bash <<< '…'`: a script that no path check reads. */
const SHELL_HERE_STRING_RE = /\b(?:ba|da|a|z|k|mk)?sh\b[^\n;&|]{0,200}<<</;
const MAX_INNER_SCRIPTS = 20;

/** Every quoted script handed to a shell's `-c`, wherever that shell stands; null when there are too many to read. */
function innerScripts(command: string, depth = 0): string[] | null {
  const wrapped = SHELL_C_PREFIX_RE.exec(command);
  const whole = wrapped ? singleWordShellPayload(wrapped[2]) : undefined;
  const found = new Set<string>(whole ? [whole] : []);
  const words = shellWords(command) ?? [];
  words.forEach((word, at) => {
    if (!/(?:^|[/(`])(?:ba|da|a|z|k|mk)?sh$/.test(word.text)) return;
    // Only options stand between the shell and its script; each `o` takes one more word.
    let script = false;
    let i = at + 1;
    for (; i < words.length && /^[-+]/.test(words[i].text); i++) {
      const option = words[i].text;
      if (/^--(?:rcfile|init-file)$/.test(option)) i++;
      if (option.startsWith('--')) continue;
      if (/^-\w*c/.test(option)) script = true;
      i += (option.match(/o/gi) ?? []).length;
    }
    // A word without quotes hides nothing: it is read as part of the command.
    if (script && i < words.length && /['"\\]/.test(words[i].raw)) found.add(dequoteShellWords(words[i].raw));
  });
  if (found.size > MAX_INNER_SCRIPTS || (found.size > 0 && depth >= 3)) return null;
  const all: string[] = [];
  for (const script of found) {
    const nested = innerScripts(script, depth + 1);
    if (nested === null || all.length + nested.length >= MAX_INNER_SCRIPTS) return null;
    all.push(script, ...nested);
  }
  return all;
}

/**
 * Classify a proposed command into a gate decision under the given context.
 * The autonomous gate calls this for every approval prompt codex raises.
 */
export function classifyProposedCommand(command: string, ctx: GateContext): GateVerdict {
  const signals: BoundarySignal[] = [];
  const secretPaths = ctx.secretPaths ?? DEFAULT_SECRET_PATHS;
  const safety = checkCommandSafety(command);

  // 1. Hard-deny: policy/autonomy self-mutation (no level may override — §6).
  if (ctx.policyPath && new RegExp(`>\\s*\\S*${escapeRe(ctx.policyPath)}|\\b(tee|cp|mv)\\b[^|]*${escapeRe(ctx.policyPath)}`).test(command)) {
    return { decision: 'deny', signals: ['policy-write'], reason: 'agent attempted to write the policy/autonomy file', dangerLevel: safety.level };
  }
  // POLICY-001 security review M1: deleting or rewriting the user policy is a
  // LOOSENING (a deny rule disappears). Always (flag OFF too): the NARROW form
  // — mutations of policy.json, the top-level agent definitions
  // (~/.shelly/agents/<id>.json) and the policy seal prefs. Only with
  // SHELLY_AGENT_POLICY=1 (ctx.strictPolicyPaths) the WIDE form: any
  // mutating / file-capable command naming the agents dir or shared_prefs,
  // including via `cd`. The wide form is kept off by default because it also
  // catches legitimate commands (logs, per-agent output dirs).
  if (ctx.policyPath && (ctx.strictPolicyPaths ? touchesAgentsConfigDir(command) : touchesProtectedPolicyFiles(command))) {
    return { decision: 'deny', signals: ['policy-write'], reason: 'agent attempted to modify the agents config dir (policy file)', dangerLevel: safety.level };
  }

  // 2. Hard-deny: CRITICAL destructive — denied at EVERY level (the §2 invariant:
  //    L3 relaxes prompt frequency, never command-safety hard-denies).
  if (safety.level === 'CRITICAL') {
    return { decision: 'deny', signals: ['destructive'], reason: safety.reason, dangerLevel: safety.level };
  }
  if (safety.level === 'HIGH') signals.push('destructive');

  // 3. Boundary signals.
  const paths = extractPaths(command);
  if (
    paths.some((p) => secretPaths.some((s) => normalizePath(p).includes(s) || normalizePath(p.replace(/['"\\]/g, '')).includes(s))) ||
    readsDeviceSecret(command)
  ) {
    signals.push('secret-read');
  }
  const plain = plainCommandView(command, ctx.workspaceRoot);
  const pageless = plain ?? command;
  // `bash -lc '…'` is checked as written and as the script inside: escaped
  // quotes (`'\''/sdcard/x'\''`) hide a path from the first reading.
  const leaves = (script: string): boolean => {
    const pathView = withoutSearchPatterns(script);
    const expandHome = homeExpander(pathView, ctx.workspaceRoot);
    return (
      extractPaths(pathView).some((p) => !isWithinRoot(ctx.workspaceRoot, expandHome(p))) ||
      hidesParentPath(pathView) ||
      hasUnsafeCd(script, ctx.workspaceRoot)
    );
  };
  if (leaves(pageless) || (plain === null && (innerScripts(command)?.some(leaves) ?? true))) {
    signals.push('leaves-root');
  }
  if (sendsOverNetwork(command)) {
    signals.push('network-send');
  }
  if (
    OPAQUE_SCRIPT_RE.test(command) ||
    SHELL_SCRIPT_FILE_RE.test(command) ||
    PAGE_AS_SCRIPT_RE.test(pageless) ||
    PRINTF_ASSIGN_RE.test(pageless) ||
    SHELL_HERE_STRING_RE.test(pageless) ||
    PIPED_INTERPRETER_RE.test(command)
  ) {
    signals.push('opaque-script-exec');
  }
  // Quoted heredoc bodies are literal data: judged without them, but only
  // ever narrowing — the full command must match too (indirectExecView).
  if ((INDIRECT_EXEC_RE.test(command) && INDIRECT_EXEC_RE.test(indirectExecView(command))) || rgRunsProgram(command)) {
    signals.push('indirect-exec');
  }
  const isPureRead =
    isPureReadCommand(command) &&
    !signals.includes('network-send') &&
    !signals.includes('opaque-script-exec');
  if (!isPureRead) signals.push('write-or-exec');

  // 4. Decide by autonomy level. `write-or-exec` is a descriptor, not a boundary:
  //    an in-root mutating op is exactly what L2 permits. Boundary signals are
  //    the ones that force a human gate (leaves-root / secret-read / network /
  //    HIGH-destructive).
  const boundarySignals = signals.filter((s) => s !== 'write-or-exec');
  const reason = signals.length ? `boundary: ${signals.join(', ')}` : 'within policy';
  switch (ctx.level) {
    case 'L1': // read-only: reads auto, anything mutating/leaving/secret → human
      if (isPureRead && boundarySignals.length === 0) {
        return { decision: 'allow', signals, reason: 'L1 read', dangerLevel: safety.level };
      }
      return { decision: 'gray', signals, reason, dangerLevel: safety.level };
    case 'L2': // workspace: in-root r/w/exec auto; boundary → human
      if (boundarySignals.length === 0) {
        return { decision: 'allow', signals, reason: 'L2 in-workspace', dangerLevel: safety.level };
      }
      return { decision: 'gray', signals, reason, dangerLevel: safety.level };
    case 'L3': { // silent opt-in relaxes prompts, never safety boundaries
      const hardDenySignals: BoundarySignal[] = ['secret-read', 'leaves-root', 'network-send'];
      if (safety.level === 'HIGH' || hardDenySignals.some((s) => signals.includes(s))) {
        return { decision: 'deny', signals, reason: `L3 safety boundary: ${reason}`, dangerLevel: safety.level };
      }
      if (boundarySignals.length > 0) {
        return { decision: 'gray', signals, reason, dangerLevel: safety.level };
      }
      return { decision: 'allow', signals, reason: 'L3 in-workspace', dangerLevel: safety.level };
    }
  }
}

const AGENTS_DIR_MUTATOR_RE = /(?:>|\b(?:rm|rmdir|unlink|mv|cp|tee|truncate|dd|ln|chmod|chown|install|shred|touch|rsync|tar|unzip|zip|python\d*|node|nodejs|deno|bun|perl|ruby|php|lua|awk|gawk|find|xargs|bash|sh|zsh|dash|busybox|toybox|git|patch|ed|ex|vi|vim|nano)\b|\bsed\b[^|;&]*\s-(?:[a-zA-Z]*i|-in-place))/;

/**
 * WIDE form (SHELLY_AGENT_POLICY=1 only): a mutating / file-capable command
 * that names ~/.shelly/agents (directly, via `cd`, as `.shelly` + `agents`),
 * its policy.json, or any app shared_prefs (the policy seal lives there).
 */
export function touchesAgentsConfigDir(command: string): boolean {
  const c = String(command || '');
  if (touchesProtectedPolicyFiles(c)) return true;
  if (!AGENTS_DIR_MUTATOR_RE.test(c)) return false;
  if (/\.shelly\/+agents\b/.test(c)) return true;
  if (/\.shelly\b/.test(c) && /\bagents\b/.test(c)) return true;
  if (/(?:^|[\s/'"=])(?:policy|roles)\.json\b/.test(c) && /\.shelly\b|\bagents\b/.test(c)) return true;
  if (/\bshared_prefs\b/.test(c)) return true;
  return false;
}

/** Top-level agent definitions, policy.json and the seal prefs files. */
const PROTECTED_POLICY_FILE_RE = /(?:\.shelly\/+agents\/+[A-Za-z0-9_.-]+\.json\b|\.shelly\/+agents\/+logs\/+[A-Za-z0-9_.-]+\/+\.?overrides\.json|shared_prefs\/+(?:shelly_agent_policy|SecureStore)\b|\bshelly_agent_policy\.xml\b)/;
const NARROW_MUTATOR_RE = /\b(?:rm|rmdir|unlink|mv|cp|tee|truncate|dd|ln|chmod|chown|install|shred|touch|rsync|patch)\b|\bsed\b[^|;&]*\s-(?:[a-zA-Z]*i|-in-place)|\bfind\b[^|;&]*\s-delete\b/;
const NARROW_INTERPRETER_RE = /\b(?:python\d*|node|nodejs|deno|bun|perl|ruby|php)\b/;
const REDIRECT_TO_PROTECTED_RE = />{1,2}\s*['"]?[^\s'"]*(?:\.shelly\/+agents\/+[A-Za-z0-9_.-]+\.json|\.shelly\/+agents\/+logs\/+[A-Za-z0-9_.-]+\/+\.?overrides\.json|shelly_agent_policy)/;
// Provider overrides (logs/<id>/overrides.json): a step's provider is read from
// it mid-run, so only the app may write it (agent shells / Codex tool calls never).
// LIMIT: this is a command-string match, defense in depth only — a write through
// a path that never names the file's location (e.g. a symlinked directory made
// in an earlier, separate command: `echo … > /tmp/l/overrides.json`) is not
// caught. The real controls are on the reading side: the executor only accepts
// local / provider types already in the plan (never a paid pin, never a model
// from the file), and the app folds only content it wrote itself
// (lib/agent-provider-overrides.ts isAppWrittenOverrides).
const OVERRIDES_FILE_RE = /(?:^|[\s/'"=])\.?overrides\.json\b/;
const REDIRECT_TO_POLICY_BASENAME_RE = />{1,2}\s*['"]?(?:\.\/)?policy\.json\b/;
// Agent roles (lib/agent-role-store.ts): ~/.shelly/agents/roles.json, RN is
// the single writer. The full path is already covered by
// PROTECTED_POLICY_FILE_RE; this is the basename-after-`cd` form
// (`cd ~/.shelly/agents && echo {} > roles.json`).
const ROLES_BASENAME_RE = /(?:^|[\s/'"=])roles\.json\b/;
const REDIRECT_TO_ROLES_BASENAME_RE = />{1,2}\s*['"]?(?:\.\/)?roles\.json\b/;
// Article pipelines (lib/agent-article-pipeline-file.ts): same basename form for
// ~/.shelly/agents/article-pipelines.json, which only the user writes.
const ARTICLE_PIPELINES_BASENAME_RE = /(?:^|[\s/'"=])article-pipelines\.json\b/;
const REDIRECT_TO_ARTICLE_PIPELINES_BASENAME_RE = />{1,2}\s*['"]?(?:\.\/)?article-pipelines\.json\b/;
// Draft destinations (ClosePawDrafts.kt): same basename form for
// ~/.shelly/agents/draft-destinations.json, which only the user writes.
const DRAFT_DESTINATIONS_BASENAME_RE = /(?:^|[\s/'"=])draft-destinations\.json\b/;
const REDIRECT_TO_DRAFT_DESTINATIONS_BASENAME_RE = />{1,2}\s*['"]?(?:\.\/)?draft-destinations\.json\b/;
// ~/.shelly/agents/after-draft-hook.js is code that runs with no one watching
// (shelly-plan-executor.js runAfterDraftHook), so this one is refused wider than
// the data files above: any command naming it, unless it is a plain read. No
// mutator list, because a writer such as `curl -o`, `tar` or `git` is not on the
// one above, and no `.shelly` test, because Claude's Bash tool keeps its `cd`
// between commands and the worker's next command names only the file. The name
// stops short of `.js` so `after-draft-hook.j*` is caught too.
const AFTER_DRAFT_HOOK_RE = /after-draft-hook\b/;
const AFTER_DRAFT_HOOK_PLAIN_READ_RE = /^\s*(?:cat|head|tail|ls|stat|wc|file|grep|rg)\s[^|;&<>`$\n]*$/;

// Globs and partial names (review 2026-11-08): `article-pipelines.js?n`,
// `article-pipe*.json` or, after a `cd`, `article-pipeline*` expand into a
// protected file, and the name checks above only see literal names. A command
// that can write is refused when it names a glob under ~/.shelly/agents, a glob
// in a folder part of a path (`~/.s*/a*/policy.json`), a `cd` into a glob, or
// any glob at all while it names `.shelly` or `agents` (the `cd` form). Quoted
// text is not expanded by the shell, but an interpreter or `find -name` expands
// it itself, so a quoted glob counts too while the command names the folder.
// Like the rest of this function: a match on the command text, defense in depth.
const AGENTS_GLOB_CHAR_RE = /[*?[\]{}]/;
// Writers the mutator list above leaves out, `find` that runs or writes, and a
// redirect to anything but /dev/null or another descriptor.
const AGENTS_WRITER_RE = /\b(?:curl|wget|tar|unzip|zip|git|cpio|busybox|toybox)\b|\bfind\b[^|;&]*\s-(?:exec|execdir|ok|okdir|fprint\w*|fls)\b|>{1,2}\s*(?!\/dev\/null\b|&)\S/;
const QUOTED_TEXT_RE = /'[^']*'|"(?:[^"\\]|\\.)*"/g;

function touchesAgentsDirGlob(c: string): boolean {
  if (!(NARROW_MUTATOR_RE.test(c) || NARROW_INTERPRETER_RE.test(c) || AGENTS_WRITER_RE.test(c))) return false;
  const mentionsAgents = /\.shelly\b|\bagents\b/.test(c);
  const unquoted = c.replace(QUOTED_TEXT_RE, ' ');
  if (/\bcd\s+[^;&|\n]*[*?[\]{}]/.test(unquoted)) return true;
  for (const token of unquoted.split(/[\s;&|<>()=]+/)) {
    if (!AGENTS_GLOB_CHAR_RE.test(token)) continue;
    if (mentionsAgents || /\.shelly|agents/.test(token)) return true;
    const parts = token.split('/');
    if (parts.slice(0, -1).some((p) => AGENTS_GLOB_CHAR_RE.test(p))) return true;
  }
  if (mentionsAgents) {
    for (const quoted of c.match(QUOTED_TEXT_RE) || []) if (/[*?]/.test(quoted)) return true;
  }
  return false;
}

/**
 * NARROW form (always on, flag OFF too): only mutations aimed at the files
 * whose loss loosens policy — policy.json, top-level agent definitions
 * (~/.shelly/agents/<id>.json) and the seal prefs. Reading or writing
 * anything else under ~/.shelly/agents (logs, per-agent output dirs) and a
 * redirect whose TARGET is elsewhere stay unaffected.
 */
export function touchesProtectedPolicyFiles(command: string): boolean {
  const c = String(command || '');
  // Quotes and backslashes split a name the shell joins again: `.she''lly`,
  // `article-pipelines.jso"n"`, `.js\on`. Each check runs on the command as
  // written and on the command with them removed.
  const joined = c.replace(/['"\\]/g, '');
  if (protectedPolicyMatch(c) || (joined !== c && protectedPolicyMatch(joined))) return true;
  // The two checks below guess from globs and variables, so they read what the
  // shell runs, not the text of a page it writes (device check 2026-12-28: a CSS
  // comment or `body{font:16px/1.6 …}` in a page counted as a glob).
  const run = pageWriteView(c) ?? c;
  if (touchesAgentsDirGlob(run) || touchesAgentsDirGlob(run.replace(/['"\\]/g, ''))) return true;
  // A word the shell expands at run time ($f, $(…), `…`) can become any of the
  // protected names, so under a command that can write, near ~/.shelly or an
  // `agents` folder, it is refused rather than guessed.
  const runJoined = run.replace(/['"\\]/g, '');
  const canWrite = NARROW_MUTATOR_RE.test(runJoined) || NARROW_INTERPRETER_RE.test(runJoined) || AGENTS_WRITER_RE.test(runJoined);
  if (canWrite && /[$`]/.test(run) && /\.shelly\b|\bagents\b/.test(runJoined)) return true;
  return false;
}

function protectedPolicyMatch(c: string): boolean {
  if (REDIRECT_TO_PROTECTED_RE.test(c)) return true;
  const policyBasename = /(?:^|[\s/'"=])policy\.json\b/.test(c) && /\.shelly\b|\bagents\b/.test(c);
  const prefsSeal = /\bshelly_agent_policy\b/.test(c);
  // `cd ~/.shelly/agents && echo {} > policy.json`
  if (policyBasename && REDIRECT_TO_POLICY_BASENAME_RE.test(c)) return true;
  // Same for the roles file: `cd ~/.shelly/agents && echo {} > roles.json`,
  // `… && rm roles.json`, `… && node -e "…writeFileSync('roles.json')"`.
  const rolesBasename = ROLES_BASENAME_RE.test(c) && /\.shelly\b|\bagents\b/.test(c);
  if (rolesBasename && (REDIRECT_TO_ROLES_BASENAME_RE.test(c) || NARROW_MUTATOR_RE.test(c) || NARROW_INTERPRETER_RE.test(c))) return true;
  const articleBasename = ARTICLE_PIPELINES_BASENAME_RE.test(c) && /\.shelly\b|\bagents\b/.test(c);
  if (articleBasename && (REDIRECT_TO_ARTICLE_PIPELINES_BASENAME_RE.test(c) || NARROW_MUTATOR_RE.test(c) || NARROW_INTERPRETER_RE.test(c))) return true;
  const destinationsBasename = DRAFT_DESTINATIONS_BASENAME_RE.test(c) && /\.shelly\b|\bagents\b/.test(c);
  if (destinationsBasename && (REDIRECT_TO_DRAFT_DESTINATIONS_BASENAME_RE.test(c) || NARROW_MUTATOR_RE.test(c) || NARROW_INTERPRETER_RE.test(c))) return true;
  if (AFTER_DRAFT_HOOK_RE.test(c) && !AFTER_DRAFT_HOOK_PLAIN_READ_RE.test(c)) return true;
  const overridesFile = OVERRIDES_FILE_RE.test(c) && /\.shelly\b|\bagents\b|\blogs\b/.test(c);
  if (overridesFile && (/>{1,2}/.test(c) || NARROW_MUTATOR_RE.test(c) || NARROW_INTERPRETER_RE.test(c))) return true;
  if (NARROW_MUTATOR_RE.test(c) && (PROTECTED_POLICY_FILE_RE.test(c) || policyBasename)) return true;
  // Interpreters only for the policy file / seal themselves (reading an agent
  // definition with `node -e` is a common legitimate diagnostic).
  if (NARROW_INTERPRETER_RE.test(c) && (policyBasename || prefsSeal)) return true;
  return false;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface WorkspaceRootVerdict {
  ok: boolean;
  /** human-readable reason, present only when ok is false */
  reason?: string;
}

/**
 * Reject a workspace root that would make the boundary gate meaningless —
 * every in-root check in this file is only as strong as the root itself.
 * Registering an agent with `workspaceRoot` set to `$HOME` (or the app's own
 * home dir) means the "jail" contains the agent's own generated run scripts
 * (`~/.shelly/agents/*.sh`), Codex auth, and `.ssh` — the agent could rewrite
 * its own script and the gate would never see it, since everything it
 * touches is "in-root" by definition. Fable5 review 2026-08-25; see
 * DEFERRED.md's 2026-08-10 Hermes dual-review entry, A-1..A-5 note.
 *
 * `homePaths` should include both the JS-visible home path and any known
 * real/alias equivalents (Android's app-private home resolves through more
 * than one string depending on caller — see CLAUDE.md's adb `$HOME` note).
 */
export function validateWorkspaceRoot(root: string, homePaths: string[] = []): WorkspaceRootVerdict {
  const trimmed = (root ?? '').trim();
  if (!trimmed || trimmed === '~' || trimmed === '$HOME') {
    return { ok: false, reason: 'workspace root cannot be empty or the home directory itself' };
  }
  const normalized = normalizePath(trimmed).replace(/\/$/, '');
  if (!normalized || normalized === '/') {
    return { ok: false, reason: 'workspace root cannot be the filesystem root' };
  }
  for (const home of homePaths) {
    const normHome = normalizePath(home).replace(/\/$/, '');
    if (normHome && normalized === normHome) {
      return { ok: false, reason: 'workspace root cannot be the app home directory' };
    }
  }
  // Adversarial review 2026-08-25: `/storage/self/primary` is Android's
  // standard per-uid symlink alias to the same location as `/sdcard` and
  // `/storage/emulated/<uid>` — without it, registering that exact string
  // would defeat this whole check.
  if (
    normalized === '/sdcard' ||
    normalized === '/storage/self/primary' ||
    /^\/storage\/emulated\/\d+$/.test(normalized)
  ) {
    return { ok: false, reason: 'workspace root cannot be the entire external storage root' };
  }
  const segments = normalized.split('/');
  // A prefix, not a name: .shelly-runtime holds the CLI binaries agents run, and
  // .shelly-ssl, .shelly-agent-driver.js and the rest sit beside it.
  if (segments.some((seg) => seg.startsWith('.shelly') || seg === '.codex' || seg === '.ssh')) {
    return { ok: false, reason: 'workspace root cannot be inside .shelly*, .codex, or .ssh' };
  }
  return { ok: true };
}
