/**
 * lib/capability-envelope.ts — CAP-001 / SECRET-001 / HTTP-001 pure core.
 *
 * Phase 0 「床/substrate」of the L1/L2 Capability Catalog
 * (docs/superpowers/specs/2026-07-01-l1-l2-capability-catalog.md §3/§4). This is
 * the OFFLINE-TESTABLE brain of the capability broker; the runtime broker
 * (scripts/shelly-capability-broker.js) mirrors the constants below (the
 * `capability-broker-parity.test.ts` keeps them in lock-step, matching the
 * existing shelly-agent-driver asset-parity pattern).
 *
 * Strangler migration (§1/§8.2): the live `.sh` egress path stays green. The
 * broker is opt-in behind SHELLY_CAP_BROKER=1 and is inserted at the single
 * choke point every backend already funnels through (http_post_json /
 * http_get_text in agent-executor.ts). Nothing here changes behaviour unless the
 * flag is set.
 *
 * Three primitives, one seam:
 *  - HTTP-001: egress allowlist — no skill gets `*`; non-allowlist hosts gate.
 *  - SECRET-001: secret-by-reference — a skill passes an opaque `auth_ref`, never
 *    a value, and a ref is BOUND to exactly one host (a Perplexity ref can only
 *    authenticate api.perplexity.ai, so a mis-routed URL cannot exfiltrate it).
 *  - CAP-001: budget / loop-limit / redacted audit / taint-aware structural rule.
 */
import { redactSecrets } from '@/lib/redact-secrets';
import type { SocialConnectorMeta } from '@/store/types';

/**
 * SECRET-001. An opaque handle a skill/backend passes to the broker. The broker
 * resolves `envVar` from ~/.shelly/agents/.env INSIDE itself and injects `header`
 * — the raw value never returns to the calling shell (the /proc same-uid leak the
 * spec §4.4 closes). A ref is bound to a single `host`: the broker refuses to
 * spend it against any other host, so a tainted/mis-built URL cannot redirect the
 * secret to an attacker.
 */
export interface AuthRefSpec {
  /** the opaque handle the skill passes (e.g. "perplexity") */
  ref: string;
  /** the .env variable the broker reads inside itself; never surfaced */
  envVar: string;
  /** header name the broker injects (e.g. "Authorization") */
  header: string;
  /** value prefix (e.g. "Bearer "); "" for bare-value headers like x-goog-api-key */
  scheme: string;
  /** the ONLY host this ref may authenticate to */
  host: string;
}

/**
 * The known secret references. Mirrors the concrete backends in
 * agent-executor.ts (perplexity / gemini-api / cerebras / groq). Each is bound to
 * its single upstream host. Keep in sync with the broker's AUTH_REFS.
 */
export const AUTH_REFS: Readonly<Record<string, AuthRefSpec>> = Object.freeze({
  perplexity: { ref: 'perplexity', envVar: 'PERPLEXITY_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.perplexity.ai' },
  gemini: { ref: 'gemini', envVar: 'GEMINI_API_KEY', header: 'x-goog-api-key', scheme: '', host: 'generativelanguage.googleapis.com' },
  cerebras: { ref: 'cerebras', envVar: 'CEREBRAS_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.cerebras.ai' },
  groq: { ref: 'groq', envVar: 'GROQ_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.groq.com' },
});

/**
 * HTTP-001. Hosts an autonomous run may reach WITHOUT a human approval gate: the
 * curated model/search backends, loopback (local llama-server), and the
 * llama.cpp release infrastructure the on-device installer pulls from. Everything
 * else (user webhooks, arbitrary URLs a skill constructs) is non-allowlist and
 * must pass the approval gate — matching today's webhook behaviour, generalised.
 */
