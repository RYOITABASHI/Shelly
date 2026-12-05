#!/usr/bin/env node
/*
 * shelly-capability-broker.js — CAP-001 / SECRET-001 / HTTP-001 / FS-001 /
 * EXEC-001 runtime broker.
 *
 * Phase 0 「床」of the L1/L2 Capability Catalog
 * (docs/superpowers/specs/2026-07-01-l1-l2-capability-catalog.md). The generated
 * agent .sh funnels every secret-bearing remote request through http_post_json;
 * when SHELLY_CAP_BROKER=1 that function delegates the actual send to this broker
 * instead of building `Authorization: Bearer $KEY` inline. The broker:
 *   - HTTP-001: enforces the egress allowlist; a non-allowlist host is fail-closed
 *     (blocked) unless --approved 1 was passed by an already-approved call site,
 *     OR (2026-07-17 follow-up, docs/superpowers/DEFERRED.md "Capability broker
 *     Phase 0") the caller supplied --approval-dir/--approval-reply-dir/
 *     --agent-id/--run-id, in which case a BARE non-allowlist-host verdict (no
 *     auth_ref attached — see requestHostApproval's doc comment for why the
 *     tainted-secret-spend 'approve' case is deliberately excluded) triggers a
 *     mid-run human approval: a nonce-bound request file is written, a native
 *     surface shows an Allow/Deny notification, and this process polls a bounded
 *     timeout for a matching reply before either proceeding (single request only
 *     — never "this host for the rest of the run") or failing closed exactly as
 *     before.
 *   - SECRET-001: resolves an opaque --auth-ref to a real header by reading the
 *     .env file ITSELF; the raw value never returns to the shell or rides in argv.
 *     A ref is bound to one host, so a mis-routed URL cannot exfiltrate the key.
 *   - CAP-001: enforces a per-run call/wall-time budget, and appends a REDACTED
 *     audit line per attempt (host/path/ref-name/verdict/status — never the value).
 *
 * The classification constants below MIRROR lib/capability-envelope.ts; the
 * capability-broker-parity test keeps them in lock-step (same pattern as the
 * shelly-agent-driver asset parity guard).
 *
 * Exit codes (distinct from the http_post_json 0/22/23 contract this preserves):
 *   0   success (HTTP <400)
 *   22  permanent HTTP failure (4xx other than 429)
 *   23  transient HTTP failure (429 / 5xx / network / timeout)
 *   40  denied by policy (bad URL / secret bound to another host)
 *   41  non-allowlist host requires approval (fail-closed; not pre-approved)
 *   42  budget exhausted
 *   43  auth_ref could not be resolved (missing/empty secret, or the secrets
 *       file failed the SECRET-001 permission check — see
 *       checkSecretFilePermissions)
 *   44  usage error
 *   45  scoped.fs denied or failed
 *   46  workspace.exec denied
 *   (http.fetch-text: 40 on a tainted run, 42 when no URL fits the budget,
 *   0 otherwise, also when a page could not be read; see runFetchText)
 *   127 internal error
 */

'use strict';

const fs = require('fs');
const http = require('http');
const dns = require('dns');
const net = require('net');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

// ---------------------------------------------------------------------------
// Mirror of lib/capability-envelope.ts — keep in sync (parity-tested).
// ---------------------------------------------------------------------------

const AUTH_REFS = {
  perplexity: { envVar: 'PERPLEXITY_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.perplexity.ai' },
  gemini: { envVar: 'GEMINI_API_KEY', header: 'x-goog-api-key', scheme: '', host: 'generativelanguage.googleapis.com' },
  cerebras: { envVar: 'CEREBRAS_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.cerebras.ai' },
  groq: { envVar: 'GROQ_API_KEY', header: 'Authorization', scheme: 'Bearer ', host: 'api.groq.com' },
};

// The configured remote local-LLM endpoint (executor v77). Declared
// BESIDE AUTH_REFS, never inside it: AUTH_REFS refs each have one fixed host,
// while this ref is bound to the origin of LOCAL_LLM_URL, read by the broker
// itself from the same agents key file it reads the secret from (never from a
// caller argument). Only a request to that exact origin may spend
// LOCAL_LLM_API_KEY, and only that request treats the host as allowlisted.
const LOCAL_LLM_AUTH_REF = {
  ref: 'local-llm',
  envVar: 'LOCAL_LLM_API_KEY',
  header: 'Authorization',
  scheme: 'Bearer ',
  endpointEnvVar: 'LOCAL_LLM_URL',
};

const EGRESS_ALLOWLIST = [
  'api.perplexity.ai',
  'generativelanguage.googleapis.com',
  'api.cerebras.ai',
  'api.groq.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'github.com',
  '127.0.0.1',
  'localhost',
];

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost'];

const DEFAULT_BUDGET = { maxCalls: 40, maxWallMs: 10 * 60 * 1000 };

const EXIT = {
  OK: 0,
  HTTP_PERMANENT: 22,
  HTTP_TRANSIENT: 23,
  DENY: 40,
  APPROVAL_REQUIRED: 41,
  BUDGET: 42,
  NO_SECRET: 43,
  USAGE: 44,
  FS_DENY: 45,
  EXEC_DENY: 46,
  INTERNAL: 127,
};

// Redaction for the free-text `reason`/error fields (defence-in-depth in case an
// upstream error body echoes a token). Mirrors lib/redact-secrets.ts's shape.
const REDACT_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /\bgsk_[A-Za-z0-9_-]{20,}\b/g,
  /\bcsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
];

function redact(text) {
  let out = String(text == null ? '' : text);
  for (const p of REDACT_PATTERNS) out = out.replace(p, '<redacted>');
  return out;
}

function hostFromUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_) {
    return null;
  }
}

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.indexOf(host) !== -1;
}

function isAllowlistedHost(host) {
  return EGRESS_ALLOWLIST.indexOf(host) !== -1;
}

/** IPv6 text (no brackets, no zone) -> 8 16-bit words, else null. Pure. */
function ipv6Words(text) {
  if (!/^[0-9a-f:.]+$/.test(text) || text.indexOf(':') === -1) return null;
  let head = text;
  let tail = [];
  const lastColon = text.lastIndexOf(':');
  const v4 = text.slice(lastColon + 1);
  if (v4.indexOf('.') !== -1) {
    const o = ipv4Octets(v4);
    if (!o) return null;
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    head = text.slice(0, lastColon + 1);
    if (/[^:]:$/.test(head)) head = head.slice(0, -1);
  }
  const parts = head.split('::');
  if (parts.length > 2) return null;
  const parse = (s) => (s === '' ? [] : s.split(':').map((w) => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN)));
  const left = parse(parts[0]);
  const right = parts.length === 2 ? parse(parts[1]).concat(tail) : [];
  const leftAll = parts.length === 2 ? left : left.concat(tail);
  if (leftAll.concat(right).some((w) => Number.isNaN(w))) return null;
  const fill = 8 - leftAll.length - right.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  return leftAll.concat(new Array(fill).fill(0), right);
}

function classifyIpv4(o) {
  if (o[0] === 127) return 'loopback';
  if (o[0] === 0) return 'unspecified';
  if (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127)) return 'private';
  if ((o[0] === 169 && o[1] === 254) || o[0] >= 224) return 'special';
  return 'public';
}

/**
 * 'loopback' | 'unspecified' | 'private' | 'special' | 'public' for an IP
 * literal (IPv4, or IPv6 in any spelling: compressed, expanded, IPv4-mapped /
 * -compatible / NAT64 classify by their embedded IPv4), or null for a name.
 * Pure.
 */
function ipClass(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  const o = ipv4Octets(h);
  if (o) return classifyIpv4(o);
  const w = ipv6Words(h);
  if (!w) return null;
  const zero = (from, to) => w.slice(from, to).every((x) => x === 0);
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
 * Hosts on a private network (RFC 1918, the CGNAT range a tailnet uses, IPv6
 * ULA, a *.ts.net name, a single-label LAN/MagicDNS name). Only the configured
 * local-LLM endpoint may use plain http, and only on such a host (a name is
 * re-checked on its resolved addresses by the broker). Pure.
 */
function isPrivateNetworkHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  const c = ipClass(h);
  if (c) return c === 'private';
  if (/^[\d.]+$/.test(h)) return false;
  if (/\.ts\.net$/.test(h)) return /^[a-z0-9.-]+$/.test(h);
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(h);
}

/**
 * This device under any spelling (localhost, *.localhost, 127.0.0.0/8, ::1,
 * the unspecified address, IPv4-mapped forms): never a remote local-LLM
 * endpoint, so the key is never sent there. Pure.
 */
function isLoopbackAlias(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || /\.localhost$/.test(h)) return true;
  const c = ipClass(h);
  return c === 'loopback' || c === 'unspecified';
}

/**
 * The configured remote local-LLM endpoint as { origin, host, protocol }, or
 * null when it is unset, unparseable, not http(s), carries credentials, or is
 * loopback (the on-device server never uses the ref). Pure.
 */
function localLlmEndpoint(endpointText) {
  const text = String(endpointText || '').trim();
  if (!text) return null;
  let u;
  try {
    u = new URL(text);
  } catch (_) {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host || isLoopbackHost(host) || isLoopbackAlias(host)) return null;
  return { origin: u.origin, host: host, protocol: u.protocol };
}

/** Origin of a URL ('' if unparseable). */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (_) {
    return '';
  }
}

/**
 * The CAP-001 §4.3 structural rule. Returns { decision, reason, signals }.
 *   decision: 'allow' | 'approve' | 'deny'
 *
 * Tainted input plus a live secret, even against an allowlisted and
 * correctly-bound host, also requires approval: host-binding only guards
 * WHERE a secret can go, not WHAT gets said with it — untrusted content could
 * still direct the agent to spend a legitimate secret on an attacker-chosen
 * payload at a legitimate destination (e.g. a poisoned notification tricking
 * the agent into posting attacker text to our own Slack webhook).
 */
function classifyEgress(url, authRef, tainted, localLlmEndpointText) {
  const signals = [];
  const host = hostFromUrl(url);
  let scheme = null;
  try {
    scheme = new URL(url).protocol;
  } catch (_) {
    scheme = null;
  }
  if (!host || scheme === null) {
    return { decision: 'deny', reason: 'unparseable URL', signals: ['insecure-scheme'] };
  }
  if (authRef === LOCAL_LLM_AUTH_REF.ref) {
    return classifyLocalLlmEgress(url, host, scheme, tainted, localLlmEndpointText);
  }
  if (scheme !== 'https:' && !(scheme === 'http:' && isLoopbackHost(host))) {
    return { decision: 'deny', reason: 'insecure scheme ' + scheme + ' for host ' + host, signals: ['insecure-scheme'] };
  }
  if (authRef) {
    signals.push('secret-spend');
    const spec = AUTH_REFS[authRef];
    if (!spec) {
      return { decision: 'deny', reason: 'unknown auth_ref "' + authRef + '"', signals: signals };
    }
    if (host !== spec.host) {
      signals.push('ref-host-mismatch');
      return { decision: 'deny', reason: 'auth_ref "' + authRef + '" is bound to ' + spec.host + ', not ' + host, signals: signals };
    }
  }
  if (tainted) signals.push('tainted');
  if (!isAllowlistedHost(host)) {
    signals.push('non-allowlist-host');
    return { decision: 'approve', reason: 'host ' + host + ' is not on the egress allowlist', signals: signals };
  }
  if (tainted && authRef) {
    signals.push('tainted-secret-spend');
    return { decision: 'approve', reason: 'tainted input plus a live secret "' + authRef + '" to ' + host + ' requires human approval', signals: signals };
  }
  return { decision: 'allow', reason: 'host ' + host + ' is allowlisted', signals: signals };
}

/**
 * classifyEgress for the `local-llm` ref: deny unless the request goes to the
 * origin of the configured endpoint (scheme, host and port), with plain http
 * only on a private-network host. A matching request is treated like an
 * allowlisted, correctly-bound one, including the tainted-secret-spend rule.
 */
function classifyLocalLlmEgress(url, host, scheme, tainted, localLlmEndpointText) {
  const ref = LOCAL_LLM_AUTH_REF.ref;
  const signals = ['secret-spend'];
  const endpoint = localLlmEndpoint(localLlmEndpointText);
  if (!endpoint) {
    signals.push('ref-host-mismatch');
    return { decision: 'deny', reason: 'auth_ref "' + ref + '" has no configured remote endpoint (' + LOCAL_LLM_AUTH_REF.endpointEnvVar + ')', signals: signals };
  }
  if (originOf(url) !== endpoint.origin) {
    signals.push('ref-host-mismatch');
    return { decision: 'deny', reason: 'auth_ref "' + ref + '" is bound to ' + endpoint.origin + ', not ' + host, signals: signals };
  }
  if (scheme !== 'https:' && !(scheme === 'http:' && isPrivateNetworkHost(host))) {
    return { decision: 'deny', reason: 'insecure scheme ' + scheme + ' for host ' + host, signals: ['insecure-scheme'] };
  }
  // Hard deny, not approve: --approved must never let a tainted run spend this
  // key (the executor refuses it before the broker too).
  if (tainted) {
    signals.push('tainted');
    signals.push('tainted-secret-spend');
    return { decision: 'deny', reason: 'a tainted run may not spend "' + ref + '" (the remote local-LLM key)', signals: signals };
  }
  return { decision: 'allow', reason: 'host ' + host + ' is the configured local-LLM endpoint', signals: signals };
}

const LOCAL_LLM_DNS_TIMEOUT_MS = 10000;

/** A resolved private-network address (never loopback). Pure. */
function isPrivateAddress(address) {
  return ipClass(address) === 'private';
}

/**
 * An address the local-llm key may go to (DNS answers and IP literals alike):
 * never loopback / unspecified / link-local / multicast (another app on the
 * device could be listening on loopback); over plain http, also private. Pure.
 */
function isAcceptableLocalLlmAddress(address, plaintext) {
  const c = ipClass(address);
  if (c !== 'private' && c !== 'public') return false;
  return plaintext ? c === 'private' : true;
}

/**
 * local-llm requests to a NAME (not an IP literal): resolve it, require every
 * address to be acceptable (isAcceptableLocalLlmAddress: never loopback; over
 * plain http, private), then connect to the checked address only (no second
 * lookup; TLS still verifies the name). cb(errReason, lookupFn|null). An IP
 * literal was already checked by classifyEgress: cb(null, null).
 */
function pinLocalLlmHost(url, cb) {
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    return cb('unparseable URL', null);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const plaintext = u.protocol === 'http:';
  if (net.isIP(host)) {
    return isAcceptableLocalLlmAddress(host, plaintext) ? cb(null, null) : cb(host + ' is not an address the remote local-LLM key may be sent to', null);
  }
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cb('resolving ' + host + ' timed out', null);
  }, LOCAL_LLM_DNS_TIMEOUT_MS);
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (err || !Array.isArray(addrs) || !addrs.length) return cb('cannot resolve ' + host, null);
    for (const entry of addrs) {
      if (!isAcceptableLocalLlmAddress(entry.address, plaintext)) {
        return cb(
          plaintext
            ? host + ' resolves to a non-private or loopback address; plain http needs a private-network endpoint (use https)'
            : host + ' resolves to a ' + (ipClass(entry.address) || 'non-IP') + ' address; the remote local-LLM key is only sent to a private or public address',
          null,
        );
      }
    }
    const pinned = addrs[0];
    cb(null, (_h, opts, done) => {
      if (typeof opts === 'function') done = opts;
      if (opts && opts.all) return done(null, [{ address: pinned.address, family: pinned.family }]);
      return done(null, pinned.address, pinned.family);
    });
  });
}

