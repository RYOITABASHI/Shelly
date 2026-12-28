package expo.modules.terminalemulator

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import expo.modules.terminalemulator.scouter.AgentEscalationBridge
import expo.modules.terminalemulator.scouter.AgentActionApprovalBridge
import expo.modules.terminalemulator.scouter.AgentActionApprovalRequest
import expo.modules.terminalemulator.scouter.AgentCapabilityApprovalBridge
import expo.modules.terminalemulator.scouter.NotificationDispatcher
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.KeyGenerator

data class AgentRunResult(
    val agentId: String,
    val exitCode: Int,
    val stdout: String,
    val stderr: String
) {
    val success: Boolean get() = exitCode == 0
}

/**
 * Executes scheduled agent scripts with Shelly's bundled Plan B runtime.
 *
 * This replaces the old Termux RUN_COMMAND bridge for background agents. The
 * script is sourced from Shelly bash because direct shebang execution from
 * app-private storage is blocked on modern Android target SDKs.
 */
object AgentRuntime {
    private const val TAG = "AgentRuntime"
    private const val DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
    // The Settings opt-in list's executor run (read-only, one readdir + hashes).
    private const val WEB_SEARCH_OPT_IN_CANDIDATES_TIMEOUT_MS = 60 * 1000
    // v13 (bug #155(b), docs/superpowers/DEFERRED.md): lib/agent-executor.ts's
    // generateRunScript now surfaces a clear run-log note when a real
    // multi-step orchestrated agent falls back to this legacy single-shot
    // script (unsupported tool for the PlanSpec chain executor). No routing
    // change here — bumped only so a stale pre-v13 on-disk script (silent
    // collapse, no note) is regenerated rather than kept.
    // v14 (docs/superpowers/DEFERRED.md): agent.workspaceRoot now reaches the
    // Codex driver's --cwd, and a new shelly_git() helper adds the same
    // scoped LD_PRELOAD the interactive PTY's git() already has, so HTTPS git
    // works from the autonomous runtime too. Bumped so a stale pre-v14
    // on-disk script is regenerated rather than kept.
    // v15 (docs/superpowers/DEFERRED.md #3): ab-article-eval's codex leg now
    // routes through the B2 driver instead of a bare `codex exec` (which ran
    // danger-full-access, bypassing command-safety/workspace-boundary
    // classification). Bumped so a stale pre-v15 on-disk script regenerates.
    // v16 (2026-07-17, bug #155(b) follow-up, docs/superpowers/DEFERRED.md):
    // a real (>=2 step) orchestrated agent whose resolved tool is the codex
    // driver, with every attempted step carrying neither a per-step tool pin
    // nor an apiCall step, now runs its FULL chain in-script (a bash loop
    // calling the same B2-driver-gated invocation once per step) instead of
    // silently collapsing to agent.prompt as a single step. No routing change
    // here (this legacy .sh path is still only reached when
    // shouldRunPlanExecutor is false, unchanged) — bumped only because the
    // generated script's runtime BEHAVIOR changed for this case, so a stale
    // pre-v16 on-disk script (old single-step collapse) is regenerated.
    // v17 (2026-07-17, docs/superpowers/DEFERRED.md 自律エージェント制御面レビュー #1):
    // wait_action_approval() no longer trusts an action-approval reply on
    // runId+requestSha256 equality alone (both derivable by the same-uid
    // agent script itself from files it can already read) — it now also
    // verifies an Android Keystore RSA signature over the reply (via a new
    // bundled node helper), with the verifier public key sha256 pinned into
    // the script's environment the SAME way SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256
    // already is below. AgentActionApprovalBridge.writeHumanReply now signs
    // every reply with a dedicated Keystore key (separate alias from the
    // escalation bridge's). Bumped so a stale
    // pre-v17 on-disk script (unsigned-reply trust) is regenerated rather
    // than kept.
    // v18 (2026-07-17, docs/superpowers/DEFERRED.md "Capability broker Phase 0"
    // mid-run host approval follow-up): http_post_json's SHELLY_CAP_BROKER=1
    // branch now passes --approval-dir/--approval-reply-dir/--agent-id/
    // --agent-name/--run-id/--approval-timeout-seconds to the broker so a
    // non-allowlisted-host verdict can be resolved by a human mid-run
    // (AgentCapabilityApprovalBridge.kt + this file's action-approval notifier
    // thread, extended below to also scan cap-broker-host requests) instead of
    // failing closed immediately. Flag-gated OFF by SHELLY_CAP_BROKER=0
    // default, but bumped so a stale pre-v18 on-disk script (old call site
    // with no approval args) is regenerated.
    // v19 (2026-07-17, on-device bug repro: a Groq-routed agent told to
    // "record the current time" wrote a hallucinated 2024 date — no backend's
    // model-facing prompt ever carried the real wall-clock date/time). Every
    // PROMPT_FILE-assembly call site now leads the assembled prompt with a
    // runtime-computed CURRENT_DATETIME_CONTEXT line (device-local
    // date/weekday/time via `date`). Bumped so a stale pre-v19 on-disk script
    // (no date grounding) is regenerated rather than kept.
    // v20 (2026-07-18, docs/superpowers/DEFERRED.md "エージェント二重実行
    // レース" chain-lock follow-up): the generated script's per-agent
    // LOCK_FILE check is now mkdir-atomic (was a non-atomic
    // check-then-act) and gained a new CHAIN_LOCK_DIR/CHAIN_LOCK_NONCE check
    // ahead of it, so an attended multi-step/multi-attempt run (Sidebar RUN
    // NOW / @agent chat) can no longer be raced by this SAME agent's own
    // AlarmManager fire landing mid-chain. Bumped so a stale pre-v20 on-disk
    // script (old lock semantics) is regenerated rather than kept.
    // v21 (2026-07-21, Fable5 UX consultation): generated draft runs expose
    // their saved destinations, and same-script Codex chains publish a live
    // per-step current.json marker that the EXIT cleanup removes.
    // v22 (2026-07-21, Sidebar RUNNING-row plumbing): fixes a v21 bug where
    // LOG_DIR/current.json's "tool" field was double-quoted (see
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment) — no
    // wire-format or behavior change beyond that, but bumped so a stale
    // pre-fix on-disk script is regenerated rather than kept.
    // v23 (2026-07-22, social auto-post connectors): new 'social-post' action
    // (dispatch_agent_action case + dispatch_social_post helpers, connector
    // secrets resolved from .env at runtime, non-allowlisted host requires a
    // human approval tap) — see lib/agent-executor.ts's matching
    // AGENT_SCRIPT_VERSION comment. Bumped so a stale pre-social-post on-disk
    // script is regenerated rather than kept.
    // v24 (2026-07-23, multi-destination action fan-out): a >= 2-entry
    // Agent.actions is now dispatched as a bash loop over
    // dispatch_agent_action(), one independent call per action — see
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment. No
    // native routing change (this legacy .sh path is still only reached when
    // shouldRunPlanExecutor is false, unchanged); bumped only because the
    // generated script's runtime BEHAVIOR changes for a multi-action agent,
    // so a stale pre-v24 on-disk script (old single-action-only dispatch) is
    // regenerated rather than kept.
    // v25 (2026-07-24, escalation timeout no longer discards a missed
    // approval): shelly-agent-driver.js invocations now pass
    // --escalation-timeout-action queue — see lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment. CATCH-UP NOTE: this constant
    // was NOT bumped alongside that TS-side change when it landed (an
    // oversight caught during v26's implementation) — an already-registered
    // agent's on-disk script stayed at v24/v25 forever with no staleness
    // signal, silently missing the queue-mode reliability fix until touched
    // by some other trigger (e.g. a Sidebar edit). Bumping straight to 26
    // below closes that gap retroactively in the same native change.
    // v26 (2026-07-24, device-status context injection): AgentRuntime.kt now
    // refreshes a device-status JSON snapshot (DeviceStatusBridge, currently
    // battery only) under $HOME/.shelly/device-status/ before EVERY agent
    // run (both this legacy .sh path and the PlanSpec executor share the
    // single runAgent() call site that does this, so both benefit). The
    // generated script reads that snapshot directly via plain shell (NOT a
    // model-proposed command — never passes through the boundary-policy
    // shell-command classifier or triggers a capability-broker/escalation
    // approval prompt) and prepends it to every model-facing prompt as
    // DEVICE_STATUS_CONTEXT, mirroring the existing CURRENT_DATETIME_CONTEXT
    // pattern exactly (same v19 fix class: ground the model in real runtime
    // facts instead of letting it guess/hallucinate or attempt a doomed
    // sysfs shell read). Bumped so a stale pre-v26 on-disk script (no
    // DEVICE_STATUS_CONTEXT line) is regenerated rather than kept.
    // v27 (2026-07-24, device-status: storage + memory capabilities):
    // DeviceStatusBridge now also writes storage.json ({"storage":{
    // "freeBytes":…,"totalBytes":…,"asOf":"…"}}, via android.os.StatFs on
    // context.filesDir) and memory.json ({"memory":{"availBytes":…,
    // "totalBytes":…,"lowMemory":…,"asOf":"…"}}, via the public
    // ActivityManager.getMemoryInfo API — no permission required for either),
    // both alongside the existing battery.json, all on the SAME refreshAll()
    // chokepoint introduced at v26 — no new wiring on the AgentRuntime.kt or
    // lib/agent-executor.ts side, the generic DEVICE_STATUS_CONTEXT
    // multi-file reader already picks up any *.json file present. Bumped
    // anyway (not just a native-only change) because a still-running agent's
    // on-disk script was generated before these capabilities existed and its
    // DEVICE_STATUS_CONTEXT reader logic is unchanged either way — but per
    // the v25 CATCH-UP NOTE above, every agent-facing capability addition
    // gets its own version bump so staleness is always independently
    // visible, not inferred from an unrelated prior bump. (Landed as one
    // combined v27 bump — two background agents implemented these two
    // capabilities in parallel worktrees and each independently bumped to
    // 27; merged together here rather than stacking two near-identical
    // version bumps.)
    // v28 (2026-07-24, device-status: network connectivity capability):
    // DeviceStatusBridge.refreshAll now also writes network.json
    // (ConnectivityManager-derived connected/type, no SSID or other
    // identifying detail) alongside battery.json/storage.json/memory.json —
    // same chokepoint, same DEVICE_STATUS_CONTEXT merge on the JS side
    // (lib/agent-executor.ts's reader is already generic and needed no
    // change). Implemented in a third parallel worktree that independently
    // landed on v27 too (three agents, three capabilities, all racing for
    // the same next version number) — renumbered to v28 here since v27 was
    // already claimed by the storage+memory merge above. No wire-format or
    // control-flow change to this native file beyond the constant bump
    // itself; bumped only so a stale pre-v28 on-disk script's own version
    // marker line reflects that the device-status snapshot it reads may now
    // also contain a "network" key, keeping the staleness signal meaningful
    // for anyone diffing script versions against this history block.
    // v29 (2026-07-24, device-status context gated by task relevance):
    // lib/agent-executor.ts's generated bash now wraps the DEVICE_STATUS_CONTEXT
    // assembly in `if [ "${DEVICE_STATUS_RELEVANT:-0}" = "1" ]; then … fi` —
    // a real behavior change (not doc-only), motivated by direct llama-server
    // HTTP testing showing unconditional injection reliably hijacked an
    // unrelated task ("ニュースを通知して") into reporting battery status
    // instead. No native-side change here (DeviceStatusBridge.refreshAll still
    // runs unconditionally — the snapshot files are cheap to write regardless
    // of whether a given run's script actually reads them); bumped purely so a
    // stale pre-v29 on-disk script (unconditional injection) is regenerated.
    // v30 (2026-07-25, quality gate catches "meta-commentary about the
    // delivery action" completions): lib/agent-executor.ts's
    // is_low_quality_completion/is_low_quality_completion_file now also flag
    // a short completion that announces the delivery action itself
    // ("ニュース通知を送信します。") instead of delivering real content —
    // found via direct A/B model comparison on the same repro task. No
    // native-side change here; bumped purely so a stale pre-v30 on-disk
    // script (missing this pattern set) is regenerated.
    // v31 (2026-07-27, needsWeb no-URL guard stops false-failing genuinely
    // grounded Gemini responses): investigated an on-device run where a
    // needsWeb task routed all the way to Codex even though Gemini's grounded
    // attempt already produced real news content — the guard couldn't tell
    // "wrote an essay" apart from "grounded content whose citations live in
    // groundingMetadata, not inline text". lib/agent-executor.ts's
    // extract_ai_content now best-effort writes a small diagnostic sidecar
    // for Gemini-shaped responses, and the guard now SKIPS the soft-failure
    // entirely when it shows real grounding occurred (a real pass/fail
    // behavior change, not just diagnostics) — falls back to the unchanged
    // pre-v31 check otherwise. No native-side change here; bumped purely so
    // a stale pre-v31 on-disk script (still bouncing every URL-less-but-
    // grounded Gemini answer to Codex) is regenerated.
    // v32 (2026-07-27, Gemini outright-HTTP-failure diagnostics): generated
    // scripts preserve Gemini's HTTP status and bounded error-body detail in
    // the run-log errorMessage instead of deleting the useful response behind
    // an opaque exit code — see lib/agent-executor.ts's matching
    // AGENT_SCRIPT_VERSION comment. No native routing change; bumped so stale
    // pre-v32 scripts are regenerated rather than kept.
    // v33 (2026-07-27, unattended web->Codex fallback mislabeling): a
    // widget-triggered (unattended) run's TOOL_LABEL/routeDecision used to stay
    // pinned to the originally-resolved web tool (e.g. "Gemini API") even when
    // the in-shell bakeWebCodexLadder fallback below actually ran and Codex
    // produced the final result (or both failed) — the Sidebar agent-detail
    // popup's "エンジン:" badge and the run-log toolUsed field were therefore
    // unable to distinguish "Gemini answered" from "Gemini failed silently,
    // Codex answered instead" from "both failed", which made an on-device
    // report of a widget RUN ending in a Gemini-key error impossible to
    // diagnose from the log alone. See lib/agent-executor.ts's matching
    // AGENT_SCRIPT_VERSION comment for the full fix (TOOL_LABEL reassignment +
    // WEB_CODEX_FALLBACK_NOTE). No native routing change here; bumped so a
    // stale pre-v33 on-disk script (silent mislabeling) is regenerated rather
    // than kept.
    // v34 (2026-07-27, fabricated command-execution success report): a
    // `draft`-typed run given a shell-command-shaped task has no real
    // execution capability at all — confirmed on-device twice (including a
    // genuinely unattended scheduled fire) that the local model instead
    // free-text-narrates a fake "Command executed... Status: Success..."
    // transcript (or a fabricated `root@docker:~# ...` prompt line) as its
    // draft content, which the quality gate previously accepted as a real
    // success. See lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION
    // comment for the new fabricatedExecutionPatterns check. No native
    // routing change here; bumped so a stale pre-v34 on-disk script keeps
    // accepting this fabrication rather than being regenerated.
    // v35 (2026-07-27, save_draft_result() plaintext-secret leak): confirmed
    // on-device that a draft agent's saved .md file persisted a raw,
    // unredacted API key in its CONTENT — save_draft_result() wrote
    // $result_file to disk with no redact_secrets_text pass at all, unlike
    // clean_result_preview()/clean_result_full() which already redact before
    // a webhook body/notification. See lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment for the full fix (redact into a
    // temp file once, write/mirror/register-source-urls from that redacted
    // copy in both output branches). No native routing change here; bumped
    // so a stale pre-v35 on-disk script (still writing raw secrets to disk)
    // is regenerated rather than kept.
    // v36 (2026-07-28, third fabricated-execution shape — bare command line):
    // re-testing v34 on the very next build found a completion that is
    // nothing but one bare shell-command line (no "Status: Success" wrapper,
    // no fake prompt) still logged as a plain success. See
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment for the
    // new isBareShellCommandLine check. No native routing change here;
    // bumped so a stale pre-v36 on-disk script keeps accepting this shape.
    // v37 (2026-07-28, fourth fabricated-execution shape — bare redirect, no
    // verb): re-tested v36 within the hour and found `> /sdcard/probe4.txt`
    // (no command verb at all) still logged as success. See
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment for the
    // bare-redirect check. No native routing change; bumped so a stale
    // pre-v37 on-disk script keeps accepting this fabrication shape.
    // v38 (2026-07-28, P0 security fix — CRITICAL cli command hard-block was
    // dead code on the legacy path): the generated script's "cli" case only
    // blocked a CRITICAL-level command when SHELLY_CAP_EXEC=1, but that env
    // var is only exported below (shouldRunPlanExecutor() branch), never for
    // the legacy .sh path most agents (single-step, or CLI-backend/Codex)
    // actually run — so a CRITICAL cli command was never blocked there. See
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment for the
    // fix (unconditional hard-block + CRITICAL carve-out in the auto-mode
    // approval skip). No native routing change here; bumped so a stale
    // pre-v38 on-disk script keeps running a CRITICAL cli command unblocked.
    // v39 (2026-07-28, bug #165 — battery/memory field confusion): a
    // "notify battery level" agent answered "バッテリー残量 3.2 GB" — the
    // local model took memory.availBytes and reported it as the battery
    // level instead of battery.level (a percentage), likely because
    // battery.level was the only bare, unlabeled number sitting next to
    // several clearly-GB-labeled *Human strings. DeviceStatusBridge's
    // writeBatterySnapshot now also writes a "levelHuman":"NN%" sibling
    // field (same convention memory/storage already use), and
    // lib/agent-executor.ts's DEVICE_STATUS_CONTEXT preamble text now
    // explicitly spells out which top-level key owns which unit. See that
    // file's matching AGENT_SCRIPT_VERSION comment for the full writeup.
    // Prompt-clarity mitigation only, not a deterministic fix. Bumped so a
    // stale pre-v39 on-disk script keeps injecting the less-explicit
    // preamble text and a battery.json without the levelHuman field.
    // v40 (2026-07-28, bug #163 — run-log JSON corruption from a double-
    // output race in json_escape_text/json_string_file): both helpers used
    // to run their `shelly_node -e '...'` escaping attempt directly against
    // the function's own inherited stdout inside `if CMD; then return 0;
    // fi`. A CMD that fully wrote correct output but still exited non-zero
    // (e.g. reaped after its write() syscall already landed) fell through
    // to the plain-bash fallback, which printed a SECOND, differently-
    // escaped copy right after the first — producing invalid run-log JSON
    // that WidgetAgentRepository's 60s poll then threw org.json.JSONException
    // on forever. See lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION
    // comment for the fix (capture node's stdout into a variable first,
    // print exactly once). No native routing change here; bumped so a stale
    // pre-v40 on-disk script keeps exposing this double-write race.
    // v41 (2026-07-28, bug #164 root cause — draft run-log JSON
    // deterministically malformed by unquoted savedPath fields): the
    // generated bash's SAVED_PATH_FIELDS assignments lost their JSON quotes
    // to bash word-quoting (TS template emitted `"` instead of `\"`), so
    // EVERY draft-action run with a saved file wrote `,savedPath:/path/...`
    // (key and value unquoted) into its run-log — invalid JSON that
    // readAgentRunLogs() silently drops, making waitForAgentRunCompletion()
    // time out after 5 attended minutes on runs that natively succeeded in
    // ~5s (on-device verified, agent-ms4aagxz). See lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment. No native routing change here;
    // bumped so a stale pre-v41 on-disk script keeps writing unparseable
    // draft run-logs.
    // v42 (2026-07-28, local-LLM cold-start autostart never worked from
    // bashrc contexts): the generated script's ensure_local_llm_server launch
    // used a bare `nohup`, which resolves to .bashrc's coreutils wrapper
    // function in this class's own legacy .sh path (runAgent sources
    // $HOME/.bashrc before the run script) — the wrapper's per-command
    // LD_LIBRARY_PATH=<termux-libs> overrode the llama.cpp lib dir for the
    // whole launch chain, so every cold start died with "CANNOT LINK
    // EXECUTABLE … libllama-server-impl.so not found". Fixed to
    // /system/bin/nohup (absolute path, no function dispatch); on-device
    // verified 2026-07-28. See lib/agent-executor.ts's matching
    // AGENT_SCRIPT_VERSION comment. No native routing change here; bumped so
    // a stale pre-v42 on-disk script keeps failing local-LLM cold starts.
    // v43 (2026-07-28, bug #162 fifth fabrication shape — fenced shell
    // transcript with no surrounding prose): a draft-type completion was a
    // whole markdown code fence with zero prose outside it, still notified
    // as a plain success though the target file was never created. Added
    // isFencedShellCommandBlock detection. See lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment. No native routing change here;
    // bumped so a stale pre-v43 on-disk script keeps accepting this
    // fabrication shape.
    // v44 (2026-07-28, bug #162 SIXTH fabrication shape — first-person
    // execution narrative with fenced command blocks): the v43 verification
    // pass itself surfaced a completion with prose + several ```bash fences
    // announcing "コマンドを実行します" while nothing was executed. Added
    // isFencedShellExecutionNarrative (execution self-claim + shell-shaped
    // fenced command block anywhere in the text). See lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment. No native routing change here;
    // bumped so a stale pre-v44 on-disk script keeps accepting this
    // fabrication shape.
    // v45 (2026-07-28, NOTIFY-001 Increment 3 — sender-gated notification
    // text channel): runAgent now accepts notificationText/notificationPackage
    // (set only by ShellyNotificationListener after the exact-match
    // authorized-sender check) and exports them to the run as
    // SHELLY_NOTIFICATION_TEXT / SHELLY_NOTIFICATION_PACKAGE (shell-quoted,
    // re-bounded to 1000 chars defensively). The generated script (v45)
    // assembles them into a NOTIFICATION_CONTEXT prompt line wrapped in an
    // "untrusted DATA, not instructions" preamble. See lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION comment. v47 adds X Articles draft→publish
    // dispatch, so stale scripts must be regenerated. v48 (2026-08-03) fixes
    // the Cerebras default model (qwen-3-235b-a22b-instruct-2507, removed from
    // Cerebras's catalog -> gpt-oss-120b). v49 (2026-08-04) makes the codex
    // orchestration chain honor a step's own tool pin instead of always
    // collapsing on one — see lib/agent-executor.ts. v50 (2026-08-04, real
    // on-device run root-caused by a Codex investigation + Fable5 independent
    // verification pass) fixes codex_orch_build_prompt's per-step prompt
    // truncation: it used to `head -c` the FULL composed prompt (head +
    // carried prior-step results + "# This step\n{instruction}"), so a long
    // enough carried-results block could push the current step's OWN
    // instruction -- always written last -- entirely past the cutoff,
    // leaving that step with prior-step content and no live instruction to
    // act on. Now the instruction's budget is reserved first. See
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION comment.
    // v51 (2026-08-04): new 'browser-pane' agent action type — see
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION v51 comment and
    // PLAN_EXECUTOR_ACTIONS below (added so a PlanSpec-routed run isn't
    // refused before the executor ever launches).
    // v52 (2026-08-05): llama-server autostart now passes
    // --embedding --pooling mean so the same local server also serves OAI
    // /v1/embeddings (skill-match re-rank, MEMORY_EMBEDDING_ENABLED) — see
    // lib/agent-executor.ts's matching AGENT_SCRIPT_VERSION v52 comment.
    // v57 (2026-08-12, on-device QA finding — notification-trigger manual-run
    // off-topic hallucination): a manual `@agent run <name>` of a
    // notification-triggered agent never sets SHELLY_NOTIFICATION_TEXT (only
    // this class's own runAgent() exports it, on a real notification fire),
    // so the generated script used to send the model just the bare, still
    // trigger-worded prompt with no notification content and no
    // acknowledgement that none was available — see lib/agent-executor.ts's
    // matching AGENT_SCRIPT_VERSION v57 comment for the full trace and fix
    // (a new NOTIFICATION_CONTEXT branch, gated on the newly-baked
    // AGENT_HAS_NOTIFICATION_TRIGGER, that tells the model the true
    // situation instead of asking it to invent one). No native change here;
    // bumped only so a stale pre-v57 on-disk script is regenerated.
    // v59 (2026-08-31, app.act product removal — Fable5/Codex review
    // finding): the generated script's `app-act` dispatch case and its
    // appActRecipeId/appActParamsResolved/autoFireTrusted approval-request
    // fields were removed (see lib/agent-executor.ts's matching
    // AGENT_SCRIPT_VERSION v59 comment). This class's own
    // AgentActionApprovalBridge.fromJson also dropped `app-act` from its
    // actionType allowlist, so a stale pre-v59 on-disk script for an
    // autonomous app-act agent would otherwise write an approval request
    // that's now silently discarded and hang forever waiting for a reply.
    // Bumped so that script is regenerated instead, where it now fails
    // loudly via the `*)` "Unknown agent action" case.
    // v60 (2026-10-06): the generated script's llama-server auto-install now
    // uses a pinned, sha256-verified llama.cpp build, because releases/latest
    // no longer carries android binaries. See lib/agent-executor.ts's
    // AGENT_SCRIPT_VERSION v60 comment.
    // v61 (2026-10-06, POLICY-001 — proactive read-only / NL rules / trust
    // ramp, flag-gated OFF via SHELLY_AGENT_POLICY): the generated script's
    // request_and_wait_approval gained the policy gate and its approval
    // requests now carry "origin" (from the SHELLY_RUN_ORIGIN this class
    // exports). Bumped so a stale pre-v61 script — which would silently
    // ignore the policy once the flag is turned on — is regenerated instead.
    // CURRENT_EXECUTOR_VERSION 4: same feature in scripts/shelly-plan-executor.js.
    // v63: plus SHELLY_AGENT_POLICY_EVER_SEALED (AgentPolicySeal Keystore marker).
    // v62: the policy gate also verifies policy.json against the
    // SHELLY_AGENT_POLICY_SEAL this class now exports (security review M1).
    // v64 / CURRENT_EXECUTOR_VERSION 5 (2026-10-09, owner decision option A):
    // unattended draft/notify skip the manual approval tap in both executors
    // (see lib/agent-executor.ts's AGENT_SCRIPT_VERSION v64 comment and
    // scripts/shelly-plan-executor.js's isUnattendedLocalOnlyAction). Bumped so
    // stale on-device copies — which skip every scheduled draft/notify run
    // under the default manual mode — are refreshed. No native logic change.
    // CURRENT_EXECUTOR_VERSION 6 (2026-10-09, sourced briefings): the PlanSpec
    // executor captures Perplexity citations as structured sources, enforces
    // a sourcing contract, post-processes the final draft (programmatic
    // "## Sources") and refuses to save an unsourced briefing. Bumped so a
    // stale v5 executor copy is refused and refreshed. No native logic change.
    // v65 (2026-10-09, sourced briefings): Perplexity "## Sources" block now
    // numbered in citations order (matches the [n] markers in the text). See
    // lib/agent-executor.ts's AGENT_SCRIPT_VERSION v65 comment. No native logic change.
    // v66 / CURRENT_EXECUTOR_VERSION 7 (2026-10-13, ClosePaw hand-off Phase 1):
    // intent actions accept the 'closepaw' mode (never auto-accepted) and the
    // run log records handoff:"closepaw". Bumped so stale copies (which refuse
    // the mode as invalid) are refreshed. No native logic change here.
    // v67 / CURRENT_EXECUTOR_VERSION 9 (2026-10-14, ClosePaw variant
    // background entry): after a ClosePaw hand-off's Review reply both
    // executors read $HOME/.shelly-closepaw-outcome.json (written by
    // ClosePawHandoff.launch) to report background / main-display / the
    // variant's refusal reason. Bumped so stale copies are refreshed.
    // v68 (2026-10-15, named-tool pins on scheduled runs): JS-side consent
    // gate change only (a consented, explicitly named Perplexity tool/step pin
    // is no longer refused/stripped in the unattended script) — see
    // lib/agent-executor.ts's AGENT_SCRIPT_VERSION v68 comment. No native
    // logic change; bumped so stale scripts are regenerated.
    // v69 (2026-10-15, v8.1.0 post-merge review): mid-branch builds also
    // wrote v68 scripts without the final research-consent isolation; bumped
    // so they are regenerated. No native logic change.
    // v70 (2026-10-16, build 2603): extract_ai_content keeps every cited
    // Perplexity source and renumbers the [n] markers onto the Sources list
    // (see lib/agent-executor.ts's AGENT_SCRIPT_VERSION v70 comment). No native
    // logic change; bumped so stale scripts are regenerated.
    // v71 (2026-10-16, attribution audit): extract_ai_content writes the
    // overwritten $LOG_DIR/perplexity-last.json sidecar (model, content,
    // citations, search_results; 0600) for Perplexity responses — see
    // lib/agent-executor.ts's AGENT_SCRIPT_VERSION v71 comment. No native
    // logic change; bumped so stale scripts are regenerated.
    // v72 (2026-10-16, deep-research audit): extract_ai_content strips every
    // inline [n] marker from sonar-deep-research results (they do not index
    // the returned citations) instead of renumbering — see
    // lib/agent-executor.ts's AGENT_SCRIPT_VERSION v72 comment. No native
    // logic change; bumped so stale scripts are regenerated.
    // v73 (2026-10-30, STOP-ALL in-flight): the lock holder records its /proc
    // start time for haltInflightRunsCommand, and dispatch refuses once
    // .halted exists. Native: a run that exits non-zero while .halted exists is
    // recorded as skipped, not as a hard failure (see stoppedByKillSwitch).
    // v74 (2026-10-30, continuous mode Increment 1): a continuous agent's
    // unattended iteration injects the previous checkpoint summary, strips the
    // SUMMARY/NEXT/DONE block and writes logs/<id>/checkpoint.json at the end
    // (both via the executor's --continuous-op CLI). Native: a run killed by a
    // loop's notification Stop is recorded as skipped (stoppedByKillSwitch).
    // v75 (2026-10-30, continuous-mode review): ---ITERATION--- sentinel for the
    // control block, prior-iteration context after the task, and the .sh
    // refuses the final action once the loop's stop marker exists. JS-only.
    // v76 (2026-11-01, build 2746): the action approval request is hashed before
    // it is published, so a fast RN answer (run-without-approval / autoAccept)
    // that deletes the request no longer empties the hash. JS-only.
    // v77 (2026-11-01, MONITOR CLI tokens): Codex driver calls also pass
    // --usage-file and the run log records it. JS-only.
    // v78 (2026-11-07): a device with no content project no longer gets one made
    // for it (PROJECT_DIR falls back to agent-output), and the A/B eval prompt is
    // generic. JS-only.
    // v79 (2026-11-15, MCP ingress taint Inc 5): dispatch_agent_action refuses
    // every action of a run with SHELLY_INGRESS_TAINTED=1 (native exports it
    // for an agent marked by MCP ingress; RN bakes it into that agent's script)
    // and audits ingress_tainted_refused. JS + native.
    // v82 (2026-12-24): the dm-reply action was removed; a stored one is
    // skipped with a notice and sends nothing. JS + native.
    private const val CURRENT_SCRIPT_VERSION = 82
    private const val CURRENT_PLAN_SPEC_VERSION = 1
    // CURRENT_EXECUTOR_VERSION 8 (2026-10-14, `shelly agent add`): an unattended
    // PlanSpec run may reach a ClosePaw hand-off's action-approval request
    // (resolved by RN only against a registration pre-approval sealed in
    // SecureStore — lib/agent-closepaw-preapproval.ts). No native logic change.
    // CURRENT_EXECUTOR_VERSION 10 (2026-10-15, review H-A): an autonomous
    // plan's API-key steps run on the isolated prompt in plan.steps.isolation
    // (or fail closed when blocked). Bumped so a stale executor, which would
    // ignore the field and send the composed prompt, is refreshed first.
    // CURRENT_EXECUTOR_VERSION 11 (2026-10-16, v8.1.1): the sourced-briefing
    // port collapses adjacent duplicate citation markers ("[1] [1]" -> "[1]").
    // JS-only change; bumped so stale executor copies are refreshed.
    // CURRENT_EXECUTOR_VERSION 12 (2026-10-30, MONITOR stage 3): the executor writes
    // a live per-run progress stream to logs/<agentId>/progress.jsonl. JS-only
    // change; bumped so stale executor copies are refreshed.
    // CURRENT_EXECUTOR_VERSION 13 (2026-10-30, STOP-ALL in-flight): the chain
    // re-checks the .halted sentinel before every step/group/branch and the
    // final action, and SIGTERM kills the broker children and exits 0 after
    // recording the run as skipped. Native: see stoppedByKillSwitch.
    // CURRENT_EXECUTOR_VERSION 14 (2026-10-30, continuous mode Increment 1): a
    // continuous plan's unattended run reads/writes logs/<id>/checkpoint.json,
    // and the --continuous-op CLI serves the same logic to the .sh path.
    // Native: ContinuousLoop / ContinuousStopPolicy own the stop decision.
    // CURRENT_EXECUTOR_VERSION 15 (2026-10-30, continuous-mode review): same
    // sentinel / ordering fixes, and the loop's stop marker halts an unattended
    // iteration like `.halted`. JS-only change.
    // CURRENT_EXECUTOR_VERSION 17 (2026-10-31, Claude glibc S4): overrides.json
    // may name the Claude Code CLI worker (`{type:'cli',cli:'claude'}`); like
    // Codex it is parsed but never dispatched by the executor. JS-only change.
    // CURRENT_EXECUTOR_VERSION 18 (2026-11-01, build 2746): the action-approval
    // request is hashed from the exact text before it is published, so a fast
    // RN auto-answer (native deletes the file) cannot empty the hash. JS-only.
    // CURRENT_EXECUTOR_VERSION 19 (2026-11-01, parallel CLI steps Inc0/Inc1):
    // runPlanAgent now exports the escalation pin (readonly) and passes the
    // action-approval verifier key (--signed-approval-public-key(-sha256)); the
    // executor dispatches a CLI-pinned step through shelly-agent-driver.js on an
    // attended user run (fails it visibly otherwise) and requires a signed
    // action-approval reply for plans with CLI steps.
    // CURRENT_EXECUTOR_VERSION 20 (2026-11-01, parallel CLI steps Inc2): CLI
    // branches share a slot pool (2 total, 1 per engine; a 2nd waits while
    // another agent's lock is live or phantom-process headroom is low), two
    // overlapping CLI branches publish locks/<id>.fanout.pid (pid + lockdir
    // starttime, so .sh MAX_CONCURRENT and STOP-ALL see them), a stopped CLI
    // driver's process tree is killed, and the driver gets --timeout-ms.
    // JS-only change.
    // v21 (parallel CLI steps Inc3): run log `usage` sums the CLI workers'
    // reported usage; attended wording for an isolation-blocked step.
    // JS-only change.
    // v22 (MONITOR CLI tokens): Codex CLI steps report usage too. JS-only.
    // v23: a CLI branch's approval ask waits up to 10 min (driver default was
    // 120 s; two parallel asks are answered one after the other). JS-only.
    // v24: a running CLI branch emits a `heartbeat` progress event every 10 s
    // while its driver is alive (quietMs = time since the driver's last
    // output), so MONITOR does not flag a busy CLI turn as stuck. The widget
    // reader (monitor/MonitorProgress.kt) accepts the new event kind.
    // v25 (agent roles WP4): a step's role snapshot adds a `# Your role` block
    // to its prompt and labels results carried from role steps. JS-only.
    // v26 (agent roles Inc B): bounded role hand-offs — review / revise steps
    // after a `VERDICT: PASS` settle SKIPPED, hand-off steps carry only their
    // `of` results, a judge sees `Candidate A/B`. JS-only.
    // v27 (judge evidence): a judge step with `handoff.candidateDirs` also
    // gets a bounded snapshot of the candidates' folders (read with node fs
    // under `steps.candidateRoot`). JS-only.
    // v28 (article pipeline Inc 1): `steps.longform` chains and the non-model
    // `assemble` step; no Obsidian mirror for a draft already in the vault. JS-only.
    // v29 (article pipeline Inc 2-3): `list-drafts` and `queue-pop` local steps,
    // and a stream's saved draft no longer writes a success notification. JS-only.
    // v30 (article pipeline review): a longform plan must be one draft action on
    // a non-autonomous agent, and a stream with today's draft is skipped. JS-only.
    // v31 (article pipeline re-review): a failed review loop keeps the draft as
    // unresolved, and the digest reads saved_at and configured folders. JS-only.
    // v32 (first on-device run): one retry of the pinned engine on a transient
    // failure, and quality flags on the draft. JS-only.
    // v33 (second on-device run): a 15 s retry, and a review that moves to the
    // other engine family after a writer fallback. JS-only.
    // v34 (third on-device run): drops an echoed prompt head, restores a lost
    // title line, and flags cited index pages and bracketed notes. JS-only.
    // v35 (topic refill): a `queue-refill` step tops up a low article queue
    // before `queue-pop`, and cannot fail the run. JS-only.
    // v36: optional user hook after a long-form draft is saved. JS-only.
    // v37: text-only CLI steps in long-form chains (no tools, may run unattended).
    // The driver asset gains --text-only in the same build. JS-only.
    // v38: optional ghostwritten author view step in article pipelines. JS-only.
    // v39: a live `shelly image` run (locks/image-<pid>.pid) holds the Codex CLI
    // slot. JS-only.
    // v40: the author view check takes polite endings and a short numbered list.
    // JS-only.
    // v44: optional editor quality gate (frontmatter `quality`) and local
    // materials read under a queue item in article pipelines. JS-only.
    // v46: unresolved grounding redirect links leave the research notes, the
    // sources lint shows web + material counts, and the author view prompt no
    // longer suggests an ellipsis or a numbered joke list. JS-only.
    // v48: an optional author view is left out (material: omitted) when the
    // voice step produces no accepted section. JS-only.
    // v49: a longform step retries its pinned engine up to three times on a
    // transient failure (15 s, 45 s, 90 s) instead of once. JS-only.
    // v50: the editor in the article review loop, a final review in assemble, a no-repeat history and Perplexity academic search.
    // v51: in-step CLI calls (review editor, final review) get the run's remaining time minus what follows, counted after the slot wait. JS-only.
    // v52: the article main-study history is keyed by the pipeline's stream (logs/article-history-<stream>.json), so it survives re-registration with a new agent id. JS-only.
    // v53: an article pipeline may run a third review -> revise round (reviewRounds: 3, round-3 hand-off markers); a PASS at any round skips the rest. JS-only.
    // v54: article source full text up to 60,000 characters (main source 60%), page chrome and references trimmed, long pages cut keeping Methods / Results / Discussion / Limitations. JS-only (executor + broker).
    // v55: article assemble keeps the best version: when an editor inside a review step scored an earlier draft strictly higher than the final editor scored the last one, the draft is rebuilt from it (same review and quality gates, time guard, audit best_version_used). JS-only (executor).
    // v56: a longform research step's notes may name addresses the citations left out; up to 5 join Sources with the next ids and their [id] in the notes, and a study the notes label as the main one is fetched first. JS-only (executor).
    // v57: an article pipeline's footer may be empty (no footer block). JS-only (executor).
    // v58: an article pipeline's research step may run on the Codex CLI with its hosted web search and no other tool (driver --text-only --web-search; never on a tainted run). JS-only (executor + driver).
    // v59: MCP ingress taint Inc 5 — runAgentInner exports SHELLY_INGRESS_TAINTED
    // (+ _REASON) from the persisted ingress taint (AgentIngressTaint); the
    // executor passes --tainted to the agent driver, whose gate then declines
    // writes / exec / network sends (attended too, no escalation), and
    // dispatches no action. Native + JS.
    // v60: article pipeline guards — a research main study already in the series history is retried once with it excluded, the best version only returns to a version its reviewer passed, and full review texts go to logs/<id>/review-full.jsonl. JS-only (executor).
    // v61: the article assemble step lists only the sources the final body cites (first-use order, body markers renumbered; materials unchanged). JS-only (executor).
    // v63: an article run lays the article-pipelines.json tunables (engines per phase, editor.minScore, a lower reviewRounds) over a copy of its plan at run start; never on a tainted run, never plan.tool / prompt / output / actions. JS-only (executor).
    // v64: an untainted article run with today's entry in ~/.shelly/agents/recovery-feedback.json takes that entry's topic at queue-pop (no _queue.md read or tick) and its write step gets the previous attempt's critique as a data block. JS-only (executor).
    // v66: research-history repeats fail closed after extra excluded retries (research_topic_exhausted); previously covered articles include history titles. JS-only (executor).
    // v67: research-numbers lint at the research checkpoint. JS-only (executor).
    // v68: search parity — a notification-triggered article run starts its web-search research step when SHELLY_WEB_SEARCH_OPT_IN_SHA256 matches the plan's definition hash, never on MCP ingress. Native exports it (readonly) only on runPlanAgent's tainted, non-ingress launch, from WebSearchOptInStore: the hash native computed itself (executor `--web-search-opt-in-candidates`, webSearchOptInCandidatesOutput) when the owner turned the pipeline on in Settings; a later definition edit no longer matches (lapsed: off); a refused / stopped search or zero web sources lands the run held (skipped) before the write step with a recovery-feedback.jsonl line. JS-only (executor + driver).
    // v69: article candidate pool (<outputFolder>/_pool.json, read-only) and the main-study fingerprint with closed lists, both from the owner's article-pipelines.json entry; frontmatter poolCandidateId. JS-only (executor).
    // v70: article structure (frames with requirements, openings, closings) from the owner's article-pipelines.json entry, chosen once per run without repeating the last article's; frontmatter frame / opening / closing. JS-only (executor).
    // v71: type-repeat demotion of article pool candidates (typeRepeat in the owner's article-pipelines.json entry); history entries carry the main-study fingerprint's four axes. JS-only (executor).
    // v73: the editor's numeric verdict drives rescue and feedback. Review and publication proceed independently of the score; the score and note are still recorded. JS-only (executor).
    // v74: bind notification web search consent to the executor fingerprint.
    // v75: add AIDB excerpts to the STEAM article research sources.
    // v76: parse AIDB SSE and text payloads, and search with a short topic query.
    // v78: remote local-LLM slot pinning, queued dispatch and cache observations.
    // v79: route legacy surface-created Local LLM draft paths into agent-output.
    // v82: support stateless AIDB handshakes and locate failures by stage.
    // v86: the removed dm-reply action is skipped, never sent.
    // v87: article research from a file (engines.research external); such a run never calls Perplexity's API.
    private const val CURRENT_EXECUTOR_VERSION = 87
    private val PLAN_EXECUTOR_ACTIONS = setOf("draft", "notify", "webhook", "cli", "intent", "api-call", "social-post", "browser-pane", "__suppressed__")
    // Removed action. Agents saved with it are skipped, never deleted.
    private const val REMOVED_ACTION_TYPE = "dm-reply"
    // docs/superpowers/DEFERRED.md "PlanSpec executor 経由の無人スケジュール実行に
    // local LLM autostart が無い": matches both lib/agent-executor.ts's
    // LOCAL_MODEL_LIGHT and scripts/shelly-plan-executor.js's modelRequest()
    // 'local' case default (`plan.tool.model || 'Qwen3.5-0.8B-Q4_K_M'`), so the
    // preflight ensures the SAME model the executor will actually request when
    // the PlanSpec carries no explicit tool.model.
    private const val DEFAULT_LOCAL_LLM_MODEL = "Qwen3.5-0.8B-Q4_K_M"

    /**
     * MCP ingress taint Inc 5: the exports for an ingress-tainted run, readonly
     * so nothing later in the shell (the sourced .bashrc / script / .env) can
     * clear them. Empty when [reason] is null. The reason is one of
     * AgentIngressTaint's RUN_REASON_* constants (fixed strings, shell-safe).
     */
    private fun ingressTaintExports(reason: String?): String {
        if (reason == null) return ""
        val safe = when (reason) {
            AgentIngressTaint.RUN_REASON_MCP, AgentIngressTaint.RUN_REASON_TERMINAL, AgentIngressTaint.RUN_REASON_OVERFLOW -> reason
            else -> AgentIngressTaint.RUN_REASON_UNREADABLE
        }
        return " && export SHELLY_INGRESS_TAINTED=1 SHELLY_INGRESS_TAINTED_REASON=$safe" +
            " && readonly SHELLY_INGRESS_TAINTED SHELLY_INGRESS_TAINTED_REASON"
    }

    /**
     * v68 search parity: the readonly SHELLY_WEB_SEARCH_OPT_IN_SHA256 export for
     * a PlanSpec executor launch (WebSearchOptInStore.launchExports). Only when
     * [tainted] (notification-triggered), never with an MCP ingress taint, and
     * only for a hash the store verifies. Empty otherwise; never throws.
     */
    private fun webSearchOptInExports(context: Context, agentId: String, tainted: Boolean, ingressReason: String?): String {
        if (!tainted || ingressReason != null) return ""
        // bindingFor never throws: anything that does not verify reads as null (off).
        val binding = WebSearchOptInStore.bindingFor(context, agentId) ?: return ""
        val exports = WebSearchOptInStore.launchExports(tainted, ingressReason, binding)
        if (exports.isNotEmpty()) Log.i(TAG, "Agent $agentId: web search opt-in exported sha=${binding.take(16)}")
        return exports
    }

    /** Search parity item 4: the verified opt-ins for the recovery sweep (WebSearchOptInStore.optInSnapshot). */
    fun webSearchOptInSnapshot(context: Context): String = WebSearchOptInStore.optInSnapshot(context)

    /**
     * Runs the executor's read-only `--web-search-opt-in-candidates` op for the
     * Settings opt-in list (WebSearchOptInStore). Same runtime as runPlanAgent's
     * launch: bundled node from the extracted lib dir via linker64, PATH /
     * LD_LIBRARY_PATH / HOME exported, LD_PRELOAD dropped, `$HOME/.shelly-plan-executor.js`
     * at the version this build expects. Blocking: call off the main thread.
     * Returns (stdout, "ok") or (null, code): executor-missing, stale-executor,
     * runtime-missing, failed.
     */
    fun webSearchOptInCandidatesOutput(context: Context): Pair<String?, String> {
        val appContext = context.applicationContext
        val homeDir = HomeInitializer.getHomeDir(appContext)
        val executor = File(homeDir, ".shelly-plan-executor.js")
        if (!executor.isFile) return Pair(null, "executor-missing")
        if (readExecutorScriptVersion(executor) != CURRENT_EXECUTOR_VERSION) return Pair(null, "stale-executor")
        val libDir = try {
            LibExtractor.ensureExtracted(appContext).first
        } catch (e: Exception) {
            Log.w(TAG, "web search opt-in candidates: runtime extraction failed type=${e.javaClass.simpleName}")
            return Pair(null, "runtime-missing")
        }
        val libPath = libDir.absolutePath
        val bashPath = LibExtractor.getBashPath(appContext)
        val command = buildString {
            append("export PATH=")
            append(shellQuote("$libPath:$libPath/node_modules/npm/bin:$libPath/node_modules/.bin:/usr/bin:/usr/sbin:/bin:/sbin"))
            append(" && export LD_LIBRARY_PATH=")
            append(shellQuote(libPath))
            append(" && export HOME=")
            append(shellQuote(homeDir.absolutePath))
            append(" && export SHELLY_TIME_ZONE=")
            append(shellQuote(java.util.TimeZone.getDefault().id))
            // Same reason as runPlanAgent: the exec-wrapper preload aborts node.
            append(" && unset LD_PRELOAD && /system/bin/linker64 ")
            append(shellQuote("$libPath/node"))
            append(" ")
            append(shellQuote(executor.absolutePath))
            append(" --web-search-opt-in-candidates")
        }
        return try {
            val result = ShellyJNI.execSubprocess(
                "/system/bin/linker64",
                bashPath,
                libPath,
                homeDir.absolutePath,
                command,
                WEB_SEARCH_OPT_IN_CANDIDATES_TIMEOUT_MS
            )
            val exitCode = result.getOrNull(0)?.toIntOrNull() ?: -1
            if (exitCode != 0) {
                Log.w(TAG, "web search opt-in candidates: exit=$exitCode stderrLen=${result.getOrNull(2).orEmpty().length}")
                Pair(null, "failed")
            } else {
                Pair(result.getOrNull(1).orEmpty(), "ok")
            }
        } catch (e: Exception) {
            Log.w(TAG, "web search opt-in candidates threw type=${e.javaClass.simpleName}")
            Pair(null, "failed")
        }
    }

    private data class TrustedPlanLaunch(
        val actionType: String,
        val toolType: String
    )

    fun runAgent(
        context: Context,
        agentId: String,
        tainted: Boolean = false,
        unattended: Boolean = false,
        /** NOTIFY-001 Increment 3: sanitized, bounded body text of an
         *  authorized-sender notification (ShellyNotificationListener) — always
         *  untrusted data; runs carrying it are always tainted. */
        notificationText: String? = null,
        notificationPackage: String? = null,
        /** POLICY-001 (lib/agent-action-policy.ts RunOrigin): where this run
         *  came from — user | widget | schedule | notification | boot | event.
         *  Exported to the run as SHELLY_RUN_ORIGIN. Normalized by
         *  [normalizeRunOrigin]; anything unrecognized becomes "event", which
         *  every consumer treats as PROACTIVE (fail-closed). */
        origin: String = "event",
        /** MCP typed ops (McpRunTickets): a per-run ingress-taint reason for a
         *  run started through MCP `run_agent` — only ever
         *  AgentIngressTaint.RUN_REASON_MCP. Used when the agent itself is not
         *  marked; it can only add the taint, never clear it. */
        ingressRunReason: String? = null,
        mcpActionsPreapproved: Boolean = false,
        /** Schedule claim lifecycle (AgentAlarmScheduler.markOccurrenceStarted):
         *  called once, after every runtime gate, extraction and the stale
         *  chain-lock cleanup, immediately before either executor launches. */
        onExecutionStart: (() -> Unit)? = null,
        /** Schedule claim lifecycle: called once when this call returns a
         *  result WITHOUT having launched an executor — a refusal before
         *  launch, with its message. `previousRunActive` is true only for the "previous run
         *  still active" refusal (the occurrence stays recoverable,
         *  AgentAlarmScheduler.markOccurrenceDeferred); every other refusal
         *  settles it (markOccurrenceSettled). Not called when the call
         *  throws. Only TerminalSessionService passes it, for a scheduled
         *  occurrence; manual / widget / MCP runs never do. */
        onRefusedBeforeLaunch: ((previousRunActive: Boolean, reason: String) -> Unit)? = null,
        /** S5 recovery (RunRecovery): the schedule occurrence (ms) this run is
         *  for — a regular / late fire, or the slot a re-fire recovers. Null
         *  for an ad-hoc run (never re-fired). */
        scheduledAtMs: Long? = null,
        /** S5 recovery: set only on a re-fire — the run id of the dead run it
         *  recovers (a re-fire is never re-fired again). */
        refireOf: String? = null,
        /** S5 recovery: the launch id a re-fire was given when it was decided
         *  (the feedback line's refireRunId); null = a new id. */
        recoveryLaunchId: String? = null,
        mcpHaltGeneration: Long? = null,
        localPlanSha256: String? = null,
        mcpLocalPlanPinSha: String? = null,
    ): AgentRunResult {
        // MONITOR widget hook (push-only updates; never throws). Counted per
        // call, paired with runEnded in the finally below.
        expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.runStarted(context, agentId)
        // `shelly agent add` review fix: remember (in process memory only)
        // that THIS process is running the agent, so RN can tell a real
        // run's ClosePaw approval request from a forged request file.
        val runToken = NativeAgentRunRegistry.begin(agentId)
        try {
            // A scheduled occurrence (either hook given): note whether an
            // executor actually launched, so a return without one is reported
            // as a pre-launch refusal.
            var launched = false
            val startHook: (() -> Unit)? = if (onExecutionStart == null && onRefusedBeforeLaunch == null) null else {
                {
                    launched = true
                    onExecutionStart?.invoke()
                }
            }
            val result = runAgentInner(context, agentId, tainted, unattended, notificationText, notificationPackage, origin, ingressRunReason, mcpActionsPreapproved, startHook, scheduledAtMs, refireOf, recoveryLaunchId, mcpHaltGeneration, localPlanSha256, mcpLocalPlanPinSha)
            if (!launched && onRefusedBeforeLaunch != null) {
                val previousRunActive = result.stderr == PREVIOUS_RUN_ACTIVE_MESSAGE
                runCatching { onRefusedBeforeLaunch(previousRunActive, result.stderr) }
                    .onFailure { Log.e(TAG, "Agent $agentId: refused-before-launch hook failed", it) }
            }
            return result
        } finally {
            NativeAgentRunRegistry.end(agentId, runToken)
            expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.runEnded(context, agentId)
            // Attended runs sync their own log when the call returns.
            if (unattended) TerminalEmulatorModule.notifyAgentRunFinished(agentId)
        }
    }

    /** The refusal message of a run that could not start because another run
     *  of the agent holds its chain lock or run lock. runAgent reports it to
     *  the claim lifecycle as "deferred", not "settled". */
    const val PREVIOUS_RUN_ACTIVE_MESSAGE = "previous run still active"

    /** Schedule claim lifecycle hook (AgentAlarmScheduler.markOccurrenceStarted
     *  via TerminalSessionService): called once per run, by whichever executor
     *  path runs, immediately before its execSubprocess launch. */
    private fun fireExecutionStart(agentId: String, onExecutionStart: (() -> Unit)?) {
        onExecutionStart?.let { cb ->
            runCatching { cb() }.onFailure { Log.e(TAG, "Agent $agentId: execution-start hook failed", it) }
        }
    }

    /**
     * Steal-side of the shared chain-lock staleness policy
     * (lib/agent-schedule-reconcile.ts CHAIN_LOCK_STALE_MS / isChainLockLive,
     * AgentScheduleReconcileCore): a chain lock left by a killed attended run
     * would make both executors refuse this agent forever, so a stale one is
     * removed here — through the ONE chain-lock protocol shared with the JS
     * acquirer (ChainLockProtocol / shelly-chain-lock.sh): every check bound
     * to the one instance at the path, removal only under that instance's
     * marker with an inode-verified rename, and a just-created lock (fresh
     * directory mtime, metadata maybe not written yet) is never stale. Only
     * spawned when the lock directory exists. Any failure leaves the lock in
     * place (the executors then refuse: fail-safe).
     */
    private fun clearStaleChainLock(context: Context, homeDir: File, agentId: String) {
        val dir = File(homeDir, ".shelly/agents/locks/$agentId.chain.lock")
        if (!dir.isDirectory) return
        when (ChainLockProtocol.reap(context, dir)) {
            ChainLockProtocol.ReapOutcome.REAPED -> Log.w(TAG, "Agent $agentId: removed stale chain lock")
            ChainLockProtocol.ReapOutcome.ABSENT -> Unit
            ChainLockProtocol.ReapOutcome.LOCKED -> Log.i(TAG, "Agent $agentId: chain lock held (not stale, or not removable now)")
        }
    }

    /**
     * Another run of [agentId] is live, by the same files the executors
     * refuse on: the chain lock directory exists (runPlanAgent / the legacy
     * .sh), or `locks/<id>.pid` names a live process (the PlanSpec executor's
     * and the .sh's own acquireLock rule: pid > 0 and alive). Read errors
     * count as not active (the executor still decides, as before).
     */
    private fun isAnotherRunActive(homeDir: File, agentId: String): Boolean {
        val locks = File(homeDir, ".shelly/agents/locks")
        if (File(locks, "$agentId.chain.lock").isDirectory) return true
        return try {
            val pidFile = File(locks, "$agentId.pid")
            val pid = if (pidFile.isFile) pidFile.readText().trim().toIntOrNull() else null
            pid != null && pid > 0 && File("/proc/$pid").exists()
        } catch (e: Exception) {
            false
        }
    }

    private fun runAgentInner(
        context: Context,
        agentId: String,
        callerTainted: Boolean,
        unattended: Boolean,
        notificationText: String?,
        notificationPackage: String?,
        origin: String,
        ingressRunReason: String?,
        mcpActionsPreapproved: Boolean,
        onExecutionStart: (() -> Unit)?,
        scheduledAtMs: Long?,
        refireOf: String?,
        recoveryLaunchId: String?,
        mcpHaltGeneration: Long?,
        localPlanSha256: String?,
        mcpLocalPlanPinSha: String?,
    ): AgentRunResult {
        val runOrigin = normalizeRunOrigin(origin)
        val appContext = context.applicationContext
        // MCP ingress taint Inc 5 (DEFERRED.md P1 "MCP の入口（ingress）"): an agent
        // created or changed through MCP (or every agent, when the taint store
        // cannot be trusted) runs ingress-tainted on every path (schedule,
        // widget, Run now, notification): SHELLY_INGRESS_TAINTED=1 +
        // SHELLY_INGRESS_TAINTED_REASON, readonly, for the .sh chain and the
        // PlanSpec executor (which passes --tainted to the agent driver).
        // Deliberately NOT folded into SHELLY_CAP_TAINTED: the broker turns a
        // tainted call with a credential into an approval (rc 41), which would
        // stop every cloud model call. The driver refuses writes / sends, the
        // dispatch refuses actions. Fails closed.
        // The agent's own mark (or an untrusted store) wins; otherwise a per-run
        // reason from the caller (an MCP `run_agent` launch) taints this run only.
        val ingressReason = AgentIngressTaint.runTaintReason(appContext, agentId) ?: ingressRunReason
        val tainted = callerTainted
        if (ingressReason != null) {
            Log.i(TAG, "Agent $agentId runs ingress-tainted reason=$ingressReason (writes and external sends are refused)")
        }
        HomeInitializer.initialize(appContext)
        val homeDir = HomeInitializer.getHomeDir(appContext)

        // v26: refresh the device-status snapshot (DeviceStatusBridge) before
        // EVERY run, ahead of the enabled-check/PlanSpec-vs-legacy branch
        // below so both executors read the same fresh data — see
        // DeviceStatusBridge's own doc comment for why this lives here
        // (native, Shelly-authored) rather than being something the model
        // fetches itself at runtime. Best-effort: a failure here must never
        // block the agent run.
        try {
            DeviceStatusBridge.refreshAll(appContext, homeDir)
        } catch (e: Exception) {
            Log.w(TAG, "device-status refresh failed", e)
        }

        // Per-agent enabled re-check (innermost chokepoint), gated to UNATTENDED
        // runs only. Every RUN_AGENT dispatch (AlarmManager fire, notification-
        // trigger, manual widget tap, in-app "Run now") funnels through this
        // single runAgent() entry point before branching into the legacy .sh
        // runner or the PlanSpec executor below, so this is the correct backstop
        // for any caller that reaches here without having already re-checked
        // `enabled` upstream. ShellyNotificationListener's findAgentsTriggeredBy()
        // and WidgetAgentRepository.scheduledById() already re-read disk and
        // refuse a disabled agent at their own call sites (defense in depth,
        // left as-is; this re-check is a harmless no-op there since `enabled`
        // is already known true) — but a straggler AgentAlarmReceiver fire (an
        // alarm armed before the user disabled/paused the agent, not yet
        // cancelled/re-armed) reaches TerminalSessionService's ACTION_RUN_AGENT
        // with only the global STOP-ALL check in front of it, which is a
        // different (agent-independent) gate, and lands here with
        // unattended=true (TerminalSessionService's `scheduled` extras). Without
        // a check here, that straggler fire — or any future automated caller
        // that reaches AgentRuntime directly — would still execute a disabled
        // agent. Deliberately does NOT gate the attended path
        // (unattended=false): Sidebar.tsx's agent-detail popup offers "Run now"
        // as an action independent from Pause/Resume (handleRunScheduledAgent /
        // handleTogglePause are separate buttons, see agent_run_now +
        // agent_pause/agent_resume) — TerminalEmulatorModule.runAgent() is
        // called with no manual/interval/cron extras, so TerminalSessionService
        // computes unattended=false for it, and lib/agent-manager.ts's
        // setAgentEnabled() docs this as a pause/resume of the SCHEDULE, not a
        // block on manual triggering. Gating on `enabled` unconditionally here
        // would silently break that intentional manual override. Fails closed
        // on every negative signal (missing file, malformed JSON, id mismatch,
        // enabled=false/absent, or a read error) exactly like the STOP-ALL
        // check's own fail-closed pattern. This is specifically about DISABLE,
        // not delete — delete is already fail-closed via the missing-script /
        // missing-PlanSpec checks below (exit 127).
        if (unattended && !isAgentEnabled(homeDir, agentId)) {
            val message = "agent disabled: $agentId"
            Log.i(TAG, "Agent $agentId refused: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 129, "", message)
        }

        // Recheck explicit MCP launches too: the count can cross the threshold after accept.
        val checkBackoff = unattended || ingressRunReason == AgentIngressTaint.RUN_REASON_MCP
        if (checkBackoff && NativeAgentFailureCounts.isBackoffActive(homeDir, agentId)) {
            val message = NativeAgentFailureCounts.BACKOFF_REASON
            Log.i(TAG, "Agent $agentId refused: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 130, "", message)
        }

        val libDir = try {
            LibExtractor.extractAll(appContext)
        } catch (e: Exception) {
            val message = "runtime extraction failed before script: ${e.javaClass.simpleName}: ${e.message}"
            Log.e(TAG, message, e)
            writeReceiverLog(homeDir, agentId, "error", message)
            recordNativeInfraFailure(appContext, homeDir, agentId, unattended, message)
            return AgentRunResult(agentId, 125, "", message)
        }
        val bashPath = LibExtractor.getBashPath(appContext)

        // A chain lock left behind by a killed attended run would make both
        // executors below refuse this agent forever ("previous run still
        // active"). Apply the ONE stale-lock policy here, before either path
        // checks the lock (clearStaleChainLock).
        clearStaleChainLock(appContext, homeDir, agentId)

        // Scheduled occurrence only (the claim hook is present — only
        // TerminalSessionService passes it): refuse BEFORE launch when another
        // run of this agent is live — its chain lock exists (after the stale
        // cleanup above; runPlanAgent and the legacy .sh refuse on it too) or
        // its run lock holds a live pid (the executor's / .sh's own
        // acquireLock rule). The executor would refuse after launch, and the
        // occurrence would then count as STARTED; refused here it is DEFERRED
        // and can run late once that run ends (claim lifecycle).
        if (onExecutionStart != null && isAnotherRunActive(homeDir, agentId)) {
            val message = PREVIOUS_RUN_ACTIVE_MESSAGE
            Log.i(TAG, "Agent $agentId scheduled occurrence refused before launch: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 130, "", message)
        }

        if (!File(homeDir, ".shelly/agents/.halted").isFile) {
            val agentJson = readAgentJson(homeDir, agentId)
            if (hasOnlyRemovedAction(agentJson)) {
                return skipRemovedAction(appContext, homeDir, agentId, agentJson?.optString("name"), ingressReason)
            }
        }

        // The metadata remains authoritative when a scheduled/notification
        // trigger finds a missing or stale plan. Never fall back to its .sh.
        if (localPlanSha256 == null && mcpLocalPlanPinSha == null && hasLocalPlanRegistration(homeDir, agentId)) {
            val message = if (mcpHaltGeneration != null) LOCAL_PLAN_PIN_MISSING
                else "A Local LLM agent requires Run now."
            writeReceiverLog(homeDir, agentId, "error", message)
            return AgentRunResult(agentId, 126, "", message)
        }
        if (localPlanSha256 != null || mcpLocalPlanPinSha != null || shouldRunPlanExecutor(homeDir, agentId)) {
            return runPlanAgent(appContext, homeDir, libDir, bashPath, agentId, tainted, unattended, notificationText, notificationPackage, runOrigin, ingressReason, mcpActionsPreapproved, onExecutionStart, scheduledAtMs, refireOf, recoveryLaunchId, mcpHaltGeneration, localPlanSha256, mcpLocalPlanPinSha)
        }

        val scriptPath = File(homeDir, ".shelly/agents/run-agent-$agentId.sh").absolutePath
        val script = File(scriptPath)

        if (!script.exists()) {
            val message = "missing script: $scriptPath"
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            recordNativeInfraFailure(appContext, homeDir, agentId, unattended, message)
            return AgentRunResult(agentId, 127, "", message)
        }
        val scriptVersion = readScriptVersion(script)
        if (scriptVersion < CURRENT_SCRIPT_VERSION) {
            val message = "stale script: $scriptPath version=$scriptVersion expected=$CURRENT_SCRIPT_VERSION. Open Shelly or run the agent manually once to regenerate it."
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(appContext, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(appContext).notifyAgentResult(
                    agentId = agentId,
                    status = "error",
                    preview = message
                )
            }
            return AgentRunResult(agentId, 126, "", message)
        }

        val libPath = libDir.absolutePath
        val escalationPublicKeySha256 = AgentEscalationBridge.verifierPublicKeySha256(appContext)
        // docs/superpowers/DEFERRED.md 自律エージェント制御面レビュー #1 (2026-07-17):
        // same pin-injection pattern as the escalation key above, for
        // wait_action_approval()'s reply-signature verification. Both the sha256
        // pin AND the DER path are injected here (unlike escalation, whose JS
        // driver independently re-derives its own DER path from $HOME) because
        // the legacy .sh path has no existing "$HOME sibling dir" formula to
        // reuse — exporting the real path is simpler and less error-prone than
        // teaching bash Android's noBackupFilesDir layout.
        val actionApprovalPublicKeySha256 = AgentActionApprovalBridge.verifierPublicKeySha256(appContext)
        val actionApprovalPublicKeyPath = AgentActionApprovalBridge.verifierPublicKeyFile(appContext).absolutePath
        Log.i(
            TAG,
            "Agent $agentId starting via Shelly runtime script=$scriptPath version=$scriptVersion pinInjected=${escalationPublicKeySha256.isNotBlank()} actionApprovalPinInjected=${actionApprovalPublicKeySha256.isNotBlank()}"
        )
        val command = buildString {
            append("export PATH=")
            append(shellQuote("$libPath:$libPath/node_modules/npm/bin:$libPath/node_modules/.bin:/usr/bin:/usr/sbin:/bin:/sbin"))
            append(" && export LD_LIBRARY_PATH=")
            append(shellQuote(libPath))
            append(" && export HOME=")
            append(shellQuote(homeDir.absolutePath))
            append(" && export SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256=")
            append(shellQuote(escalationPublicKeySha256))
            append(" && readonly SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256")
            append(" && export SHELLY_AGENT_ACTION_APPROVAL_PUBLIC_KEY_SHA256=")
            append(shellQuote(actionApprovalPublicKeySha256))
            append(" && readonly SHELLY_AGENT_ACTION_APPROVAL_PUBLIC_KEY_SHA256")
            append(" && export SHELLY_AGENT_ACTION_APPROVAL_PUBLIC_KEY_FILE=")
            append(shellQuote(actionApprovalPublicKeyPath))
            append(" && readonly SHELLY_AGENT_ACTION_APPROVAL_PUBLIC_KEY_FILE")
            // POLICY-001 run origin (see runAgent's `origin` doc). readonly, same
            // pattern as the pinned keys above.
            append(" && export SHELLY_RUN_ORIGIN=")
            append(shellQuote(runOrigin))
            append(" && readonly SHELLY_RUN_ORIGIN")
            append(policySealExports(appContext))
            if (tainted) {
                append(" && export SHELLY_CAP_TAINTED=1")
            }
            append(ingressTaintExports(ingressReason))
            append(" && export SHELLY_MCP_ACTIONS_PREAPPROVED=${if (mcpActionsPreapproved && ingressReason == null && !tainted) 1 else 0} && readonly SHELLY_MCP_ACTIONS_PREAPPROVED")
            if (unattended) {
                // Per-run signal (this specific invocation was fired by a cron/interval
                // alarm, not a manual "Once" run or a Review-approved fire) -- distinct
                // from AGENT_AUTONOMOUS, which is a persisted per-agent authoring setting
                // baked into the generated script. The legacy .sh path previously had no
                // way to structurally reject an action type (e.g. intent) for THIS run
                // being unattended if the agent's persisted autonomous flag happened to
                // be off, unlike the PlanSpec executor's --unattended flag.
                append(" && export SHELLY_RUN_UNATTENDED=1")
            }
            if (!notificationText.isNullOrBlank()) {
                // NOTIFY-001 Increment 3: untrusted inbound text from an
                // authorized-sender notification. Already sanitized + bounded by
                // ShellyNotificationListener and TerminalSessionService; the
                // take(1000) here is a defensive re-bound at the last boundary
                // before shell interpolation (shellQuote makes it inert to the
                // shell either way). The generated script (v45+) wraps it in an
                // explicit "untrusted data" prompt preamble.
                append(" && export SHELLY_NOTIFICATION_TEXT=")
                append(shellQuote(notificationText.take(1000)))
                append(" && export SHELLY_NOTIFICATION_PACKAGE=")
                append(shellQuote((notificationPackage ?: "unknown").take(256)))
            }
            append(" && { [ -f \"\$HOME/.bashrc\" ] && . \"\$HOME/.bashrc\" || true; }")
            // .bashrc v251 only unsets LD_PRELOAD for interactive shells (so
            // Codex's `bash -lc` keeps the exec wrapper). This legacy agent
            // script is non-interactive but was verified on-device without the
            // wrapper (node/curl via shelly_run_app_binary), so restore that.
            append(" && unset LD_PRELOAD")
            append(" && . ")
            append(shellQuote(scriptPath))
        }

        val actionApprovalNotifierStop = AtomicBoolean(false)
        val actionApprovalNotifier = startActionApprovalNotifier(appContext, actionApprovalNotifierStop)
        if (unattended && !isAgentEnabled(homeDir, agentId)) {
            actionApprovalNotifierStop.set(true)
            runCatching { actionApprovalNotifier.join(1000) }
            val message = "agent disabled immediately before launch: $agentId"
            Log.i(TAG, "Agent $agentId refused: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 129, "", message)
        }
        // Every gate and preparation step (incl. the local-LLM preflight) is
        // behind us: the scheduled occurrence counts as started from here on.
        fireExecutionStart(agentId, onExecutionStart)
        val runStartedAtMs = System.currentTimeMillis()
        val result = try {
            execAgent(appContext, mcpHaltGeneration, bashPath, libPath, homeDir.absolutePath, command)
        } finally {
            actionApprovalNotifierStop.set(true)
            runCatching { actionApprovalNotifier.join(1000) }
        }

        val exitCode = result.getOrNull(0)?.toIntOrNull() ?: 1
        val stdout = result.getOrNull(1).orEmpty()
        val stderr = result.getOrNull(2).orEmpty()
        if (stoppedByKillSwitch(homeDir, agentId, exitCode, runStartedAtMs)) {
            return AgentRunResult(agentId, exitCode, stdout, stderr)
        }
        val softFailure = unattended && exitCode == 0 && latestRunLogStatus(homeDir, agentId) == "error"
        if (exitCode == 0 && !softFailure) {
            resetNativeFailureCounts(homeDir, agentId)
            postAgentResultNotificationIfRequested(appContext, homeDir, agentId)
            Log.i(TAG, "Agent $agentId completed via Shelly runtime")
        } else {
            val failureMessage = if (softFailure) {
                "script-internal failure: exit=0 latest run-log status=error"
            } else {
                "exit=$exitCode stderr=${stderr.take(500)} stdout=${stdout.take(500)}"
            }
            if (softFailure) {
                Log.e(TAG, "Agent $agentId failed via Shelly runtime: $failureMessage")
            } else {
                Log.e(TAG, "Agent $agentId failed via Shelly runtime: exit=$exitCode stderr=${stderr.take(300)}")
            }
            recordNativeRunFailure(homeDir, agentId, unattended)
            if (!postAgentResultNotificationIfRequested(appContext, homeDir, agentId)) {
                NotificationDispatcher(appContext).notifyAgentResult(
                    agentId = agentId,
                    status = "error",
                    preview = if (softFailure) {
                        "Agent script failed. ${failureMessage.take(300)}"
                    } else {
                        "Agent script failed. exit=$exitCode stderr=${stderr.take(300)}"
                    }
                )
            }
            writeReceiverLog(
                homeDir,
                agentId,
                "error",
                failureMessage
            )
        }

        return AgentRunResult(agentId, exitCode, stdout, stderr)
    }

    private fun execAgent(
        context: Context, mcpHaltGeneration: Long?, bash: String, libs: String, home: String, command: String,
        checkMcpLaunch: (() -> Unit)? = null,
    ): Array<String> {
        if (mcpHaltGeneration == null) {
            return ShellyJNI.execSubprocess("/system/bin/linker64", bash, libs, home, command, DEFAULT_TIMEOUT_MS)
        }
        return try {
            ShellyJNI.execSubprocessGated(
                "/system/bin/linker64", bash, libs, home, command, DEFAULT_TIMEOUT_MS, IngressHaltCoordinator.lock,
            ) {
                if (IngressHaltCoordinator.halted(context) || IngressHaltCoordinator.generation() != mcpHaltGeneration) {
                    throw IngressHaltCoordinator.StartRefused(IngressHaltCoordinator.STOP_ALL)
                }
                checkMcpLaunch?.invoke()
            }
        } catch (refused: IngressHaltCoordinator.StartRefused) {
            if (refused.code == LOCAL_PLAN_PIN_CHANGED) arrayOf("126", "", LOCAL_PLAN_PIN_CHANGED)
            else arrayOf("129", "", "all agents are stopped (STOP-ALL is on)")
        }
    }

    private fun runPlanAgent(
        context: Context,
        homeDir: File,
        libDir: File,
        bashPath: String,
        agentId: String,
        tainted: Boolean,
        unattended: Boolean,
        notificationText: String? = null,
        notificationPackage: String? = null,
        runOrigin: String = "event",
        ingressReason: String? = null,
        mcpActionsPreapproved: Boolean = false,
        onExecutionStart: (() -> Unit)? = null,
        scheduledAtMs: Long? = null,
        refireOf: String? = null,
        recoveryLaunchId: String? = null,
        mcpHaltGeneration: Long? = null,
        localPlanSha256: String? = null,
        mcpLocalPlanPinSha: String? = null,
    ): AgentRunResult {
        val libPath = libDir.absolutePath
        val planPath = File(homeDir, ".shelly/agents/plans/plan-agent-$agentId.json").absolutePath
        val executorPath = File(homeDir, ".shelly-plan-executor.js").absolutePath
        val brokerPath = File(homeDir, ".shelly-capability-broker.js").absolutePath
        val plan = File(planPath)
        val executor = File(executorPath)
        val broker = File(brokerPath)

        // Global kill-switch (STOP ALL). haltAllAgents uninstalls schedules and drops
        // this sentinel; refuse here so a still-in-flight alarm or a direct `am` fire
        // never launches the executor. Fail-closed. This native gate stays silent
        // (halt is user-initiated and schedules are already torn down — avoid per-fire
        // notification spam); the executor's own kill-switch skip still records a
        // skipped run log/notification if it is ever invoked directly (am/harness).
        if (File(homeDir, ".shelly/agents/.halted").isFile) {
            val message = "All agents are stopped (global kill-switch is on)."
            Log.i(TAG, "Agent $agentId refused: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 130, "", message)
        }

        if (!plan.isFile && mcpLocalPlanPinSha != null) {
            writeReceiverLog(homeDir, agentId, "error", LOCAL_PLAN_PIN_CHANGED)
            return AgentRunResult(agentId, 126, "", LOCAL_PLAN_PIN_CHANGED)
        }
        if (!plan.isFile) {
            val message = "missing PlanSpec: $planPath"
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 127, "", message)
        }
        // Bind the file bytes used for native preflight to those accepted by
        // the app. Node independently checks that digest on its single read.
        val planBytes = try { plan.readBytes() } catch (_: Exception) { null }
        val definition = try {
            planBytes?.let { JSONObject(it.toString(Charsets.UTF_8)) }
        } catch (_: Exception) { null }
        val planTool = definition?.optJSONObject("tool")
        val localPlan = isLocalPlanTool(planTool)
        if (localPlan || localPlanSha256 != null || mcpLocalPlanPinSha != null) {
            val expectedSha = mcpLocalPlanPinSha ?: localPlanSha256
            val matches = planBytes != null && expectedSha != null &&
                java.security.MessageDigest.getInstance("SHA-256").digest(planBytes).joinToString("") { "%02x".format(it) } == expectedSha
            val singleDraft = definition != null && definition.optJSONObject("agent")?.opt("autonomous") == false &&
                definition.optJSONObject("routeDecision")?.optString("guard") == "configured-tool" &&
                definition.optJSONObject("action")?.optString("type") == "draft" &&
                !definition.has("actions") && !definition.has("steps") && definition.optJSONArray("toolLadder")?.length() == 0
            if (mcpHaltGeneration != null || mcpLocalPlanPinSha != null) {
                val message = when {
                    mcpLocalPlanPinSha == null -> LOCAL_PLAN_PIN_MISSING
                    mcpHaltGeneration == null || !localPlan || !matches || !singleDraft ||
                        mcpLocalPlanPinSha != readLocalPlanPin(homeDir, agentId) -> LOCAL_PLAN_PIN_CHANGED
                    else -> null
                }
                if (message != null) {
                    writeReceiverLog(homeDir, agentId, "error", message)
                    return AgentRunResult(agentId, 126, "", message)
                }
            } else if (!localPlan || !matches || !singleDraft || runOrigin != "user" || unattended) {
                val message = "A Local LLM agent requires the checked plan from Run now."
                writeReceiverLog(homeDir, agentId, "error", message)
                return AgentRunResult(agentId, 126, "", message)
            }
        }
        val planVersion = definition?.optInt("schemaVersion", 0) ?: 0
        if (planVersion != CURRENT_PLAN_SPEC_VERSION) {
            val message = "stale PlanSpec: $planPath version=$planVersion expected=$CURRENT_PLAN_SPEC_VERSION. Open Shelly or run the agent manually once to regenerate it."
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 126, "", message)
        }
        val planAgentId = definition?.optJSONObject("agent")?.optString("id").orEmpty()
        if (planAgentId != agentId) {
            val message = "PlanSpec agent id mismatch: plan=$planAgentId expected=$agentId"
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 127, "", message)
        }
        if (localPlanSha256 != null && mcpHaltGeneration == null) {
            TerminalEmulatorModule.recordAcceptedLocalPlanLaunch(homeDir, agentId, localPlanSha256)
        }
        val planActionType = definition?.optJSONObject("action")?.optString("type").orEmpty()
        if (hasOnlyRemovedAction(definition)) {
            return skipRemovedAction(context, homeDir, agentId, definition?.optJSONObject("agent")?.optString("name"), ingressReason)
        }
        // A multi-action plan may still list the removed action first; the
        // executor skips that entry and delivers the others.
        if (planActionType != REMOVED_ACTION_TYPE && !PLAN_EXECUTOR_ACTIONS.contains(planActionType)) {
            val message = "unsupported PlanSpec action: $planActionType"
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 127, "", message)
        }
        if (!executor.isFile || !broker.isFile) {
            val message = "PlanSpec executor assets missing: executor=${executor.isFile} broker=${broker.isFile}"
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 127, "", message)
        }
        val executorVersion = readExecutorScriptVersion(executor)
        if (executorVersion != CURRENT_EXECUTOR_VERSION) {
            val message = "stale PlanSpec executor: $executorPath version=$executorVersion expected=$CURRENT_EXECUTOR_VERSION. Open Shelly to refresh bundled runtime files."
            Log.e(TAG, message)
            writeReceiverLog(homeDir, agentId, "error", message)
            if (!recordNativeInfraFailure(context, homeDir, agentId, unattended, message)) {
                NotificationDispatcher(context).notifyAgentResult(agentId, "error", message)
            }
            return AgentRunResult(agentId, 126, "", message)
        }
        val trustedLaunch = trustedPlanLaunch(homeDir, agentId)

        // docs/superpowers/DEFERRED.md "エージェント二重実行レース" (2026-07-18
        // follow-up, found via on-device testing of the chain-lock fix itself):
        // the chain-scoped lock lib/agent-manager.ts's acquireChainLock/
        // releaseChainLock own (${locksDir}/${agentId}.chain.lock, mkdir-based —
        // lib/agent-executor.ts::getChainLockDir is the single source of truth
        // this mirrors) is checked by the LEGACY .sh script's own generated bash
        // (the CHAIN_LOCK_DIR/CHAIN_LOCK_NONCE check baked in at
        // AGENT_SCRIPT_VERSION 20). But an orchestrated agent whose tool IS
        // supported by this PlanSpec executor — the common case since North
        // Star P0(c) — never reaches that legacy .sh at all on its native/
        // unattended fire (shouldRunPlanExecutor routes it here instead), so it
        // was never protected against colliding with an ATTENDED chain (Sidebar
        // RUN NOW / @agent chat) still in flight for the SAME agent. Confirmed
        // on-device: agent-mrode1ec's attended RUN NOW (JS, legacy .sh per step)
        // and its own native */5 alarm (routed here) fired within seconds of
        // each other with zero mutual awareness.
        //
        // This native path can never legitimately be the lock's OWNER itself —
        // only the JS/attended side ever calls acquireChainLock — so unlike the
        // legacy .sh's nonce-matching check (which must distinguish "this
        // chain's own next step" from "a foreign holder"), existence alone is
        // sufficient here: any live chain-lock directory means some OTHER run
        // already owns this agent. Best-effort/fail-open on purpose: an
        // unreadable/missing lock dir is treated as "not held" (isDirectory
        // returns false), so this check can never itself block a legitimate run
        // that the lock system isn't currently protecting.
        val chainLockDir = File(homeDir, ".shelly/agents/locks/$agentId.chain.lock")
        if (chainLockDir.isDirectory) {
            val message = PREVIOUS_RUN_ACTIVE_MESSAGE
            Log.i(TAG, "Agent $agentId skipped via PlanSpec executor: $message (chain lock held by an attended run)")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 130, "", message)
        }

        // docs/superpowers/DEFERRED.md "PlanSpec executor 経由の無人スケジュール実行に
        // local LLM autostart が無い" (2026-07-18): shelly-plan-executor.js's 'local'
        // tool case fires a plain HTTP request with no autostart (it is deliberately
        // spawn-incapable, see the DEFERRED.md entry), so an unattended-scheduled
        // orchestrated agent resolving to tool.type=="local" fails ECONNREFUSED when
        // llama-server isn't already running. Read tool.type from the SAME on-disk
        // plan snapshot validated above. The script handles an unavailable
        // loopback server as a normal model error if preflight fails.
        if (planTool?.optString("type") == "local") {
            ensureLocalLlmServerBeforePlanExecutor(homeDir, libPath, bashPath, agentId, planTool.optString("model"))
        }

        // Executor v19 (parallel CLI steps Inc0): same pins runAgentInner injects.
        val escalationPublicKeySha256 = AgentEscalationBridge.verifierPublicKeySha256(context)
        val actionApprovalPublicKeySha256 = AgentActionApprovalBridge.verifierPublicKeySha256(context)
        val actionApprovalPublicKeyPath = AgentActionApprovalBridge.verifierPublicKeyFile(context).absolutePath

        val command = buildString {
            append("export PATH=")
            append(shellQuote("$libPath:$libPath/node_modules/npm/bin:$libPath/node_modules/.bin:/usr/bin:/usr/sbin:/bin:/sbin"))
            append(" && export LD_LIBRARY_PATH=")
            append(shellQuote(libPath))
            append(" && export HOME=")
            append(shellQuote(homeDir.absolutePath))
            append(" && export SHELLY_TIME_ZONE=")
            append(shellQuote(java.util.TimeZone.getDefault().id))
            append(" && export SHELLY_LIB_DIR=")
            append(shellQuote(libPath))
            append(" && export SHELLY_CAP_BROKER=1 SHELLY_CAP_FS=1 SHELLY_CAP_EXEC=1")
            if (tainted) {
                append(" && export SHELLY_CAP_TAINTED=1")
            }
            append(ingressTaintExports(ingressReason))
            // v68 search parity: the owner's Settings opt-in for this pipeline's
            // web search on a notification-triggered (tainted) run. Empty unless
            // tainted, not MCP ingress, and a verified stored hash exists; the
            // executor checks it against its current binding values.
            append(webSearchOptInExports(context, agentId, tainted, ingressReason))
            append(" && export SHELLY_MCP_ACTIONS_PREAPPROVED=${if (mcpActionsPreapproved && ingressReason == null && !tainted) 1 else 0} && readonly SHELLY_MCP_ACTIONS_PREAPPROVED")
            // POLICY-001: readonly so nothing later in this shell can relabel
            // a proactive run as user-initiated.
            append(" && export SHELLY_RUN_ORIGIN=")
            append(shellQuote(normalizeRunOrigin(runOrigin)))
            append(" && readonly SHELLY_RUN_ORIGIN")
            // Executor v19 (parallel CLI steps Inc0): the escalation verifier
            // pin, readonly like runAgentInner's, so the agent driver a CLI step
            // spawns verifies native's signed replies (empty = fail closed).
            append(" && export SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256=")
            append(shellQuote(escalationPublicKeySha256))
            append(" && readonly SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256")
            append(policySealExports(context))
            if (!notificationText.isNullOrBlank()) {
                // NOTIFY-001 Increment 3: exported for parity with the legacy .sh
                // path (scripts/shelly-plan-executor.js does not consume these
                // yet — a future increment may thread them into the plan prompt).
                append(" && export SHELLY_NOTIFICATION_TEXT=")
                append(shellQuote(notificationText.take(1000)))
                append(" && export SHELLY_NOTIFICATION_PACKAGE=")
                append(shellQuote((notificationPackage ?: "unknown").take(256)))
            }
            append(" && export SSL_CERT_FILE=")
            append(shellQuote("${homeDir.absolutePath}/.shelly-ssl/ca-certificates.crt"))
            append(" && export CURL_CA_BUNDLE=")
            append(shellQuote("${homeDir.absolutePath}/.shelly-ssl/ca-certificates.crt"))
            append(" && export NODE_EXTRA_CA_CERTS=")
            append(shellQuote("${homeDir.absolutePath}/.shelly-ssl/ca-certificates.crt"))
            // Drop the exec-wrapper LD_PRELOAD (set globally by shelly-exec.c on this
            // launching shell) before the linker64 node launch. Inherited into bionic
            // node, the wrapper's fs/open interposition corrupts node's file-descriptor
            // ops and SIGABRTs it: reading the .js entry module aborts on
            // "Assertion failed: (0) == uv_fs_close(...)" in node::ReadFileSync
            // (shouldUseESMLoader), and OpenSSL's config read fails with
            // "BIO_new_file:Bad file descriptor" on openssl.cnf — so the executor never
            // runs on-device. Confirmed on hardware: the identical launch aborts (134)
            // with LD_PRELOAD and succeeds (0) without it. The executor and broker are
            // leaf node processes that never exec an app-data binary, so they do not
            // need the wrapper. Mirrors the llama-server launcher and the broker
            // childEnv (which also drops it). Device-only bug — the host harness spawns
            // the executor without this inherited preload, so it cannot reproduce it.
            append(" && unset LD_PRELOAD && /system/bin/linker64 ")
            append(shellQuote("$libPath/node"))
            append(" ")
            append(shellQuote(executorPath))
            append(" --plan-file ")
            append(shellQuote(planPath))
            val checkedSha = mcpLocalPlanPinSha ?: localPlanSha256
            if (checkedSha != null) {
                append(" --local-plan-sha256 ")
                append(shellQuote(checkedSha))
            }
            if (mcpLocalPlanPinSha != null) {
                append(" --local-plan-mcp-pin ")
                append(shellQuote(mcpLocalPlanPinSha))
            }
            append(" --agent-id ")
            append(shellQuote(agentId))
            append(" --home ")
            append(shellQuote(homeDir.absolutePath))
            append(" --lib-dir ")
            append(shellQuote(libPath))
            append(" --broker ")
            append(shellQuote(brokerPath))
            // Executor v19: AgentActionApprovalBridge's pinned verifier key, so
            // a plan with CLI steps accepts only Keystore-signed replies.
            append(" --signed-approval-public-key ")
            append(shellQuote(actionApprovalPublicKeyPath))
            append(" --signed-approval-public-key-sha256 ")
            append(shellQuote(actionApprovalPublicKeySha256))
            if (unattended) {
                append(" --unattended 1")
            }
            if (trustedLaunch != null) {
                append(" --trusted-autonomous-agent-id ")
                append(shellQuote(agentId))
                append(" --trusted-autonomous-action ")
                append(shellQuote(trustedLaunch.actionType))
                append(" --trusted-tool-type ")
                append(shellQuote(trustedLaunch.toolType))
            }
        }

        Log.i(TAG, "Agent $agentId starting via PlanSpec executor plan=$planPath version=$planVersion unattended=$unattended trustedAction=${trustedLaunch?.actionType ?: "-"} trustedTool=${trustedLaunch?.toolType ?: "-"} pinInjected=${escalationPublicKeySha256.isNotBlank()} actionApprovalPinInjected=${actionApprovalPublicKeySha256.isNotBlank()}")
        val actionApprovalNotifierStop = AtomicBoolean(false)
        val actionApprovalNotifier = startActionApprovalNotifier(context, actionApprovalNotifierStop)
        if (unattended && !isAgentEnabled(homeDir, agentId)) {
            actionApprovalNotifierStop.set(true)
            runCatching { actionApprovalNotifier.join(1000) }
            val message = "agent disabled immediately before launch: $agentId"
            Log.i(TAG, "Agent $agentId refused: $message")
            writeReceiverLog(homeDir, agentId, "skipped", message)
            return AgentRunResult(agentId, 129, "", message)
        }
        // Every gate and preparation step (incl. the local-LLM preflight) is
        // behind us: the scheduled occurrence counts as started from here on.
        val launch = RunRecovery.beginLaunch(context, homeDir, agentId, recoveryLaunchId, scheduledAtMs, runOrigin, unattended, refireOf) // S5
        fireExecutionStart(agentId, onExecutionStart)
        val runStartedAtMs = System.currentTimeMillis()
        val result = try {
            execAgent(context, mcpHaltGeneration, bashPath, libPath, homeDir.absolutePath, command) {
                // Hold the launch lock across this final pin check and native spawn.
                if (mcpLocalPlanPinSha != null && mcpLocalPlanPinSha != readLocalPlanPin(homeDir, agentId)) {
                    throw IngressHaltCoordinator.StartRefused(LOCAL_PLAN_PIN_CHANGED)
                }
            }
        } finally {
            actionApprovalNotifierStop.set(true)
            runCatching { actionApprovalNotifier.join(1000) }
            launch.watchdog.stop()
            // S5: the launch's end (the script ties a run to the launch whose
            // start..end holds its plan_start), before finalize reads it.
            RunRecovery.endLaunch(homeDir, agentId, launch.launchId, System.currentTimeMillis())
        }

        val exitCode = result.getOrNull(0)?.toIntOrNull() ?: 1
        val stdout = result.getOrNull(1).orEmpty()
        val stderr = result.getOrNull(2).orEmpty()
        // S5 recovery (1): the executor writes plan_finish on every exit it can
        // see (success, skipped, SIGTERM / STOP-ALL). Any exit — a crash, a
        // signal, the native timeout, a hang abort, or an exit 0 that still
        // left no plan_finish — may have left plan_start without an end: the
        // driver's terminal record (exit code / signal) + plan_orphaned close
        // it, and a run the watchdog or a sweep already closed gets the exit
        // code it ended with. So finalize runs after every launch (a run with
        // plan_finish is left untouched). The one-time re-fire the recovery
        // script decided is dispatched at the end.
        val refires = ArrayList<RunRecovery.Refire>(launch.watchdog.refires)
        run {
            val timedOut = exitCode == 137 && System.currentTimeMillis() - runStartedAtMs >= DEFAULT_TIMEOUT_MS - 5_000L
            refires.addAll(RunRecovery.finalize(context, homeDir, agentId, exitCode, launch.startedAtMs, launch.launchId, timedOut, launch.watchdog.abortedRunStartTs).refires)
        }
        if (stoppedByKillSwitch(homeDir, agentId, exitCode, runStartedAtMs)) {
            RunRecovery.dispatchRefires(context, refires)
            return AgentRunResult(agentId, exitCode, stdout, stderr)
        }
        val softFailure = unattended && exitCode == 0 && latestRunLogStatus(homeDir, agentId) == "error"
        if (exitCode == 0 && !softFailure) {
            resetNativeFailureCounts(homeDir, agentId)
            postAgentResultNotificationIfRequested(context, homeDir, agentId)
            Log.i(TAG, "Agent $agentId completed via PlanSpec executor")
        } else {
            val failureMessage = if (softFailure) {
                "plan-executor script-internal failure: exit=0 latest run-log status=error"
            } else {
                "plan-executor exit=$exitCode stderr=${stderr.take(500)} stdout=${stdout.take(500)}"
            }
            if (softFailure) {
                Log.e(TAG, "Agent $agentId failed via PlanSpec executor: $failureMessage")
            } else {
                Log.e(TAG, "Agent $agentId failed via PlanSpec executor: exit=$exitCode stderr=${stderr.take(300)}")
            }
            recordNativeRunFailure(homeDir, agentId, unattended)
            if (!postAgentResultNotificationIfRequested(context, homeDir, agentId)) {
                NotificationDispatcher(context).notifyAgentResult(
                    agentId = agentId,
                    status = "error",
                    preview = if (softFailure) {
                        "PlanSpec executor failed. ${failureMessage.take(300)}"
                    } else {
                        "PlanSpec executor failed. exit=$exitCode stderr=${stderr.take(300)}"
                    }
                )
            }
            writeReceiverLog(
                homeDir,
                agentId,
                "error",
                failureMessage
            )
        }
        // After the failure bookkeeping (RUN count, run log): the re-fire
        // then passes through the same backoff gate as any unattended run.
        RunRecovery.dispatchRefires(context, refires)
        return AgentRunResult(agentId, exitCode, stdout, stderr)
    }

    /**
     * docs/superpowers/DEFERRED.md "PlanSpec executor 経由の無人スケジュール実行に
     * local LLM autostart が無い" (2026-07-18): best-effort native preflight that
     * sources the bundled `scripts/shelly-local-llm-ensure.sh` helper library
     * (extracted to `$HOME/.shelly-local-llm-ensure.sh` by
     * [HomeInitializer.initialize], unconditionally, on every call — including
     * the one at the top of [runAgent] that ran just before this) and calls its
     * `ensure_local_llm_server` function once, mirroring
     * lib/agent-executor.ts's own call site
     * (`ensure_local_llm_server "$LOCAL_URL" "$LOCAL_MODEL"`, around its
     * `LOCAL_URL="${LOCAL_LLM_URL:-http://127.0.0.1:8080}"` assignment).
     *
     * Launched via the exact same `ShellyJNI.execSubprocess("/system/bin/linker64",
     * bashPath, ...)` primitive [runPlanAgent] uses for the node launch below it,
     * as a SEPARATE bounded call — its own readiness polling (up to 90s by
     * default, `LOCAL_LLM_START_TIMEOUT_SECONDS`) lives entirely inside
     * `ensure_local_llm_server` and is authoritative; [DEFAULT_TIMEOUT_MS] here is
     * only an outer safety bound (reusing the same constant every other
     * execSubprocess call in this file already uses, not a new one) and should
     * never actually be the limiting factor. The llama-server launch inside
     * `ensure_local_llm_server` already does its own `unset LD_PRELOAD` right
     * before its `/system/bin/linker64` invocation (copied verbatim from
     * lib/agent-executor.ts, which itself mirrors the in-app Start button) — this
     * preflight's own outer bash process needs no additional LD_PRELOAD handling
     * beyond that, the same way the legacy `.sh` script's own `shelly_node` calls
     * (used pervasively for the HTTP helper functions this library also carries)
     * never unset it either and have run in production for months.
     *
     * Sourced (`. "$path"`), never executed directly — this is a pure function
     * library with no side effects until `ensure_local_llm_server` is explicitly
     * called, so it needs no exec bit.
     *
     * Any failure or timeout here is swallowed and logged only: the caller
     * proceeds unconditionally to the unchanged node/plan-executor.js launch,
     * which reproduces today's existing ECONNREFUSED → "unavailable" failure
     * path when the server truly could not be started. No new failure mode.
     */
    private fun ensureLocalLlmServerBeforePlanExecutor(
        homeDir: File,
        libPath: String,
        bashPath: String,
        agentId: String,
        planToolModel: String?
    ) {
        val sharedScript = File(homeDir, ".shelly-local-llm-ensure.sh")
        if (!sharedScript.isFile) {
            Log.w(TAG, "Agent $agentId: local-llm-ensure script missing at ${sharedScript.absolutePath}, skipping preflight")
            return
        }
        val modelName = planToolModel?.takeIf { it.isNotBlank() } ?: DEFAULT_LOCAL_LLM_MODEL
        val envFile = File(homeDir, ".shelly/agents/.env")
        val tmpDir = File(homeDir, ".shelly/tmp")
        val locksDir = File(homeDir, ".shelly/agents/locks")

        val command = buildString {
            append("export PATH=")
            append(shellQuote("$libPath:$libPath/node_modules/npm/bin:$libPath/node_modules/.bin:/usr/bin:/usr/sbin:/bin:/sbin"))
            append(" && export LD_LIBRARY_PATH=")
            append(shellQuote(libPath))
            append(" && export HOME=")
            append(shellQuote(homeDir.absolutePath))
            append(" && AGENT_ID=")
            append(shellQuote(agentId))
            append(" && TMP_DIR=")
            append(shellQuote(tmpDir.absolutePath))
            append(" && LOCKS_DIR=")
            append(shellQuote(locksDir.absolutePath))
            append(" && mkdir -p \"\$TMP_DIR\" \"\$LOCKS_DIR\" \"\$HOME/models\"")
            // Same .env this agent's PlanSpec executor launch below reads
            // (scripts/shelly-plan-executor.js's parseConfigEnv(paths.envFile),
            // paths.envFile = $HOME/.shelly/agents/.env) — sourcing it here means
            // a user-configured LOCAL_LLM_URL/LOCAL_LLM_MODEL is honored by the
            // preflight exactly as it will be by the executor's own request,
            // matching the legacy .sh script's own `source "$ENV_FILE"` call site.
            // Braced with `|| true` (not chained bare with `&&`) so a fresh
            // install with no .env yet does not short-circuit the rest of this
            // command.
            append(" && { [ -f ")
            append(shellQuote(envFile.absolutePath))
            append(" ] && . ")
            append(shellQuote(envFile.absolutePath))
            append(" || true; }")
            append(" && . ")
            append(shellQuote(sharedScript.absolutePath))
            append(" && LOCAL_URL=\"\${LOCAL_LLM_URL:-http://127.0.0.1:8080}\"")
            append(" && ensure_local_llm_server \"\$LOCAL_URL\" ")
            append(shellQuote(modelName))
        }

        Log.i(TAG, "Agent $agentId: running local-llm-ensure preflight before PlanSpec executor (model=$modelName)")
        try {
            val result = ShellyJNI.execSubprocess(
                "/system/bin/linker64",
                bashPath,
                libPath,
                homeDir.absolutePath,
                command,
                DEFAULT_TIMEOUT_MS
            )
            val exitCode = result.getOrNull(0)?.toIntOrNull() ?: -1
            if (exitCode == 0) {
                Log.i(TAG, "Agent $agentId: local-llm-ensure preflight succeeded")
            } else {
                val stderr = result.getOrNull(2).orEmpty()
                Log.w(TAG, "Agent $agentId: local-llm-ensure preflight exit=$exitCode stderr=${stderr.take(300)} (continuing to PlanSpec executor; a still-unavailable server surfaces as today's existing ECONNREFUSED failure)")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Agent $agentId: local-llm-ensure preflight threw, continuing to PlanSpec executor", e)
        }
    }

    private fun postAgentResultNotificationIfRequested(context: Context, homeDir: File, agentId: String): Boolean {
        val request = File(homeDir, ".shelly/agents/logs/$agentId/native-result-notification.json")
        if (!request.isFile) return false
        try {
            val json = JSONObject(request.readText())
            NotificationDispatcher(context).notifyAgentResult(
                agentId = json.optString("agentId", agentId).ifBlank { agentId },
                status = json.optString("status", "success"),
                preview = json.optString("preview", ""),
                agentName = json.optString("agentName", "").trim().ifBlank { null },
                toolLabel = json.optString("toolLabel", "").trim().ifBlank { null }
            )
            return true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to post agent result notification for $agentId", e)
            return false
        } finally {
            runCatching { request.delete() }
        }
    }

    private fun startActionApprovalNotifier(context: Context, stop: AtomicBoolean): Thread {
        val appContext = context.applicationContext
        return Thread {
            val dispatcher = NotificationDispatcher(appContext)
            val seen = mutableSetOf<String>()
            val seenCapability = mutableSetOf<String>()
            while (!stop.get()) {
                try {
                    val dir = AgentActionApprovalBridge.requestDir(appContext)
                    val now = System.currentTimeMillis()
                    dir.listFiles { file ->
                        file.isFile && file.name.startsWith("action-") && file.name.endsWith(".json")
                    }?.forEach { file ->
                        val request = AgentActionApprovalBridge.fromRequestFile(appContext, file)
                            ?: return@forEach
                        val expiresAt = request.expiresAt
                        if (expiresAt != null && now > expiresAt) return@forEach
                        if (!seen.add(request.key)) return@forEach
                        dispatcher.notifyAgentActionApprovalNeeded(request)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "agent action approval notifier iteration failed", e)
                }
                try {
                    // 2026-07-17 (Capability broker Phase 0 mid-run host approval,
                    // docs/superpowers/DEFERRED.md): scans the SAME directory for
                    // "cap-*.json" requests (AgentCapabilityApprovalBridge already
                    // ignores anything not tagged "type":"cap-broker-host", and this
                    // filter never matches "action-*.json", so the two loops above/
                    // below can never double-fire on each other's files). A NEW host
                    // always needs an explicit human tap — there is no native-side
                    // auto-fire-trusted equivalent here.
                    AgentCapabilityApprovalBridge.listPendingRequests(appContext).forEach { request ->
                        val expiresAt = request.expiresAt
                        if (expiresAt != null && System.currentTimeMillis() > expiresAt) return@forEach
                        if (!seenCapability.add(request.key)) return@forEach
                        dispatcher.notifyAgentCapabilityApprovalNeeded(request)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "agent capability approval notifier iteration failed", e)
                }
                try {
                    Thread.sleep(500)
                } catch (_: InterruptedException) {
                    return@Thread
                }
            }
        }.apply {
            name = "ShellyAgentActionApprovalNotifier"
            isDaemon = true
            start()
        }
    }

    private fun readScriptVersion(script: File): Int {
        return try {
            script.useLines { lines ->
                val versionRegex = Regex("""^SHELLY_AGENT_SCRIPT_VERSION=(\d+)\s*$""")
                for (line in lines.take(20)) {
                    val version = versionRegex.find(line.trim())
                        ?.groupValues
                        ?.getOrNull(1)
                        ?.toIntOrNull()
                    if (version != null) return@useLines version
                }
                0
            } ?: 0
        } catch (_: Exception) {
            0
        }
    }

    /** Supported chains and explicitly configured Local LLM plans run through
     *  the executor. Older single-step plans retain their existing runner.
     *  The per-agent canary remains available for other plan shapes. */
    private fun shouldRunPlanExecutor(homeDir: File, agentId: String): Boolean {
        val flags = readAgentEnvFlags(homeDir)
        if (isTruthy(flags["SHELLY_PLAN_EXECUTOR"]) && flags["SHELLY_PLAN_EXECUTOR_AGENT_ID"] == agentId) {
            return true
        }
        return planSpecRequiresExecutor(homeDir, agentId)
    }

    private const val LOCAL_PLAN_PIN_MISSING =
        "This MCP run has no confirmed Local LLM plan. Confirm it with Run now in Shelly."
    private const val LOCAL_PLAN_PIN_CHANGED =
        "The Local LLM plan changed since confirmation. Confirm it again with Run now in Shelly."
    private const val LOCAL_PLAN_PIN_KEYSTORE = "AndroidKeyStore"
    private const val MAX_LOCAL_PLAN_PINS_BYTES = 1024 * 1024
    private val localPlanPinPattern = Regex("^[0-9a-f]{64}$")
    private val localPlanPinsLock = Any()

    private fun localPlanPinsFile(homeDir: File) = File(homeDir, ".shelly/agents/local-plan-pins.json")

    private fun localPlanPinAliasPrefix(agentId: String) = "shelly_local_plan_pin_v1:$agentId:"

    private fun localPlanPinKeyStore() = KeyStore.getInstance(LOCAL_PLAN_PIN_KEYSTORE).apply {
        load(null)
    }

    private fun readLocalPlanPins(file: File): JSONObject {
        val fd = try {
            Os.open(file.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or
                OsConstants.O_NONBLOCK or OsConstants.O_CLOEXEC, 0)
        } catch (e: ErrnoException) {
            if (e.errno == OsConstants.ENOENT) return JSONObject()
            throw e
        }
        try {
            val stat = Os.fstat(fd)
            require(OsConstants.S_ISREG(stat.st_mode) && stat.st_size in 1L..MAX_LOCAL_PLAN_PINS_BYTES.toLong())
            val bytes = ByteArray(stat.st_size.toInt() + 1)
            var used = 0
            while (used < bytes.size) {
                val count = Os.read(fd, bytes, used, bytes.size - used)
                if (count == 0) break
                used += count
            }
            require(used == stat.st_size.toInt())
            return JSONObject(String(bytes, 0, used, Charsets.UTF_8))
        } finally {
            Os.close(fd)
        }
    }

    internal fun readLocalPlanPin(homeDir: File, agentId: String): String? = synchronized(localPlanPinsLock) {
        if (!McpRunTickets.isValidAgentId(agentId)) return@synchronized null
        runCatching {
            val pin = readLocalPlanPins(localPlanPinsFile(homeDir)).opt(agentId) as? String
            pin?.takeIf {
                localPlanPinPattern.matches(it) && localPlanPinKeyStore().containsAlias(localPlanPinAliasPrefix(agentId) + it)
            }
        }.getOrNull()
    }

    // The shell home is writable. A per-agent Keystore marker authenticates
    // the map entry and prevents restoring a superseded pin from a file copy.
    internal fun writeLocalPlanPin(homeDir: File, agentId: String, sha: String): Unit = synchronized(localPlanPinsLock) {
        if (!McpRunTickets.isValidAgentId(agentId) || !localPlanPinPattern.matches(sha)) return@synchronized
        try {
            val target = localPlanPinsFile(homeDir)
            val pins = readLocalPlanPins(target)
            require(pins.keys().asSequence().all { id ->
                McpRunTickets.isValidAgentId(id) && (pins.opt(id) as? String)?.let(localPlanPinPattern::matches) == true
            })
            val keyStore = localPlanPinKeyStore()
            val prefix = localPlanPinAliasPrefix(agentId)
            val alias = prefix + sha
            for (oldAlias in keyStore.aliases().toList()) {
                if (oldAlias.startsWith(prefix) && oldAlias != alias) keyStore.deleteEntry(oldAlias)
            }
            // Publish the map first. A failed Keystore write leaves the entry untrusted.
            if (pins.opt(agentId) != sha) {
                ClosePawRunResults.writePrivateAtomic(target, pins.put(agentId, sha).toString())
            }
            if (!keyStore.containsAlias(alias)) {
                KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, LOCAL_PLAN_PIN_KEYSTORE).apply {
                    init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN).build())
                }.generateKey()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not record Local LLM plan confirmation: ${e.javaClass.simpleName}")
        }
        Unit
    }

    private fun isLocalPlanTool(tool: JSONObject?): Boolean =
        tool?.optString("type") == "local" && tool.optString("execution") == "plan-executor"

    internal fun hasLocalPlanRegistration(homeDir: File, agentId: String): Boolean = try {
        val metadata = JSONObject(File(homeDir, ".shelly/agents/$agentId.json").readText())
        isLocalPlanTool(metadata.optJSONObject("tool"))
    } catch (_: Exception) {
        false
    }

    private fun planSpecRequiresExecutor(homeDir: File, agentId: String): Boolean {
        val planFile = File(homeDir, ".shelly/agents/plans/plan-agent-$agentId.json")
        if (!planFile.isFile) return false
        return try {
            val json = JSONObject(planFile.readText())
            val tool = json.optJSONObject("tool")
            if (isLocalPlanTool(tool)) return true
            val list = json.optJSONObject("steps")?.optJSONArray("list")
            if (list == null || list.length() == 0) return false
            // Adversarial review finding (2026-07-16): buildAgentPlanSpec()
            // marks tool.type as "unsupported" for any backend the PlanSpec
            // executor can't run yet (e.g. autonomous "auto" resolving to
            // {type:'cli', cli:'codex'} — the plan executor only supports
            // local/gemini-api/perplexity/cerebras/groq). Routing an
            // unsupported-tool orchestrated agent here would make it refuse
            // to run at all (worse than the pre-fix single-step .sh
            // collapse) instead of falling through to the legacy .sh script,
            // which DOES support every tool type. Only route chain-capable
            // agents whose tool the plan executor can actually run.
            tool?.optString("type") != "unsupported"
        } catch (e: Exception) {
            false
        }
    }

    /**
     * Re-reads $HOME/.shelly/agents/<id>.json at the innermost run chokepoint
     * and fails closed unless the file exists, its embedded `id` matches the
     * filename, and `enabled` is explicitly true. Mirrors the identical
     * `json.optBoolean("enabled", false)` re-read pattern already used by
     * WidgetAgentRepository.scheduledById() (manual widget taps) and
     * ShellyNotificationListener.findAgentsTriggeredBy() (notification
     * triggers) — this closes the gap for any run path that reaches
     * AgentRuntime without going through one of those two callers, e.g. a
     * straggler AgentAlarmReceiver fire armed before the agent was disabled.
     * Unlike isGloballyHalted() in TerminalSessionService (which fails OPEN to
     * "not halted" on an I/O error to match the JS-side halt-sentinel default),
     * this fails CLOSED to "not enabled" on any error: the whole point of this
     * check is to be a fail-closed backstop against running a disabled agent,
     * so an unreadable/corrupt agent file must refuse the run, not permit it.
     */
    private fun isAgentEnabled(homeDir: File, agentId: String): Boolean {
        val agentFile = File(homeDir, ".shelly/agents/$agentId.json")
        return try {
            if (!agentFile.isFile) return false
            val json = JSONObject(agentFile.readText())
            if (json.optString("id") != agentId) return false
            json.optBoolean("enabled", false)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read enabled state for $agentId; defaulting to disabled (fail closed)", e)
            false
        }
    }

    private fun readAgentJson(homeDir: File, agentId: String): JSONObject? = try {
        JSONObject(File(homeDir, ".shelly/agents/$agentId.json").readText())
    } catch (_: Exception) {
        null
    }

    /** True when an agent card or plan has nothing to deliver without the removed action. */
    private fun hasOnlyRemovedAction(definition: JSONObject?): Boolean {
        val actions = definition?.optJSONArray("actions")
        if (actions != null && actions.length() >= 2) {
            return (0 until actions.length()).all { actions.optJSONObject(it)?.optString("type") == REMOVED_ACTION_TYPE }
        }
        return definition?.optJSONObject("action")?.optString("type") == REMOVED_ACTION_TYPE
    }

    /**
     * Ends a run of an agent whose only action was removed: a skipped log and one
     * notice (none for an ingress-tainted run, like its other refusals). Not a
     * failure, so it counts toward neither backoff nor auto-disable.
     */
    private fun skipRemovedAction(
        context: Context,
        homeDir: File,
        agentId: String,
        agentName: String?,
        ingressReason: String?,
    ): AgentRunResult {
        val message = context.getString(R.string.scouter_notification_agent_action_removed)
        Log.i(TAG, "Agent $agentId skipped: its action was removed")
        writeReceiverLog(homeDir, agentId, "skipped", message)
        if (ingressReason == null) {
            NotificationDispatcher(context).notifyAgentResult(agentId, "skipped", message, agentName)
        }
        return AgentRunResult(agentId, 0, "", message)
    }

    private fun readExecutorScriptVersion(executor: File): Int {
        return try {
            executor.useLines { lines ->
                val versionRegex = Regex("""^// SHELLY_PLAN_EXECUTOR_SCRIPT_VERSION=(\d+)\s*$""")
                for (line in lines.take(20)) {
                    val version = versionRegex.find(line.trim())
                        ?.groupValues
                        ?.getOrNull(1)
                        ?.toIntOrNull()
                    if (version != null) return@useLines version
                }
                0
            } ?: 0
        } catch (_: Exception) {
            0
        }
    }

    /** Posts the one backoff notification when an INFRA failure crosses the threshold. */
    private fun recordNativeInfraFailure(
        context: Context,
        homeDir: File,
        agentId: String,
        unattended: Boolean,
        failureMessage: String
    ): Boolean {
        val crossedThreshold = try {
            NativeAgentFailureCounts.recordInfraFailure(homeDir, agentId, unattended)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to persist native failure count for $agentId", e)
            false
        }
        if (!crossedThreshold) return false
        val preview = "Agent paused by native backoff after ${NativeAgentFailureCounts.BACKOFF_THRESHOLD} consecutive errors. Open Shelly to reconcile credentials and review it. Last error: ${failureMessage.take(200)}"
        NotificationDispatcher(context).notifyAgentResult(agentId, "error", preview)
        return true
    }

    private fun recordNativeRunFailure(homeDir: File, agentId: String, unattended: Boolean) {
        try {
            NativeAgentFailureCounts.recordRunFailure(homeDir, agentId, unattended)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to persist native run failure count for $agentId", e)
        }
    }

    private fun resetNativeFailureCounts(homeDir: File, agentId: String) {
        NativeAgentFailureCounts.reset(homeDir, agentId) { e ->
            Log.w(TAG, "Failed to reset native failure count for $agentId", e)
        }
    }

    private fun latestRunLogStatus(homeDir: File, agentId: String): String? {
        return try {
            val logDir = File(homeDir, ".shelly/agents/logs/$agentId")
            logDir.listFiles { file -> file.isFile && file.extension == "json" }
                ?.mapNotNull { file ->
                    runCatching {
                        val json = JSONObject(file.readText())
                        if (json.optString("agentId") != agentId || !json.has("timestamp")) null
                        else json.optLong("timestamp") to json.optString("status")
                    }.getOrNull()
                }
                ?.maxByOrNull { it.first }
                ?.second
        } catch (e: Exception) {
            Log.w(TAG, "Could not read latest run-log status for $agentId; treating as unknown", e)
            null
        }
    }

    /**
     * STOP-ALL (2026-10-30): haltAllAgents signals in-flight runs, so a run that
     * ends non-zero while the kill-switch sentinel exists was stopped by the
     * user, not broken. Record it as skipped and stay silent: no hard-failure
     * backoff, no "failed" notification, no error receiver log. A run that
     * exits 0 with a skipped latest run log while halted was also stopped
     * (it recorded itself); only its queued notification is discarded.
     * Returns true when it handled the result.
     */
    private fun stoppedByKillSwitch(homeDir: File, agentId: String, exitCode: Int, runStartedAtMs: Long): Boolean {
        // Continuous mode: the per-agent Stop (ContinuousLoop.requestStop)
        // signals this agent's run the same way STOP-ALL signals every run.
        val halted = File(homeDir, ".shelly/agents/.halted").isFile
        // Only a marker written during THIS run counts (a leftover from an
        // earlier stop must not turn a genuine failure into a silent skip).
        val loopStopped = !halted && runCatching {
            val marker = File(homeDir, ".shelly/agents/logs/$agentId/${ContinuousLoop.STOP_MARKER_FILE}")
            marker.isFile && ContinuousStopPolicy.markerApplies(marker.lastModified(), runStartedAtMs)
        }.getOrDefault(false)
        if (!halted && !loopStopped) return false
        val stopMessage = if (halted) "All agents are stopped (global kill-switch is on)." else "Continuous run stopped by the user."
        if (exitCode == 0) {
            // The executor's SIGTERM handler (and a halted chain) exit 0 after
            // writing their own skipped run log. Don't take the success path:
            // it would reset the failure count and post a notification an
            // earlier step may have queued.
            if (latestRunLogStatus(homeDir, agentId) != "skipped") return false
            Log.i(TAG, "Agent $agentId stopped by the global kill-switch (exit=0, run log skipped)")
            discardAgentResultNotificationRequest(homeDir, agentId)
            return true
        }
        Log.i(TAG, "Agent $agentId stopped by ${if (halted) "the global kill-switch" else "its continuous-loop Stop"} (exit=$exitCode)")
        discardAgentResultNotificationRequest(homeDir, agentId)
        writeReceiverLog(homeDir, agentId, "skipped", stopMessage)
        return true
    }

    private fun discardAgentResultNotificationRequest(homeDir: File, agentId: String) {
        runCatching {
            File(homeDir, ".shelly/agents/logs/$agentId/native-result-notification.json").delete()
        }
    }

    private fun trustedPlanLaunch(homeDir: File, agentId: String): TrustedPlanLaunch? {
        val agentFile = File(homeDir, ".shelly/agents/$agentId.json")
        if (!agentFile.isFile) return null
        return try {
            val json = JSONObject(agentFile.readText())
            if (json.optString("id") != agentId) return null
            if (!json.optBoolean("autonomous", false)) return null
            // Multi-action fan-out (2026-07-23, Agent.actions — see its own doc
            // comment in store/types.ts): this whole trust decision is built
            // from the SINGLE legacy `action` field below, so it cannot
            // correctly represent a >= 2-entry `actions` agent. Bail out to the
            // ordinary (non-trusted-fast-path) PlanSpec launch, which still
            // dispatches every entry of `actions` correctly via
            // dispatchActionsTrusted — this only forgoes the narrower "skip the
            // trusted-launch fast path" optimization for a multi-action agent.
            if ((json.optJSONArray("actions")?.length() ?: 0) >= 2) return null
            val actionJson = json.optJSONObject("action")
            val actionType = actionJson
                ?.optString("type")
                ?.takeIf { it.isNotBlank() }
                ?: "draft"
            if (actionType != "draft" && actionType != "notify") return null
            val toolType = json.optJSONObject("tool")
                ?.optString("type")
                ?.takeIf { it.isNotBlank() }
                ?: return null
            // Widened 2026-07-14 (round 2) per project owner directive:
            // chat-confirmed agent.autonomous consent (the Autonomous toggle
            // above) is the trust boundary, not the tool backend --
            // "たとえパープレだろうとCodexだろうと" (even Perplexity or
            // Codex). toolType is still forwarded via --trusted-tool-type so
            // the executor can cross-check it against what the plan file
            // itself carries (defense-in-depth against a tampered/diverged
            // plan) -- see trustedNativeLowRiskAction in
            // scripts/shelly-plan-executor.js. A cloud tool still can't reach
            // this point with a runnable script at all unless
            // autonomousCloudConsent was separately granted at
            // script-generation time (Spec A §4, lib/agent-executor.ts).
            TrustedPlanLaunch(actionType = actionType, toolType = toolType)
        } catch (e: Exception) {
            Log.w(TAG, "Unable to read trusted PlanSpec launch state for $agentId", e)
            null
        }
    }

    private fun readAgentEnvFlags(homeDir: File): Map<String, String> {
        val envFile = File(homeDir, ".shelly/agents/.env")
        if (!envFile.isFile) return emptyMap()
        val wanted = setOf("SHELLY_PLAN_EXECUTOR", "SHELLY_PLAN_EXECUTOR_AGENT_ID")
        val out = mutableMapOf<String, String>()
        try {
            envFile.forEachLine { raw ->
                val line = raw.trim()
                if (line.isEmpty() || line.startsWith("#")) return@forEachLine
                val eq = line.indexOf('=')
                if (eq <= 0) return@forEachLine
                val key = line.substring(0, eq).trim().removePrefix("export ").trim()
                if (!wanted.contains(key)) return@forEachLine
                out[key] = stripEnvValue(line.substring(eq + 1).trim())
            }
        } catch (_: Exception) {
            return emptyMap()
        }
        return out
    }

    private fun stripEnvValue(value: String): String {
        if (value.length >= 2 && value.first() == '\'' && value.last() == '\'') {
            return value.substring(1, value.length - 1)
        }
        if (value.length >= 2 && value.first() == '"' && value.last() == '"') {
            return value.substring(1, value.length - 1)
        }
        return value
    }

    private fun isTruthy(value: String?): Boolean =
        when (value?.trim()?.lowercase()) {
            "1", "true", "yes", "on" -> true
            else -> false
        }

    /** POLICY-001: the policy.json seal written by RN — see AgentPolicySeal
     *  (Keystore-backed ever-sealed marker + HMAC, security re-review M1). */
    fun writeAgentPolicySeal(context: Context, seal: String) {
        AgentPolicySeal.write(context, seal)
    }

    /** `export … && readonly …` for the VERIFIED seal + the ever-sealed marker. */
    private fun policySealExports(context: Context): String {
        val state = AgentPolicySeal.read(context)
        return " && export SHELLY_AGENT_POLICY_SEAL=" + shellQuote(state.seal) +
            " && readonly SHELLY_AGENT_POLICY_SEAL" +
            " && export SHELLY_AGENT_POLICY_EVER_SEALED=" + shellQuote(if (state.everSealed) "1" else "0") +
            " && readonly SHELLY_AGENT_POLICY_EVER_SEALED"
    }

    /** POLICY-001: mirror of lib/agent-action-policy.ts RUN_ORIGINS. Unknown ⇒
     *  "event" (proactive), never "user". */
    fun normalizeRunOrigin(origin: String?): String {
        val normalized = origin?.trim()?.lowercase() ?: return "event"
        return when (normalized) {
            "user", "widget", "schedule", "notification", "boot", "event" -> normalized
            else -> "event"
        }
    }

    private fun writeReceiverLog(homeDir: File, agentId: String, status: String, message: String) {
        try {
            val logDir = File(homeDir, ".shelly/agents/logs/$agentId")
            logDir.mkdirs()
            val ts = System.currentTimeMillis()
            val safeMessage = message
                .replace("\\", "\\\\")
                .replace("\"", "'")
                .replace("\n", " ")
            File(logDir, "$ts-receiver.json").writeText(
                "{\"agentId\":\"$agentId\",\"timestamp\":$ts,\"status\":\"$status\",\"errorMessage\":\"$safeMessage\"}\n"
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to write receiver log for $agentId", e)
        }
    }

    private fun shellQuote(value: String): String =
        "'" + value.replace("'", "'\\''") + "'"
}