export const EGRESS_ALLOWLIST: readonly string[] = Object.freeze([
  'api.perplexity.ai',
  'generativelanguage.googleapis.com',
  'api.cerebras.ai',
  'api.groq.com',
  'api.github.com', // llama.cpp latest-release lookup
  'objects.githubusercontent.com', // GitHub release asset CDN
  'github.com', // GitHub release download redirects
  '127.0.0.1', // loopback local LLM
  'localhost',
]);

/** Loopback hosts are the only ones allowed over plain http. */
export const LOOPBACK_HOSTS: readonly string[] = Object.freeze(['127.0.0.1', 'localhost']);

/**
 * Social-connector host binding (2026-07-22) — the THIRD egress model, next to
 * the fixed EGRESS_ALLOWLIST (autonomous no-approval spend) and the fixed
 * 4-entry AUTH_REFS (each known service bound to exactly one host, both
 * deliberately UNCHANGED by this feature): dynamic, user-registered
 * connectors, each bound to whatever single host the user's connector
 * declares (fixed for discord/slack/telegram/bluesky, user-chosen for
 * mastodon/misskey/wordpress).
 *
 * A connector's own declared host is definitionally its ONLY allowed target —
 * this is the security boundary: a connector registered for mastodon.social's
 * token can never be spent against any other host, mirroring AUTH_REFS'
 * ref→host binding for the fixed services. Pure and case-insensitive; empty
 * hosts never match (fail-closed).
 */
export function isSocialConnectorHostAllowed(
  connector: Pick<SocialConnectorMeta, 'host'>,
  host: string,
): boolean {
  const declared = (connector.host || '').trim().toLowerCase();
  const candidate = (host || '').trim().toLowerCase();
  if (!declared || !candidate) return false;
  return declared === candidate;
}

/** Extract a lowercased hostname from a URL, or null if unparseable. */
export function hostFromUrl(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host);
}

export function isAllowlistedHost(host: string): boolean {
  return EGRESS_ALLOWLIST.includes(host);
}

/**
 * The configured remote local-LLM endpoint's secret reference (executor v77).
 * Declared BESIDE AUTH_REFS, never inside it: an AUTH_REFS ref
 * has one fixed host (and the api-call authoring UI lists AUTH_REFS), while
 * this ref is bound to the origin of LOCAL_LLM_URL, which the broker reads from
 * the same agents key file as the secret. Only a request to that exact origin
 * may spend LOCAL_LLM_API_KEY. Keep in sync with the broker (parity-tested).
 */
export const LOCAL_LLM_AUTH_REF = Object.freeze({
  ref: 'local-llm',
  envVar: 'LOCAL_LLM_API_KEY',
  header: 'Authorization',
  scheme: 'Bearer ',
  endpointEnvVar: 'LOCAL_LLM_URL',
} as const);

/** IPv4 dotted quad -> 4 octets, else null. */
function ipv4Octets(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.some((n) => n > 255) ? null : o;
}

/** IPv6 text (no brackets, no zone) -> 8 16-bit words, else null. */
function ipv6Words(text: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(text) || !text.includes(':')) return null;
  let head = text;
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const v4 = text.slice(lastColon + 1);
  if (v4.includes('.')) {
    const o = ipv4Octets(v4);
    if (!o) return null;
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    head = text.slice(0, lastColon + 1);
    if (/[^:]:$/.test(head)) head = head.slice(0, -1);
  }
  const parts = head.split('::');
  if (parts.length > 2) return null;
  const parse = (s: string) => (s === '' ? [] : s.split(':').map((w) => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN)));
  const left = parse(parts[0]);
  const right = parts.length === 2 ? parse(parts[1]).concat(tail) : [];
  const leftAll = parts.length === 2 ? left : left.concat(tail);
  if (leftAll.concat(right).some((w) => Number.isNaN(w))) return null;
  const fill = 8 - leftAll.length - right.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  return leftAll.concat(new Array(fill).fill(0), right);
}

export type IpClass = 'loopback' | 'unspecified' | 'private' | 'special' | 'public';