// ---------------------------------------------------------------------------
// Human-facing diagnostic messages (2026-07-17 follow-up,
// docs/superpowers/DEFERRED.md "Capability broker Phase 0" — "policy deny /
// budget 超過の診断表示改善"). classifyEgress/checkBudget above are NOT
// modified by this follow-up (per the task's explicit constraint): these
// functions are read-only interpreters of their existing
// {decision, reason, signals} / {ok, reason} output. They translate the
// terse structural signal names into a stable, greppable category plus a
// plain-language sentence, so a run-log reader can tell WHICH check failed
// (bad scheme? unknown ref? wrong host for this ref? non-allowlisted
// destination? tainted content spending a live secret?) without parsing
// classifyEgress's short reason string, and so a budget-exceeded message
// carries the run's actual configured limits and actual usage instead of a
// bare "budget exhausted".
// ---------------------------------------------------------------------------

function describeDenySignal(verdict, authRef) {
  const signals = verdict.signals || [];
  if (signals.indexOf('insecure-scheme') !== -1) {
    return {
      category: 'insecure-scheme',
      explanation: 'the request URL is not https (or http to loopback) — only encrypted egress is permitted',
    };
  }
  if (signals.indexOf('tainted-secret-spend') !== -1) {
    return {
      category: 'tainted-secret-spend',
      explanation: 'auth_ref "' + (authRef || '') + '" may never be spent by a tainted (untrusted-input) run',
    };
  }
  if (signals.indexOf('ref-host-mismatch') !== -1) {
    return {
      category: 'auth-ref-host-mismatch',
      explanation:
        'auth_ref "' +
        (authRef || '') +
        '" is bound to a single fixed host and this request targets a different one — a secret can never follow a mis-routed URL',
    };
  }
  if (authRef && signals.indexOf('secret-spend') !== -1) {
    return {
      category: 'unknown-auth-ref',
      explanation: 'auth_ref "' + authRef + '" is not a recognized secret reference',
    };
  }
  return { category: 'policy-denied', explanation: 'the request failed a structural policy check' };
}

function describeApproveSignal(verdict, authRef) {
  const signals = verdict.signals || [];
  if (signals.indexOf('tainted-secret-spend') !== -1) {
    return {
      category: 'tainted-secret-spend',
      explanation:
        'this request combines untrusted (tainted) input with a live secret ("' +
        (authRef || '') +
        '") — even on an allowlisted, correctly-bound host, spending a real API key on attacker-influenced content always requires a human to approve, with no mid-run auto-approval path',
    };
  }
  if (signals.indexOf('non-allowlist-host') !== -1) {
    return {
      category: 'non-allowlist-host',
      explanation: 'the destination host is not on the egress allowlist and needs a human to allow it for this one request',
    };
  }
  return { category: 'approval-required', explanation: 'the request requires human approval before it can proceed' };
}

/**
 * Formats a clear budget-exceeded message with the run's actual configured
 * limits AND its actual usage so far — e.g. "40 calls / 10 min budget
 * exceeded: this run has made 40 call(s) over 3.2 min" — instead of a bare
 * "budget exhausted" string. Purely reformats the numbers checkBudget
 * already computed; does not change the ok/deny decision itself.
 */
function formatBudgetExceededMessage(state, budget, nowMs) {
  const maxWallMin = budget.maxWallMs / 60000;
  const elapsedMin = (nowMs - state.startedAtMs) / 60000;
  return (
    budget.maxCalls +
    ' calls / ' +
    (Number.isInteger(maxWallMin) ? String(maxWallMin) : maxWallMin.toFixed(1)) +
    ' min budget exceeded: this run has made ' +
    state.calls +
    ' call(s) over ' +
    elapsedMin.toFixed(1) +
    ' min'
  );
}

// ---------------------------------------------------------------------------
// HTTP-001 follow-up: mid-run host approval (docs/superpowers/DEFERRED.md
// "Capability broker Phase 0"). Mirrors the wait_action_approval() file-based
// request/reply/poll pattern in lib/agent-executor.ts (ACTION_APPROVAL_*): a
// request file is written, a native surface (intended: a new
// AgentCapabilityApprovalBridge.kt, mirroring AgentActionApprovalBridge.kt)
// shows the user an Allow/Deny notification, the decision is written to a
// reply file, and THIS process polls for it with a bounded timeout.
//
// Deliberately UNSIGNED (unlike AgentEscalationBridge's RSA-signed replies):
// the threat model here is a human explicitly consenting to ONE specific
// (host, agent, run) tuple, not auto-approving a pre-configured action, so
// requiring the reply's runId + host + nonce to match ALL three (never
// consuming a reply that doesn't) is the right strength for this gate.
//
// Scope (deliberate, conservative): only offered for a BARE non-allowlist-host
// verdict with no auth_ref attached (no live secret is in play on this
// request). The other 'approve' case — tainted input plus a live secret on an
// ALREADY allowlisted, correctly-bound host ('tainted-secret-spend') — always
// keeps the pre-existing immediate fail-closed behaviour: a human tapping
// "allow api.example.com" must never, by that same tap, also authorize
// spending a live API key on attacker-directed content. That is a materially
// different decision and is intentionally NOT wired through this mechanism.
//
// Grant scope: SINGLE REQUEST, not "this host for the rest of the run". Each
// call into this function mints its own nonce; approving one call never
// approves a later call to the same host in the same run — including an
// http_post_json_retry() retry of the very same logical send, which is
// intentional (a retry is a real outbound request, matching the existing
// per-call budget-accounting comment in main() below).
// ---------------------------------------------------------------------------

function sleepMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch (_) {
    // Defensive fallback only (Atomics.wait is available on every Node
    // version this broker ships on); never turns a poll timeout into an
    // unhandled throw.
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
}

const UNSAFE_FILE_PART = /[^A-Za-z0-9_.=-]/g;
function safeFilePart(value, fallback) {
  const cleaned = String(value == null ? '' : value)
    .slice(0, 160)
    .replace(UNSAFE_FILE_PART, '_');
  return cleaned || fallback;
}

function generateApprovalNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function writeJsonAtomic(filePath, obj) {
  const tmp = filePath + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, filePath);
}

function readJsonIfPresent(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function cleanupApprovalFiles(requestFile, replyFile) {
  try {
    fs.unlinkSync(requestFile);
  } catch (_) {}
  try {
    fs.unlinkSync(replyFile);
  } catch (_) {}
}

/**
 * Writes a "cap-broker-host" approval request (type-tagged so a native/human
 * surface can never confuse it with an ACTION_APPROVAL_* action-dispatch
 * request even though both live under the same $HOME/.shelly/agents
 * directories), then polls for a matching reply bounded by
 * ctx.timeoutSeconds. Returns { approved, stage, reason }; every audit line
 * this appends carries kind: 'http.request.approval' so it is distinguishable
 * from the terminal 'http.request' line main() appends regardless of outcome.
 */
function requestHostApproval(ctx) {
  const nonce = generateApprovalNonce();
  const runPart = safeFilePart(ctx.runId, 'run');
  const noncePart = safeFilePart(nonce, 'nonce');
  const requestFile = path.join(ctx.approvalDir, 'cap-' + runPart + '-' + noncePart + '.json');
  const replyFile = path.join(ctx.approvalReplyDir, 'cap-' + runPart + '-' + noncePart + '.reply.json');

  try {
    fs.mkdirSync(ctx.approvalDir, { recursive: true });
    fs.mkdirSync(ctx.approvalReplyDir, { recursive: true });
  } catch (_) {
    /* best-effort; a real failure surfaces from the write below */
  }

  const nowMs = Date.now();
  const timeoutMs = ctx.timeoutSeconds * 1000;
  const requestBody = {
    type: 'cap-broker-host',
    runId: ctx.runId,
    agentId: ctx.agentId,
    agentName: ctx.agentName || '',
    host: ctx.host,
    path: ctx.path,
    method: ctx.method,
    nonce: nonce,
    ts: ctx.nowIso,
    expiresAt: nowMs + timeoutMs,
  };

  try {
    writeJsonAtomic(requestFile, requestBody);
  } catch (e) {
    return {
      approved: false,
      stage: 'write-failed',
      reason: 'failed to write host approval request: ' + (e && e.message ? e.message : String(e)),
    };
  }

  appendAudit(ctx.auditFile, {
    ts: ctx.nowIso,
    kind: 'http.request.approval',
    stage: 'requested',
    host: ctx.host,
    path: ctx.path,
    agentId: ctx.agentId,
    runId: ctx.runId,
    nonce: nonce,
  });

  let result = null;
  const deadline = nowMs + timeoutMs;
  while (Date.now() < deadline) {
    const reply = readJsonIfPresent(replyFile);
    if (reply) {
      const matches = reply.runId === ctx.runId && reply.host === ctx.host && reply.nonce === nonce;
      cleanupApprovalFiles(requestFile, replyFile);
      if (!matches) {
        result = { approved: false, stage: 'mismatch', reason: 'host approval reply did not match the pending request' };
      } else if (reply.decision === 'accept') {
        result = { approved: true, stage: 'accepted' };
      } else {
        result = { approved: false, stage: 'declined', reason: 'host approval was declined' };
      }
      break;
    }
    sleepMs(300);
  }
  if (!result) {
    cleanupApprovalFiles(requestFile, replyFile);
    result = { approved: false, stage: 'timeout', reason: 'host approval timed out' };
  }

  appendAudit(ctx.auditFile, {
    ts: new Date().toISOString(),
    kind: 'http.request.approval',
    stage: result.stage,
    host: ctx.host,
    path: ctx.path,
    agentId: ctx.agentId,
    runId: ctx.runId,
    nonce: nonce,
    approved: result.approved,
    reason: result.reason ? redact(result.reason) : undefined,
  });

  return result;
}

// ---------------------------------------------------------------------------
// FS-001 / EXEC-001 path policy
// ---------------------------------------------------------------------------

function normalizePath(p) {
  const text = String(p == null ? '' : p);
  const isAbs = text[0] === '/';
  const out = [];
  for (const seg of text.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
    } else {
      out.push(seg);
    }
  }
  return (isAbs ? '/' : '') + out.join('/');
}

function isWithinRoot(root, target) {
  if (!root || !target || String(target).startsWith('~')) return false;
  const r = normalizePath(root).replace(/\/$/, '');
  const t = normalizePath(String(target)[0] === '/' ? target : r + '/' + target);
  return t === r || t.indexOf(r + '/') === 0;
}

function lexicalAbsolute(p, cwd) {
  const value = String(p == null ? '' : p);
  if (!value || value.indexOf('\0') !== -1 || value[0] === '~') throw new Error('invalid path');
  const base = cwd && cwd[0] === '/' ? cwd : '/';
  return normalizePath(value[0] === '/' ? value : base + '/' + value);
}

function realpathWithMissingTail(target) {
  const absolute = lexicalAbsolute(target, '/');
  return resolveRealPathNoDanglingSymlink(absolute, 0);
}

function resolveRealPathNoDanglingSymlink(absoluteTarget, depth) {
  if (depth > 40) throw new Error('too many symbolic links');
  const absolute = lexicalAbsolute(absoluteTarget, '/');
  const parts = absolute.split('/').filter(Boolean);
  let current = '/';
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = normalizePath(path.join(current, parts[i]));
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return normalizePath(path.join(current, ...parts.slice(i)));
      }
      throw e;
    }
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(candidate);
      if (!link || link.indexOf('\0') !== -1) throw new Error('invalid symbolic link target');
      const resolved = normalizePath(path.isAbsolute(link) ? link : path.join(path.dirname(candidate), link));
      const remaining = parts.slice(i + 1);
      return resolveRealPathNoDanglingSymlink(path.join(resolved, ...remaining), depth + 1);
    }
    current = candidate;
  }
  try {
    return normalizePath(fs.realpathSync.native ? fs.realpathSync.native(absolute) : fs.realpathSync(absolute));
  } catch (_) {
    return normalizePath(absolute);
  }
}

function readRoots(args) {
  const roots = [];
  if (args['roots-file']) {
    try {
      for (const line of fs.readFileSync(args['roots-file'], 'utf8').split('\n')) {
        const root = line.trim();
        if (root) roots.push(root);
      }
    } catch (_) {
      /* handled as no roots below */
    }
  }
  if (args.root) roots.push(args.root);
  const out = [];
  for (const root of roots) {
    try {
      const real = realpathWithMissingTail(root);
      if (out.indexOf(real) === -1) out.push(real);
    } catch (_) {
      /* skip invalid roots */
    }
  }
  return out;
}

function classifyScopedPath(op, targetPath, roots, cwd) {
  let canonical;
  try {
    canonical = realpathWithMissingTail(lexicalAbsolute(targetPath, cwd || '/'));
  } catch (e) {
    return { decision: 'deny', reason: e && e.message ? e.message : 'invalid path', signals: ['invalid-path'], path: '<invalid>', root: null };
  }
  if (!roots.length) {
    return { decision: 'deny', reason: 'no scoped roots declared', signals: ['no-roots'], path: canonical, root: null };
  }
  const matched = roots.find((root) => isWithinRoot(root, canonical)) || null;
  if (!matched) {
    return { decision: 'deny', reason: op + ' path is outside declared roots', signals: ['outside-root'], path: canonical, root: null };
  }
  return { decision: 'allow', reason: op + ' path is inside declared root', signals: ['inside-root'], path: canonical, root: matched };
}

function classifyWorkspaceExec(command, cwd, roots) {
  const safety = classifyCommandSafety(command);
  const verdict = classifyScopedPath('workspace.exec cwd', cwd, roots, roots[0] || '/');
  verdict.dangerLevel = safety.level;
  verdict.command = null;
  if (safety.level === 'CRITICAL') {
    return {
      decision: 'deny',
      reason: safety.reason,
      signals: ['critical-command'],
      path: verdict.path,
      root: verdict.root,
      dangerLevel: safety.level,
      command: null,
    };
  }
  if (verdict.decision !== 'allow') return verdict;
  const curated = parseCuratedExecCommand(command);
  if (!curated.ok) {
    return {
      decision: 'deny',
      reason: curated.reason,
      signals: [curated.signal],
      path: verdict.path,
      root: verdict.root,
      dangerLevel: safety.level,
      command: null,
    };
  }
  for (const rawPath of curated.command.pathArgs) {
    const pathVerdict = classifyScopedPath('workspace.exec path argument', rawPath, roots, verdict.path);
    if (pathVerdict.decision !== 'allow') {
      return {
        decision: 'deny',
        reason: pathVerdict.reason,
        signals: pathVerdict.signals,
        path: verdict.path,
        root: verdict.root,
        dangerLevel: safety.level,
        command: null,
      };
    }
  }
  verdict.reason = safety.reason || 'curated command allowed inside workspace root';
  verdict.command = curated.command;
  return verdict;
}

