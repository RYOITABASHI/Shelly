# RS-2 put_file — seat result

- Branch: `hayato/stage2-rs2-put-file` (base 3f3f40f). Uncommitted working-tree changes only (no commit / push, per the brief).
- Spec: `offline-foundation-20261209/rs2-fact-sheet.md`. The fixed design was not changed.

## Status (read this first)

- **Nothing was executed.** In this session `pnpm install`, `node <script>` (incl. `node --check`), Jest, tsc and `~/tools/npm/bin/codex` all hit the permission layer ("requires approval"), and the session is non-interactive. `node_modules` is absent in this worktree.
- So: **no Jest result, no type check, no Codex review.** The review gate (Codex OK) is **not** satisfied. The Kotlin side is CI-only anyway (no JDK here).
- In place of execution: an independent Opus subagent reviewed the diff by reading (findings and what was fixed: see "Review" below).
- Needed before landing: `pnpm install --frozen-lockfile`, then the suites listed under "Tests to run", then the full `pnpm test -- --runInBand`, then the Codex review.

## What was built

Typed op `put_file {path, contentBase64, requestId?}` along the put_stream_feed / apply_staged_env_secret pattern.

- Decision order (IngressDecision `OP_PUT_FILE`): SETTING → ARGS → EPOCH → STOP_ALL → **STEP7** (policy deny) → IDEMPOTENT → ALWAYS_ALLOW (rule, else hand off to RN when fresh + live, else `not_attended`). No TAINT, no APPROVE_ALL ("Skip all approvals" never applies).
- Policy deny (STEP7): the existing write_file real-path check is reused as is (`McpRawToolDecision.resolveWriteTarget`, the headless port of `lib/mcp-ingress-gate.ts resolveWriteTarget`: roots after symlinks, symlink leaf, hard-linked leaf, dangling link). Then the parent must exist (no mkdir → `invalid_params`), then the control areas (`PutFileCore.controlAreaReason`) on the path as sent and the real path → `policy_denied`. A rule never rescues any of these.
- Rule target `filedir:<real parent dir>` (non-recursive by construction: exact target equality on the real parent). Added to `McpAlwaysAllowStore.TARGET_RES` / TS `TARGET_RES`, ≤ 512 chars, canonical, no C0/DEL/C1/U+2028/2029. Saved only through the existing "always allow" tap in the approval dialog.
- Write order (`PutFileCore.runWrite`, device steps in `PutFileStore`): (1) temp file O_EXCL 0600 in the target dir through a verified dir fd → re-check → (2) RS-1 `IngressAuditWriter.appendWriteProvenanceLine` (op put_file, targetKind file, pathSha256 = sha256(real path), sha256/bytes, principal, callId) — **false ⇒ temp removed, `audit_failed`, nothing visible** → re-check → (3) rename. Rename failure ⇒ `store_failed` (record stays). Temp write failure ⇒ `write_failed` (no record).
- Results `{pathSha256, sha256, bytes, requestId?, existing?}`; never the path. Audit kind `mcp_put_file` (hashes/sizes/code only; RN cannot forge `written`/`existing`).
- Cap: 262144 decoded bytes, strict canonical base64; over ⇒ `invalid_params`. Request-file cap raised for put_file only (384 KiB; every other typed op stays 64 KiB in the consumer).
- Idempotency: principal + requestId remembered 10 min (max 64) in `noBackupFilesDir/put-file/requests.json` (no path, no content); same write ⇒ earlier result with `existing: true`; different write ⇒ `invalid_params`.
- Execution is native in both routes: the consumer (rule match, headless) and `TerminalEmulatorModule.putFileResolve` / `putFileWrite` (RN, after the tap). The script pre-checks the same arguments before enqueueing.

## Changed files

New: `lib/mcp-put-file.ts`, `PutFileCore.kt`, `PutFileStore.kt`, `PutFileCoreTest.kt`, `__tests__/mcp-put-file.test.ts`, `__tests__/fixtures/mcp-put-file-cases.json`.
Modified: `lib/mcp-typed-ops.ts` (validatePutFileArgs, strict base64, 3 error codes), `lib/mcp-always-allow.ts`, `lib/mcp-server-bridge.ts` (putFileTool), `lib/ingress-origin.ts`, `lib/sha256.ts` (export bytes hash), `lib/i18n/locales/{en,ja}.ts`, `store/mcp-approval-store.ts`, `modules/terminal-emulator/src/TerminalEmulatorModule.ts`, `scripts/shelly-mcp-server.js` + asset copy (byte-identical), `IngressDecision.kt`, `McpAlwaysAllowStore.kt`, `IngressAuditWriter.kt`, `McpTypedOpConsumer.kt`, `McpServerSupervisor.kt` (passes the token for repo roots), `TerminalEmulatorModule.kt`, tests `mcp-always-allow.test.ts`, `ingress-origin-parity.test.ts`, `mcp-server-protocol.test.ts` (typed-op lists).