function classifyIpv4(o: number[]): IpClass {
  if (o[0] === 127) return 'loopback';
  if (o[0] === 0) return 'unspecified';
  if (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127)) return 'private';
  if ((o[0] === 169 && o[1] === 254) || o[0] >= 224) return 'special';
  return 'public';
}

/**
 * Class of an IP literal (IPv4, or IPv6 in any spelling: compressed, expanded,
 * IPv4-mapped / -compatible / NAT64 classify by their embedded IPv4), or null
 * for a name. Mirrors the broker (parity-tested).
 */
export function ipClass(host: string): IpClass | null {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  const o = ipv4Octets(h);
  if (o) return classifyIpv4(o);
  const w = ipv6Words(h);
  if (!w) return null;
  const zero = (from: number, to: number) => w.slice(from, to).every((x) => x === 0);
  const embedded = () => classifyIpv4([w[6] >> 8, w[6] & 255, w[7] >> 8, w[7] & 255]);
  if (zero(0, 8)) return 'unspecified';
  if (zero(0, 7) && w[7] === 1) return 'loopback';
  if (zero(0, 5) && (w[5] === 0xffff || w[5] === 0)) return embedded();
  if (w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6)) return embedded();
  if ((w[0] & 0xfe00) === 0xfc00) return 'private';
  if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xff00) === 0xff00) return 'special';
  return 'public';
}

/**
 * Private-network hosts (RFC 1918, the CGNAT range a tailnet uses, IPv6 ULA, a
 * *.ts.net name, a single-label LAN/MagicDNS name). Only the configured
 * local-LLM endpoint may use plain http, and only on such a host (a name is
 * re-checked on its resolved addresses by the broker).
 */
export function isPrivateNetworkHost(host: string): boolean {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  const c = ipClass(h);
  if (c) return c === 'private';
  if (/^[\d.]+$/.test(h)) return false;
  if (/\.ts\.net$/.test(h)) return /^[a-z0-9.-]+$/.test(h);
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(h);
}

/**
 * The configured remote local-LLM endpoint, or null when unset, unparseable,
 * not http(s), carrying credentials, or loopback (the on-device server never
 * uses the ref).
 */
export function localLlmEndpoint(endpointText: string | null | undefined): { origin: string; host: string; protocol: string } | null {
  const text = String(endpointText || '').trim();
  if (!text) return null;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host || isLoopbackHost(host) || isLoopbackAlias(host)) return null;
  return { origin: u.origin, host, protocol: u.protocol };
}

/** This device under any spelling (localhost, *.localhost, loopback / unspecified
 *  addresses incl. IPv4-mapped forms); never a remote local-LLM endpoint. */
export function isLoopbackAlias(host: string): boolean {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || /\.localhost$/.test(h)) return true;
  const c = ipClass(h);
  return c === 'loopback' || c === 'unspecified';
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function classifyLocalLlmEgress(
  url: string,
  host: string,
  scheme: string,
  tainted: boolean,
  endpointText: string | null | undefined,
): EgressVerdict {
  const ref = LOCAL_LLM_AUTH_REF.ref;
  const signals: EgressSignal[] = ['secret-spend'];
  const endpoint = localLlmEndpoint(endpointText);
  if (!endpoint) {
    signals.push('ref-host-mismatch');
    return { decision: 'deny', reason: `auth_ref "${ref}" has no configured remote endpoint (${LOCAL_LLM_AUTH_REF.endpointEnvVar})`, signals };
  }
  if (originOf(url) !== endpoint.origin) {
    signals.push('ref-host-mismatch');
    return { decision: 'deny', reason: `auth_ref "${ref}" is bound to ${endpoint.origin}, not ${host}`, signals };
  }
  if (scheme !== 'https:' && !(scheme === 'http:' && isPrivateNetworkHost(host))) {
    return { decision: 'deny', reason: `insecure scheme ${scheme} for host ${host}`, signals: ['insecure-scheme'] };
  }
  // Hard deny, not approve: no approval flag may let a tainted run spend this key.
  if (tainted) {
    signals.push('tainted', 'tainted-secret-spend');
    return { decision: 'deny', reason: `a tainted run may not spend "${ref}" (the remote local-LLM key)`, signals };
  }
  return { decision: 'allow', reason: `host ${host} is the configured local-LLM endpoint`, signals };
}