function splitCuratedCommand(command) {
  const text = String(command || '').trim();
  if (!text) return { error: 'command is empty', signal: 'unsupported-command' };
  if (/[\0\r\n]/.test(text)) return { error: 'multi-line shell commands are not supported by workspace.exec', signal: 'unsafe-shell-syntax' };
  if (/[|&;()<>`$\\*?\[\]{}!~]/.test(text)) return { error: 'shell expansion and control operators are not supported by workspace.exec', signal: 'unsafe-shell-syntax' };
  const argv = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        argv.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) return { error: 'unterminated quote in workspace.exec command', signal: 'unsafe-shell-syntax' };
  if (current) argv.push(current);
  if (!argv.length) return { error: 'command is empty', signal: 'unsupported-command' };
  return { argv: argv };
}

function parseCuratedExecCommand(command) {
  const split = splitCuratedCommand(command);
  if (split.error) return { ok: false, reason: split.error, signal: split.signal };
  const argv = split.argv;
  const name = argv[0];
  const pathArgs = [];

  if (name === 'env') {
    if (argv.length !== 1) return { ok: false, reason: 'env template does not accept arguments', signal: 'unsupported-command' };
    return { ok: true, command: { template: 'env', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'printenv') {
    if (argv.length > 2 || (argv[1] && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(argv[1]))) {
      return { ok: false, reason: 'printenv template accepts at most one variable name', signal: 'unsupported-command' };
    }
    return { ok: true, command: { template: 'printenv', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'pwd' || name === 'true' || name === 'false') {
    if (argv.length !== 1) return { ok: false, reason: name + ' template does not accept arguments', signal: 'unsupported-command' };
    return { ok: true, command: { template: name, argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'printf') {
    if (argv.length < 2 || argv.length > 8) return { ok: false, reason: 'printf template requires 1-7 literal arguments', signal: 'unsupported-command' };
    if (argv.slice(1).some((arg) => arg[0] === '-')) return { ok: false, reason: 'printf template only accepts literal arguments', signal: 'unsupported-command' };
    return { ok: true, command: { template: 'printf', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'sleep') {
    if (argv.length !== 2 || !/^\d+(?:\.\d+)?$/.test(argv[1])) return { ok: false, reason: 'sleep template requires one numeric duration', signal: 'unsupported-command' };
    return { ok: true, command: { template: 'sleep', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'cat') {
    const args = argv.slice(1).filter((arg) => arg !== '--');
    if (!args.length || args.some((arg) => arg[0] === '-')) return { ok: false, reason: 'cat template requires one or more file paths', signal: 'unsupported-command' };
    pathArgs.push.apply(pathArgs, args);
    return { ok: true, command: { template: 'cat', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'ls') {
    for (const arg of argv.slice(1)) {
      if (arg[0] === '-') {
        if (['-a', '-l', '-la', '-al'].indexOf(arg) === -1) return { ok: false, reason: 'ls template only supports -a/-l/-la/-al', signal: 'unsupported-command' };
      } else {
        pathArgs.push(arg);
      }
    }
    return { ok: true, command: { template: 'ls', argv: argv, pathArgs: pathArgs } };
  }
  if (name === 'grep') {
    const rest = [];
    for (const arg of argv.slice(1)) {
      if (arg[0] === '-') {
        if (['-n', '-i', '-r', '-R'].indexOf(arg) === -1) return { ok: false, reason: 'grep template only supports -n/-i/-r/-R', signal: 'unsupported-command' };
      } else {
        rest.push(arg);
      }
    }
    if (rest.length < 2) return { ok: false, reason: 'grep template requires a literal query and at least one path', signal: 'unsupported-command' };
    pathArgs.push.apply(pathArgs, rest.slice(1));
    return { ok: true, command: { template: 'grep', argv: argv, pathArgs: pathArgs } };
  }
  return { ok: false, reason: 'workspace.exec command is not in the curated template allowlist: ' + name, signal: 'unsupported-command' };
}

function classifyCommandSafety(command) {
  const cleaned = String(command || '').replace(/#[^\n]*/g, '').trim();
  if (!cleaned) return { level: 'SAFE', reason: 'empty command' };
  const critical = [
    { re: /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+(\/|~\/?\s*$|\/\*|~\/\*)/i, reason: 'recursive removal of root or home is forbidden' },
    { re: /rm\s+-rf\s+\/(?:usr|bin|lib|etc|boot|sys|proc|dev|sbin)/i, reason: 'system directory removal is forbidden' },
    { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, reason: 'fork bomb is forbidden' },
    { re: /dd\s+if=\/dev\/(?:zero|random|urandom)\s+of=\/dev\/(?:sd[a-z]|nvme|mmcblk)/i, reason: 'raw storage overwrite is forbidden' },
    { re: /mkfs\s+.*\/dev\/(?:sd[a-z]|nvme|mmcblk)/i, reason: 'device formatting is forbidden' },
    { re: />\s*\/dev\/(?:sd[a-z]|nvme|mmcblk)/i, reason: 'direct device write is forbidden' },
    { re: /shred\s+.*\/dev\//i, reason: 'device shredding is forbidden' },
  ];
  for (const item of critical) {
    if (item.re.test(cleaned)) return { level: 'CRITICAL', reason: item.reason };
  }
  const high = [
    { re: /curl\s+.*\|\s*(?:bash|sh|zsh|fish|python3?|node|ruby|perl)/i, reason: 'remote script pipe is high risk' },
    { re: /wget\s+.*-O\s*-\s*\|\s*(?:bash|sh|zsh|fish)/i, reason: 'remote script pipe is high risk' },
    { re: /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+/i, reason: 'recursive force removal is high risk' },
    { re: /git\s+reset\s+--hard/i, reason: 'hard reset is high risk' },
    { re: /git\s+(?:push\s+.*--force|push\s+-f)\b/i, reason: 'force push is high risk' },
  ];
  for (const item of high) {
    if (item.re.test(cleaned)) return { level: 'HIGH', reason: item.reason };
  }
  return { level: 'SAFE', reason: 'No risky command pattern matched.' };
}

// ---------------------------------------------------------------------------
// .env parsing (secret-by-reference resolution — SECRET-001)
// ---------------------------------------------------------------------------

// The agent .env is written by settings-store as KEY='value' (bash single-quoted,
// with ' escaped as '\''), one per line, NOT exported. So a child node process
// does not inherit these — the broker must read the file itself. That is the
// point: the raw secret never becomes an environment variable a sibling skill can
// read via /proc, and never rides in this process's argv.
//
// SECRET-001 full de-source (2026-07-17 follow-up, docs/superpowers/DEFERRED.md
// "Capability broker Phase 0"). An optional `wantedKey` narrows what gets
// materialized into the returned JS object. Any single request only ever
// needs ONE secret (the auth_ref's envVar), so parsing — and then
// RETAINING, for the rest of this process's lifetime — every OTHER
// configured secret (the other backends' API keys) just to throw them away
// is unnecessary exposure surface: a heap dump or debugger attach mid-request
// would otherwise see every configured key, not just the one in use. When
// `wantedKey` is supplied, any other KEY=value line is skipped entirely
// (never assigned to a local, never placed in `out`) and parsing stops as
// soon as the wanted key is found.
function parseEnvFile(filePath, wantedKey) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return {};
  }
  return parseEnvText(text, wantedKey);
}

/**
 * The local-llm ref reads LOCAL_LLM_URL and LOCAL_LLM_API_KEY only from
 * CANONICAL lines: `KEY=value` at the very start of a line (no leading
 * whitespace or BOM, no `export`, no space before `=`), the first such line
 * wins. That is exactly the form Settings and apply_staged_env_secret write,
 * and the only form Settings' locked rewrite has to recognise when it unbinds
 * the key from a changed URL; any other spelling is simply not seen, so the
 * run fails closed instead of using it. Quotes as in parseEnvText. Pure.
 */
function canonicalEnvValue(text, key) {
  const prefix = key + '=';
  for (const rawLine of String(text || '').split('\n')) {
    const raw = rawLine.replace(/\r$/, '');
    if (raw.slice(0, prefix.length) !== prefix) continue;
    let val = raw.slice(prefix.length).trim();
    if (val.length >= 2 && val[0] === "'" && val[val.length - 1] === "'") {
      val = val.slice(1, -1).replace(/'\\''/g, "'");
    } else if (val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"') {
      val = val.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    return val;
  }
  return '';
}

/** parseEnvFile on text already read (one snapshot for several keys). */
function parseEnvText(text, wantedKey) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    key = key.replace(/^export\s+/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (wantedKey && key !== wantedKey) continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && val[0] === "'" && val[val.length - 1] === "'") {
      val = val.slice(1, -1).replace(/'\\''/g, "'");
    } else if (val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"') {
      val = val.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    out[key] = val;
    if (wantedKey && key === wantedKey) break;
  }
  return out;
}

/**
 * SECRET-001 full de-source: drops the reference to a resolved secret value
 * from an in-memory env object as soon as it has been copied into the
 * outbound request header, so `env` stops being a live, easily-found
 * reference to it for whatever remains of this process's lifetime (the
 * network send + response wait). Defence-in-depth (a heap dump/debugger
 * attach window during that send), not a hard guarantee — the original V8
 * string's backing storage may still exist until the GC reclaims it — but it
 * removes the one obvious reachable reference.
 */
function scrubEnvValue(env, key) {
  if (env && Object.prototype.hasOwnProperty.call(env, key)) {
    env[key] = null;
  }
}

/**
 * SECRET-001 full de-source: pure evaluation of a stat mode against the
 * "not group/world accessible" rule, factored out from the actual
 * fs.statSync call so it can be unit-tested with synthetic mode values
 * regardless of host OS — see checkSecretFilePermissions for why real
 * enforcement only applies on non-Windows platforms.
 */
function evaluateSecretFileMode(mode, platform) {
  if (platform === 'win32') {
    // Windows has no real POSIX group/other permission bits; fs.stat
    // synthesizes a uniform mode (effectively ~0o666 for any writable file)
    // that would false-positive on literally every file. The production
    // target for this broker is Android (real Linux permissions, and the
    // .env file settings-store writes there), so the check is only
    // meaningful — and only enabled — on a platform where it means anything.
    return { ok: true };
  }
  const perm = (mode == null ? 0 : mode) & 0o777;
  if (perm & 0o077) {
    return {
      ok: false,
      reason:
        'insecure permissions on secrets file (mode ' +
        perm.toString(8).padStart(3, '0') +
        '; group/other must have no access — expected 600 or stricter)',
    };
  }
  return { ok: true };
}

/**
 * Verifies the agent .env file is not group/world-readable before trusting
 * its contents. Fails closed (refuses to read secrets) rather than silently
 * proceeding if the file is looser than expected: a plaintext secrets file
 * that any other process on the device can read off disk directly defeats
 * the point of keeping the raw value out of argv/child env.
 */
function checkSecretFilePermissions(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    // Missing/unreadable file: let the normal parseEnvFile + "no configured
    // secret" path report that (already a clear diagnostic) — do not
    // fail-closed here on a merely-absent file.
    return { ok: true };
  }
  const verdict = evaluateSecretFileMode(stat.mode, process.platform);
  if (!verdict.ok) return { ok: false, reason: verdict.reason + ' (' + filePath + ')' };
  return { ok: true };
}

/**
 * One open of the secrets file: { text, perm }, with the mode checked by fstat
 * on that descriptor before reading. A missing file reads as '' (the caller
 * then reports the missing secret); any other failure fails closed.
 */
function readSecretFileSnapshot(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { text: '', perm: { ok: true } };
    return { text: '', perm: { ok: false, reason: 'cannot open secrets file (' + filePath + ')' } };
  }
  try {
    const verdict = evaluateSecretFileMode(fs.fstatSync(fd).mode, process.platform);
    if (!verdict.ok) return { text: '', perm: { ok: false, reason: verdict.reason + ' (' + filePath + ')' } };
    return { text: fs.readFileSync(fd, 'utf8'), perm: { ok: true } };
  } catch (_) {
    return { text: '', perm: { ok: false, reason: 'cannot read secrets file (' + filePath + ')' } };
  } finally {
    try {
      fs.closeSync(fd);
    } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Budget accounting (CAP-001)
// ---------------------------------------------------------------------------

function loadBudgetState(budgetFile, nowMs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(budgetFile, 'utf8'));
    if (parsed && typeof parsed.calls === 'number' && typeof parsed.startedAtMs === 'number') {
      return { calls: parsed.calls, startedAtMs: parsed.startedAtMs };
    }
  } catch (_) {
    /* first call / unreadable → fresh envelope */
  }
  return { calls: 0, startedAtMs: nowMs };
}

function saveBudgetState(budgetFile, state) {
  try {
    fs.writeFileSync(budgetFile, JSON.stringify(state));
    return true;
  } catch (_) {
    return false;
  }
}

const BUDGET_LOCK_STALE_MS = 30 * 1000;

function withBudgetLock(budgetFile, operation) {
  const lockDir = budgetFile + '.lock';
  let lockAcquired = false;
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.mkdirSync(lockDir);
        lockAcquired = true;
        break;
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        // Stale-lock recovery: the lock is held only for one tiny read/write,
        // so a lock older than BUDGET_LOCK_STALE_MS belongs to a broker that
        // was killed mid-operation (STOP-ALL, a provider-override restart).
        try {
          if (Date.now() - fs.statSync(lockDir).mtimeMs > BUDGET_LOCK_STALE_MS) {
            fs.rmdirSync(lockDir);
            continue;
          }
        } catch (_) {
          /* raced with the holder's release — retry normally */
        }
        if (attempt < 19) sleepMs(50);
      }
    }
    if (!lockAcquired) {
      return { ok: false, reason: 'budget lock timed out (' + lockDir + ')' };
    }
    return operation();
  } catch (error) {
    return { ok: false, reason: 'budget lock failed (' + redact(error && error.message ? error.message : String(error)) + ')' };
  } finally {
    if (lockAcquired) {
      try {
        fs.rmdirSync(lockDir);
      } catch (_) {
        /* The counter was already persisted; a stale lock fails future calls closed. */
      }
    }
  }
}

function inspectOrChargeBudget(budgetFile, budget, nowMs, charge) {
  return withBudgetLock(budgetFile, function () {
    const state = loadBudgetState(budgetFile, nowMs);
    const verdict = checkBudget(state, budget, nowMs);
    if (!verdict.ok) return { ok: false, reason: verdict.reason, state: state };
    if (charge) {
      state.calls += 1;
      if (!saveBudgetState(budgetFile, state)) {
        return { ok: false, reason: 'budget counter write failed', state: state };
      }
    }
    return { ok: true, state: state };
  });
}

function checkBudget(state, budget, nowMs) {
  if (state.calls >= budget.maxCalls) {
    return { ok: false, reason: 'call budget exhausted (' + state.calls + '/' + budget.maxCalls + ')' };
  }
  const elapsed = nowMs - state.startedAtMs;
  if (elapsed >= budget.maxWallMs) {
    return { ok: false, reason: 'wall-time budget exhausted (' + elapsed + 'ms/' + budget.maxWallMs + 'ms)' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Audit (CAP-001 redacted)
// ---------------------------------------------------------------------------

function appendAudit(auditFile, entry) {
  if (!auditFile) return;
  try {
    fs.appendFileSync(auditFile, JSON.stringify(entry) + '\n');
  } catch (_) {
    /* best-effort */
  }
}

function buildAudit(nowIso, method, url, authRef, tainted, verdict, extra) {
  let host = '<unparseable>';
  let path = '';
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    path = u.pathname; // query dropped on purpose (may carry ?key=…)
  } catch (_) {
    /* keep placeholders */
  }
  const entry = {
    ts: nowIso,
    kind: 'http.request',
    method: (method || 'GET').toUpperCase(),
    host: host,
    path: path,
    authRef: authRef || null,
    tainted: tainted === true,
    decision: verdict.decision,
    signals: verdict.signals,
    reason: redact(verdict.reason),
  };
  if (extra) {
    if (typeof extra.status === 'number') entry.status = extra.status;
    if (typeof extra.ok === 'boolean') entry.ok = extra.ok;
    if (extra.reason) entry.reason = redact(extra.reason);
    if (authRef === LOCAL_LLM_AUTH_REF.ref && extra.localLlmCache) entry.local_llm_cache = extra.localLlmCache;
  }
  return entry;
}

function buildFsAudit(nowIso, op, verdict, extra) {
  const entry = {
    ts: nowIso,
    kind: 'scoped.fs',
    op: op,
    path: verdict.path || '<invalid>',
    root: verdict.root || null,
    decision: verdict.decision,
    signals: verdict.signals || [],
    reason: redact(verdict.reason),
  };
  if (extra && typeof extra.ok === 'boolean') entry.ok = extra.ok;
  if (extra && extra.reason) entry.reason = redact(extra.reason);
  return entry;
}

function writeFileNoFollowFromFile(srcPath, destPath) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const inFd = fs.openSync(srcPath, fs.constants.O_RDONLY);
  let outFd = null;
  try {
    outFd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow, 0o600);
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      fs.writeSync(outFd, buf, 0, n);
    }
  } finally {
    try { fs.closeSync(inFd); } catch (_) {}
    if (outFd !== null) {
      try { fs.closeSync(outFd); } catch (_) {}
    }
  }
}

function buildExecAudit(nowIso, verdict, timeoutSeconds, extra) {
  const entry = {
    ts: nowIso,
    kind: 'workspace.exec',
    cwd: verdict.path || '<invalid>',
    root: verdict.root || null,
    decision: verdict.decision,
    signals: verdict.signals || [],
    dangerLevel: verdict.dangerLevel || 'SAFE',
    timeoutSeconds: Number(timeoutSeconds || 0),
    reason: redact(verdict.reason),
  };
  if (extra && typeof extra.ok === 'boolean') entry.ok = extra.ok;
  if (extra && typeof extra.exitCode === 'number') entry.exitCode = extra.exitCode;
  if (extra && extra.reason) entry.reason = redact(extra.reason);
  return entry;
}

// ---------------------------------------------------------------------------
// HTTP send (mirrors the http_post_json node contract in agent-executor.ts)
// ---------------------------------------------------------------------------

// A model reply is copied for cache observation only on the remote local
// route. Bound that copy independently of the normal streamed output.
const LOCAL_LLM_AUDIT_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

// Android and Linux share the kernel's abstract Unix socket namespace. Binding
// a name is exclusive, and even SIGKILL releases it. The HTTP broker holds it
// for the whole request. There is no filesystem lock to recover or TCP port.
async function acquireLocalLlmSlot(envFile, url, bodyBuf, checkDispatch) {
  if (process.platform !== 'android' && process.platform !== 'linux') return null;
  let slot = 0;
  try {
    if (bodyBuf && JSON.parse(bodyBuf.toString('utf8'))?.id_slot === 1) slot = 1;
  } catch (_) { /* Old callers can send a non-model body; use the first permit. */ }
  const scope = [fs.realpathSync(path.dirname(envFile)), new URL(url).origin, slot];
  const name = '\0shelly-llm-' + crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  for (;;) {
    checkDispatch();
    const server = net.createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(name, resolve);
      });
      return server;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

function localLlmCacheMetrics(text) {
  let reply;
  try {
    reply = JSON.parse(text);
  } catch (_) {
    return undefined;
  }
  const metrics = {};
  const fields = {
    cached_tokens: reply?.usage?.prompt_tokens_details?.cached_tokens,
    cache_n: reply?.timings?.cache_n,
    prompt_n: reply?.timings?.prompt_n,
    prompt_ms: reply?.timings?.prompt_ms,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (Number.isFinite(value) && value >= 0) metrics[key] = value;
  }
  return Object.keys(metrics).length ? metrics : undefined;
}

function sendRequest(opts, cb) {
  // opts: { method, url, bodyBuf, headers, timeoutSeconds, outFd, errFd }
  let settled = false;
  const finish = (exit, status, cache) => {
    if (settled) return;
    settled = true;
    cb(exit, status, cache);
  };
  const failTransport = (message, status) => {
    if (settled) return;
    try { fs.writeSync(opts.errFd, redact(message) + '\n'); } catch (_) {}
    finish(EXIT.HTTP_TRANSIENT, status);
  };
  let url;
  try {
    url = new URL(opts.url);
  } catch (e) {
    fs.writeSync(opts.errFd, 'invalid URL\n');
    return finish(EXIT.INTERNAL);
  }
  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;
  const headers = Object.assign({}, opts.headers);
  if (opts.bodyBuf) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(opts.bodyBuf.length);
  }
  const req = client.request(
    {
      method: opts.method,
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers: headers,
      lookup: opts.lookup || undefined,
      // A fresh agent never takes proxy settings from the environment
      // (NODE_USE_ENV_PROXY): the remote local-LLM key goes straight to the
      // checked address, never to a proxy.
      agent: opts.direct ? new client.Agent() : undefined,
    },
    (res) => {
      let cacheChunks = opts.observeLocalLlmCache ? [] : null;
      let cacheBytes = 0;
      const interrupted = () => failTransport('response body interrupted', res.statusCode || 0);
      res.once('aborted', interrupted);
      res.once('error', interrupted);
      res.once('close', () => { if (!res.complete) interrupted(); });
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (cacheChunks) {
          cacheBytes += Buffer.byteLength(chunk);
          if (cacheBytes > LOCAL_LLM_AUDIT_RESPONSE_MAX_BYTES) cacheChunks = null;
          else cacheChunks.push(chunk);
        }
        try {
          fs.writeSync(opts.outFd, chunk);
        } catch (_) {}
      });
      res.on('end', () => {
        const code = res.statusCode || 0;
        let exit;
        if (code < 400) exit = EXIT.OK;
        else if (code === 429 || code >= 500) exit = EXIT.HTTP_TRANSIENT;
        else exit = EXIT.HTTP_PERMANENT;
        finish(exit, code, cacheChunks ? localLlmCacheMetrics(cacheChunks.join('')) : undefined);
      });
    },
  );
  req.on('error', (err) => {
    failTransport(err && err.message ? err.message : String(err), 0);
  });
  const timeoutSeconds = Number(opts.timeoutSeconds || 0);
  if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    req.setTimeout(timeoutSeconds * 1000, () => {
      req.destroy(new Error('request timed out'));
    });
  }
  if (opts.bodyBuf) req.write(opts.bodyBuf);
  req.end();
}

// ---------------------------------------------------------------------------
// http.resolve-redirect: Gemini grounding links (2026-11-09)
// ---------------------------------------------------------------------------
// Gemini's grounded answers name their sources only through Google's redirect
// service. This op asks that ONE fixed endpoint where each link points and
// returns the Location header, nothing else:
//   - the URL must be https://vertexaisearch.cloud.google.com/grounding-api-redirect/<token>
//     (no query, no fragment, no port, token charset fixed); anything else is
//     refused without a request. It is a separate op, not an allowlist entry, so
//     http.request still cannot reach this host;
//   - no secret, no caller header and no body is sent; the redirect is never
//     followed, and the response body is never read (the socket is destroyed
//     once the status line and headers are in);
//   - a target is kept only when it is an absolute http(s) URL of at most 500
//     characters, without credentials, a port, an IP literal, localhost or the
//     redirect host itself. The caller validates it again;
//   - at most GROUNDING_REDIRECT_MAX_URLS links per call, one budget charge per
//     call, one audit line per link (target host only, never the token);
//   - one overall deadline for the whole call (--timeout-seconds, at most
//     GROUNDING_REDIRECT_TIMEOUT_MAX_SECONDS): every probe still open then is
//     aborted and its link stays unresolved.
const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';
const GROUNDING_REDIRECT_URL_RE = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[A-Za-z0-9_=-]{1,1500}$/;
const GROUNDING_REDIRECT_MAX_URLS = 10;
const GROUNDING_REDIRECT_TARGET_MAX_CHARS = 500;
const GROUNDING_REDIRECT_TIMEOUT_MAX_SECONDS = 20;

function isGroundingRedirectUrl(url) {
  return typeof url === 'string' && GROUNDING_REDIRECT_URL_RE.test(url);
}

/** The redirect target when it may be handed back, else null. Pure. */
function groundingRedirectTarget(status, location) {
  if ([301, 302, 303, 307, 308].indexOf(status) === -1) return null;
  if (typeof location !== 'string' || !location || location.length > GROUNDING_REDIRECT_TARGET_MAX_CHARS) return null;
  if (/[\s<>"'`\\\u0000-\u001f\u007f]/.test(location)) return null;
  let u;
  try {
    u = new URL(location);
  } catch (_) {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!host || host.indexOf('.') === -1 || host === GROUNDING_REDIRECT_HOST || host === 'localhost' || /\.localhost$/.test(host)) return null;
  // IPv4 / IPv6 literals: a page is named by a host name.
  if (/^[\d.]+$/.test(host) || host.charAt(0) === '[' || host.indexOf(':') !== -1) return null;
  return u.href.length > GROUNDING_REDIRECT_TARGET_MAX_CHARS ? null : u.href;
}

