# Proposal: zero-touch route for applying a value-free staged secret to an app-context-only setting

Status: Phase 1 proposal only. Nothing in this document is implemented.
Date: 2026-12-03
Trigger case: appending `AIDB_API_KEY` to `~/.shelly/agents/.env` from the staged file
`/sdcard/Android/data/dev.shelly.terminal/files/aidb-key.stage`.

This document never contains, and no route below ever puts, the key value into any text:
code, comments, command lines, argv, logs, audit lines, tool results or file names.

---

## 1. What was checked (sources)

| Area | File(s) | Finding relevant to this proposal |
|---|---|---|
| Gate, `policy-write` | `lib/agent-boundary-policy.ts` (signal list L40, deny L1018/L1029, `PROTECTED_POLICY_FILE_RE` L1123, `DEFAULT_SECRET_PATHS` L73) | Any CLI/shell write into the agents config dir is a hard deny; `.shelly/agents/.env` is also a default secret path (reads are `secret-read`). The deny is evaluated on command text, so it cannot distinguish "owner maintenance" from "agent self-modification". |
| Raw MCP tools | `scripts/shelly-mcp-server.js` (L642-L651 `RAW_REQUEST_TOOLS`), `McpRawToolConsumer.kt`, `assets/shelly-mcp-raw-gate.js` | `run_command` / `write_file` run through the same gate; "run without approval" never rescues a gate deny. This is why MCP `run_command` was refused. Raw tools can never hold an always-allow rule (`lib/mcp-always-allow.ts` header, L13-L16). |
| Typed ops (headless) | `scripts/shelly-mcp-server.js` L634-L641 (`TYPED_REQUEST_TOOLS`), `McpTypedOpConsumer.kt` (header L17-L79), `McpTypedOpDecision.kt`, `McpTypedOpPolicy.kt` | Typed requests are claimed and decided by native code **without RN** (Shelly backgrounded, screen locked): verify MAC → deny classes → always-allow match → execute, with an audit line written **before** the effect (a failed audit refuses). No match + RN live → hand off to the RN dialog; no match + RN not live → refuse. |
| Always-allow | `lib/mcp-always-allow.ts` (`TYPED_OPS` L38, `TARGET_RES` L65-L73, rules L13-L23), `McpAlwaysAllowStore.kt` | Rule = one principal × one typed op × one canonical target (`<kind>:<id>`, never a pattern), Keystore-MAC'd, unverifiable reads as no rules. Rules are added only after a human "always allow" tap; Settings can list/revoke only. Token regeneration purges all rules. |
| Closest precedent: native write in app context | `StreamFeedStore.kt` (header L13-L33), `StreamFeedCore.kt`, `put_stream_feed` in `lib/mcp-server-bridge.ts` L1643-L1744 | Typed op, fixed target `stream-feed`, always-allow-able, executed headless by native: STOP-ALL check → audit `storing` (hash/bytes only, no content) → temp file O_EXCL → fsync → read-back verify → rename; last-good on any failure. Content never logged or given to agents. |
| Precedents: writes into `~/.shelly/agents/` | `updatePipelineConfigTool` (`lib/mcp-server-bridge.ts` L1931-L2198), `updateDeliveryScriptTool` (L1167-), `stage_install` | Staged file + `expectedSha256` + `expectedBytes`, symlink checks, temp → verify → backup → rename, `mcp_update_*` audit with fixed fields. But these use `approveRawTool` (tap every time, RN in foreground), no always-allow: **not zero-touch**. |
| Audit | `IngressAuditWriter.kt` (L34-L63: closed `kind`/`event` sets, fixed keys, native clock, `audits/mcp-ingress-audit.jsonl` for agent-less lines) | New op needs its own closed kind and key set added here; RN/native cannot write free-form audit fields. |
| How `.env` is written today | `store/settings-store.ts` `buildEnvSyncCommand` (L71-L89), `lib/agent-env-sync.ts` | Settings edits rewrite `.env` via a shell command that embeds the value in command text (grep -v → tmp → mv → chmod 600). Fine for that path, but not a model to copy: the value would pass through argv. |
| "Skip all approvals" | `lib/approve-all-without-asking.ts` | Native-backed switch (default OFF); a typed op may auto-approve once when it is ON. |
| Virtual display / ClosePaw | `docs/superpowers/DEFERRED.md` L65, L219, L737-L744; `docs/article-pipeline-config.md` L194 | ClosePaw runs on a Shizuku virtual display entered via an ordered broadcast; it depends on activity state and owner-side conditions (today's measured stall when Shelly is foreground on the main screen). |
| Worker isolation | `CLAUDE.md` (CLI worker gate row) | Codex/Claude workers run with MCP servers disabled and KEY/TOKEN/SECRET env names dropped; MCP-started runs are tainted (no writes/sends). |

---

## 2. Problem statement

- Target `~/.shelly/agents/.env` is writable only in Shelly's app context (adb shell: EACCES in app-private storage).
- Every *shell-shaped* write route into the agents dir is denied by `policy-write` by design, and that is correct: the gate decides on command text and cannot tell owner maintenance from an agent rewriting its own secrets/policy.
- Terminal-shaped routes (run `aidb-place.sh` in the Shelly terminal) need either the owner's hands or UI automation (ClosePaw / input injection), which depends on the owner's window and timing and violates virtual-display discipline.
- Therefore the write must be performed by **native Shelly code, not by a shell command**, triggered by an **authenticated, typed request**, authorized by an **existing authorization mechanism** that works without RN and without the owner present.

---

## 3. Options

### A. Owner runs `aidb-place.sh` in the Shelly terminal (status quo)
Owner opens Shelly and runs `bash /sdcard/Android/data/dev.shelly.terminal/files/aidb-place.sh`.

### B. Narrow exception in the gate for `run_command`
Add an allowlisted command shape (e.g. "append one line to `.env` from the staged file") that `policy-write` lets through for MCP `run_command`.

### C. ClosePaw / virtual-display automation of the terminal
Drive the Shelly terminal on a virtual display to type the command.

### D. App-side reconciliation pickup
On boot / app foreground (like `reconcileApiKeysToEnv` in `lib/agent-env-sync.ts`), Shelly looks for staged secret files in its app-specific external dir and appends them.

### E. New typed maintenance op executed headless by native code (`apply_staged_env_secret`)
A typed MCP op routed to `typed-requests/` and executed by `McpTypedOpConsumer` → a new native `StagedEnvSecretStore` (modeled on `StreamFeedStore`). Arguments are closed: an env name from a fixed allowlist, plus `expectedSha256` and `expectedBytes` of the staged file. Staged path is derived from the name, never passed. Authorization: existing always-allow rule (target `env-secret:<NAME>`), or "Skip all approvals", or the existing RN dialog when someone is there.

### F. Same as E but authorized by staging provenance (no rule)
Treat "a file exists in the app-specific external dir with the right hash" as the authorization.

---

## 4. Comparison

| Axis | A Terminal | B Gate exception | C Virtual display | D Reconcile pickup | **E Typed op (native)** | F Provenance only |
|---|---|---|---|---|---|---|
| Zero-touch (no routine tap/wait) | No | Yes | Nominally | No (needs app start) | **Yes, once a rule exists** | Yes |
| Independent of owner window/timing | No | Yes | **No** (measured stall) | No | **Yes** (native, RN not needed) | Yes |
| `policy-write` intent preserved | Yes | **No** (text-based carve-out becomes reachable by agents' commands too) | Yes | Yes | **Yes** — gate untouched; agents cannot issue typed MCP ops | Yes |
| Value never in text/argv/logs | Yes (script reads file) | **No** (shell pipeline, `/proc/*/cmdline` same-uid) | Risk (typed input via IME/input) | Yes if native | **Yes** (native file I/O only) | Yes |
| Provenance + audit | Terminal history only | Gate audit, generic | Weak | None per request | **Principal, op, target, digest match, outcome in closed-field audit; written before the effect** | File presence only |
| Resistant to same-uid injection (agent workers can write the app-specific external dir) | n/a | No | n/a | **No** — any app-uid process can stage | **Yes** — needs the MCP bridge MAC + principal + rule | **No** |
| Consistency with existing mechanisms | — | Breaks "gate deny is never rescued" | Against discipline (no IME/broadcast) | New ad-hoc path | **Same shape as `put_stream_feed` (headless, rule, last-good) and `update_pipeline_config` (staged digest)** | New authorization class |
| Implementation size | 0 | Small but risky | n/a | Medium | Medium | Medium |

Rejected: A (owner timing), B (weakens gate, value in command text), C (window-dependent, violates discipline), D and F (app-uid processes — including agent workers — can write `/sdcard/Android/data/dev.shelly.terminal/files/`, and FUSE ownership cannot prove the file came from adb, so presence is not provenance).

---

## 5. Recommendation: Option E — typed maintenance op `apply_staged_env_secret`

### 5.1 Why
1. **The gate is not weakened at all.** `policy-write` keeps refusing every shell/CLI write to the agents dir. The new route is not a command, so it never reaches the gate; it is a separate, closed, typed capability — exactly how `put_stream_feed` writes app-context state today.
2. **Zero-touch and window-independent.** `McpTypedOpConsumer` runs headless; with a matching always-allow rule the op executes with Shelly backgrounded or the screen locked, no RN, no virtual display, no IME, no broadcast.
3. **Value never becomes text.** Native code opens the staged file, validates and appends bytes; the value never enters argv, a shell, RN/JS, logs, the audit line or the tool result.
4. **Provenance.** The request is MAC'd with the bridge key and bound to an MCP principal; the rule binds principal × op × one target; the audit line (closed fields) is written before the write and a failed audit refuses.
5. **Reusable.** The allowlist is per env name, so the next "value-free staged secret → app-only setting" case is a one-line allowlist addition reviewed in a PR, not a new route.

### 5.2 Contract
- **Op name:** `apply_staged_env_secret` (typed, in `TYPED_REQUEST_TOOLS` and `TYPED_OPS`).
- **Arguments (closed):** `name` (must be in `STAGED_ENV_SECRET_NAMES`, initially `["AIDB_API_KEY"]`), `expectedSha256` (64 lowercase hex), `expectedBytes` (integer, small cap e.g. 1–512). No path argument.
- **Staged path:** derived: `<getExternalFilesDir(null)>/<lowercase-name-derived>.stage` (for this case the existing `aidb-key.stage`; mapping is a fixed table next to the allowlist).
- **Always-allow target:** `env-secret:<NAME>` (`^env-secret:[A-Z][A-Z0-9_]{0,63}$`, and NAME must be in the allowlist). `bind` = sha256 of the allowlist entry definition, so changing the entry invalidates old rules.
- **Origin:** MCP principals only (`OP_ORIGINS` → `INGRESS_ORIGIN_MCP`). Launcher and agents cannot call it.
- **Refusal order (before the rule is read, like every typed op):** typed ops disabled → STOP-ALL → name not in allowlist → bad digest/size → staged file missing / not regular / symlink / hard-linked / over cap → size or sha256 mismatch → value not one line of the allowed charset (printable ASCII without whitespace, quotes, `=`, `#`, `$`, backslash, backtick; final newline optional) → `.env` parent or file is a symlink → `.env` already has `NAME=` with a different value (`already_present_different`; **never overwrite**, owner rotates via Settings).
- **Execution (native, `StagedEnvSecretStore`, `@Synchronized`, same discipline as `StreamFeedStore`):**
  1. audit `applying` (principal, name, bytes, `digestMatched:true`; no value, no hash of the value beyond what the caller sent);
  2. read `.env` with O_NOFOLLOW (cap, regular file, 0600 expected);
  3. if an identical `NAME=` line exists → idempotent `already_present`, still delete the staged file;
  4. otherwise write `.env.tmp-<random>` O_EXCL 0600 in the same dir = old bytes (+ `\n` if missing) + `NAME=` + value + `\n`; fsync; read back and compare sha256 with the in-memory expected content; re-check STOP-ALL/deadline; `rename(2)` over `.env`;
  5. overwrite-then-unlink the staged file; if deletion fails, report `applied_stage_not_deleted` (the write still stands);
  6. audit outcome (`applied` / `already_present` / refusal code, `envBytesBefore`, `envBytesAfter`); last-good on any failure.
- **Result to the client:** `{status, name, envBytesBefore, envBytesAfter, stageDeleted}` — never the value, never the `.env` contents.
- **Authorization order:** identical to `service_control` / `put_stream_feed`: (1) always-allow rule match, re-matched immediately before the write; (2) "Skip all approvals" → once; (3) RN not live/foreground → refuse `not_attended` (no background dialog); (4) RN dialog with deny / once / always allow `env-secret:<NAME>`.

### 5.3 What the op deliberately does not do
- It does not run `aidb-place.sh` or any shell; the script becomes unnecessary for this case (it can stay as the manual fallback).
- It does not make network calls (no built-in "verify by search_articles"); see §7.
- It never overwrites or removes an existing key, and never touches any other file in `~/.shelly/agents/`.

---

## 6. Scope of changes for implementation (Phase 2)

| Layer | File | Change |
|---|---|---|
| MCP server | `scripts/shelly-mcp-server.js` + `modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js` | Tool definition (hidden unless `mcpTypedOpsEnabled`); add to `TYPED_REQUEST_TOOLS` and `APPROVAL_TOOLS`; early argument pre-check mirroring native codes. |
| Native decision | `McpTypedOpDecision.kt`, `McpTypedOpPolicy.kt`, `McpTypedOpConsumer.kt` | Parse/validate args, deny classes, rule match, dispatch to the store; hand-off unchanged. |
| Native store (new) | `StagedEnvSecretCore.kt` (pure validation, allowlist, target/bind) + `StagedEnvSecretStore.kt` (I/O) | As §5.2. Allowlist is a compile-time constant. |
| Always-allow | `McpAlwaysAllowStore.kt` (`TYPED_OPS`, `TARGET_RES`, `OP_ORIGINS`), `lib/mcp-always-allow.ts` (same three tables, `normalizeTarget`) | New op + target regex; Settings list shows it; revoke works unchanged. |
| Audit | `IngressAuditWriter.kt` | New closed kind `mcp_apply_staged_env_secret` with fixed keys (`name`, `bytes`, `digestMatched`, `envBytesBefore`, `envBytesAfter`, `stageDeleted`, `code`). |
| RN bridge (hand-off path) | `lib/mcp-server-bridge.ts`, `TerminalEmulatorModule.kt` (native call), `lib/i18n/locales/en.ts` + `ja.ts` | Dialog strings (name, bytes, "appends one new line, never overwrites"); calls the native store, never reads the staged file in JS. |
| Gate | **none** | `lib/agent-boundary-policy.ts` and gate assets unchanged. Optional hardening: add the app-specific external `*.stage` files to secret paths so workers' reads become `secret-read`. |
| Tests | `__tests__/` (JS) and `src/test/.../StagedEnvSecretCoreTest.kt` | Allowlist, charset, digest mismatch, symlink/hardlink refusals, never-overwrite, idempotence, audit has no value (grep test like `stream-feed-isolation.test.ts`), rule target regex, raw tools still refused. |
| Docs | `docs/superpowers/DEFERRED.md`, `CLAUDE.md` Architecture Decisions row | New row "staged env secrets are applied by a typed op, not by the gate". |

Review gate: native + IPC + secrets → agent code review before push (project rule).

---

## 7. Mapping to completion conditions

| Completion condition | How Option E meets it | Residual / honest caveat |
|---|---|---|
| `AIDB_API_KEY` appended to `~/.shelly/agents/.env` | Native append with read-back verification; result `applied` + `envBytesAfter > envBytesBefore`. | — |
| Staging file deleted | Step 5 deletes it; result `stageDeleted`. | If deletion fails the result says so; no retry loop. |
| Verified working (Codex `search_articles`) | Out of the op by design (no network in a write op). | **Open:** Codex *agent workers* run with MCP servers disabled, and any command that sources `.env` is `secret-read` at the gate, so verification through `run_agent` / `run_command` is not available as-is. Recommended: verification happens at the owner's next interactive Codex use, or a later separate typed read-only "probe" op is designed. Decide in Phase 2. |
| Zero-touch | Headless native execution with a matching rule; no RN, no screen, no virtual display. | The **first** call for a given env name needs either "Skip all approvals" already ON or one "always allow" tap (one-time setup, not a routine step; this is how every always-allow rule in Shelly is created and Settings cannot add rules). For *this* AIDB placement, if the switch is OFF, there will be exactly one tap the first time. |
| Not dependent on owner window/timing | Typed requests never need the foreground; if no rule and nobody attends, the op refuses `not_attended` immediately instead of waiting. | — |
| `policy-write` not weakened | Gate code and fixtures untouched; the new capability is typed, allowlisted, MCP-principal-only, audited, rule-bound. | Agent workers must not hold the MCP bearer token/bridge key; confirm during implementation (gate secret paths, worker env drop). |
| Virtual-display discipline | No ClosePaw, no IME switching, no broadcast, no input injection. | — |
| Key value never in text | Only native byte I/O; audit/result/logs carry name, sizes, codes. | Tests assert absence. |
| Consistent with existing mechanisms | Mirrors `put_stream_feed` (headless typed op, rule, last-good store) and `update_pipeline_config` (staged digest binding, closed audit kind). | — |

---

## 8. Decision needed from the owner (Phase 2 entry)

1. Approve Option E as the route (recommended).
2. For the first AIDB application: accept one "always allow `env-secret:AIDB_API_KEY`" tap the first time (recommended), or turn on "Skip all approvals" temporarily.
3. Choose the verification approach from §7 (recommended: defer functional verification to the owner's next interactive Codex use; design a read-only probe op later only if needed).