export type EgressDecision =
  | 'allow' // allowlisted host (and, if a secret is spent, host matches its ref binding)
  | 'approve' // non-allowlist host: human approval required, never auto
  | 'deny'; // structurally forbidden (bad URL / secret bound to a different host)

export type EgressSignal =
  | 'non-allowlist-host' // destination is not on the egress allowlist
  | 'secret-spend' // an auth_ref (secret) is being used on this request
  | 'tainted' // this run consumed untrusted input (§4 taint tracking)
  | 'ref-host-mismatch' // an auth_ref was spent against a host it is not bound to
  | 'insecure-scheme' // non-loopback plaintext / unparseable URL
  | 'tainted-secret-spend'; // untrusted input + a live secret, even to an allowlisted, correctly-bound host

export interface EgressVerdict {
  decision: EgressDecision;
  reason: string;
  signals: EgressSignal[];
}

/**
 * CAP-001 §4.3 — the single structural rule that cuts the exfil trifecta:
 *   a tainted run may not "spend a secret" or "send to a non-allowlist host"
 *   without a human approval.
 * We implement it as a classifier the broker consults before every egress:
 *  - Unparseable URL, or non-loopback plaintext → deny.
 *  - A secret (auth_ref) may only be spent against its bound host → else deny.
 *    This is a HARD deny (not approve): a Perplexity key must never leave for any
 *    host but api.perplexity.ai, regardless of what a human might click.
 *  - Non-allowlist host → approve (human gate); loud when a secret or taint is
 *    also present (the trifecta case).
 *  - Tainted input plus a live secret, even against an allowlisted and
 *    correctly-bound host → approve. Host-binding only guards WHERE a secret
 *    can go, not WHAT gets said with it — untrusted content could still direct
 *    the agent to spend a legitimate secret on an attacker-chosen payload at a
 *    legitimate destination (e.g. a poisoned notification tricking the agent
 *    into posting attacker text to our own Slack webhook).
 *  - Allowlist host with no boundary signal → allow.
 */
export function classifyEgress(opts: {
  url: string;
  authRef?: string | null;
  tainted?: boolean;
  /** LOCAL_LLM_URL from the agents key file; consulted only for the local-llm ref */
  localLlmEndpoint?: string | null;
}): EgressVerdict {
  const signals: EgressSignal[] = [];
  const host = hostFromUrl(opts.url);
  const authRef = opts.authRef || null;
  const tainted = opts.tainted === true;

  let scheme: string | null = null;
  try {
    scheme = new URL(opts.url).protocol;
  } catch {
    scheme = null;
  }

  if (!host || scheme === null) {
    return { decision: 'deny', reason: 'unparseable URL', signals: ['insecure-scheme'] };
  }
  if (authRef === LOCAL_LLM_AUTH_REF.ref) {
    return classifyLocalLlmEgress(opts.url, host, scheme, tainted, opts.localLlmEndpoint);
  }
  // Only loopback may use plaintext http; every remote host must be https.
  if (scheme !== 'https:' && !(scheme === 'http:' && isLoopbackHost(host))) {
    return { decision: 'deny', reason: `insecure scheme ${scheme} for host ${host}`, signals: ['insecure-scheme'] };
  }

  if (authRef) {
    signals.push('secret-spend');
    const spec = AUTH_REFS[authRef];
    if (!spec) {
      return { decision: 'deny', reason: `unknown auth_ref "${authRef}"`, signals };
    }
    if (host !== spec.host) {
      signals.push('ref-host-mismatch');
      return {
        decision: 'deny',
        reason: `auth_ref "${authRef}" is bound to ${spec.host}, not ${host}`,
        signals,
      };
    }
  }
  if (tainted) signals.push('tainted');

  if (!isAllowlistedHost(host)) {
    signals.push('non-allowlist-host');
    return {
      decision: 'approve',
      reason: `host ${host} is not on the egress allowlist`,
      signals,
    };
  }

  // Trifecta case even on an allowlisted, correctly-bound host: untrusted input
  // (taint) plus a live secret means the CONTENT of the request — not just its
  // destination — may be attacker-directed (e.g. a poisoned notification
  // tricking the agent into posting attacker-chosen text to a legitimate,
  // allowlisted Slack webhook using our own valid key). The host-binding check
  // above only guards where a secret can go, not what gets said with it.
  if (tainted && authRef) {
    signals.push('tainted-secret-spend');
    return {
      decision: 'approve',
      reason: `tainted input plus a live secret ("${authRef}") to ${host} requires human approval`,
      signals,
    };
  }

  return {
    decision: 'allow',
    reason: `host ${host} is allowlisted`,
    signals,
  };
}