/**
 * One GET to the redirect endpoint: { status, target }. Reads the status line
 * and headers only, never the body, and never follows the redirect. `signal`
 * (an AbortSignal) ends it at the call's deadline; `request` is https.request,
 * injectable for tests.
 */
function probeGroundingRedirect(url, timeoutMs, signal, request) {
  const send = request || https.request;
  return new Promise((resolve) => {
    let done = false;
    let req;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      if (req) req.destroy(new Error('deadline'));
      finish({ status: 0, target: null });
    };
    if (signal) {
      if (signal.aborted) return finish({ status: 0, target: null });
      signal.addEventListener('abort', onAbort);
    }
    try {
      req = send(
        {
          method: 'GET',
          protocol: 'https:',
          hostname: GROUNDING_REDIRECT_HOST,
          port: 443,
          path: new URL(url).pathname,
          headers: { 'User-Agent': 'Shelly', Accept: 'text/html' },
          agent: false,
        },
        (res) => {
          const status = res.statusCode || 0;
          const target = groundingRedirectTarget(status, res.headers && res.headers.location);
          // The body is never read.
          res.destroy();
          finish({ status: status, target: target });
        },
      );
    } catch (_) {
      finish({ status: 0, target: null });
      return;
    }
    req.on('error', () => finish({ status: 0, target: null }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

/** Resolves to the exit code. `probe(url, timeoutMs)` is injected for tests. */
async function runResolveRedirects(args, nowIso, nowMs, probe) {
  const auditFile = args['audit-log'] || '';
  const budgetFile = args['budget-file'] || '';
  let fds;
  try {
    fds = openOutErr(args.out || '', args.err || '');
  } catch (e) {
    process.stderr.write('cannot open out/err files\n');
    return EXIT.INTERNAL;
  }
  const close = (code) => {
    try { fs.closeSync(fds.outFd); } catch (_) {}
    try { fs.closeSync(fds.errFd); } catch (_) {}
    return code;
  };
  let urls;
  try {
    urls = JSON.parse(fs.readFileSync(args['urls-file'] || '', 'utf8'));
  } catch (_) {
    urls = null;
  }
  if (!Array.isArray(urls) || urls.length > GROUNDING_REDIRECT_MAX_URLS) {
    fs.writeSync(fds.errFd, 'http.resolve-redirect: --urls-file must hold a JSON array of at most ' + GROUNDING_REDIRECT_MAX_URLS + ' URLs\n');
    return close(EXIT.USAGE);
  }
  for (const u of urls) {
    if (!isGroundingRedirectUrl(u)) {
      appendAudit(auditFile, { ts: nowIso, kind: 'http.resolve-redirect', host: (typeof u === 'string' && hostFromUrl(u)) || '<unparseable>', decision: 'deny', reason: 'not a grounding redirect link' });
    }
  }
  const wanted = urls.filter(isGroundingRedirectUrl).filter((u, k, all) => all.indexOf(u) === k);
  if (!wanted.length) {
    fs.writeSync(fds.outFd, '{}');
    return close(EXIT.OK);
  }
  const charge = inspectOrChargeBudget(budgetFile, DEFAULT_BUDGET, nowMs, true);
  if (!charge.ok) {
    fs.writeSync(fds.errFd, 'capability broker BUDGET EXCEEDED: ' + formatBudgetExceededMessage(charge.state || loadBudgetState(budgetFile, nowMs), DEFAULT_BUDGET, nowMs) + '\n');
    appendAudit(auditFile, { ts: nowIso, kind: 'http.resolve-redirect', host: GROUNDING_REDIRECT_HOST, decision: 'deny', reason: redact(charge.reason) });
    return close(EXIT.BUDGET);
  }
  const asked = Number(args['timeout-seconds']);
  const timeoutMs = Math.round(Math.min(Number.isFinite(asked) && asked > 0 ? asked : 10, GROUNDING_REDIRECT_TIMEOUT_MAX_SECONDS) * 1000);
  // One deadline for the whole call, not per socket: what is not in by then
  // is aborted and stays unresolved.
  const controller = new AbortController();
  const results = wanted.map(() => null);
  let timer;
  await Promise.race([
    Promise.all(wanted.map((u, k) => Promise.resolve(probe(u, timeoutMs, controller.signal)).then((r) => { results[k] = r; }, () => {}))),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  controller.abort();
  const out = {};
  wanted.forEach((u, k) => {
    const r = results[k] || { status: 0, target: null };
    // The probe's answer is checked again here, so an injected probe cannot
    // widen what comes back.
    const target = r.target ? groundingRedirectTarget(302, r.target) : null;
    if (target) out[u] = target;
    appendAudit(auditFile, {
      ts: nowIso,
      kind: 'http.resolve-redirect',
      host: GROUNDING_REDIRECT_HOST,
      decision: 'allow',
      status: r.status,
      ok: !!target,
      targetHost: target ? hostFromUrl(target) : null,
    });
  });
  fs.writeSync(fds.outFd, JSON.stringify(out));
  return close(EXIT.OK);
}

// ---------------------------------------------------------------------------
// http.fetch-text: full text of an article's sources (2026-11-10)
// ---------------------------------------------------------------------------
// The research step of an article pipeline names its sources by title and
// address only, so a writer cannot state what a source measured or found. With
// the pipeline's `fetchSources` set, the plan executor asks this op for the text
// of the first few sources and hands it to the later model steps as data.
//   - GET only, https only, port 443 only, no credentials in the URL, a host
//     name (not an IP literal, not localhost). No secret, no cookie, no caller
//     header and no body: the headers are fixed (FETCH_TEXT_HEADERS). This op is
//     not an allowlist entry: http.request still cannot reach these hosts.
//   - The name is resolved here, EVERY address it resolves to must be public
//     (fetchTextAddressPublic: no loopback, private, link-local / metadata,
//     CGNAT, ULA, multicast, documentation, reserved or IPv4-in-IPv6 forms), and
//     the socket connects to exactly the first of them (the request's `lookup`
//     returns it), so a second DNS answer cannot move it (rebinding). The peer
//     address is checked again on the response. On a DNS64 network, synthesized
//     64:ff9b::/96 answers are dropped when the name has A records, and the pin
//     is a checked IPv4 address (fetchTextResolve).
//   - At most FETCH_TEXT_MAX_REDIRECTS redirects, each hop checked as above.
//   - At most FETCH_TEXT_MAX_RAW_BYTES of body kept (decoded; a gzip / deflate
//     / br body a server sends anyway is decoded under the same cap, and fails
//     past FETCH_TEXT_MAX_COMPRESSED_BYTES on the wire), and one
//     deadline for the whole call (--timeout-seconds, at most
//     FETCH_TEXT_TIMEOUT_MAX_SECONDS).
//   - text/html, application/xhtml+xml and text/plain only. PDF and every
//     other type are refused (there is no parser here).
//   - HTML becomes plain text (scripts, styles, navigation, forms and the like
//     dropped; the <article> or <main> region when it holds enough text), page
//     chrome and the reference list trimmed (trimFetchedBoilerplate, v54), cut
//     to --max-chars (at most FETCH_TEXT_MAX_CHARS) keeping the key sections
//     (cutKeepingSections, v54).
//   - Refused as a whole for a tainted run. One budget charge per URL. One audit
//     line per URL: hosts, status, byte count and the body's SHA-256, never the
//     body or the path.
const FETCH_TEXT_MAX_URLS = 3;
// v54: 60,000 (was 20,000). The executor's prompt block holds at most 60,000 in
// all; the 2 MB body cap and the 20 s deadline are unchanged.
const FETCH_TEXT_MAX_CHARS = 60000;
const FETCH_TEXT_MAX_RAW_BYTES = 2 * 1024 * 1024;
// Bytes on the wire for a compressed body (decoded output keeps the cap above).
const FETCH_TEXT_MAX_COMPRESSED_BYTES = 4 * 1024 * 1024;
const FETCH_TEXT_MAX_REDIRECTS = 3;
const FETCH_TEXT_TIMEOUT_MAX_SECONDS = 20;
const FETCH_TEXT_URL_MAX_CHARS = 500;
const FETCH_TEXT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; Shelly-article-fetch/1.0)',
  Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
  'Accept-Encoding': 'identity',
};
const FETCH_TEXT_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'];

class FetchTextRefusal extends Error {}

/** The URL as a URL object when this op may ask it, else null. Pure. */
function fetchTextUrlOk(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > FETCH_TEXT_URL_MAX_CHARS) return null;
  if (/[\s<>"'`\\\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!host || host.indexOf('.') === -1 || host.charAt(0) === '[' || host.indexOf(':') !== -1) return null;
  // IPv4 literals in any spelling (the URL parser turns 0x7f.1 and 2130706433
  // into dotted form, which this catches).
  if (/^[\d.]+$/.test(host) || /^0x/i.test(host)) return null;
  if (host === 'localhost' || /\.localhost\.?$/.test(host)) return null;
  if (u.href.length > FETCH_TEXT_URL_MAX_CHARS) return null;
  return u;
}

function ipv4Octets(addr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

function ipv4Public(o) {
  const a = o[0];
  const b = o[1];
  const c = o[2];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this network, private, loopback, multicast, reserved, broadcast
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local, cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  return true;
}

/** The sixteen bytes of an IPv6 address, or null. Pure. */
function ipv6Bytes(addr) {
  let s = String(addr).toLowerCase();
  // A zone index is link-local by nature.
  if (s.indexOf('%') !== -1) return null;
  let tail = [];
  if (s.indexOf('.') !== -1) {
    const lastColon = s.lastIndexOf(':');
    if (lastColon === -1) return null;
    const o = ipv4Octets(s.slice(lastColon + 1));
    if (!o) return null;
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    s = s.slice(0, lastColon);
    if (s.endsWith(':')) s += ':';
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part ? part.split(':') : []).map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const head = parse(halves[0]);
  const back = halves.length === 2 ? parse(halves[1]) : [];
  if (head.concat(back).some((n) => Number.isNaN(n))) return null;
  const fill = 8 - tail.length - head.length - back.length;
  let groups;
  if (halves.length === 2) {
    if (fill < 1) return null;
    groups = head.concat(new Array(fill).fill(0), back, tail);
  } else {
    if (fill !== 0) return null;
    groups = head.concat(tail);
  }
  const bytes = [];
  for (const g of groups) bytes.push(g >> 8, g & 255);
  return bytes;
}

function ipv6Public(b) {
  // Global unicast only (2000::/3). ::, ::1, IPv4-mapped (::ffff:0:0/96),
  // IPv4-compatible (::/96), NAT64 (64:ff9b::/96), discard (100::/64),
  // ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10) and
  // multicast (ff00::/8) all fall outside it.
  if ((b[0] & 0xe0) !== 0x20) return false;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] < 0x02) return false; // 2001::/23 IETF (Teredo, ORCHID, benchmarking)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x02) return false; // 2002::/16 6to4 (an IPv4 address inside)
  if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0) return false; // 3fff::/20 documentation
  return true;
}

/** True when `addr` (as dns.lookup returns it) is a public unicast address. Pure. */
function fetchTextAddressPublic(addr) {
  if (typeof addr !== 'string') return false;
  const v4 = ipv4Octets(addr);
  if (v4) return ipv4Public(v4);
  if (addr.indexOf(':') === -1) return false;
  const v6 = ipv6Bytes(addr);
  return !!v6 && ipv6Public(v6);
}

/**
 * The one address the request connects to: every address the name resolves to
 * must be public (a name that also points inside is refused as a whole), and
 * the first is used. One exception: on a DNS64 / NAT64 network (464XLAT
 * carriers) the resolver adds synthesized AAAA answers in 64:ff9b::/96 next to
 * the name's real A records. When at least one A record is there, those
 * synthesized answers are dropped (never connected to) and the rest is checked
 * as above; the pin is then a checked IPv4 address. `lookup` is dns.lookup,
 * injectable for tests.
 */
function fetchTextIsNat64(addr) {
  const b = typeof addr === 'string' && addr.indexOf(':') !== -1 ? ipv6Bytes(addr) : null;
  return !!b && b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0);
}

function fetchTextResolve(hostname, lookup) {
  const look = lookup || require('dns').lookup;
  return new Promise((resolve, reject) => {
    try {
      look(hostname, { all: true, verbatim: true }, (err, answers) => {
        if (err || !Array.isArray(answers) || !answers.length) return reject(new FetchTextRefusal('name not resolved'));
        const hasV4 = answers.some((entry) => entry && ipv4Octets(String(entry.address)));
        const list = hasV4 ? answers.filter((entry) => !(entry && fetchTextIsNat64(entry.address))) : answers;
        for (const entry of list) {
          if (!entry || !fetchTextAddressPublic(entry.address)) return reject(new FetchTextRefusal('name resolves to a non-public address'));
        }
        const droppedNat64 = list.length !== answers.length;
        const first = (droppedNat64 && list.find((entry) => ipv4Octets(String(entry.address)))) || list[0];
        return resolve({ address: first.address, family: first.address.indexOf(':') !== -1 ? 6 : 4 });
      });
    } catch (_) {
      reject(new FetchTextRefusal('name not resolved'));
    }
  });
}

function fetchTextSameAddress(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const strip = (x) => x.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').toLowerCase();
  if (strip(a) === strip(b)) return true;
  const x = ipv6Bytes(a);
  const y = ipv6Bytes(b);
  return !!x && !!y && x.every((v, k) => v === y[k]);
}

/**
 * One GET of `u`, connected to `pinned`: resolves to { status, location } for a
 * redirect, or { status, contentType, body, bytes, truncated }; rejects with a
 * FetchTextRefusal. The body is read only for an allowed type and kept up to
 * FETCH_TEXT_MAX_RAW_BYTES. `request` is https.request, injectable for tests.
 */
function fetchTextRequest(u, pinned, signal, request) {
  const send = request || https.request;
  return new Promise((resolve, reject) => {
    let done = false;
    let req;
    let res;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const fail = (why) => {
      if (res) res.destroy();
      if (req) req.destroy();
      const refusal = new FetchTextRefusal(why);
      refusal.status = res ? res.statusCode || 0 : 0;
      finish(reject, refusal);
    };
    const onAbort = () => fail('deadline');
    if (signal) {
      if (signal.aborted) return fail('deadline');
      signal.addEventListener('abort', onAbort);
    }
    // The connection goes to the address checked above, never to a new answer.
    const lookup = (host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (opts && typeof opts === 'object' && opts.all) return callback(null, [{ address: pinned.address, family: pinned.family }]);
      return callback(null, pinned.address, pinned.family);
    };
    try {
      req = send(
        {
          method: 'GET',
          protocol: 'https:',
          hostname: u.hostname,
          servername: u.hostname,
          port: 443,
          path: `${u.pathname}${u.search}`,
          headers: Object.assign({}, FETCH_TEXT_HEADERS),
          agent: false,
          lookup,
        },
        (response) => {
          res = response;
          const status = res.statusCode || 0;
          if (!fetchTextSameAddress(res.socket && res.socket.remoteAddress, pinned.address)) return fail('connected to another address');
          const headers = res.headers || {};
          if ([301, 302, 303, 307, 308].indexOf(status) !== -1) {
            res.destroy();
            return finish(resolve, { status, location: typeof headers.location === 'string' ? headers.location : '' });
          }
          if (status < 200 || status > 299) return fail(`status ${status}`);
          const contentType = String(headers['content-type'] || '').toLowerCase();
          const mime = contentType.split(';')[0].trim();
          if (FETCH_TEXT_TYPES.indexOf(mime) === -1) return fail(`content type ${mime.replace(/[^a-z0-9.+/-]/g, '').slice(0, 60) || 'missing'}`);
          const encoding = String(headers['content-encoding'] || 'identity').toLowerCase().trim();
          let stream = res;
          if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
          else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
          else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
          else if (encoding !== 'identity' && encoding !== '') return fail('content encoding not supported');
          let raw = 0;
          let kept = 0;
          let truncated = false;
          const chunks = [];
          const settle = () => finish(resolve, { status, contentType, body: Buffer.concat(chunks), bytes: raw, truncated });
          const broken = () => (chunks.length ? settle() : fail('body unreadable'));
          // A compressed body is capped on the wire too: a stream of empty
          // blocks decodes to nothing and would otherwise run to the deadline.
          if (stream !== res) {
            res.on('data', (c) => {
              raw += c.length;
              if (raw > FETCH_TEXT_MAX_COMPRESSED_BYTES && !done) {
                stream.destroy();
                fail('body too large');
              }
            });
          }
          stream.on('data', (c) => {
            if (done) return;
            if (stream === res) raw += c.length;
            const room = FETCH_TEXT_MAX_RAW_BYTES - kept;
            if (c.length >= room) {
              chunks.push(c.subarray(0, room));
              kept += room;
              truncated = true;
              settle();
              res.destroy();
              if (stream !== res) stream.destroy();
              return;
            }
            chunks.push(c);
            kept += c.length;
          });
          stream.on('end', settle);
          stream.on('error', broken);
          res.on('error', broken);
          res.on('aborted', broken);
          return undefined;
        },
      );
    } catch (_) {
      fail('request failed');
      return undefined;
    }
    req.on('error', () => fail('request failed'));
    req.end();
    return undefined;
  });
}

function fetchTextCharset(contentType, body) {
  const fromHeader = /charset\s*=\s*"?([A-Za-z0-9_.:-]{1,40})/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = body.subarray(0, 4096).toString('latin1');
  const meta = /<meta[^>]{0,200}?charset\s*=\s*["']?([A-Za-z0-9_.:-]{1,40})/i.exec(head);
  return meta ? meta[1].toLowerCase() : 'utf-8';
}

function fetchTextDecode(body, charset) {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(body);
  } catch (_) {
    return new TextDecoder('utf-8', { fatal: false }).decode(body);
  }
}

const HTML_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'nav', 'footer', 'aside', 'form', 'iframe', 'object', 'embed', 'select', 'button', 'head', 'canvas', 'video', 'audio', 'dialog']);
const HTML_BLOCK_TAGS = new Set(['p', 'div', 'br', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'table', 'section', 'article', 'main', 'blockquote', 'pre', 'dd', 'dt', 'dl', 'figcaption', 'figure', 'hr', 'header', 'caption', 'summary', 'details', 'address']);
const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', laquo: '\u00ab', raquo: '\u00bb', ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', middot: '\u00b7', bull: '\u2022', times: '\u00d7', deg: '\u00b0', minus: '\u2212', plusmn: '\u00b1', micro: '\u00b5', le: '\u2264', ge: '\u2265' };

function decodeHtmlEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (all, ent) => {
    if (ent.charAt(0) === '#') {
      const code = ent.charAt(1).toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return ' ';
      return String.fromCodePoint(code);
    }
    const named = HTML_ENTITIES[ent.toLowerCase()];
    return named === undefined ? all : named;
  });
}

/** The text of `html` between `from` and `to`, tags dropped. Linear in the length. Pure. */
function htmlSliceToText(html, from, to) {
  const out = [];
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9-]{0,31})\b[^<>]*>/y;
  let i = from;
  while (i < to) {
    const lt = html.indexOf('<', i);
    if (lt === -1 || lt >= to) {
      out.push(html.slice(i, to));
      break;
    }
    out.push(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? to : end + 3;
      continue;
    }
    const next = html.charAt(lt + 1);
    if (next === '!' || next === '?') {
      const end = html.indexOf('>', lt + 2);
      i = end === -1 ? to : end + 1;
      continue;
    }
    tagRe.lastIndex = lt;
    const m = tagRe.exec(html);
    if (!m) {
      out.push('<');
      i = lt + 1;
      continue;
    }
    const name = m[2].toLowerCase();
    i = tagRe.lastIndex;
    if (!m[1] && HTML_SKIP_TAGS.has(name) && !/\/>$/.test(m[0])) {
      const closeRe = new RegExp(`</${name}\\b[^<>]*>`, 'gi');
      closeRe.lastIndex = i;
      const close = closeRe.exec(html);
      i = close ? closeRe.lastIndex : to;
      out.push('\n');
      continue;
    }
    if (HTML_BLOCK_TAGS.has(name)) out.push(name === 'li' && !m[1] ? '\n- ' : '\n');
    else out.push(' ');
  }
  return out.join('');
}

/** The region of the page that holds the article: <article>, else <main>, else all. */
function htmlMainRegion(html) {
  for (const tag of ['article', 'main']) {
    const open = new RegExp(`<${tag}\\b[^<>]*>`, 'i').exec(html);
    if (!open) continue;
    const closeRe = new RegExp(`</${tag}\\s*>`, 'gi');
    let last = -1;
    let m;
    while ((m = closeRe.exec(html))) last = m.index;
    if (last > open.index) return { from: open.index, to: last };
  }
  return { from: 0, to: html.length };
}

/** A fetched text with controls dropped and whitespace collapsed. Pure. */
function cleanFetchedText(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .filter((line) => line && line !== '-')
    .join('\n')
    .trim();
}

/** HTML to plain text: the article region when it holds enough text. Pure. */
function htmlToText(html) {
  const region = htmlMainRegion(html);
  if (region.from !== 0 || region.to !== html.length) {
    const inner = cleanFetchedText(decodeHtmlEntities(htmlSliceToText(html, region.from, region.to)));
    if (Array.from(inner).length >= 500) return inner;
  }
  return cleanFetchedText(decodeHtmlEntities(htmlSliceToText(html, 0, html.length)));
}

// v54 (2026-11-11): page chrome before the cut. A journal page opens with
// navigation, a cookie banner and "Skip to main content", and ends with the
// reference list, so the character budget went to those and not to the paper.
// trimFetchedBoilerplate drops, deterministically and conservatively:
//   - lines that are exactly a known navigation / chrome phrase
//     (FETCH_TEXT_CHROME_LINES, case-insensitive, a leading "- " ignored);
//   - cookie-banner lines (mention cookies and accept / consent / settings /
//     preferences / manage / reject / agree / use, at most 400 characters);
//   - a short line (at most 40 characters, no digit, not a key section
//     heading) seen three or more times: only its first occurrence is kept;
//   - everything from a "References" / "Bibliography" / 参考文献 / 引用文献
//     heading line on, when that line starts past 30% of the text (a link
//     with that name near the top is left alone).
// A page that would come out empty is returned unchanged.
const FETCH_TEXT_CHROME_LINES = new Set([
  'skip to main content', 'skip to content', 'skip to navigation', 'skip navigation', 'jump to main content', 'jump to content',
  'menu', 'main menu', 'search', 'search all content', 'log in', 'login', 'sign in', 'sign up', 'register', 'subscribe',
  'my account', 'cart', 'close', 'share', 'share this article', 'advertisement', 'back to top', 'print', 'email',
  'download pdf', 'download citation', 'cite this article', 'access through your institution', 'buy article pdf',
  'buy now', 'view all journals', 'explore content', 'about the journal', 'publish with us', 'open access',
  'メニュー', '検索', 'ログイン', '新規登録', '共有', 'ページの先頭へ', '本文へスキップ', '本文へ移動', '広告',
]);
const FETCH_TEXT_COOKIE_RE = /\bcookies?\b|クッキー|Cookie/i;
const FETCH_TEXT_COOKIE_ACTION_RE = /accept|consent|settings|preferences|manage|reject|agree|\buse\b|同意|設定|使用/i;
const FETCH_TEXT_REFERENCES_RE = /^(?:\d{1,2}[.)]?\s+)?(?:references|reference list|bibliography|works cited|literature cited|参考文献|引用文献|文献)\s*[:：]?$/i;