## Tests to run (not run here)

`pnpm jest __tests__/mcp-put-file.test.ts __tests__/mcp-always-allow.test.ts __tests__/mcp-always-allow-op-labels.test.ts __tests__/ingress-origin-parity.test.ts __tests__/mcp-server-protocol.test.ts __tests__/mcp-typed-op-native-parity.test.ts __tests__/mcp-typed-ops.test.ts __tests__/mcp-stream-feed-op.test.ts __tests__/stream-feed-native.test.ts __tests__/mcp-env-secret.test.ts __tests__/mcp-write-provenance.test.ts __tests__/no-input-in-logs.test.ts __tests__/launcher-ingress-core.test.ts __tests__/mcp-run-agent-bridge.test.ts` then the full `pnpm test -- --runInBand`. Kotlin: `PutFileCoreTest` (+ the existing JVM suites) in CI.

## Judgment calls (please check)

1. **STEP7 as the policy-deny stage.** The fact sheet's "ポリシー deny" after STOP-ALL maps onto the existing STEP7 stage (it is run_agent's policy-deny stage and sits right after STOP_ALL/TAINT). No new stage. TARGET (before STOP_ALL) was not used because the sheet puts the deny after STOP-ALL.
2. **Control areas are wider than the write_file gate, never narrower.** The gate uses `\b` regexes; Java/ICU and JS disagree on `\b`, so the mirror uses plain substrings (`.shelly-mcp-queue`, `shared_prefs`, `shelly_agent_policy`, `.shelly` + `agents`, `policy.json`/`roles.json` next to `.shelly`/`agents`) plus structural checks (`~/.shelly/agents/**`, `~/.shelly-mcp-queue/**`, the app data dir outside the home). Consequence: e.g. `~/notes/.shelly-x/agents.md` is refused. POLICY-001 user rules are **not** consulted (the sheet's deny list names only the control areas; running the TS gate natively needs the node helper like McpRawToolConsumer). Say if POLICY-001 should apply.
3. **Registered repos natively** (sheet's open point): the consumer uses home + repos from the token-MAC'd `snapshot.json` (same as McpRawToolConsumer; the snapshot is written by RN from `useSidebarStore.repoPaths`, the TS write_file definition). The consumer now receives the token (`McpTypedOpConsumer(app, key, token)`). The RN route passes `[home, ...repoPaths]` to native. If the snapshot does not verify, native allows the home only (stricter).
4. **Error codes**: outside roots / control area / symlink / hard link ⇒ `policy_denied`; bad args, over the cap, missing parent, requestId reused ⇒ `invalid_params`; temp write ⇒ `write_failed`, record ⇒ `audit_failed`, rename ⇒ `store_failed` (all three from existing typed-op vocabularies; added to `TYPED_OP_ERROR_CODES`).
5. **Path length**: `path` ≤ 1024 chars (the sheet fixes 512 for the rule's directory only). A dir longer than 512 gets no `filedir:` target: it is asked every time and the dialog offers no "always allow".
6. **Rule label** is capped to 64 chars (store limit) by keeping the dir's tail. Up to 200 rules / 64 KiB total state: long dirs fill the store sooner (`full` is refused and the call proceeds once, as for other ops).
7. **Idempotency store unreadable ⇒ treated as empty** (a repeat would write the same bytes again rather than fail).
8. An existing file's permission bits are kept on replace (as the headless write_file does); new files are 0600.

## Device-side verification needed (Hayato's layer)

On a build with this change: (a) put_file with typed ops on, attended: dialog shows the real path, "always allow" saves `filedir:` and the next write in the same dir runs headless; a write in a subdir asks again. (b) Control areas (`~/.shelly/agents/x`, `~/.shelly-mcp-queue/x`) refused even with a rule. (c) Audit file has one `mcp_write_provenance` line (op put_file) per visible write and no path/content. (d) A ~256 KiB write succeeds; 256 KiB + 1 is refused.

## Review

(filled in below after the independent review)