/** CAP-001 budget — a run's egress is capped in both call count and wall time. */
export interface EnvelopeBudget {
  maxCalls: number;
  maxWallMs: number;
}

export const DEFAULT_BUDGET: EnvelopeBudget = Object.freeze({
  maxCalls: 40,
  maxWallMs: 10 * 60 * 1000,
});

export interface BudgetState {
  /** egress calls already made in this run (before the current one) */
  calls: number;
  /** epoch ms the run's envelope was opened */
  startedAtMs: number;
}

export interface BudgetVerdict {
  ok: boolean;
  reason?: string;
}

/** Fail-closed budget check: the NEXT call is only allowed if it stays in-budget. */
export function checkBudget(state: BudgetState, budget: EnvelopeBudget, nowMs: number): BudgetVerdict {
  if (state.calls >= budget.maxCalls) {
    return { ok: false, reason: `call budget exhausted (${state.calls}/${budget.maxCalls})` };
  }
  const elapsed = nowMs - state.startedAtMs;
  if (elapsed >= budget.maxWallMs) {
    return { ok: false, reason: `wall-time budget exhausted (${elapsed}ms/${budget.maxWallMs}ms)` };
  }
  return { ok: true };
}

/**
 * CAP-001 redacted audit. One line per egress attempt. Never carries a secret
 * value: only the auth_ref NAME, the host/path, and the verdict. `redactSecrets`
 * is applied to free-text fields (reason, error) as defence-in-depth in case an
 * upstream error body echoes a token.
 */
export interface EgressAuditEntry {
  ts: string;
  kind: 'http.request';
  method: string;
  host: string;
  path: string;
  authRef: string | null;
  tainted: boolean;
  decision: EgressDecision;
  signals: EgressSignal[];
  status?: number;
  ok?: boolean;
  reason?: string;
}

export function buildEgressAudit(opts: {
  ts: string;
  method: string;
  url: string;
  authRef?: string | null;
  tainted?: boolean;
  verdict: EgressVerdict;
  status?: number;
  ok?: boolean;
}): EgressAuditEntry {
  let host = '';
  let path = '';
  try {
    const u = new URL(opts.url);
    host = u.hostname.toLowerCase();
    path = u.pathname; // query dropped on purpose (may carry a key, e.g. ?key=…)
  } catch {
    host = '<unparseable>';
    path = '';
  }
  return {
    ts: opts.ts,
    kind: 'http.request',
    method: (opts.method || 'GET').toUpperCase(),
    host,
    path,
    authRef: opts.authRef || null,
    tainted: opts.tainted === true,
    decision: opts.verdict.decision,
    signals: opts.verdict.signals,
    status: opts.status,
    ok: opts.ok,
    reason: String(redactSecrets(opts.verdict.reason)),
  };
}