/** A fetched text without obvious page chrome and the reference list. Pure. */
function trimFetchedBoilerplate(text) {
  const src = String(text);
  const lines = src.split('\n');
  const norm = (line) => line.replace(/^-\s+/, '').trim();
  const counts = new Map();
  for (const line of lines) {
    const t = norm(line).toLowerCase();
    if (t.length <= 40 && !/\d/.test(t)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  let refAt = -1;
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (offset > src.length * 0.3 && FETCH_TEXT_REFERENCES_RE.test(norm(lines[i]))) {
      refAt = i;
      break;
    }
    offset += lines[i].length + 1;
  }
  const seen = new Set();
  const out = [];
  for (const line of refAt === -1 ? lines : lines.slice(0, refAt)) {
    const t = norm(line);
    const low = t.toLowerCase();
    if (FETCH_TEXT_CHROME_LINES.has(low.replace(/[.:：。]$/, ''))) continue;
    if (t.length <= 400 && FETCH_TEXT_COOKIE_RE.test(t) && FETCH_TEXT_COOKIE_ACTION_RE.test(t)) continue;
    if ((counts.get(low) || 0) >= 3 && !isKeySectionHeading(t)) {
      if (seen.has(low)) continue;
      seen.add(low);
    }
    out.push(line);
  }
  const trimmed = out.join('\n').trim();
  return trimmed ? trimmed : src;
}

// v54 (2026-11-11): a long page is cut keeping its key sections. A paper's
// methods, results, discussion and limitations come after the page chrome and
// the introduction, so a plain head cut dropped them first. Over the budget,
// cutKeepingSections keeps the head (at least SECTION_CUT_HEAD_SHARE of the
// budget, more when the key sections are short), then each section whose
// heading line names Methods / Results / Discussion / Limitations / Conclusion
// (or 方法 / 結果 / 考察 / 限界 / 結論 and the like), in page order, each running to
// the next key heading. The rest of the budget is shared equally among those
// sections (a short one leaves its share to the others), so a long Methods
// cannot crowd out Limitations. A part that does not fit is cut at a line end,
// one left under SECTION_CUT_MIN_PART_CHARS is dropped, and a gap is marked
// with SECTION_CUT_MARK. A text with no key
// heading is cut at the head as before. Deterministic and pure. The same code
// is in scripts/shelly-plan-executor.js (the per-source prompt budget).
const SECTION_CUT_MARK = '[… cut]';
const SECTION_CUT_HEAD_SHARE = 0.4;
const SECTION_CUT_MIN_PART_CHARS = 120;
const SECTION_CUT_HEADING_MAX_CHARS = 60;
const SECTION_CUT_HEADING_RE = /^(?:(?:\d{1,2}(?:\.\d{1,2}){0,2}|[IVX]{1,4})[.)]?\s+)?(?:(?:materials?\s+and\s+)?methods?|methodology|study design|procedures?|participants|measures|results?|findings|results and discussion|(?:general\s+)?discussion|(?:strengths and\s+)?limitations?(?:\s+of\s+(?:the|this)\s+study)?|study limitations|conclusions?|方法|研究方法|対象と方法|対象者|手続き|結果|考察|総合考察|限界|研究の限界|本研究の限界|結論)\s*[:：]?$/i;

/** True when one line of fetched text is a key section heading. Pure. */
function isKeySectionHeading(line) {
  const t = String(line).replace(/^-\s+/, '').trim();
  return t.length > 0 && t.length <= SECTION_CUT_HEADING_MAX_CHARS && SECTION_CUT_HEADING_RE.test(t);
}

/** The first `budget` code points of `chars`, cut at a line end when one is near. Pure. */
function cutCharsAtLine(chars, budget) {
  if (chars.length <= budget) return chars.join('');
  const head = chars.slice(0, Math.max(0, budget)).join('');
  const nl = head.lastIndexOf('\n');
  return nl > head.length * 0.6 ? head.slice(0, nl) : head;
}

/** { text, cut }: `text` within `budget` code points, keeping the head and the key sections. Pure. */
function cutKeepingSections(text, budget) {
  const src = String(text);
  const all = Array.from(src);
  if (all.length <= budget) return { text: src, cut: false };
  // Only the last line with a given heading starts a section: a page's table
  // of contents names the same headings before the body does.
  const lines = src.split('\n');
  const keyOf = (line) => line.replace(/^-\s+/, '').trim().toLowerCase();
  const lastAt = new Map();
  lines.forEach((line, i) => {
    if (isKeySectionHeading(line)) lastAt.set(keyOf(line), i);
  });
  const parts = [[]];
  lines.forEach((line, i) => {
    if (lastAt.get(keyOf(line)) === i) parts.push([line]);
    else parts[parts.length - 1].push(line);
  });
  if (parts.length === 1) return { text: cutCharsAtLine(all, budget), cut: true };
  const mark = Array.from(`\n${SECTION_CUT_MARK}\n`).length;
  const head = Array.from(parts[0].join('\n'));
  const sections = parts.slice(1).map((p) => Array.from(p.join('\n')));
  const sectionsTotal = sections.reduce((n, s) => n + s.length + mark, 0);
  const headBudget = Math.min(head.length, Math.max(Math.floor(budget * SECTION_CUT_HEAD_SHARE), budget - sectionsTotal));
  const out = [];
  let used = 0;
  let gap = false;
  if (head.length) {
    const h = headBudget > 0 ? cutCharsAtLine(head, headBudget) : '';
    if (h) {
      out.push(h);
      used += Array.from(h).length + 1;
    }
    gap = Array.from(h).length < head.length;
  }
  // The room after the head is shared among the key sections (each also pays
  // for one gap mark), so a long Methods cannot crowd out Limitations: equal
  // shares, and what a short section leaves goes to the longer ones.
  const room = Math.max(0, budget - used - sections.length * mark);
  const allot = sections.map(() => 0);
  let left = room;
  for (let round = 0; round < sections.length && left > 0; round += 1) {
    const hungry = sections.map((_, i) => i).filter((i) => allot[i] < sections[i].length);
    if (!hungry.length) break;
    const per = Math.floor(left / hungry.length);
    if (per <= 0) break;
    for (const i of hungry) {
      const take = Math.min(per, sections[i].length - allot[i]);
      allot[i] += take;
      left -= take;
    }
  }
  sections.forEach((s, i) => {
    if (allot[i] < Math.min(s.length, SECTION_CUT_MIN_PART_CHARS)) {
      gap = true;
      return;
    }
    const piece = cutCharsAtLine(s, allot[i]);
    if (gap && out.length) out.push(SECTION_CUT_MARK);
    out.push(piece);
    gap = Array.from(piece).length < s.length;
  });
  return { text: out.join('\n'), cut: true };
}

/** { text, truncated }: at most `maxChars` characters, keeping the key sections (v54). Pure. */
function capFetchedText(text, maxChars) {
  const r = cutKeepingSections(text, maxChars);
  return { text: r.text, truncated: r.cut };
}

/**
 * One URL through every rule above: { ok: true, status, finalUrl, finalHost,
 * bytes, sha, text, chars, truncated, redirects } or { ok: false, reason,
 * status, finalHost, redirects }. deps: { lookup, request } for tests.
 */
async function fetchTextUrl(url, maxChars, signal, deps) {
  const d = deps || {};
  let current = url;
  let redirects = 0;
  let status = 0;
  let finalHost = null;
  try {
    for (;;) {
      const u = fetchTextUrlOk(current);
      if (!u) throw new FetchTextRefusal(redirects ? 'redirect to a refused address' : 'refused address');
      finalHost = u.hostname.toLowerCase();
      const pinned = await fetchTextResolve(u.hostname, d.lookup);
      if (signal && signal.aborted) throw new FetchTextRefusal('deadline');
      const res = await fetchTextRequest(u, pinned, signal, d.request);
      status = res.status;
      if (res.location !== undefined) {
        if (redirects >= FETCH_TEXT_MAX_REDIRECTS) throw new FetchTextRefusal('too many redirects');
        let next;
        try {
          next = new URL(res.location, u).href;
        } catch (_) {
          throw new FetchTextRefusal('redirect to a refused address');
        }
        redirects += 1;
        current = next;
        continue;
      }
      const decoded = fetchTextDecode(res.body, fetchTextCharset(res.contentType, res.body));
      const plain = trimFetchedBoilerplate(res.contentType.indexOf('text/plain') === 0 ? cleanFetchedText(decoded) : htmlToText(decoded));
      if (!plain) throw new FetchTextRefusal('no text');
      const capped = capFetchedText(plain, maxChars);
      return {
        ok: true,
        status,
        finalUrl: u.href,
        finalHost,
        bytes: res.bytes,
        sha: crypto.createHash('sha256').update(res.body).digest('hex'),
        text: capped.text,
        chars: Array.from(capped.text).length,
        truncated: capped.truncated || res.truncated,
        redirects,
      };
    }
  } catch (e) {
    return { ok: false, reason: e instanceof FetchTextRefusal ? e.message : 'request failed', status: (e && e.status) || status, finalHost, redirects };
  }
}

/** Resolves to the exit code. `fetcher(url, maxChars, signal)` is injected for tests. */
async function runFetchText(args, nowIso, nowMs, fetcher) {
  const auditFile = args['audit-log'] || '';
  const budgetFile = args['budget-file'] || '';
  let fds;
  try {
    fds = openOutErr(args.out || '', args.err || '');
  } catch (e) {
    process.stderr.write('cannot open out/err files\n');
    return EXIT.INTERNAL;
  }
  const close = (code) => {
    try { fs.closeSync(fds.outFd); } catch (_) {}
    try { fs.closeSync(fds.errFd); } catch (_) {}
    return code;
  };
  if (args.tainted === '1') {
    appendAudit(auditFile, { ts: nowIso, kind: 'http.fetch-text', decision: 'deny', reason: 'tainted run' });
    fs.writeSync(fds.errFd, 'http.fetch-text: refused on a tainted run\n');
    return close(EXIT.DENY);
  }
  let urls;
  try {
    urls = JSON.parse(fs.readFileSync(args['urls-file'] || '', 'utf8'));
  } catch (_) {
    urls = null;
  }
  const maxChars = Number(args['max-chars']);
  if (!Array.isArray(urls) || urls.length > FETCH_TEXT_MAX_URLS || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > FETCH_TEXT_MAX_CHARS) {
    fs.writeSync(fds.errFd, 'http.fetch-text: --urls-file must hold a JSON array of at most ' + FETCH_TEXT_MAX_URLS + ' URLs and --max-chars must be 1-' + FETCH_TEXT_MAX_CHARS + '\n');
    return close(EXIT.USAGE);
  }
  const wanted = [];
  for (const u of urls) {
    if (!fetchTextUrlOk(u)) {
      appendAudit(auditFile, { ts: nowIso, kind: 'http.fetch-text', host: (typeof u === 'string' && hostFromUrl(u)) || '<unparseable>', decision: 'deny', reason: 'refused address' });
    } else if (wanted.indexOf(u) === -1) {
      wanted.push(u);
    }
  }
  const charged = [];
  for (const u of wanted) {
    const charge = inspectOrChargeBudget(budgetFile, DEFAULT_BUDGET, nowMs, true);
    if (!charge.ok) {
      appendAudit(auditFile, { ts: nowIso, kind: 'http.fetch-text', host: hostFromUrl(u), decision: 'deny', reason: redact(charge.reason) });
      break;
    }
    charged.push(u);
  }
  if (wanted.length && !charged.length) {
    fs.writeSync(fds.errFd, 'capability broker BUDGET EXCEEDED: ' + formatBudgetExceededMessage(loadBudgetState(budgetFile, nowMs), DEFAULT_BUDGET, nowMs) + '\n');
    return close(EXIT.BUDGET);
  }
  const asked = Number(args['timeout-seconds']);
  const timeoutMs = Math.round(Math.min(Number.isFinite(asked) && asked > 0 ? asked : 15, FETCH_TEXT_TIMEOUT_MAX_SECONDS) * 1000);
  // One deadline for the whole call: what is not in by then is aborted.
  const controller = new AbortController();
  const results = charged.map(() => null);
  let timer;
  await Promise.race([
    Promise.all(charged.map((u, k) => Promise.resolve(fetcher(u, maxChars, controller.signal)).then((r) => { results[k] = r; }, () => {}))),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  controller.abort();
  const out = {};
  charged.forEach((u, k) => {
    const r = results[k] || { ok: false, reason: 'deadline', status: 0, finalHost: null, redirects: 0 };
    // An injected fetcher cannot widen what comes back: the text is cleaned
    // and cut again here, and the final address checked again.
    const text = r.ok && typeof r.text === 'string' ? capFetchedText(cleanFetchedText(r.text), maxChars).text : '';
    const ok = !!text && typeof r.finalUrl === 'string' && !!fetchTextUrlOk(r.finalUrl);
    if (ok) out[u] = { text, finalUrl: r.finalUrl, truncated: !!r.truncated };
    const line = {
      ts: nowIso,
      kind: 'http.fetch-text',
      host: hostFromUrl(u),
      finalHost: r.finalHost || null,
      decision: 'allow',
      status: Number(r.status) || 0,
      ok,
      redirects: Number(r.redirects) || 0,
      bytes: r.ok ? Number(r.bytes) || 0 : 0,
      sha: r.ok && typeof r.sha === 'string' && /^[0-9a-f]{64}$/.test(r.sha) ? r.sha : null,
      chars: ok ? Array.from(text).length : 0,
    };
    if (!ok) line.reason = String(r.reason || 'no text').replace(/[^A-Za-z0-9 ./+-]/g, '').slice(0, 80);
    appendAudit(auditFile, line);
  });
  fs.writeSync(fds.outFd, JSON.stringify(out));
  return close(EXIT.OK);
}

// ---------------------------------------------------------------------------
// FS-001 scoped.fs operations
// ---------------------------------------------------------------------------

function openOutErr(outFile, errFile) {
  if (!outFile || !errFile) throw new Error('out and err files are required');
  return {
    outFd: fs.openSync(outFile, 'w'),
    errFd: fs.openSync(errFile, 'w'),
  };
}

function runFsOp(args, nowIso) {
  const op = args.op || '';
  const targetPath = args.path || '';
  const auditFile = args['audit-log'] || '';
  let fds;
  try {
    fds = openOutErr(args.out || '', args.err || '');
  } catch (e) {
    process.stderr.write('cannot open out/err files\n');
    process.exit(EXIT.INTERNAL);
  }
  const finish = (code, verdict, extra) => {
    appendAudit(auditFile, buildFsAudit(nowIso, op, verdict, extra));
    try { fs.closeSync(fds.outFd); } catch (_) {}
    try { fs.closeSync(fds.errFd); } catch (_) {}
    process.exit(code);
  };

  const roots = readRoots(args);
  const verdict = classifyScopedPath(op, targetPath, roots, args.cwd || '/');
  if (verdict.decision !== 'allow') {
    fs.writeSync(fds.errFd, 'scoped.fs: ' + redact(verdict.reason) + '\n');
    return finish(EXIT.FS_DENY, verdict, { ok: false });
  }

  try {
    if (op === 'fs.read') {
      const data = fs.readFileSync(verdict.path);
      fs.writeSync(fds.outFd, data);
      return finish(EXIT.OK, verdict, { ok: true });
    }
    if (op === 'fs.write') {
      const inputFile = args['input-file'] || '';
      if (!inputFile) {
        fs.writeSync(fds.errFd, 'scoped.fs: --input-file is required for fs.write\n');
        return finish(EXIT.USAGE, verdict, { ok: false });
      }
      const inputVerdict = classifyScopedPath('fs.write input', inputFile, roots, args.cwd || '/');
      if (inputVerdict.decision !== 'allow') {
        const reason = 'fs.write input file is outside declared roots';
        const denyVerdict = {
          decision: 'deny',
          reason: reason,
          signals: inputVerdict.signals || ['outside-root'],
          path: verdict.path,
          root: verdict.root,
        };
        fs.writeSync(fds.errFd, 'scoped.fs: ' + redact(reason) + '\n');
        return finish(EXIT.FS_DENY, denyVerdict, { ok: false });
      }
      fs.mkdirSync(path.dirname(verdict.path), { recursive: true });
      const writeVerdict = classifyScopedPath(op, verdict.path, roots, args.cwd || '/');
      if (writeVerdict.decision !== 'allow') {
        fs.writeSync(fds.errFd, 'scoped.fs: ' + redact(writeVerdict.reason) + '\n');
        return finish(EXIT.FS_DENY, writeVerdict, { ok: false });
      }
      writeFileNoFollowFromFile(inputVerdict.path, writeVerdict.path);
      fs.writeSync(fds.outFd, verdict.path + '\n');
      return finish(EXIT.OK, writeVerdict, { ok: true });
    }
    if (op === 'fs.list') {
      const entries = fs.readdirSync(verdict.path, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other',
      }));
      fs.writeSync(fds.outFd, JSON.stringify(entries) + '\n');
      return finish(EXIT.OK, verdict, { ok: true });
    }
    if (op === 'fs.search') {
      const query = String(args.query || '');
      if (!query) {
        fs.writeSync(fds.errFd, 'scoped.fs: --query is required for fs.search\n');
        return finish(EXIT.USAGE, verdict, { ok: false });
      }
      const results = [];
      searchFiles(verdict.path, query, verdict.root, results, 200);
      fs.writeSync(fds.outFd, JSON.stringify(results) + '\n');
      return finish(EXIT.OK, verdict, { ok: true });
    }
    fs.writeSync(fds.errFd, 'scoped.fs: unknown op ' + op + '\n');
    return finish(EXIT.USAGE, verdict, { ok: false });
  } catch (e) {
    const reason = e && e.message ? e.message : String(e);
    fs.writeSync(fds.errFd, 'scoped.fs: ' + redact(reason) + '\n');
    return finish(EXIT.FS_DENY, verdict, { ok: false, reason: reason });
  }
}

function searchFiles(rootPath, query, allowedRoot, results, maxResults) {
  if (results.length >= maxResults) return;
  let stat;
  try {
    stat = fs.lstatSync(rootPath);
  } catch (_) {
    return;
  }
  const real = realpathWithMissingTail(rootPath);
  if (!isWithinRoot(allowedRoot, real)) return;
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    let entries = [];
    try {
      entries = fs.readdirSync(rootPath);
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return;
      searchFiles(path.join(rootPath, entry), query, allowedRoot, results, maxResults);
    }
    return;
  }
  if (!stat.isFile() || stat.size > 1024 * 1024) return;
  try {
    const text = fs.readFileSync(rootPath, 'utf8');
    const idx = text.indexOf(query);
    if (idx !== -1) {
      results.push({ path: real, index: idx, preview: text.slice(Math.max(0, idx - 80), idx + query.length + 80) });
    }
  } catch (_) {
    /* binary/unreadable */
  }
}

// ---------------------------------------------------------------------------
// EXEC-001 workspace.exec
// ---------------------------------------------------------------------------

function safeExecEnv() {
  const env = {};
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (!env.PATH) env.PATH = '/system/bin:/bin:/usr/bin';
  return env;
}

function writeSafeEnv(outFd, variableName) {
  const env = safeExecEnv();
  const keys = Object.keys(env).sort();
  if (variableName) {
    if (Object.prototype.hasOwnProperty.call(env, variableName)) {
      fs.writeSync(outFd, variableName + '=' + env[variableName] + '\n');
      return 0;
    }
    return 1;
  }
  for (const key of keys) {
    fs.writeSync(outFd, key + '=' + env[key] + '\n');
  }
  return 0;
}

function safeReadScopedFile(filePath, roots, cwd) {
  const verdict = classifyScopedPath('workspace.exec file', filePath, roots, cwd);
  if (verdict.decision !== 'allow') return { ok: false, verdict: verdict, reason: verdict.reason };
  let stat;
  try {
    stat = fs.statSync(verdict.path);
  } catch (e) {
    return { ok: false, verdict: verdict, reason: e && e.message ? e.message : 'cannot stat file' };
  }
  if (!stat.isFile()) return { ok: false, verdict: verdict, reason: 'path is not a regular file' };
  if (stat.size > 1024 * 1024) return { ok: false, verdict: verdict, reason: 'file exceeds workspace.exec 1MiB read limit' };
  try {
    return { ok: true, path: verdict.path, data: fs.readFileSync(verdict.path) };
  } catch (e) {
    return { ok: false, verdict: verdict, reason: e && e.message ? e.message : 'cannot read file' };
  }
}

function renderScopedList(targetPath, roots, cwd, longFormat, allEntries) {
  const verdict = classifyScopedPath('workspace.exec list', targetPath || '.', roots, cwd);
  if (verdict.decision !== 'allow') return { ok: false, reason: verdict.reason };
  let stat;
  try {
    stat = fs.lstatSync(verdict.path);
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : 'cannot stat path' };
  }
  if (!stat.isDirectory()) {
    return { ok: true, text: verdict.path + '\n' };
  }
  let entries;
  try {
    entries = fs.readdirSync(verdict.path, { withFileTypes: true });
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : 'cannot list directory' };
  }
  const lines = entries
    .filter((entry) => allEntries || entry.name[0] !== '.')
    .map((entry) => {
      const suffix = entry.isDirectory() ? '/' : entry.isSymbolicLink() ? '@' : '';
      if (!longFormat) return entry.name + suffix;
      const full = path.join(verdict.path, entry.name);
      let size = 0;
      try { size = fs.lstatSync(full).size; } catch (_) {}
      return String(size).padStart(8, ' ') + ' ' + entry.name + suffix;
    })
    .sort();
  return { ok: true, text: lines.join('\n') + (lines.length ? '\n' : '') };
}

function renderScopedGrep(argv, roots, cwd) {
  let ignoreCase = false;
  const rest = [];
  for (const arg of argv.slice(1)) {
    if (arg === '-i') ignoreCase = true;
    else if (arg === '-n' || arg === '-r' || arg === '-R') {
      /* accepted for template compatibility; output is path:index:preview */
    } else {
      rest.push(arg);
    }
  }
  const query = rest[0];
  const paths = rest.slice(1);
  const needle = ignoreCase ? query.toLowerCase() : query;
  const results = [];
  for (const rawPath of paths) {
    const verdict = classifyScopedPath('workspace.exec grep', rawPath, roots, cwd);
    if (verdict.decision !== 'allow') return { ok: false, reason: verdict.reason };
    if (ignoreCase) {
      collectCaseInsensitiveMatches(verdict.path, needle, verdict.root, results, 200);
    } else {
      searchFiles(verdict.path, query, verdict.root, results, 200);
    }
    if (results.length >= 200) break;
  }
  const text = results.slice(0, 200).map((item) => item.path + ':' + item.index + ':' + item.preview.replace(/\n/g, '\\n')).join('\n');
  return { ok: true, text: text + (text ? '\n' : '') };
}

function collectCaseInsensitiveMatches(rootPath, needle, allowedRoot, results, maxResults) {
  if (results.length >= maxResults) return;
  let stat;
  try {
    stat = fs.lstatSync(rootPath);
  } catch (_) {
    return;
  }
  const real = realpathWithMissingTail(rootPath);
  if (!isWithinRoot(allowedRoot, real)) return;
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    let entries = [];
    try {
      entries = fs.readdirSync(rootPath);
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return;
      collectCaseInsensitiveMatches(path.join(rootPath, entry), needle, allowedRoot, results, maxResults);
    }
    return;
  }
  if (!stat.isFile() || stat.size > 1024 * 1024) return;
  try {
    const text = fs.readFileSync(rootPath, 'utf8');
    const idx = text.toLowerCase().indexOf(needle);
    if (idx !== -1) {
      results.push({ path: real, index: idx, preview: text.slice(Math.max(0, idx - 80), idx + needle.length + 80) });
    }
  } catch (_) {
    /* binary/unreadable */
  }
}

function runWorkspaceExec(args, nowIso) {
  const auditFile = args['audit-log'] || '';
  const outFile = args.out || '';
  const errFile = args.err || '';
  const commandFile = args['command-file'] || '';
  const timeoutSeconds = Number(args['timeout-seconds'] || '600');
  const roots = readRoots(args);
  const commandFileVerdict = classifyScopedPath('workspace.exec command file', commandFile, roots, roots[0] || '/');
  if (commandFileVerdict.decision !== 'allow') {
    process.stderr.write('workspace.exec: command file is outside declared roots\n');
    appendAudit(auditFile, buildExecAudit(nowIso, {
      decision: 'deny',
      reason: commandFileVerdict.reason,
      signals: commandFileVerdict.signals,
      path: commandFileVerdict.path,
      root: commandFileVerdict.root,
      dangerLevel: 'SAFE',
      command: null,
    }, timeoutSeconds, { ok: false }));
    process.exit(EXIT.EXEC_DENY);
  }
  let command = '';
  try {
    command = fs.readFileSync(commandFile, 'utf8');
  } catch (_) {
    process.stderr.write('workspace.exec: cannot read command file\n');
    process.exit(EXIT.USAGE);
  }
  let fds;
  try {
    fds = openOutErr(outFile, errFile);
  } catch (_) {
    process.stderr.write('cannot open out/err files\n');
    process.exit(EXIT.INTERNAL);
  }
  const verdict = classifyWorkspaceExec(command, args.cwd || '', roots);
  const finish = (code, extra) => {
    appendAudit(auditFile, buildExecAudit(nowIso, verdict, timeoutSeconds, extra));
    try { fs.closeSync(fds.outFd); } catch (_) {}
    try { fs.closeSync(fds.errFd); } catch (_) {}
    process.exit(code);
  };
  if (verdict.decision !== 'allow') {
    fs.writeSync(fds.errFd, 'workspace.exec: ' + redact(verdict.reason) + '\n');
    return finish(EXIT.EXEC_DENY, { ok: false });
  }

  const cmd = verdict.command;
  if (!cmd) {
    fs.writeSync(fds.errFd, 'workspace.exec: command template missing\n');
    return finish(EXIT.EXEC_DENY, { ok: false, reason: 'command template missing' });
  }

  try {
    if (cmd.template === 'env') {
      return finish(writeSafeEnv(fds.outFd, null), { ok: true, exitCode: 0 });
    }
    if (cmd.template === 'printenv') {
      const rc = writeSafeEnv(fds.outFd, cmd.argv[1] || null);
      return finish(rc, { ok: rc === 0, exitCode: rc });
    }
    if (cmd.template === 'pwd') {
      fs.writeSync(fds.outFd, verdict.path + '\n');
      return finish(0, { ok: true, exitCode: 0 });
    }
    if (cmd.template === 'true') return finish(0, { ok: true, exitCode: 0 });
    if (cmd.template === 'false') return finish(1, { ok: false, exitCode: 1 });
    if (cmd.template === 'printf') {
      fs.writeSync(fds.outFd, cmd.argv.slice(1).join(''));
      return finish(0, { ok: true, exitCode: 0 });
    }
    if (cmd.template === 'sleep') {
      const seconds = Number(cmd.argv[1]);
      if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 && seconds > timeoutSeconds) {
        setTimeout(() => {
          fs.writeSync(fds.errFd, 'workspace.exec: timed out\n');
          finish(124, { ok: false, exitCode: 124, reason: 'timed out' });
        }, timeoutSeconds * 1000);
        return;
      }
      setTimeout(() => finish(0, { ok: true, exitCode: 0 }), Math.max(0, seconds * 1000));
      return;
    }
    if (cmd.template === 'cat') {
      for (const rawPath of cmd.pathArgs) {
        const read = safeReadScopedFile(rawPath, roots, verdict.path);
        if (!read.ok) {
          fs.writeSync(fds.errFd, 'workspace.exec: ' + redact(read.reason) + '\n');
          return finish(EXIT.EXEC_DENY, { ok: false, reason: read.reason });
        }
        fs.writeSync(fds.outFd, read.data);
      }
      return finish(0, { ok: true, exitCode: 0 });
    }
    if (cmd.template === 'ls') {
      const longFormat = cmd.argv.indexOf('-l') !== -1 || cmd.argv.indexOf('-la') !== -1 || cmd.argv.indexOf('-al') !== -1;
      const allEntries = cmd.argv.indexOf('-a') !== -1 || cmd.argv.indexOf('-la') !== -1 || cmd.argv.indexOf('-al') !== -1;
      const targets = cmd.pathArgs.length ? cmd.pathArgs : ['.'];
      for (const target of targets) {
        const listed = renderScopedList(target, roots, verdict.path, longFormat, allEntries);
        if (!listed.ok) {
          fs.writeSync(fds.errFd, 'workspace.exec: ' + redact(listed.reason) + '\n');
          return finish(EXIT.EXEC_DENY, { ok: false, reason: listed.reason });
        }
        fs.writeSync(fds.outFd, listed.text);
      }
      return finish(0, { ok: true, exitCode: 0 });
    }
    if (cmd.template === 'grep') {
      const rendered = renderScopedGrep(cmd.argv, roots, verdict.path);
      if (!rendered.ok) {
        fs.writeSync(fds.errFd, 'workspace.exec: ' + redact(rendered.reason) + '\n');
        return finish(EXIT.EXEC_DENY, { ok: false, reason: rendered.reason });
      }
      fs.writeSync(fds.outFd, rendered.text);
      return finish(rendered.text ? 0 : 1, { ok: Boolean(rendered.text), exitCode: rendered.text ? 0 : 1 });
    }
  } catch (e) {
    const reason = e && e.message ? e.message : String(e);
    fs.writeSync(fds.errFd, 'workspace.exec: ' + redact(reason) + '\n');
    return finish(EXIT.EXEC_DENY, { ok: false, reason: reason });
  }

  fs.writeSync(fds.errFd, 'workspace.exec: unsupported command template\n');
  return finish(EXIT.EXEC_DENY, { ok: false, reason: 'unsupported command template' });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.slice(0, 2) === '--') {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.slice(0, 2) === '--') {
        args[key] = '1';
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  // A launched broker may already be orphaned when JS starts. The executor
  // passes its own PID before spawning; standalone callers use their parent.
  const ownerPid = args['executor-pid'] === undefined ? process.ppid : Number(args['executor-pid']);
  const op = args.op || 'http.request';
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (op === 'fs.read' || op === 'fs.write' || op === 'fs.list' || op === 'fs.search') {
    return runFsOp(args, nowIso);
  }
  if (op === 'workspace.exec') {
    return runWorkspaceExec(args, nowIso);
  }
  if (op === 'http.resolve-redirect') {
    runResolveRedirects(args, nowIso, nowMs, probeGroundingRedirect).then(
      (code) => process.exit(code),
      () => process.exit(EXIT.INTERNAL),
    );
    return undefined;
  }
  if (op === 'http.fetch-text') {
    runFetchText(args, nowIso, nowMs, (u, maxChars, signal) => fetchTextUrl(u, maxChars, signal)).then(
      (code) => process.exit(code),
      () => process.exit(EXIT.INTERNAL),
    );
    return undefined;
  }
  if (op !== 'http.request') {
    process.stderr.write('unknown capability op: ' + op + '\n');
    process.exit(EXIT.USAGE);
  }

  const method = (args.method || 'POST').toUpperCase();
  const url = args.url || '';
  const authRef = args['auth-ref'] || '';
  // Native keeps the ingress mark distinct from notification taint. Both
  // prohibit the owner-bound remote local key, including a direct broker call.
  const tainted = args.tainted === '1' || (authRef === LOCAL_LLM_AUTH_REF.ref &&
    (process.env.SHELLY_INGRESS_TAINTED === '1' || process.env.SHELLY_CAP_TAINTED === '1'));
  const approved = args.approved === '1';
  const envFile = args['secret-env-file'] || '';
  const auditFile = args['audit-log'] || '';
  const budgetFile = args['budget-file'] || '';
  const outFile = args.out || '';
  const errFile = args.err || '';
  const bodyFile = args['body-file'] || '';
  // Optional caller-supplied extra headers (social-post connectors, 2026-07-22):
  // a JSON object file, e.g. {"Authorization":"Bearer …"}. This adds no new
  // egress capability — the caller (same uid) could already place any value in
  // the request BODY; it only lets header-authenticated APIs (Mastodon Bearer,
  // WordPress Basic, Bluesky session JWT) work through the broker choke point
  // so they keep its allowlist/approval/budget/audit guarantees. Broker-resolved
  // AUTH_REFS secrets are untouched: an auth-ref header is applied AFTER these
  // and therefore cannot be overridden into a different header name/host.
  const headerFile = args['header-file'] || '';
  const timeoutSeconds = args['timeout-seconds'] || '30';
  // Mid-run host approval (optional): all four must be present for the
  // 'approve' branch below to offer an interactive wait instead of failing
  // closed immediately — see requestHostApproval's doc comment.
  const approvalDir = args['approval-dir'] || '';
  const approvalReplyDir = args['approval-reply-dir'] || '';
  const approvalAgentId = args['agent-id'] || '';
  const approvalAgentName = args['agent-name'] || '';
  const approvalRunId = args['run-id'] || '';
  const approvalTimeoutSecondsRaw = Number(args['approval-timeout-seconds']);
  const approvalTimeoutSeconds =
    Number.isFinite(approvalTimeoutSecondsRaw) && approvalTimeoutSecondsRaw > 0 ? approvalTimeoutSecondsRaw : 120;
  // Set true when the budget was already charged for a mid-run approval
  // ATTEMPT (see below) — prevents double-charging a call that goes on to
  // succeed (attempt charge + send charge would over-count a single egress).
  let approvalAttemptCharged = false;

  if (!url || !outFile || !errFile) {
    process.stderr.write(
      'usage: --url <u> --out <f> --err <f> [--method] [--body-file] [--header-file] [--auth-ref] [--tainted 0|1] [--approved 0|1] ' +
        '[--secret-env-file] [--audit-log] [--budget-file] [--timeout-seconds] ' +
        '[--approval-dir] [--approval-reply-dir] [--agent-id] [--agent-name] [--run-id] [--approval-timeout-seconds]\n',
    );
    process.exit(EXIT.USAGE);
  }

  let outFd;
  let errFd;
  try {
    outFd = fs.openSync(outFile, 'w');
    errFd = fs.openSync(errFile, 'w');
  } catch (e) {
    process.stderr.write('cannot open out/err files\n');
    process.exit(EXIT.INTERNAL);
  }

  const finish = (code, verdict, extra) => {
    appendAudit(auditFile, buildAudit(nowIso, method, url, authRef, tainted, verdict, extra));
    try {
      fs.closeSync(outFd);
    } catch (_) {}
    try {
      fs.closeSync(errFd);
    } catch (_) {}
    process.exit(code);
  };

  // 1. Structural classification.
  // The local-llm ref is bound to LOCAL_LLM_URL from the key file itself. The
  // file is read ONCE: the origin and the key below come from the same
  // snapshot, so a concurrent config update cannot pair a new key with an old
  // origin.
  // The mode is checked with fstat on the SAME open file the text comes from
  // (a pathname check could see a different file).
  let localLlmEnvText = null;
  let localLlmEnvPerm = { ok: true };
  if (authRef === LOCAL_LLM_AUTH_REF.ref && envFile) {
    const snap = readSecretFileSnapshot(envFile);
    localLlmEnvText = snap.text;
    localLlmEnvPerm = snap.perm;
    if (!localLlmEnvPerm.ok) {
      fs.writeSync(errFd, 'capability broker: ' + redact(localLlmEnvPerm.reason) + '\n');
      return finish(EXIT.NO_SECRET, { decision: 'deny', reason: localLlmEnvPerm.reason, signals: ['secret-spend'] }, { reason: localLlmEnvPerm.reason });
    }
  }
  // A caller header (e.g. Host) could change which virtual host or TLS
  // identity the bound origin's key is sent to: the local-llm ref takes none.
  if (authRef === LOCAL_LLM_AUTH_REF.ref && headerFile) {
    const reason = 'auth_ref "' + LOCAL_LLM_AUTH_REF.ref + '" does not accept caller headers';
    fs.writeSync(errFd, 'capability broker DENIED [policy-denied]: ' + reason + '\n');
    return finish(EXIT.DENY, { decision: 'deny', reason: reason, signals: ['secret-spend'] });
  }
  const localLlmEndpointText = localLlmEnvText !== null ? canonicalEnvValue(localLlmEnvText, LOCAL_LLM_AUTH_REF.endpointEnvVar) : '';
  const verdict = classifyEgress(url, authRef, tainted, localLlmEndpointText);
  if (verdict.decision === 'deny') {
    const denyInfo = describeDenySignal(verdict, authRef);
    fs.writeSync(
      errFd,
      'capability broker DENIED [' + denyInfo.category + ']: ' + denyInfo.explanation + ' (' + redact(verdict.reason) + ')\n',
    );
    return finish(EXIT.DENY, verdict);
  }

  // 2. Budget (fail-closed). Checked BEFORE any mid-run approval prompt too —
  // see the charge below the approval branch. A run that has exhausted its
  // budget must not be able to keep generating human-facing approval
  // notifications; it should hit BUDGET immediately instead.
  let budgetState = loadBudgetState(budgetFile, nowMs);
  const budgetVerdict = checkBudget(budgetState, DEFAULT_BUDGET, nowMs);
  if (!budgetVerdict.ok) {
    const budgetMessage = formatBudgetExceededMessage(budgetState, DEFAULT_BUDGET, nowMs);
    fs.writeSync(errFd, 'capability broker BUDGET EXCEEDED: ' + budgetMessage + '\n');
    return finish(EXIT.BUDGET, verdict, { reason: budgetVerdict.reason });
  }

  if (verdict.decision === 'approve' && !approved) {
    // 2026-07-17 follow-up: a BARE non-allowlist-host verdict (no auth_ref —
    // see requestHostApproval's doc comment for why tainted-secret-spend never
    // reaches this path) can be resolved mid-run by a human, IF the caller
    // supplied every arg the wait needs. Older/other callers (or an operator
    // who hasn't wired the new args through yet) keep the exact prior
    // immediate fail-closed behaviour.
    const canOfferMidRunApproval =
      verdict.signals.indexOf('non-allowlist-host') !== -1 &&
      !authRef &&
      approvalDir &&
      approvalReplyDir &&
      approvalAgentId &&
      approvalRunId;
    if (canOfferMidRunApproval) {
      // Charge the budget for the ATTEMPT, before we know the outcome — a
      // denied/timed-out approval must still count against the run's budget,
      // or an agent stuck in a retry loop against a non-allowlisted host
      // could generate unbounded Allow/Deny notifications for the human with
      // zero cost to itself (independent security review, 2026-07-17).
      const chargeVerdict = inspectOrChargeBudget(budgetFile, DEFAULT_BUDGET, nowMs, true);
      budgetState = chargeVerdict.state || budgetState;
      if (!chargeVerdict.ok) {
        const budgetMessage = formatBudgetExceededMessage(budgetState, DEFAULT_BUDGET, nowMs);
        fs.writeSync(errFd, 'capability broker BUDGET EXCEEDED: ' + budgetMessage + '\n');
        return finish(EXIT.BUDGET, verdict, { reason: chargeVerdict.reason });
      }
      approvalAttemptCharged = true;
      let approvalPath = '';
      try {
        approvalPath = new URL(url).pathname;
      } catch (_) {
        /* keep '' */
      }
      const waitResult = requestHostApproval({
        approvalDir: approvalDir,
        approvalReplyDir: approvalReplyDir,
        runId: approvalRunId,
        agentId: approvalAgentId,
        agentName: approvalAgentName,
        host: hostFromUrl(url),
        path: approvalPath,
        method: method,
        timeoutSeconds: approvalTimeoutSeconds,
        auditFile: auditFile,
        nowIso: nowIso,
      });
      if (!waitResult.approved) {
        const approveInfo = describeApproveSignal(verdict, authRef);
        fs.writeSync(
          errFd,
          'capability broker BLOCKED [' +
            approveInfo.category +
            ']: ' +
            approveInfo.explanation +
            ' — ' +
            redact(waitResult.reason || verdict.reason) +
            ' (egress blocked — not approved)\n',
        );
        return finish(EXIT.APPROVAL_REQUIRED, verdict);
      }
      // Approved for THIS request only: fall through exactly as if
      // --approved 1 had been passed for this one call. The attempt was
      // already charged above, so the send-time charge further below is
      // skipped for this call (see approvalAttemptCharged).
    } else {
      // Fail-closed: a non-allowlist host is blocked unless the call site
      // already obtained a human approval (--approved 1), or (above) this
      // process itself just obtained one via the mid-run flow.
      const approveInfo = describeApproveSignal(verdict, authRef);
      fs.writeSync(
        errFd,
        'capability broker BLOCKED [' +
          approveInfo.category +
          ']: ' +
          approveInfo.explanation +
          ' (' +
          redact(verdict.reason) +
          ', egress blocked — not approved)\n',
      );
      return finish(EXIT.APPROVAL_REQUIRED, verdict);
    }
  }

  // 3. Secret-by-reference resolution (inside the broker only).
  //
  // SECRET-001 full de-source (2026-07-17 follow-up): three hardenings beyond
  // "the raw value never returns to the shell":
  //   (a) checkSecretFilePermissions fails closed if the .env file is
  //       group/world-accessible, instead of silently trusting whatever
  //       permissions it happens to have;
  //   (b) parseEnvFile is called with the ONE envVar this request needs, so
  //       the other configured backends' secrets are never even parsed into
  //       a JS object, let alone retained;
  //   (c) scrubEnvValue drops the resolved value's only live reference from
  //       `env` immediately after it is copied into the outbound header.
  const headers = {};
  if (headerFile) {
    let extraHeaders = null;
    try {
      extraHeaders = JSON.parse(fs.readFileSync(headerFile, 'utf8'));
    } catch (_) {
      extraHeaders = null;
    }
    if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
      for (const name of Object.keys(extraHeaders)) {
        if (typeof extraHeaders[name] === 'string') headers[name] = extraHeaders[name];
      }
    }
  }
  if (authRef) {
    // classifyEgress already validated existence + host binding
    const spec = authRef === LOCAL_LLM_AUTH_REF.ref ? LOCAL_LLM_AUTH_REF : AUTH_REFS[authRef];
    let env = {};
    if (envFile) {
      const permVerdict = localLlmEnvText !== null ? localLlmEnvPerm : checkSecretFilePermissions(envFile);
      if (!permVerdict.ok) {
        fs.writeSync(errFd, 'capability broker: ' + redact(permVerdict.reason) + '\n');
        return finish(EXIT.NO_SECRET, verdict, { reason: permVerdict.reason });
      }
      env =
        localLlmEnvText !== null
          ? { [spec.envVar]: canonicalEnvValue(localLlmEnvText, spec.envVar) }
          : parseEnvFile(envFile, spec.envVar);
    }
    const value = env[spec.envVar];
    if (!value) {
      const reason = 'auth_ref "' + authRef + '" has no configured secret (' + spec.envVar + ')';
      fs.writeSync(errFd, 'capability broker: ' + reason + '\n');
      return finish(EXIT.NO_SECRET, verdict, { reason: reason });
    }
    headers[spec.header] = spec.scheme + value;
    scrubEnvValue(env, spec.envVar);
  }

  // 4. Body (POST) and send.
  let bodyBuf = null;
  if (method !== 'GET' && bodyFile) {
    try {
      bodyBuf = fs.readFileSync(bodyFile);
    } catch (e) {
      fs.writeSync(errFd, 'capability broker: cannot read body file\n');
      return finish(EXIT.INTERNAL, verdict);
    }
  }

  // Count the call against the budget BEFORE sending (fail-closed: a crash mid-send
  // still consumed the slot). NOTE: http_post_json_retry re-invokes the broker once
  // per transient retry, so each retry counts as a separate egress here — intended,
  // since a retry IS a real outbound request; the budget caps actual egress, not
  // logical calls. Skipped if this call already paid the attempt-charge above
  // (a just-approved mid-run host) to avoid double-counting one egress as two.
  if (!approvalAttemptCharged) {
    const chargeVerdict = inspectOrChargeBudget(budgetFile, DEFAULT_BUDGET, nowMs, true);
    budgetState = chargeVerdict.state || budgetState;
    if (!chargeVerdict.ok) {
      const budgetMessage = formatBudgetExceededMessage(budgetState, DEFAULT_BUDGET, nowMs);
      fs.writeSync(errFd, 'capability broker BUDGET EXCEEDED: ' + budgetMessage + '\n');
      return finish(EXIT.BUDGET, verdict, { reason: chargeVerdict.reason });
    }
  }

  const send = (lookup, slotPermit) => {
    sendRequest(
      {
        method: method,
        url: url,
        bodyBuf: bodyBuf,
        headers: headers,
        timeoutSeconds: timeoutSeconds,
        outFd: outFd,
        errFd: errFd,
        lookup: lookup,
        direct: authRef === LOCAL_LLM_AUTH_REF.ref,
        observeLocalLlmCache: !!auditFile && authRef === LOCAL_LLM_AUTH_REF.ref,
      },
      (code, status, localLlmCache) => {
        if (slotPermit) slotPermit.close();
        finish(code, verdict, { status: status, ok: code === EXIT.OK, localLlmCache });
      },
    );
  };
  try {
    if (authRef === LOCAL_LLM_AUTH_REF.ref) {
      const deadline = args['dispatch-deadline-ms'] === undefined ? Infinity : Number(args['dispatch-deadline-ms']);
      const checkDispatch = () => {
        if (process.ppid !== ownerPid) throw new Error('local-LLM request owner exited');
        if (!(Date.now() < deadline)) throw new Error('local-LLM dispatch deadline expired');
      };
      pinLocalLlmHost(url, async (pinError, lookup) => {
        if (pinError) {
          try {
            fs.writeSync(errFd, 'capability broker DENIED [insecure-scheme]: ' + redact(pinError) + '\n');
          } catch (_) {}
          return finish(EXIT.DENY, { decision: 'deny', reason: pinError, signals: verdict.signals.concat(['insecure-scheme']) });
        }
        let slotPermit;
        try {
          slotPermit = await acquireLocalLlmSlot(envFile, url, bodyBuf, checkDispatch);
          checkDispatch();
          send(lookup, slotPermit);
        } catch (e) {
          if (slotPermit) slotPermit.close();
          const reason = e && e.message ? e.message : String(e);
          try {
            fs.writeSync(errFd, 'capability broker: ' + redact(reason) + '\n');
          } catch (_) {}
          finish(EXIT.HTTP_TRANSIENT, verdict, { status: 0, ok: false, reason: reason });
        }
      });
      return undefined;
    }
    send(null);
  } catch (e) {
    const reason = e && e.message ? e.message : String(e);
    try {
      fs.writeSync(errFd, 'capability broker: ' + redact(reason) + '\n');
    } catch (_) {}
    return finish(EXIT.HTTP_TRANSIENT, verdict, { status: 0, ok: false, reason: reason });
  }
}

// Only run the CLI entry point when this file is executed directly (`node
// shelly-capability-broker.js ...`, exactly how the generated agent .sh and
// the existing black-box tests invoke it) — NOT when it is `require()`d, so
// unit tests can exercise the pure helper functions below without also
// triggering main()'s process.exit-driven CLI flow. Behaviourally inert for
// every existing caller: require.main === module is true for direct
// execution, so `node scripts/shelly-capability-broker.js ...` still runs
// main() exactly as before.
if (require.main === module) {
  main();
}

module.exports = {
  classifyEgress,
  isPrivateNetworkHost,
  ipClass,
  isPrivateAddress,
  isAcceptableLocalLlmAddress,
  isLoopbackAlias,
  canonicalEnvValue,
  localLlmEndpoint,
  LOCAL_LLM_AUTH_REF,
  checkBudget,
  parseEnvFile,
  scrubEnvValue,
  evaluateSecretFileMode,
  checkSecretFilePermissions,
  describeDenySignal,
  describeApproveSignal,
  formatBudgetExceededMessage,
  redact,
  isGroundingRedirectUrl,
  groundingRedirectTarget,
  probeGroundingRedirect,
  runResolveRedirects,
  GROUNDING_REDIRECT_TIMEOUT_MAX_SECONDS,
  fetchTextUrlOk,
  fetchTextAddressPublic,
  fetchTextResolve,
  fetchTextRequest,
  fetchTextUrl,
  htmlToText,
  trimFetchedBoilerplate,
  cutKeepingSections,
  isKeySectionHeading,
  capFetchedText,
  SECTION_CUT_MARK,
  runFetchText,
  FETCH_TEXT_HEADERS,
  FETCH_TEXT_MAX_URLS,
  FETCH_TEXT_MAX_CHARS,
  FETCH_TEXT_MAX_RAW_BYTES,
  FETCH_TEXT_MAX_COMPRESSED_BYTES,
  FETCH_TEXT_MAX_REDIRECTS,
  FETCH_TEXT_TIMEOUT_MAX_SECONDS,
};
