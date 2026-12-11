package expo.modules.terminalemulator

import android.content.Context
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import org.json.JSONObject

/**
 * Run tickets for agent runs started through MCP `run_agent` (plan: typed MCP
 * operations with always-allow rules, section (c) "Run state store").
 *
 * One file per run: `$HOME/.shelly-mcp-queue/runs/<handle>.json` (owner-only,
 * written as tmp + rename). `get_run_result` reads it. States:
 *
 *   accepted -> running -> succeeded | failed | skipped | cancelled | lost
 *
 * The launcher writes `accepted` before sending the intent. The guarantor
 * can re-deliver it through the drain deadline, after which an accepted ticket
 * becomes `failed` / `expired`. TerminalSessionService owns running tickets.
 *
 * Integrity: the files are same-uid writable like everything under $HOME. A
 * forged ticket cannot authorize a start. Results are labelled untrusted in
 * `get_run_result`; authorization is checked separately at service start.
 *
 * The pure half (codec, transitions, stale rule, run-log choice, outcome
 * mapping, pruning) has no Android dependency and is unit-tested by
 * McpRunTicketsTest. The I/O half below it needs a device.
 */
object McpRunTickets {
    private const val TAG = "McpRunTickets"

    const val VERSION = 1
    const val STATE_ACCEPTED = "accepted"
    const val STATE_RUNNING = "running"
    const val STATE_SUCCEEDED = "succeeded"
    const val STATE_FAILED = "failed"
    const val STATE_SKIPPED = "skipped"
    const val STATE_CANCELLED = "cancelled"
    const val STATE_LOST = "lost"

    val TERMINAL_STATES: Set<String> = setOf(STATE_SUCCEEDED, STATE_FAILED, STATE_SKIPPED, STATE_CANCELLED, STATE_LOST)
    val ALL_STATES: Set<String> = setOf(STATE_ACCEPTED, STATE_RUNNING) + TERMINAL_STATES

    /** Short reason codes only; never free text from the run. */
    const val REASON_CRASHED = "crashed"
    const val REASON_HALTED = "halted"
    const val REASON_BUSY = "busy"
    const val REASON_DISABLED = "disabled"
    const val REASON_BACKOFF = "backoff"
    const val REASON_REFUSED = "refused"
    const val REASON_ERROR = "error"
    const val REASON_UNAVAILABLE = "unavailable"
    const val REASON_STALE = "stale"
    const val REASON_LAUNCH_FAILED = "launch_failed"
    /** The MCP token was regenerated while the run was live (cancelLive). */
    const val REASON_REVOKED = "revoked"
    /** The ticket passed its drain deadline before the service started it. */
    const val REASON_EXPIRED = "expired"
    /** Refused at start: the agent was edited after the approval (binding differs). */
    const val REASON_TARGET_CHANGED = "target_changed"
    /** Refused at start: no valid, unspent launch grant for this handle. */
    const val REASON_UNAUTHORIZED = "unauthorized"
    val REASONS: Set<String> = setOf(
        REASON_CRASHED, REASON_HALTED, REASON_BUSY, REASON_DISABLED, REASON_BACKOFF,
        REASON_REFUSED, REASON_ERROR, REASON_UNAVAILABLE, REASON_STALE, REASON_LAUNCH_FAILED,
        REASON_REVOKED, REASON_EXPIRED, REASON_TARGET_CHANGED, REASON_UNAUTHORIZED,
    )

    /** Native exit codes for a run refused before it started (AgentRuntime). */
    val SKIP_EXIT_CODES: Set<Int> = setOf(129, 130)

    /** Fallback for pre-drain tickets, which have no persisted grant to re-deliver. */
    const val LEGACY_ACCEPTED_WINDOW_MS = 2L * 60L * 1000L
    const val DRAIN_GRACE_MS = 30_000L
    private const val TEMP_FILE_GRACE_MS = 120_000L
    private const val MAX_SAFE_JSON_INTEGER = 9_007_199_254_740_991L
    /** Internal result: the original intent missed its wait budget; a drain can still start. */
    internal const val DEFER_ATTENDED_EXPIRED = "defer_attended_expired"
    const val RUNNING_STALE_MS = 35L * 60L * 1000L
    /** S5: past [RUNNING_STALE_MS] a running ticket is lost only when its agent's
     *  progress stream has not changed for this long (the hang tier-1 threshold,
     *  RunRecovery.HANG_ABORT_NO_PROGRESS_MS). */
    const val RUNNING_PROGRESS_STALL_MS = 10L * 60L * 1000L
    /** S5: lost whatever the progress stream says — the orchestration ceiling
     *  (HARD_TOTAL_TIMEOUT_MS, 1 h) plus 5 minutes. */
    const val RUNNING_HARD_STALE_MS = 65L * 60L * 1000L
    const val RETENTION_MS = 24L * 60L * 60L * 1000L
    const val MAX_PER_PRINCIPAL = 100
    const val MAX_OUTPUT_BYTES = 64 * 1024
    const val MAX_TICKET_CHARS = 16 * 1024
    const val MAX_PREVIEW_CHARS = 500
    const val MAX_ERROR_CHARS = 500
    const val MAX_SAVED_PATH_CHARS = 1024
    private const val MAX_RUN_LOG_BYTES = 256L * 1024L

    private val HANDLE_RE = Regex("^mr_[0-9a-f]{32}$")
    private val PRINCIPAL_RE = Regex("^[0-9a-f]{32}$")
    private val AGENT_ID_RE = Regex("^[A-Za-z0-9_-]{1,128}$")
    private val REQUEST_ID_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val LOCAL_PLAN_PIN_RE = Regex("^[0-9a-f]{64}$")
    private val TICKET_KEYS = setOf(
        "v", "handle", "principal", "requestId", "agentId", "state", "reason", "acceptedAt",
        "startedAt", "finishedAt", "exitCode", "runLog", "outputFile", "drainDeadlineMs", "localPlanPinSha",
    )
    private val RUN_LOG_KEYS = setOf("timestamp", "status", "outputPreview", "errorMessage", "savedPath")

    fun isValidHandle(h: String?): Boolean = h != null && HANDLE_RE.matches(h)
    fun isValidPrincipal(p: String?): Boolean = p != null && PRINCIPAL_RE.matches(p)
    fun isValidAgentId(a: String?): Boolean = a != null && AGENT_ID_RE.matches(a)
    fun isValidRequestId(r: String?): Boolean = r == null || REQUEST_ID_RE.matches(r)
    fun isTerminal(state: String): Boolean = state in TERMINAL_STATES

    /** The summary of one run log (a `.json` file in `~/.shelly/agents/logs/<id>/`) copied into a ticket. */
    data class RunLogSummary(
        val timestamp: Long,
        val status: String,
        val outputPreview: String,
        val errorMessage: String,
        val savedPath: String?,
    )

    data class Ticket(
        val handle: String,
        val principal: String,
        val requestId: String?,
        val agentId: String,
        val state: String,
        val reason: String?,
        val acceptedAt: Long,
        val startedAt: Long?,
        val finishedAt: Long?,
        val exitCode: Int?,
        val runLog: RunLogSummary?,
        val outputFile: String?,
        val drainDeadlineMs: Long? = null,
        val localPlanPinSha: String? = null,
    )

    fun isValidTicket(t: Ticket): Boolean =
        isValidHandle(t.handle) && isValidPrincipal(t.principal) && isValidRequestId(t.requestId) &&
            isValidAgentId(t.agentId) && t.state in ALL_STATES && (t.reason == null || t.reason in REASONS) &&
            t.acceptedAt >= 0 && (t.startedAt == null || t.startedAt >= 0) && (t.finishedAt == null || t.finishedAt >= 0) &&
            (t.outputFile == null || t.outputFile == outputFileName(t.handle)) &&
            (t.drainDeadlineMs == null || t.drainDeadlineMs in t.acceptedAt..MAX_SAFE_JSON_INTEGER) &&
            (t.localPlanPinSha == null || LOCAL_PLAN_PIN_RE.matches(t.localPlanPinSha))

    fun outputFileName(handle: String): String = "$handle.out"

    fun newTicket(handle: String, principal: String, requestId: String?, agentId: String, now: Long): Ticket? {
        val t = Ticket(handle, principal, requestId, agentId, STATE_ACCEPTED, null, now, null, null, null, null, null)
        return if (isValidTicket(t)) t else null
    }

    // ── Codec ────────────────────────────────────────────────────────────────

    fun encode(t: Ticket): String {
        val o = JSONObject()
            .put("v", VERSION)
            .put("handle", t.handle)
            .put("principal", t.principal)
            .put("agentId", t.agentId)
            .put("state", t.state)
            .put("acceptedAt", t.acceptedAt)
        if (t.drainDeadlineMs != null) o.put("drainDeadlineMs", t.drainDeadlineMs)
        if (t.localPlanPinSha != null) o.put("localPlanPinSha", t.localPlanPinSha)
        if (t.requestId != null) o.put("requestId", t.requestId)
        if (t.reason != null) o.put("reason", t.reason)
        if (t.startedAt != null) o.put("startedAt", t.startedAt)
        if (t.finishedAt != null) o.put("finishedAt", t.finishedAt)
        if (t.exitCode != null) o.put("exitCode", t.exitCode)
        if (t.runLog != null) {
            val l = JSONObject()
                .put("timestamp", t.runLog.timestamp)
                .put("status", t.runLog.status)
                .put("outputPreview", t.runLog.outputPreview)
                .put("errorMessage", t.runLog.errorMessage)
            if (t.runLog.savedPath != null) l.put("savedPath", t.runLog.savedPath)
            o.put("runLog", l)
        }
        if (t.outputFile != null) o.put("outputFile", t.outputFile)
        return o.toString()
    }

    private fun keysOf(o: JSONObject): Set<String> {
        val out = HashSet<String>()
        val it = o.keys()
        while (it.hasNext()) out.add(it.next())
        return out
    }

    private fun optLongStrict(o: JSONObject, key: String): Long? {
        if (!o.has(key)) return null
        val v = o.get(key)
        if (v !is Int && v !is Long) throw IllegalArgumentException(key)
        return (v as Number).toLong()
    }

    private fun optStringStrict(o: JSONObject, key: String): String? {
        if (!o.has(key)) return null
        return o.get(key) as? String ?: throw IllegalArgumentException(key)
    }

    /** Null when anything is off (unknown version or key, a malformed field). */
    fun decode(text: String): Ticket? {
        try {
            if (text.length > MAX_TICKET_CHARS) return null
            val o = JSONObject(text)
            if (!TICKET_KEYS.containsAll(keysOf(o))) return null
            if (o.opt("v") != VERSION) return null
            val exit = optLongStrict(o, "exitCode")
            if (exit != null && (exit < Int.MIN_VALUE || exit > Int.MAX_VALUE)) return null
            val runLog = if (o.has("runLog")) {
                val l = o.get("runLog") as? JSONObject ?: return null
                if (!RUN_LOG_KEYS.containsAll(keysOf(l))) return null
                RunLogSummary(
                    timestamp = optLongStrict(l, "timestamp") ?: return null,
                    status = optStringStrict(l, "status") ?: return null,
                    outputPreview = optStringStrict(l, "outputPreview") ?: return null,
                    errorMessage = optStringStrict(l, "errorMessage") ?: return null,
                    savedPath = optStringStrict(l, "savedPath"),
                )
            } else null
            val t = Ticket(
                handle = optStringStrict(o, "handle") ?: return null,
                principal = optStringStrict(o, "principal") ?: return null,
                requestId = optStringStrict(o, "requestId"),
                agentId = optStringStrict(o, "agentId") ?: return null,
                state = optStringStrict(o, "state") ?: return null,
                reason = optStringStrict(o, "reason"),
                acceptedAt = optLongStrict(o, "acceptedAt") ?: return null,
                startedAt = optLongStrict(o, "startedAt"),
                finishedAt = optLongStrict(o, "finishedAt"),
                exitCode = exit?.toInt(),
                runLog = runLog,
                outputFile = optStringStrict(o, "outputFile"),
                drainDeadlineMs = optLongStrict(o, "drainDeadlineMs"),
                localPlanPinSha = optStringStrict(o, "localPlanPinSha"),
            )
            return if (isValidTicket(t)) t else null
        } catch (e: Exception) {
            return null
        }
    }

    // ── Transitions ──────────────────────────────────────────────────────────

    /** accepted -> running; accepted|running -> any terminal state; nothing leaves a terminal state. */
    fun canTransition(from: String, to: String): Boolean = when (from) {
        STATE_ACCEPTED -> to == STATE_RUNNING || to in TERMINAL_STATES
        STATE_RUNNING -> to in TERMINAL_STATES
        else -> false
    }

    /** Null when the ticket is not `accepted`. */
    fun withRunning(t: Ticket, now: Long): Ticket? =
        if (canTransition(t.state, STATE_RUNNING)) t.copy(state = STATE_RUNNING, startedAt = now) else null

    /**
     * May the service run [agentId] for this ticket? Only an `accepted`, not yet
     * stale ticket for the same agent and principal.
     */
    fun mayStart(t: Ticket, agentId: String, principal: String?, now: Long): Boolean =
        t.agentId == agentId && principal != null && t.principal == principal &&
            applyStale(t, now).state == STATE_ACCEPTED

    /** Null when [state] is not terminal or the ticket already finished. */
    fun withFinished(
        t: Ticket,
        state: String,
        reason: String?,
        exitCode: Int?,
        runLog: RunLogSummary?,
        outputFile: String?,
        now: Long,
    ): Ticket? {
        if (state !in TERMINAL_STATES || !canTransition(t.state, state)) return null
        if (reason != null && reason !in REASONS) return null
        return t.copy(
            state = state,
            reason = reason,
            finishedAt = now,
            exitCode = exitCode,
            runLog = runLog,
            outputFile = outputFile,
        )
    }

    /**
     * An `accepted` ticket becomes `failed` / `expired` past its drain deadline.
     * A `running` ticket becomes `lost` past
     * [RUNNING_STALE_MS] (past the ~30 min native wall clock) only when the run
     * is not progressing — [lastProgressMs] (mtime of the agent's
     * logs/<id>/progress.jsonl, null when unknown) is missing, older than the
     * run, or [RUNNING_PROGRESS_STALL_MS] old — and always past
     * [RUNNING_HARD_STALE_MS] (S5: a healthy long run is not read as lost).
     * Returns the ticket unchanged otherwise. Mirrored by shelly-mcp-server.js
     * applyRunStale.
     */
    fun applyStale(t: Ticket, now: Long, lastProgressMs: Long? = null): Ticket {
        val stale = when (t.state) {
            STATE_ACCEPTED -> {
                return if (now > acceptedDeadline(t)) t.copy(state = STATE_FAILED, reason = REASON_EXPIRED, finishedAt = now) else t
            }
            STATE_RUNNING -> {
                val started = t.startedAt ?: t.acceptedAt
                val elapsed = now - started
                val progressing = lastProgressMs != null && lastProgressMs >= started &&
                    now - lastProgressMs < RUNNING_PROGRESS_STALL_MS
                elapsed > RUNNING_HARD_STALE_MS || (elapsed > RUNNING_STALE_MS && !progressing)
            }
            else -> false
        }
        return if (stale) t.copy(state = STATE_LOST, reason = REASON_STALE, finishedAt = now) else t
    }

    internal fun acceptedDeadline(t: Ticket): Long =
        t.drainDeadlineMs ?: (t.acceptedAt.coerceAtMost(Long.MAX_VALUE - LEGACY_ACCEPTED_WINDOW_MS) + LEGACY_ACCEPTED_WINDOW_MS)

    /** Persist expiry before audit. Call with the current on-disk ticket under the ticket lock. */
    internal fun observeStale(
        t: Ticket,
        now: Long,
        lastProgressMs: Long?,
        persistExpiry: (Ticket) -> Unit,
        auditExpiry: (Ticket) -> Unit,
    ): Ticket {
        val current = applyStale(t, now, lastProgressMs)
        if (t.state == STATE_ACCEPTED && current.state == STATE_FAILED) {
            persistExpiry(current)
            auditExpiry(t)
        }
        return current
    }

    internal fun selectDrainCandidates(
        tickets: List<Ticket>,
        now: Long,
        hasPersistedGrant: (Ticket) -> Boolean,
    ): List<Ticket> = tickets.filter {
        it.state == STATE_ACCEPTED && it.drainDeadlineMs != null &&
            now - it.acceptedAt > DRAIN_GRACE_MS && now <= it.drainDeadlineMs &&
            hasPersistedGrant(it)
    }

    /**
     * Token revoke: a live (accepted / running, after the stale rule) ticket of
     * [principal] (null = any principal) becomes `cancelled`/`revoked`. Null
     * when there is nothing to cancel. An `accepted` ticket cancelled here is
     * never started (markRunning refuses it); a `running` one keeps running
     * but its ticket stays cancelled (markFinished can't leave a terminal state).
     */
    fun withCancelled(t: Ticket, principal: String?, now: Long, lastProgressMs: Long? = null): Ticket? {
        if (principal != null && t.principal != principal) return null
        val s = applyStale(t, now, lastProgressMs)
        if (isTerminal(s.state)) return null
        return withFinished(s, STATE_CANCELLED, REASON_REVOKED, null, null, null, now)
    }

    // ── Run log choice and outcome ───────────────────────────────────────────

    private fun clip(s: String, max: Int): String {
        if (s.length <= max) return s
        var end = max
        if (end > 0 && Character.isHighSurrogate(s[end - 1])) end--
        return s.substring(0, end)
    }

    /**
     * Parses one run-log file's text. Null when it is not a log of [agentId]
     * with a numeric millisecond `timestamp` and a string `status`.
     */
    fun parseRunLog(text: String, agentId: String): RunLogSummary? = try {
        val o = JSONObject(text)
        val ts = o.opt("timestamp")
        val status = o.opt("status")
        if (o.optString("agentId") != agentId || (ts !is Int && ts !is Long) || status !is String) {
            null
        } else {
            val saved = o.opt("savedPath") as? String
            RunLogSummary(
                timestamp = (ts as Number).toLong(),
                status = clip(status, 32),
                outputPreview = clip(o.opt("outputPreview") as? String ?: "", MAX_PREVIEW_CHARS),
                errorMessage = clip(o.opt("errorMessage") as? String ?: "", MAX_ERROR_CHARS),
                savedPath = saved?.takeIf { it.isNotEmpty() && it.length <= MAX_SAVED_PATH_CHARS },
            )
        }
    } catch (e: Exception) {
        null
    }

    /**
     * Was a log stamped [timestamp] written during this run? At or after
     * [runStartMs] — the rule TerminalSessionService.scheduledRunFailed uses —
     * and, unlike there, at or before [runEndMs], so a NEXT run that starts
     * before the ticket is finished cannot lend its log. A whole-second stamp
     * (the legacy .sh executor's `${TS}000`) is compared with runStartMs floored
     * to the second; a millisecond stamp (PlanSpec executor, native receiver
     * logs) with runStartMs itself, so an earlier run's log from the same second
     * does not count. Residual: a .sh log of an earlier run that ended in the
     * very second this run began; the per-agent lock makes such an overlap end
     * this run as skipped (its own ms receiver log is then newer).
     */
    fun isWithinRun(timestamp: Long, runStartMs: Long, runEndMs: Long): Boolean {
        val lower = if (timestamp % 1000L == 0L) (runStartMs / 1000L) * 1000L else runStartMs
        return timestamp >= lower && timestamp <= runEndMs
    }

    /**
     * This run's log: the newest one [isWithinRun]. Null when no log qualifies
     * (the run died before writing one, or never started): the ticket then
     * relies on the exit code alone.
     */
    fun chooseRunLog(logs: List<RunLogSummary>, runStartMs: Long, runEndMs: Long): RunLogSummary? =
        logs.filter { isWithinRun(it.timestamp, runStartMs, runEndMs) }.maxByOrNull { it.timestamp }

    /** A short reason code for a refused/skipped run, from its (untrusted) message. */
    fun skipReason(message: String?): String {
        val m = message?.lowercase() ?: return REASON_REFUSED
        return when {
            "kill-switch" in m || "all agents are stopped" in m || "halted" in m -> REASON_HALTED
            "previous run still active" in m || "still active" in m || "lock held" in m -> REASON_BUSY
            "disabled" in m -> REASON_DISABLED
            "backoff" in m -> REASON_BACKOFF
            else -> REASON_REFUSED
        }
    }

    data class Outcome(val state: String, val reason: String?)

    /**
     * Pure outcome of a finished run. [exitCode] null means the runtime crashed
     * or returned nothing (`failed`/`crashed`). Exit codes 129/130 (refused
     * before start) are `skipped`. Otherwise the run log's status wins:
     * success -> succeeded, error/unavailable -> failed, skipped -> skipped;
     * with no usable log the exit code decides (0 -> succeeded, else failed).
     * A log never upgrades a non-zero exit: `success` needs exit code 0.
     */
    fun outcomeOf(exitCode: Int?, stderr: String?, log: RunLogSummary?): Outcome {
        if (exitCode == null) return Outcome(STATE_FAILED, REASON_CRASHED)
        if (exitCode in SKIP_EXIT_CODES) return Outcome(STATE_SKIPPED, skipReason(log?.errorMessage?.takeIf { it.isNotEmpty() } ?: stderr))
        return when (log?.status) {
            "success" -> if (exitCode == 0) Outcome(STATE_SUCCEEDED, null) else Outcome(STATE_FAILED, REASON_ERROR)
            "error" -> Outcome(STATE_FAILED, REASON_ERROR)
            "unavailable" -> Outcome(STATE_FAILED, REASON_UNAVAILABLE)
            "skipped" -> Outcome(STATE_SKIPPED, skipReason(log?.errorMessage))
            else -> if (exitCode == 0) Outcome(STATE_SUCCEEDED, null) else Outcome(STATE_FAILED, REASON_ERROR)
        }
    }

    // ── requestId idempotency and the busy limit (both consumers) ────────────

    /** lib/mcp-typed-ops.ts REQUEST_ID_WINDOW_MS. */
    const val REQUEST_ID_WINDOW_MS = 10L * 60L * 1000L
    /** lib/mcp-typed-ops.ts MAX_LIVE_RUNS_PER_PRINCIPAL. */
    const val MAX_LIVE_RUNS_PER_PRINCIPAL = 2

    /**
     * lib/mcp-typed-ops.ts findIdempotentTicket: same principal and requestId,
     * accepted within [REQUEST_ID_WINDOW_MS] or still waiting to start, and
     * no more than a minute in the future. The newest such ticket wins.
     */
    fun findIdempotent(tickets: List<Ticket>, principal: String, requestId: String, now: Long): Ticket? =
        tickets.filter {
            it.principal == principal && it.requestId == requestId &&
                (now - it.acceptedAt <= REQUEST_ID_WINDOW_MS ||
                    (it.state == STATE_ACCEPTED && now <= acceptedDeadline(it))) &&
                it.acceptedAt - now <= 60_000L
        }.maxByOrNull { it.acceptedAt }

    /** lib/mcp-typed-ops.ts liveRunCount, on tickets with the stale rule applied. */
    fun liveCount(tickets: List<Ticket>, principal: String, now: Long, progressOf: (Ticket) -> Long? = { null }): Int =
        tickets.count { it.principal == principal && !isTerminal(applyStale(it, now, progressOf(it)).state) }

    sealed class Accept {
        /** The accepted ticket was written; send the intent. */
        data class Written(val ticket: Ticket) : Accept()
        /** [ticket] already holds this principal's requestId: return it, launch nothing. */
        data class Existing(val ticket: Ticket) : Accept()
        object Busy : Accept()
        /** [beforeWrite] said no; nothing was written. */
        object Refused : Accept()
        object GrantNotRegistered : Accept()
        object Failed : Accept()
    }

    // ── Pruning ──────────────────────────────────────────────────────────────

    /** What pruning needs to know about one ticket file. */
    data class PruneEntry(val handle: String, val principal: String, val state: String, val acceptedAt: Long)

    /**
     * Handles to delete: every ticket accepted more than [RETENTION_MS] ago, then,
     * per principal, the oldest beyond [MAX_PER_PRINCIPAL]. A live ticket
     * (accepted / running) is never removed by the count cap; the stale rule
     * ends those first.
     */
    fun handlesToPrune(entries: List<PruneEntry>, now: Long): Set<String> {
        val out = HashSet<String>()
        val kept = ArrayList<PruneEntry>()
        for (e in entries) {
            if (now - e.acceptedAt > RETENTION_MS) out.add(e.handle) else kept.add(e)
        }
        for ((_, group) in kept.groupBy { it.principal }) {
            if (group.size <= MAX_PER_PRINCIPAL) continue
            var excess = group.size - MAX_PER_PRINCIPAL
            for (e in group.sortedWith(compareBy<PruneEntry>({ it.acceptedAt }, { it.handle }))) {
                if (excess <= 0) break
                if (!isTerminal(e.state)) continue
                out.add(e.handle)
                excess--
            }
        }
        return out
    }

    /**
     * Pure: [bytes] cut to at most [maxBytes] without splitting a UTF-8 sequence,
     * decoded strictly. Null when the bytes are not valid UTF-8.
     */
    fun utf8Prefix(bytes: ByteArray, maxBytes: Int): String? {
        var end = minOf(bytes.size, maxOf(0, maxBytes))
        if (end < bytes.size) {
            // Back off continuation bytes (10xxxxxx) and the lead byte they belong to.
            while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) end--
        }
        return try {
            Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes, 0, end))
                .toString()
        } catch (e: CharacterCodingException) {
            null
        }
    }

    // ── I/O (device only) ────────────────────────────────────────────────────

    fun runsDir(context: Context): File = File(HomeInitializer.getHomeDir(context), ".shelly-mcp-queue/runs")

    private fun ensureRunsDir(context: Context): File {
        val dir = runsDir(context)
        dir.mkdirs()
        if (!OsConstants.S_ISDIR(Os.lstat(dir.path).st_mode)) throw java.io.IOException("runs is not a directory")
        dir.setReadable(false, false)
        dir.setReadable(true, true)
        dir.setWritable(false, false)
        dir.setWritable(true, true)
        dir.setExecutable(false, false)
        dir.setExecutable(true, true)
        return dir
    }

    /** lstat-based: true for a dangling symlink too. */
    private fun lexists(file: File): Boolean = try {
        Os.lstat(file.path)
        true
    } catch (e: Exception) {
        false
    }

    private fun isRegularFile(file: File): Boolean = try {
        OsConstants.S_ISREG(Os.lstat(file.path).st_mode)
    } catch (e: Exception) {
        false
    }

    private fun lstatIfPresent(file: File) = try {
        Os.lstat(file.path)
    } catch (e: ErrnoException) {
        if (e.errno != OsConstants.ENOENT) throw e
        null
    }

    /** At most [maxBytes] of a regular (not symlinked) file; null when missing or not regular. */
    private fun readCapped(file: File, maxBytes: Int, failOnStatError: Boolean = false): ByteArray? {
        val regular = if (failOnStatError) {
            lstatIfPresent(file)?.let { OsConstants.S_ISREG(it.st_mode) } == true
        } else {
            isRegularFile(file)
        }
        if (!regular) return null
        val flags = OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK or OsConstants.O_CLOEXEC
        val fd = try {
            Os.open(file.path, flags, 0)
        } catch (e: ErrnoException) {
            if (e.errno == OsConstants.ENOENT || e.errno == OsConstants.ELOOP) return null
            throw e
        }
        try {
            // The path can change between lstat and open. Scans hold the ticket
            // lock, so a replacement FIFO must neither block nor be read.
            if (!OsConstants.S_ISREG(Os.fstat(fd).st_mode)) return null
            val buf = ByteArray(maxBytes)
            var n = 0
            while (n < maxBytes) {
                val r = Os.read(fd, buf, n, maxBytes - n)
                if (r <= 0) break
                n += r
            }
            return buf.copyOf(n)
        } finally {
            Os.close(fd)
        }
    }

    /**
     * At most [maxBytes] of [file], only when the file this read actually
     * opened was last written within [startMs, endMs]. Everything is checked
     * against the open descriptor: it is a regular file, the path still names
     * that same inode (not a symlink, not replaced by a next run's atomic
     * rename), its millisecond mtime is in range, and its size and mtime did
     * not change while it was read. Null otherwise.
     */
    private fun readIfWrittenWithin(file: File, startMs: Long, endMs: Long, maxBytes: Int): ByteArray? {
        FileInputStream(file).use { input ->
            val fd = input.fd
            val before = Os.fstat(fd)
            if (!OsConstants.S_ISREG(before.st_mode)) return null
            val mtime = file.lastModified()
            val atPath = Os.lstat(file.path)
            if (atPath.st_ino != before.st_ino || atPath.st_dev != before.st_dev) return null
            if (mtime < startMs || mtime > endMs) return null
            val buf = ByteArray(maxBytes)
            var n = 0
            while (n < maxBytes) {
                val r = input.read(buf, n, maxBytes - n)
                if (r < 0) break
                n += r
            }
            val after = Os.fstat(fd)
            if (after.st_mtime != before.st_mtime || after.st_size != before.st_size) return null
            val again = Os.lstat(file.path)
            if (again.st_ino != before.st_ino || again.st_dev != before.st_dev) return null
            return buf.copyOf(n)
        }
    }

    private fun ticketFile(dir: File, handle: String): File = File(dir, "$handle.json")

    private fun readTicketFile(dir: File, handle: String, failOnStatError: Boolean = false): Ticket? {
        val f = ticketFile(dir, handle)
        val bytes = readCapped(f, MAX_TICKET_CHARS + 1, failOnStatError) ?: return null
        if (bytes.size > MAX_TICKET_CHARS) return null
        val t = decode(String(bytes, Charsets.UTF_8)) ?: return null
        return if (t.handle == handle) t else null
    }

    /**
     * mtime of `$HOME/.shelly/agents/logs/<agentId>/progress.jsonl` for a runs
     * dir at `$HOME/.shelly-mcp-queue/runs`, or null (S5 stale rule).
     */
    private fun progressMtimeMs(runsDir: File, agentId: String): Long? {
        if (!isValidAgentId(agentId)) return null
        val home = runsDir.parentFile?.parentFile ?: return null
        return try {
            val f = File(home, ".shelly/agents/logs/$agentId/progress.jsonl")
            if (isRegularFile(f)) f.lastModified().takeIf { it > 0L } else null
        } catch (e: Exception) {
            null
        }
    }

    /** Applies running staleness and persists newly observed accepted expiry under the ticket lock. */
    private fun staleView(context: Context, dir: File, t: Ticket, now: Long): Ticket =
        observeStale(
            t, now, if (t.state == STATE_RUNNING) progressMtimeMs(dir, t.agentId) else null,
            persistExpiry = { writeAcceptedOutcome(dir, it) },
            auditExpiry = {
                if (!IngressAuditWriter.appendRunTicketExpiryLine(context, now, it)) {
                    Log.w(TAG, "run ticket expiry audit line not written")
                }
            },
        )

    private fun writeTicket(dir: File, t: Ticket) {
        ClosePawRunResults.writePrivateAtomic(ticketFile(dir, t.handle), encode(t))
    }

    private fun writeAcceptedOutcome(dir: File, t: Ticket) {
        if (!McpRunAuthorization.remove(dir, t.handle)) throw java.io.IOException("run grant could not be invalidated")
        writeTicket(dir, t)
    }

    /** [incoming]: the ticket about to be written, counted so the cap holds after the write. */
    private fun prune(context: Context, dir: File, now: Long, incoming: PruneEntry) {
        val files = dir.listFiles() ?: return
        val entries = arrayListOf(incoming)
        val known = HashSet<String>()
        for (f in files) {
            val name = f.name
            if (!name.endsWith(".json")) continue
            // Grant files are removed by authorization (including orphan cleanup).
            if (name.endsWith(".grant.json")) continue
            val handle = name.removeSuffix(".json")
            val t = if (isValidHandle(handle)) readTicketFile(dir, handle) else null
            if (t == null) {
                // Not a ticket this code wrote (or unreadable): only age removes it.
                if (now - f.lastModified() > RETENTION_MS) f.delete()
                continue
            }
            known.add(handle)
            entries.add(PruneEntry(handle, t.principal, staleView(context, dir, t, now).state, t.acceptedAt))
        }
        val drop = handlesToPrune(entries, now) - incoming.handle
        for (h in drop) {
            if (!McpRunAuthorization.remove(dir, h)) continue
            ticketFile(dir, h).delete()
            File(dir, outputFileName(h)).delete()
        }
        // Output snapshots and leftovers whose ticket is gone.
        for (f in files) {
            val name = f.name
            if (name.endsWith(".json")) continue
            val base = name.substringBefore('.')
            if (base in known && base !in drop && name == outputFileName(base)) continue
            if (name.endsWith(".tmp") && now - f.lastModified() <= TEMP_FILE_GRACE_MS) continue
            f.delete()
        }
    }

    /** Decodable tickets in [dir], optionally filtered by principal, before applying expiry. */
    private fun ticketsOf(dir: File, principal: String? = null, skipReadFailures: Boolean = false): List<Ticket> {
        if (!lexists(dir)) return emptyList()
        val files = dir.listFiles() ?: throw java.io.IOException("runs not listable")
        val out = ArrayList<Ticket>()
        for (f in files) {
            val name = f.name
            if (!name.endsWith(".json")) continue
            val handle = name.removeSuffix(".json")
            if (!isValidHandle(handle)) continue
            val t = try {
                readTicketFile(dir, handle)
            } catch (e: Exception) {
                if (!skipReadFailures) throw e
                Log.w(TAG, "run ticket scan read failed type=${e.javaClass.simpleName}")
                null
            } ?: continue
            if (principal == null || t.principal == principal) out.add(t)
        }
        return out
    }

    /**
     * Finds [principal]'s ticket for [requestId] inside the idempotency window
     * or while accepted. Persists accepted expiry before matching. On read
     * error the launch goes through [acceptForMcp], which checks again under
     * this lock.
     */
    @Synchronized
    fun findIdempotentForMcp(context: Context, principal: String, requestId: String): Ticket? = try {
        if (!isValidPrincipal(principal) || !isValidRequestId(requestId)) {
            null
        } else {
            val now = System.currentTimeMillis()
            val dir = runsDir(context)
            val matching = ticketsOf(dir, principal).filter { it.requestId == requestId }
                .map { staleView(context, dir, it, now) }
            findIdempotent(matching, principal, requestId, now)
        }
    } catch (e: Exception) {
        Log.w(TAG, "findIdempotentForMcp failed type=${e.javaClass.simpleName}")
        null
    }

    /**
     * The single create-if-absent both MCP launch paths use (RN's
     * runAgentForMcp and the headless McpTypedOpConsumer), under this object's
     * lock: a ticket of [principal] with [requestId] inside the window wins
     * (Existing, nothing written), then the busy limit and [beforeTicket]
     * (the launcher's state checks). Once the ticket validates, [beforeWrite]
     * runs the caller's last recheck and audit before the ticket is written.
     * Either callback can return false to refuse. A client retrying after a
     * timeout can land on either path and still gets one run.
     */
    @Synchronized
    fun acceptForMcp(
        context: Context,
        handle: String,
        principal: String,
        requestId: String?,
        agentId: String,
        grant: McpRunAuthorization.Grant,
        beforeTicket: () -> Boolean,
        beforeWrite: () -> Boolean,
    ): Accept {
        return try {
            if (!isValidHandle(handle) || !isValidPrincipal(principal) || !isValidRequestId(requestId) || !isValidAgentId(agentId)) {
                return Accept.Failed
            }
            val now = System.currentTimeMillis()
            val dir = runsDir(context)
            val mine = ticketsOf(dir, principal).map { staleView(context, dir, it, now) }
            if (requestId != null) {
                findIdempotent(mine, principal, requestId, now)?.let { return Accept.Existing(it) }
            }
            if (mine.count { !isTerminal(it.state) } >= MAX_LIVE_RUNS_PER_PRINCIPAL) return Accept.Busy
            if (!beforeTicket()) return Accept.Refused
            val homeDir = HomeInitializer.getHomeDir(context)
            val localPlanPinSha = if (AgentRuntime.hasLocalPlanRegistration(homeDir, agentId)) {
                AgentRuntime.readLocalPlanPin(homeDir, agentId)
            } else null
            val t = newTicket(handle, principal, requestId, agentId, now)
                ?.copy(
                    drainDeadlineMs = McpRunAuthorization.drainDeadline(grant.deadlineMs, now),
                    localPlanPinSha = localPlanPinSha,
                )
                ?.takeIf(::isValidTicket) ?: return Accept.Failed
            if (!beforeWrite()) return Accept.Refused
            val outDir = ensureRunsDir(context)
            runCatching { prune(context, outDir, now, PruneEntry(t.handle, t.principal, t.state, t.acceptedAt)) }
                .onFailure { Log.w(TAG, "prune failed type=${it.javaClass.simpleName}") }
            if (lexists(ticketFile(outDir, handle)) || lexists(File(outDir, outputFileName(handle)))) return Accept.Failed
            if (!McpRunAuthorization.register(outDir, t, grant, System.currentTimeMillis())) return Accept.GrantNotRegistered
            try {
                writeTicket(outDir, t)
            } catch (e: Exception) {
                if (!McpRunAuthorization.remove(outDir, handle)) Log.w(TAG, "uncommitted run grant cleanup failed")
                throw e
            }
            Accept.Written(t)
        } catch (e: Exception) {
            Log.w(TAG, "acceptForMcp failed type=${e.javaClass.simpleName}")
            Accept.Failed
        }
    }

    /**
     * Moves an `accepted` ticket to `running`. False when there is no such
     * ticket, it is for another agent or principal, it is not `accepted`
     * (already ran, or ended), its deadline passed, [authorize]
     * refuses, or the write fails: the caller then does NOT run the agent.
     *
     * [authorize] (McpRunLauncher.authorizeStart) runs under this object's
     * lock — the same lock as [cancelLive] (token revoke) — right before the
     * transition: the launch grant (signed deadline, approved binding, rule)
     * re-checked against the current state. A refusal (a ticket reason) ends
     * the ticket `skipped` with that reason. An attended delivery outside its
     * wait budget can defer to a later drain. Never throws.
     */
    @Synchronized
    fun markRunning(context: Context, handle: String, agentId: String, principal: String?, authorize: (Ticket) -> String?): Boolean {
        try {
            if (!isValidHandle(handle)) return false
            val dir = ensureRunsDir(context)
            val t = readTicketFile(dir, handle) ?: run {
                Log.w(TAG, "markRunning: no ticket")
                return false
            }
            val now = System.currentTimeMillis()
            if (t.agentId != agentId || t.principal != principal || t.state != STATE_ACCEPTED) return false
            val current = staleView(context, dir, t, now)
            if (!mayStart(current, agentId, principal, now)) {
                Log.w(TAG, "markRunning: ticket does not allow this run (state=${t.state})")
                return false
            }
            val refused = try { authorize(t) } catch (e: Exception) { REASON_UNAUTHORIZED }
            val decidedAt = System.currentTimeMillis()
            if (staleView(context, dir, t, decidedAt).state != STATE_ACCEPTED) return false
            if (refused == DEFER_ATTENDED_EXPIRED) return false
            if (refused != null) {
                Log.w(TAG, "markRunning: launch authorization no longer holds ($refused)")
                val reason = if (refused in REASONS) refused else REASON_UNAUTHORIZED
                withFinished(t, STATE_SKIPPED, reason, null, null, null, decidedAt)?.let { writeAcceptedOutcome(dir, it) }
                return false
            }
            val next = withRunning(t, decidedAt) ?: return false
            writeTicket(dir, next)
            return true
        } catch (e: Exception) {
            Log.w(TAG, "markRunning failed type=${e.javaClass.simpleName}")
            return false
        }
    }

    /** Return overdue accepted tickets with a verified persisted grant. Intent delivery happens outside the lock. */
    @Synchronized
    fun drainCandidates(context: Context): List<Ticket> = try {
        val dir = runsDir(context)
        val now = System.currentTimeMillis()
        val accepted = ticketsOf(dir, skipReadFailures = true).filter { it.state == STATE_ACCEPTED }
            .mapNotNull { ticket ->
                runCatching { staleView(context, dir, ticket, now) }
                    .onFailure { Log.w(TAG, "run ticket expiry failed type=${it.javaClass.simpleName}") }
                    .getOrNull()
            }
        selectDrainCandidates(accepted, now) { McpRunAuthorization.readPersisted(dir, it) != null }
    } catch (e: Exception) {
        Log.w(TAG, "run ticket drain scan failed type=${e.javaClass.simpleName}")
        emptyList()
    }

    /** A concurrent service start or terminal outcome wins over an intent delivery failure. */
    fun markLaunchFailed(context: Context, handle: String, agentId: String, principal: String?) =
        markEndedWithoutRun(context, handle, agentId, principal, STATE_FAILED, REASON_LAUNCH_FAILED)

    /** Ends an `accepted` ticket of this agent and principal that never ran (e.g. STOP-ALL). Never throws. */
    @Synchronized
    fun markEndedWithoutRun(context: Context, handle: String, agentId: String, principal: String?, state: String, reason: String) {
        try {
            if (!isValidHandle(handle)) return
            val dir = ensureRunsDir(context)
            val t = readTicketFile(dir, handle) ?: return
            if (t.agentId != agentId || principal == null || t.principal != principal || t.state != STATE_ACCEPTED) return
            val now = System.currentTimeMillis()
            // STOP-ALL owns the existing skipped/halted path.
            val current = if (reason == REASON_HALTED) t else staleView(context, dir, t, now)
            val next = withFinished(current, state, reason, null, null, null, now) ?: return
            writeAcceptedOutcome(dir, next)
        } catch (e: Exception) {
            Log.w(TAG, "ticket end failed type=${e.javaClass.simpleName}")
        }
    }

    private fun findRunLog(context: Context, agentId: String, runStartMs: Long, runEndMs: Long): RunLogSummary? {
        if (!isValidAgentId(agentId)) return null
        val logDir = File(HomeInitializer.getHomeDir(context), ".shelly/agents/logs/$agentId")
        val files = logDir.listFiles { f -> f.isFile && f.extension == "json" } ?: return null
        val floor = (runStartMs / 1000L) * 1000L
        val logs = files.mapNotNull { f ->
            runCatching {
                // Cheap pre-filter: a file last written before this run started cannot be its log.
                if (f.lastModified() < floor - 1000L || f.length() > MAX_RUN_LOG_BYTES) null
                else readCapped(f, MAX_RUN_LOG_BYTES.toInt())?.let { parseRunLog(String(it, Charsets.UTF_8), agentId) }
            }.getOrNull()
        }
        return chooseRunLog(logs, runStartMs, runEndMs)
    }

    /**
     * Snapshots `.shelly/tmp/agent-result-<id>.md` (the next run overwrites it)
     * to `runs/<handle>.out`, at most [MAX_OUTPUT_BYTES]. Only a file last
     * written during this run (mtime in [runStartMs, runEndMs]) counts: an
     * older one is a previous run's, a newer one the next run's. Absent for the legacy .sh path, which deletes the
     * result file at its own cleanup (gap E1): the ticket then has no outputFile.
     */
    private fun snapshotOutput(context: Context, dir: File, handle: String, agentId: String, runStartMs: Long, runEndMs: Long): String? {
        if (!isValidAgentId(agentId)) return null
        val src = File(HomeInitializer.getHomeDir(context), ".shelly/tmp/agent-result-$agentId.md")
        // Missing on the legacy .sh path (it deletes the file at cleanup): no snapshot.
        if (!isRegularFile(src)) return null
        val bytes = readIfWrittenWithin(src, runStartMs, runEndMs, MAX_OUTPUT_BYTES + 4) ?: return null
        val text = utf8Prefix(bytes, MAX_OUTPUT_BYTES) ?: return null
        ClosePawRunResults.writePrivateAtomic(File(dir, outputFileName(handle)), text)
        return outputFileName(handle)
    }

    /**
     * Ends a ticket from the run's result: null [result] (crash / nothing
     * returned) is `failed`/`crashed`. The run log and output snapshot are best
     * effort; the ticket reaches a terminal state without them. Never throws.
     */
    @Synchronized
    fun markFinished(context: Context, handle: String, result: AgentRunResult?, runStartMs: Long, runEndMs: Long) {
        try {
            if (!isValidHandle(handle)) return
            val dir = ensureRunsDir(context)
            val t = readTicketFile(dir, handle) ?: run {
                Log.w(TAG, "markFinished: no ticket")
                return
            }
            val log = if (result != null) {
                runCatching { findRunLog(context, t.agentId, runStartMs, runEndMs) }.getOrNull()
            } else null
            val outcome = outcomeOf(result?.exitCode, result?.stderr, log)
            val out = if (result != null && outcome.state != STATE_SKIPPED) {
                runCatching { snapshotOutput(context, dir, handle, t.agentId, runStartMs, runEndMs) }
                    .onFailure { Log.w(TAG, "output snapshot failed type=${it.javaClass.simpleName}") }
                    .getOrNull()
            } else null
            val next = withFinished(t, outcome.state, outcome.reason, result?.exitCode, log, out, System.currentTimeMillis())
                ?: run {
                    Log.w(TAG, "markFinished: ticket is ${t.state}")
                    return
                }
            if (t.state == STATE_ACCEPTED) writeAcceptedOutcome(dir, next) else writeTicket(dir, next)
            Log.i(TAG, "run ticket finished state=${next.state} reason=${next.reason ?: "-"}")
        } catch (e: Exception) {
            Log.w(TAG, "markFinished failed type=${e.javaClass.simpleName}")
        }
    }

    /** Ticket JSON with the stale rule applied (and persisted), or null. Never throws. */
    @Synchronized
    fun readTicketJson(context: Context, handle: String): String? = try {
        if (!isValidHandle(handle)) {
            null
        } else {
            val dir = runsDir(context)
            val t = readTicketFile(dir, handle)
            if (t == null) {
                null
            } else {
                val now = System.currentTimeMillis()
                val s = staleView(context, dir, t, now)
                if (t.state == STATE_RUNNING && s != t) runCatching { writeTicket(ensureRunsDir(context), s) }
                encode(s)
            }
        }
    } catch (e: Exception) {
        Log.w(TAG, "ticket read failed type=${e.javaClass.simpleName}")
        null
    }

    /**
     * Every ticket of [principal] (accepted expiry persisted, running staleness applied) as a JSON
     * array of ticket objects, for the bridge's requestId lookup and busy count.
     * Null when [principal] is invalid or the directory can't be read. Never throws.
     */
    @Synchronized
    fun listForPrincipalJson(context: Context, principal: String): String? = try {
        if (!isValidPrincipal(principal)) {
            null
        } else {
            val dir = runsDir(context)
            val arr = org.json.JSONArray()
            if (lexists(dir)) {
                val files = dir.listFiles() ?: throw java.io.IOException("runs not listable")
                val now = System.currentTimeMillis()
                for (f in files) {
                    val name = f.name
                    if (!name.endsWith(".json")) continue
                    val handle = name.removeSuffix(".json")
                    if (!isValidHandle(handle)) continue
                    val t = readTicketFile(dir, handle) ?: continue
                    if (t.principal != principal) continue
                    arr.put(JSONObject(encode(staleView(context, dir, t, now))))
                }
            }
            arr.toString()
        }
    } catch (e: Exception) {
        Log.w(TAG, "ticket list failed type=${e.javaClass.simpleName}")
        null
    }

    /**
     * Token revoke: every live ticket of [principal] (null = all) becomes
     * `cancelled`/`revoked` (see [withCancelled]). The count cancelled, or -1
     * when the directory could not be read or a write failed. Never throws.
     */
    @Synchronized
    fun cancelLive(context: Context, principal: String?): Int {
        try {
            if (principal != null && !isValidPrincipal(principal)) return -1
            val dir = runsDir(context)
            if (!McpRunAuthorization.revoke(dir, principal)) return -1
            if (lstatIfPresent(dir) == null) return 0
            val files = dir.listFiles() ?: return -1
            val now = System.currentTimeMillis()
            var n = 0
            var failed = false
            for (f in files) {
                val name = f.name
                if (!name.endsWith(".json")) continue
                val handle = name.removeSuffix(".json")
                if (!isValidHandle(handle)) continue
                val t = readTicketFile(dir, handle, failOnStatError = true) ?: continue
                if (principal != null && t.principal != principal) continue
                try {
                    val current = staleView(context, dir, t, now)
                    val next = withFinished(current, STATE_CANCELLED, REASON_REVOKED, null, null, null, now) ?: continue
                    writeTicket(dir, next)
                    n++
                } catch (e: Exception) {
                    failed = true
                }
            }
            return if (failed) -1 else n
        } catch (e: Exception) {
            Log.w(TAG, "ticket cancel failed type=${e.javaClass.simpleName}")
            return -1
        }
    }

    /** Wall-clock start (ms) of this process. */
    private val processStartWallMs: Long by lazy {
        System.currentTimeMillis() - (android.os.SystemClock.elapsedRealtime() - android.os.Process.getStartElapsedRealtime())
    }

    /**
     * S5 startup reconcile (RunRecovery.sweepInBackground, S5-0 §2 (c)): a
     * `running` ticket started before this process did, of an agent this
     * process is not running, can never be finished (markFinished ran in the
     * process that died): it ends `lost`/`crashed` now instead of waiting for
     * the stale rule. The executor side of that run is closed by the recovery
     * sweep. The count ended, or -1 on a listing error. Never throws.
     */
    @Synchronized
    fun reconcileAfterRestart(context: Context): Int {
        try {
            val dir = runsDir(context)
            if (lstatIfPresent(dir) == null) return 0
            val files = dir.listFiles() ?: return -1
            val processStart = processStartWallMs
            val now = System.currentTimeMillis()
            var n = 0
            for (f in files) {
                val name = f.name
                if (!name.endsWith(".json")) continue
                val handle = name.removeSuffix(".json")
                if (!isValidHandle(handle)) continue
                val t = readTicketFile(dir, handle) ?: continue
                if (t.state != STATE_RUNNING) continue
                if ((t.startedAt ?: t.acceptedAt) >= processStart) continue
                if (NativeAgentRunRegistry.activeRunStartedAt(t.agentId) != null) continue
                val next = withFinished(t, STATE_LOST, REASON_CRASHED, null, null, null, now) ?: continue
                runCatching { writeTicket(dir, next) }.onSuccess { n++ }
            }
            if (n > 0) Log.i(TAG, "ended $n run ticket(s) left running by a previous process")
            return n
        } catch (e: Exception) {
            Log.w(TAG, "ticket restart reconcile failed type=${e.javaClass.simpleName}")
            return -1
        }
    }

    // ── Launcher submissions (fact sheet §5, C4) ─────────────────────────────
    //
    // A submission from the verified launcher (submit_instruction) is a record,
    // not a run: `runs/ls_<32 hex>.json` next to the run tickets. Every run
    // reader (get_run_result, liveCount / busy, the stale rule, MONITOR, the
    // restart reconcile, the token cancel) only takes `mr_` handles, so a
    // submission has its own expiry, retention and state transitions:
    //
    //   pending_approval -> approved | denied_by_user | expired
    //   approved (at once: a rule or the approve-all switch; or after the tap)
    //   approved -> consumed (Phase 2, D2: Hayato's reader marked it taken)
    //
    // `stale` (approved, not consumed within LauncherIngressLimits.STALE_AFTER_MS)
    // is derived for display and the reader (LauncherSubmissionCore.viewState),
    // never written: nothing is deleted at that point. The text is kept apart
    // from the record, in app-private no-backup storage ([submissionTextFile]);
    // the record holds only its SHA-256 and length. The text is deleted as soon
    // as nobody may read it any more (denied, expired, consumed) and with the
    // record when it is pruned (inbox retention: the newest INBOX_MAX_RECORDS,
    // none older than INBOX_MAX_AGE_MS).

    const val SUBMISSION_VERSION = 1

    /** A recovered ingress journal may report an accepted ticket whose grant was committed. */
    @Synchronized
    internal fun recoverAcceptedTicket(context: Context, handle: String, principal: String): Ticket? {
        if (!isValidHandle(handle)) return null
        val dir = runsDir(context)
        if (!lexists(dir)) return null
        val ticket = readTicketFile(dir, handle, failOnStatError = true) ?: return null
        if (ticket.principal != principal || ticket.state != STATE_ACCEPTED) return null
        val current = staleView(context, dir, ticket, System.currentTimeMillis())
        return current.takeIf { current != ticket || McpRunAuthorization.readPersisted(dir, ticket) != null }
    }

    @Synchronized
    internal fun closeUnstartedTicket(context: Context, handle: String, halted: Boolean): Boolean {
        if (!isValidHandle(handle)) return false
        val dir = runsDir(context)
        if (!lexists(dir)) return true
        val ticket = readTicketFile(dir, handle, failOnStatError = true) ?: return true
        if (ticket.state != STATE_ACCEPTED) return true
        val next = withFinished(ticket, if (halted) STATE_SKIPPED else STATE_LOST,
            if (halted) REASON_HALTED else REASON_CRASHED, null, null, null, System.currentTimeMillis()) ?: return false
        writeAcceptedOutcome(dir, next)
        return true
    }

    @Synchronized
    internal fun haltAccepted(context: Context): Boolean {
        val dir = runsDir(context)
        if (!lexists(dir)) return true
        var ok = true
        for (file in dir.listFiles() ?: return false) {
            val handle = file.name.removeSuffix(".json")
            if (file.extension != "json" || !isValidHandle(handle)) continue
            try {
                val ticket = readTicketFile(dir, handle, failOnStatError = true) ?: continue
                if (ticket.state != STATE_ACCEPTED) continue
                val next = withFinished(ticket, STATE_SKIPPED, REASON_HALTED, null, null, null, System.currentTimeMillis())
                if (next == null) ok = false else writeAcceptedOutcome(dir, next)
            } catch (e: Exception) {
                ok = false
            }
        }
        return ok
    }

    @Synchronized
    internal fun closeUnstartedSubmissions(context: Context, code: String): Boolean {
        val dir = runsDir(context)
        if (!lexists(dir)) return true
        var ok = true
        for (file in dir.listFiles() ?: return false) {
            val id = file.name.removeSuffix(".json")
            if (file.extension != "json" || !isSubmissionId(id)) continue
            val cur = readSubmissionFile(dir, id)
            if (cur == null) {
                ok = false
                continue
            }
            if (cur.state != SUB_PENDING && cur.state != SUB_APPROVED) continue
            val next = cur.copy(state = code, decidedAt = System.currentTimeMillis(), approvedVia = null, ruleId = null)
            if (!isValidSubmission(next) ||
                !IngressAuditWriter.appendLauncherLine(context, LauncherSubmissionCore.recordLine("launcher_submit_denied", code, next))
            ) {
                ok = false
                continue
            }
            try {
                ClosePawRunResults.writePrivateAtomic(submissionFile(dir, next.id), encodeSubmission(next))
                submissionTextFile(context, next.id).delete()
            } catch (e: Exception) {
                ok = false
            }
        }
        return ok
    }

    const val SUB_PENDING = "pending_approval"
    const val SUB_APPROVED = "approved"
    const val SUB_DENIED_BY_USER = "denied_by_user"
    const val SUB_EXPIRED = "expired"
    /** Phase 2 (D2): an approved submission Hayato's reader marked as taken. Terminal. */
    const val SUB_CONSUMED = "consumed"
    val SUBMISSION_STATES: Set<String> = setOf(SUB_PENDING, SUB_APPROVED, SUB_DENIED_BY_USER, SUB_EXPIRED, SUB_CONSUMED, IngressHaltCoordinator.STOP_ALL, "cancelled")
    /** How an approved submission was approved. */
    val APPROVED_VIA: Set<String> = setOf("rule", "approve_all", "user")

    private val SUBMISSION_ID_RE = Regex("^ls_[0-9a-f]{32}$")
    private val LAUNCHER_PRINCIPAL_RE = Regex("^launcher:[0-9a-f]{32}$")
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    private val NONCE_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val RULE_ID_RE = Regex("^r_[0-9a-f]{16}$")
    private val SUBMISSION_KEYS = setOf(
        "v", "kind", "id", "principal", "op", "target", "state", "acceptedAt", "decidedAt", "nonce", "correlationRef",
        "untrusted", "exemptApplied", "textSha256", "textCodePoints", "certDigest", "schemaVersion", "approvedVia", "ruleId",
        "consumedAt",
    )

    fun isSubmissionId(id: String?): Boolean = id != null && SUBMISSION_ID_RE.matches(id)

    data class Submission(
        val id: String,
        val principal: String,
        val state: String,
        val acceptedAt: Long,
        val decidedAt: Long?,
        val nonce: String?,
        val correlationRef: String?,
        /** The submission is tainted (IngressOrigin.taintFor); echoed as `untrusted` like run_agent's answers. */
        val untrusted: Boolean,
        val exemptApplied: Boolean,
        val textSha256: String,
        val textCodePoints: Int,
        val certDigest: String,
        val schemaVersion: Int,
        val approvedVia: String?,
        val ruleId: String?,
        /** When the reader marked it consumed (state [SUB_CONSUMED] only). */
        val consumedAt: Long? = null,
    )

    fun isValidSubmission(s: Submission): Boolean =
        isSubmissionId(s.id) && LAUNCHER_PRINCIPAL_RE.matches(s.principal) && s.state in SUBMISSION_STATES &&
            s.acceptedAt >= 0 && (s.decidedAt == null || s.decidedAt >= 0) &&
            (s.nonce == null || NONCE_RE.matches(s.nonce)) &&
            (s.correlationRef == null || IngressAuditWriter.CORRELATION_REF_RE.matches(s.correlationRef)) &&
            !(s.exemptApplied && s.untrusted) &&
            SHA256_RE.matches(s.textSha256) && s.textCodePoints in 1..LauncherIngressLimits.MAX_TEXT_CODE_POINTS &&
            SHA256_RE.matches(s.certDigest) && s.schemaVersion in 1..99 &&
            (s.approvedVia == null || s.approvedVia in APPROVED_VIA) &&
            // Approved, or approved and then consumed: both carry how it was approved.
            ((s.state == SUB_APPROVED || s.state == SUB_CONSUMED) == (s.approvedVia != null)) &&
            ((s.state == SUB_CONSUMED) == (s.consumedAt != null)) &&
            (s.consumedAt == null || s.consumedAt >= 0) &&
            (s.ruleId == null || (s.approvedVia == "rule" && RULE_ID_RE.matches(s.ruleId))) &&
            // Nothing tainted is approved without a person (tainted never gets unattended approval).
            !(s.untrusted && s.approvedVia != null && s.approvedVia != "user")

    fun encodeSubmission(s: Submission): String {
        val o = JSONObject()
            .put("v", SUBMISSION_VERSION).put("kind", "submission").put("id", s.id).put("principal", s.principal)
            .put("op", IngressDecision.OP_SUBMIT_INSTRUCTION).put("target", "hayato").put("state", s.state)
            .put("acceptedAt", s.acceptedAt).put("untrusted", s.untrusted).put("exemptApplied", s.exemptApplied)
            .put("textSha256", s.textSha256).put("textCodePoints", s.textCodePoints).put("certDigest", s.certDigest)
            .put("schemaVersion", s.schemaVersion)
        if (s.decidedAt != null) o.put("decidedAt", s.decidedAt)
        if (s.nonce != null) o.put("nonce", s.nonce)
        if (s.correlationRef != null) o.put("correlationRef", s.correlationRef)
        if (s.approvedVia != null) o.put("approvedVia", s.approvedVia)
        if (s.ruleId != null) o.put("ruleId", s.ruleId)
        if (s.consumedAt != null) o.put("consumedAt", s.consumedAt)
        return o.toString()
    }

    /** Null when anything is off (unknown key or version, a malformed field, an impossible state). */
    fun decodeSubmission(text: String): Submission? {
        try {
            if (text.length > MAX_TICKET_CHARS) return null
            val o = JSONObject(text)
            if (!SUBMISSION_KEYS.containsAll(keysOf(o))) return null
            if (o.opt("v") != SUBMISSION_VERSION || o.opt("kind") != "submission") return null
            if (o.opt("op") != IngressDecision.OP_SUBMIT_INSTRUCTION || o.opt("target") != "hayato") return null
            val untrusted = o.opt("untrusted") as? Boolean ?: return null
            val exempt = o.opt("exemptApplied") as? Boolean ?: return null
            val cp = optLongStrict(o, "textCodePoints") ?: return null
            val sv = optLongStrict(o, "schemaVersion") ?: return null
            if (cp > Int.MAX_VALUE || sv > Int.MAX_VALUE) return null
            val s = Submission(
                id = optStringStrict(o, "id") ?: return null,
                principal = optStringStrict(o, "principal") ?: return null,
                state = optStringStrict(o, "state") ?: return null,
                acceptedAt = optLongStrict(o, "acceptedAt") ?: return null,
                decidedAt = optLongStrict(o, "decidedAt"),
                nonce = optStringStrict(o, "nonce"),
                correlationRef = optStringStrict(o, "correlationRef"),
                untrusted = untrusted,
                exemptApplied = exempt,
                textSha256 = optStringStrict(o, "textSha256") ?: return null,
                textCodePoints = cp.toInt(),
                certDigest = optStringStrict(o, "certDigest") ?: return null,
                schemaVersion = sv.toInt(),
                approvedVia = optStringStrict(o, "approvedVia"),
                ruleId = optStringStrict(o, "ruleId"),
                consumedAt = optLongStrict(o, "consumedAt"),
            )
            return if (isValidSubmission(s)) s else null
        } catch (e: Exception) {
            return null
        }
    }

    /** A pending submission past [LauncherIngressLimits.APPROVAL_WINDOW_MS] is `expired`; nothing else changes. */
    fun applySubmissionExpiry(s: Submission, now: Long): Submission =
        if (s.state == SUB_PENDING && now - s.acceptedAt > LauncherIngressLimits.APPROVAL_WINDOW_MS) {
            s.copy(state = SUB_EXPIRED, decidedAt = now)
        } else s

    /**
     * A person's decision on a pending, not expired submission (Phase 2's
     * asynchronous approval, C6): approve or deny. Null when it is not pending.
     */
    fun withUserDecision(s: Submission, approve: Boolean, now: Long): Submission? {
        val cur = applySubmissionExpiry(s, now)
        if (cur.state != SUB_PENDING) return null
        return if (approve) cur.copy(state = SUB_APPROVED, decidedAt = now, approvedVia = "user")
        else cur.copy(state = SUB_DENIED_BY_USER, decidedAt = now)
    }

    /**
     * Phase 2 (D2): the reader takes an approved, not stale submission. Null
     * when it is anything else (already consumed included: the caller answers
     * that idempotently from the record, LauncherSubmissionCore).
     */
    fun withConsumed(s: Submission, now: Long): Submission? {
        if (LauncherSubmissionCore.viewState(s, now) != SUB_APPROVED) return null
        return s.copy(state = SUB_CONSUMED, consumedAt = now)
    }

    /** The pending submissions past their approval window, as their `expired` records (what to persist). */
    fun submissionsToExpire(subs: List<Submission>, now: Long): List<Submission> =
        subs.mapNotNull { s -> applySubmissionExpiry(s, now).takeIf { it != s } }

    /** [principal]'s submission with [nonce] inside the nonce window (not more than a minute ahead), newest first. */
    fun findByNonce(subs: List<Submission>, principal: String, nonce: String, now: Long): Submission? =
        subs.filter {
            it.principal == principal && it.nonce == nonce &&
                now - it.acceptedAt <= LauncherIngressLimits.NONCE_WINDOW_MS && it.acceptedAt - now <= 60_000L
        }.maxByOrNull { it.acceptedAt }

    /** Undecided submissions of [principal] (expiry applied): the BUSY count. */
    fun pendingCount(subs: List<Submission>, principal: String, now: Long): Int =
        subs.count { it.principal == principal && applySubmissionExpiry(it, now).state == SUB_PENDING }

    /** [principal]'s acceptance times, newest first (the rate brake's input). */
    fun acceptedTimes(subs: List<Submission>, principal: String): List<Long> =
        subs.filter { it.principal == principal }.map { it.acceptedAt }.sortedDescending()

    /**
     * Ids to delete before a new record (a submission or a denial) is written:
     * Phase 2 inbox retention, the shorter of the two, over the COMBINED
     * population (submissions + denial records, every principal): older than
     * [LauncherIngressLimits.INBOX_MAX_AGE_MS], then the oldest non-pending
     * ones until the total, counting the incoming one, is at most
     * [LauncherIngressLimits.INBOX_MAX_RECORDS]. Pending (still decidable)
     * submissions go last: only when the pending ones alone still exceed the
     * cap (MAX_PENDING is per principal, and a re-pinned launcher is a new
     * principal) are the oldest pending ones dropped too, so the total on disk
     * never exceeds the cap; the caller ([pruneSubmissionRecords]) treats
     * those as expired (audit line, text deleted). The run tickets' 24 h
     * [RETENTION_MS] does not apply: an approved submission must outlive its
     * 24 h `stale` mark (no deletion then, phase 2 fact sheet §3).
     */
    fun submissionsToPrune(subs: List<Submission>, denials: List<Denial>, now: Long): Set<String> {
        class Row(val id: String, val at: Long, val pending: Boolean)
        val out = HashSet<String>()
        val kept = ArrayList<Row>()
        val rows = subs.map { Row(it.id, it.acceptedAt, applySubmissionExpiry(it, now).state == SUB_PENDING) } +
            denials.map { Row(it.id, it.at, false) }
        for (r in rows) if (!r.pending && now - r.at > LauncherIngressLimits.INBOX_MAX_AGE_MS) out.add(r.id) else kept.add(r)
        var excess = kept.size + 1 - LauncherIngressLimits.INBOX_MAX_RECORDS
        val oldestFirst = kept.sortedWith(compareBy<Row>({ it.at }, { it.id }))
        for (r in oldestFirst) {
            if (excess <= 0) break
            if (r.pending) continue
            out.add(r.id)
            excess--
        }
        // Still over: the oldest pending ones (handled as expired by the caller).
        for (r in oldestFirst) {
            if (excess <= 0) break
            if (!r.pending) continue
            out.add(r.id)
            excess--
        }
        return out
    }

    /** The I/O a prune needs: on device files and the audit writer, in JVM tests injected (failures included). */
    interface PruneIo {
        /** The `launcher_submit_expired` / `pruned` line of a pending submission dropped by the cap; false = not written. */
        fun auditPruned(s: Submission): Boolean
        /** Removes the record; true only when it is gone. */
        fun deleteRecord(id: String): Boolean
        /** Removes the text; true when it is gone (or there never was one, e.g. a denial record). */
        fun deleteText(id: String): Boolean
    }

    /**
     * [submissionsToPrune] carried out through [io], fail closed (gate round
     * 3): a pending row is deleted only after its `pruned` audit line was
     * written; a row whose line, record or text could not be removed makes
     * the whole prune fail. True only when every chosen row is gone, i.e.
     * the total plus the incoming record is within the cap; on false the
     * caller writes nothing.
     */
    fun applyPrune(all: List<Submission>, denials: List<Denial>, now: Long, io: PruneIo): Boolean {
        val drop = submissionsToPrune(all, denials, now)
        if (drop.isEmpty()) return true
        val pendingById = all.filter { it.id in drop && applySubmissionExpiry(it, now).state == SUB_PENDING }.associateBy { it.id }
        var ok = true
        for (id in drop.sorted()) {
            val pending = pendingById[id]
            // Never deleted without its line.
            if (pending != null && !io.auditPruned(pending)) {
                ok = false
                continue
            }
            if (!io.deleteRecord(id)) {
                ok = false
                continue
            }
            if (!io.deleteText(id)) ok = false
        }
        return ok
    }

    /** [submissionsToPrune] with no denial records. */
    fun submissionsToPrune(subs: List<Submission>, now: Long): Set<String> = submissionsToPrune(subs, emptyList(), now)

    // ── Denial records (phase 2, gate round 1: inbox rows for synchronous refusals) ──
    //
    // A synchronous refusal of a VERIFIED launcher caller (STOP-ALL, disabled,
    // payload, BUSY, a closed duplicate, ...) leaves one small, text-free
    // record next to the submissions: `runs/ls_<32 hex>.json` with kind
    // `denial`. It is never a Submission (decodeSubmission refuses its kind),
    // so it never counts as pending / BUSY, never feeds the rate brake
    // (acceptedTimes and LauncherRateHistory see accepted submissions only),
    // has no text file and can never be approved or consumed. Callers that
    // fail verification (VERIFY_FAILED) never get one.

    const val DENIAL_VERSION = 1
    private val DENIAL_KEYS = setOf("v", "kind", "id", "principal", "op", "target", "at", "code", "reason", "correlationRef", "ref")
    private val DENIAL_CODE_RE = Regex("^[a-z_]{1,32}$")

    /** One synchronous refusal. [ref]: the existing submission a refused retry pointed at (closed duplicate). */
    data class Denial(
        val id: String,
        val principal: String,
        val at: Long,
        val code: String,
        /** LauncherIngressCore.Reason name, never VERIFY_FAILED. */
        val reason: String,
        val correlationRef: String?,
        val ref: String?,
    )

    fun isValidDenial(d: Denial): Boolean =
        isSubmissionId(d.id) && LAUNCHER_PRINCIPAL_RE.matches(d.principal) && d.at >= 0 &&
            DENIAL_CODE_RE.matches(d.code) &&
            d.reason in LauncherIngressCore.Reason.values().map { it.name } &&
            d.reason != LauncherIngressCore.Reason.VERIFY_FAILED.name &&
            (d.correlationRef == null || IngressAuditWriter.CORRELATION_REF_RE.matches(d.correlationRef)) &&
            (d.ref == null || (isSubmissionId(d.ref) && d.ref != d.id))

    fun encodeDenial(d: Denial): String {
        val o = JSONObject()
            .put("v", DENIAL_VERSION).put("kind", "denial").put("id", d.id).put("principal", d.principal)
            .put("op", IngressDecision.OP_SUBMIT_INSTRUCTION).put("target", "hayato")
            .put("at", d.at).put("code", d.code).put("reason", d.reason)
        if (d.correlationRef != null) o.put("correlationRef", d.correlationRef)
        if (d.ref != null) o.put("ref", d.ref)
        return o.toString()
    }

    /** Null when anything is off (unknown key or kind, a malformed field). */
    fun decodeDenial(text: String): Denial? {
        try {
            if (text.length > MAX_TICKET_CHARS) return null
            val o = JSONObject(text)
            if (!DENIAL_KEYS.containsAll(keysOf(o))) return null
            if (o.opt("v") != DENIAL_VERSION || o.opt("kind") != "denial") return null
            if (o.opt("op") != IngressDecision.OP_SUBMIT_INSTRUCTION || o.opt("target") != "hayato") return null
            val d = Denial(
                id = optStringStrict(o, "id") ?: return null,
                principal = optStringStrict(o, "principal") ?: return null,
                at = optLongStrict(o, "at") ?: return null,
                code = optStringStrict(o, "code") ?: return null,
                reason = optStringStrict(o, "reason") ?: return null,
                correlationRef = optStringStrict(o, "correlationRef"),
                ref = optStringStrict(o, "ref"),
            )
            return if (isValidDenial(d)) d else null
        } catch (e: Exception) {
            return null
        }
    }

    // I/O (device only)

    /** The instruction text of a submission: app-private, excluded from backup, never under $HOME. */
    fun submissionTextFile(context: Context, id: String): File =
        File(File(context.noBackupFilesDir, "launcher-ingress/text"), "$id.txt")

    private fun submissionFile(dir: File, id: String): File = File(dir, "$id.json")

    private fun readSubmissionFile(dir: File, id: String): Submission? {
        val bytes = readCapped(submissionFile(dir, id), MAX_TICKET_CHARS + 1) ?: return null
        if (bytes.size > MAX_TICKET_CHARS) return null
        val s = decodeSubmission(String(bytes, Charsets.UTF_8)) ?: return null
        return if (s.id == id) s else null
    }

    private fun allSubmissions(dir: File): List<Submission> {
        if (!lexists(dir)) return emptyList()
        val files = dir.listFiles() ?: throw java.io.IOException("runs not listable")
        val out = ArrayList<Submission>()
        for (f in files) {
            val name = f.name
            if (!name.endsWith(".json")) continue
            val id = name.removeSuffix(".json")
            if (!isSubmissionId(id)) continue
            readSubmissionFile(dir, id)?.let { out.add(it) }
        }
        return out
    }

    private fun readDenialFile(dir: File, id: String): Denial? {
        val bytes = readCapped(submissionFile(dir, id), MAX_TICKET_CHARS + 1) ?: return null
        if (bytes.size > MAX_TICKET_CHARS) return null
        val d = decodeDenial(String(bytes, Charsets.UTF_8)) ?: return null
        return if (d.id == id) d else null
    }

    /**
     * [submissionsToPrune] applied on disk before a new record is written:
     * each dropped record and its text are deleted. A submission dropped
     * while still pending (only when pending ones alone exceed the cap) is
     * handled as an expiry first: its `launcher_submit_expired` line (code
     * `pruned`, fixed fields, no text, written BEFORE the deletion), then
     * the review notification is refreshed. Fail closed ([applyPrune]):
     * false when any chosen row could not be removed (or the prune threw);
     * the caller then writes nothing.
     */
    private fun pruneSubmissionRecords(context: Context, dir: File, all: List<Submission>, denials: List<Denial>, now: Long): Boolean {
        var pendingDropped = false
        val ok = try {
            applyPrune(all, denials, now, object : PruneIo {
                override fun auditPruned(s: Submission): Boolean {
                    pendingDropped = true
                    return IngressAuditWriter.appendLauncherLine(context, LauncherSubmissionCore.recordLine("launcher_submit_expired", "pruned", s))
                }
                override fun deleteRecord(id: String): Boolean {
                    val f = submissionFile(dir, id)
                    return f.delete() || !lexists(f)
                }
                override fun deleteText(id: String): Boolean {
                    val t = submissionTextFile(context, id)
                    return t.delete() || !lexists(t)
                }
            })
        } catch (e: Exception) {
            Log.w(TAG, "submission prune failed type=${e.javaClass.simpleName}")
            false
        }
        if (!ok) Log.w(TAG, "submission prune incomplete; nothing written")
        if (pendingDropped) runCatching { LauncherApprovalNotifier.refreshAsync(context) }
        return ok
    }

    /** Every denial record in [dir] (the `ls_` files whose kind is `denial`). */
    private fun allDenials(dir: File): List<Denial> {
        if (!lexists(dir)) return emptyList()
        val files = dir.listFiles() ?: throw java.io.IOException("runs not listable")
        val out = ArrayList<Denial>()
        for (f in files) {
            val name = f.name
            if (!name.endsWith(".json")) continue
            val id = name.removeSuffix(".json")
            if (!isSubmissionId(id)) continue
            readDenialFile(dir, id)?.let { out.add(it) }
        }
        return out
    }

    /** What a [submissionTransaction] body asks for. */
    sealed class SubmissionWrite {
        /** Write [submission] (and its [text]) after [beforeWrite] (the audit line) said yes. */
        class Write(val submission: Submission, val text: String, val beforeWrite: () -> Boolean) : SubmissionWrite()
        object None : SubmissionWrite()
    }

    enum class SubmissionWriteResult { WRITTEN, NOT_WRITTEN, REFUSED_BY_AUDIT, FAILED }

    /**
     * The launcher's decision runs here, under this object's lock, so the nonce
     * lookup, the BUSY count, the rate brake and the write are one step:
     * [body] sees every submission of [principal] (expiry applied) and returns
     * what to write. The text is written first (owner-only, atomic), then the
     * record; a failed record write removes the text. Never throws: any I/O
     * failure is FAILED (the caller answers INTERNAL_ERROR).
     */
    @Synchronized
    fun <T> submissionTransaction(
        context: Context,
        principal: String,
        body: (mine: List<Submission>, now: Long) -> Pair<T, SubmissionWrite>,
        onResult: (T, SubmissionWriteResult) -> T,
    ): T? {
        return try {
            if (!LAUNCHER_PRINCIPAL_RE.matches(principal)) return null
            val now = System.currentTimeMillis()
            val dir = runsDir(context)
            val all = allSubmissions(dir)
            afterExpired(context, writeExpired(dir, all, now))
            val mine = all.filter { it.principal == principal }.map { applySubmissionExpiry(it, now) }
            val (answer, write) = body(mine, now)
            if (write !is SubmissionWrite.Write) return onResult(answer, SubmissionWriteResult.NOT_WRITTEN)
            val s = write.submission
            if (!isValidSubmission(s) || s.principal != principal) return onResult(answer, SubmissionWriteResult.FAILED)
            val outDir = ensureRunsDir(context)
            if (lexists(submissionFile(outDir, s.id))) return onResult(answer, SubmissionWriteResult.FAILED)
            // Retention is a precondition of the write (fail closed): if the oldest rows
            // could not be removed, the new submission is not written (FAILED → INTERNAL_ERROR).
            if (!pruneSubmissionRecords(context, outDir, all, allDenials(dir), now)) return onResult(answer, SubmissionWriteResult.FAILED)
            if (!write.beforeWrite()) return onResult(answer, SubmissionWriteResult.REFUSED_BY_AUDIT)
            val textFile = submissionTextFile(context, s.id)
            try {
                val parent = textFile.parentFile ?: throw java.io.IOException("no parent")
                if (!parent.isDirectory && !parent.mkdirs()) throw java.io.IOException("text dir")
                ClosePawRunResults.writePrivateAtomic(textFile, write.text)
                ClosePawRunResults.writePrivateAtomic(submissionFile(outDir, s.id), encodeSubmission(s))
            } catch (e: Exception) {
                Log.w(TAG, "submission write failed type=${e.javaClass.simpleName}")
                runCatching { textFile.delete() }
                runCatching { submissionFile(outDir, s.id).delete() }
                return onResult(answer, SubmissionWriteResult.FAILED)
            }
            onResult(answer, SubmissionWriteResult.WRITTEN)
        } catch (e: Exception) {
            Log.w(TAG, "submission transaction failed type=${e.javaClass.simpleName}")
            null
        }
    }

    /** Rewrite each pending submission past its window as `expired` on disk. Returns the ones written. */
    private fun writeExpired(dir: File, subs: List<Submission>, now: Long): List<Submission> {
        val out = ArrayList<Submission>()
        for (cur in submissionsToExpire(subs, now)) {
            runCatching { ClosePawRunResults.writePrivateAtomic(submissionFile(dir, cur.id), encodeSubmission(cur)) }
                .onSuccess { out.add(cur) }
                .onFailure { Log.w(TAG, "submission expiry write failed type=${it.javaClass.simpleName}") }
        }
        return out
    }

    /**
     * Phase 2: what follows an expiry written to disk, once per submission —
     * its `launcher_submit_expired` audit line (fixed fields, no text), the
     * text deleted (nobody may read it any more), and the review notification
     * refreshed (cancelled when nothing is pending). Best effort; never throws.
     */
    private fun afterExpired(context: Context, expired: List<Submission>) {
        if (expired.isEmpty()) return
        for (s in expired) {
            val line = LauncherSubmissionCore.recordLine("launcher_submit_expired", "expired", s)
            if (!IngressAuditWriter.appendLauncherLine(context, line)) Log.w(TAG, "submission expiry audit line not written")
            runCatching { submissionTextFile(context, s.id).delete() }
        }
        runCatching { LauncherApprovalNotifier.refreshAsync(context) }
    }

    /**
     * Phase 1's expiry on disk: every pending submission past its approval
     * window becomes `expired` (also done at the start of each
     * [submissionTransaction]). Called from the schedule sweep. -1 on failure. Never throws.
     */
    @Synchronized
    fun expireSubmissions(context: Context): Int = try {
        val dir = runsDir(context)
        if (!lexists(dir)) {
            0
        } else {
            val written = writeExpired(dir, allSubmissions(dir), System.currentTimeMillis())
            afterExpired(context, written)
            written.size
        }
    } catch (e: Exception) {
        Log.w(TAG, "submission expiry sweep failed type=${e.javaClass.simpleName}")
        -1
    }

    /** The record JSON with expiry applied (and persisted), or null. Never returns the text. Never throws. */
    @Synchronized
    fun readSubmissionJson(context: Context, id: String): String? = try {
        if (!isSubmissionId(id)) {
            null
        } else {
            val dir = runsDir(context)
            val s = readSubmissionFile(dir, id)
            if (s == null) {
                null
            } else {
                val cur = applySubmissionExpiry(s, System.currentTimeMillis())
                if (cur != s && runCatching { ClosePawRunResults.writePrivateAtomic(submissionFile(ensureRunsDir(context), id), encodeSubmission(cur)) }.isSuccess) {
                    afterExpired(context, listOf(cur))
                }
                encodeSubmission(cur)
            }
        }
    } catch (e: Exception) {
        Log.w(TAG, "submission read failed type=${e.javaClass.simpleName}")
        null
    }

    // ── Phase 2: decisions, the reader, the inbox (LauncherSubmissions) ──────

    /** The text file's cap: 4,000 code points of at most 4 UTF-8 bytes each. */
    private const val MAX_SUBMISSION_TEXT_BYTES = LauncherIngressLimits.MAX_TEXT_CODE_POINTS * 4

    /**
     * The text of [s], only while it is still exactly the text the record
     * hashes (textSha256); null otherwise (missing, too long, changed). Never
     * logged; the callers hand it only to the on-device prompt or, for an
     * approved submission, to the D2 reader.
     */
    private fun readSubmissionText(context: Context, s: Submission): String? = try {
        val bytes = readCapped(submissionTextFile(context, s.id), MAX_SUBMISSION_TEXT_BYTES + 1)
        if (bytes == null || bytes.size > MAX_SUBMISSION_TEXT_BYTES) {
            null
        } else {
            val text = Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString()
            if (LauncherIngressCore.sha256Hex(text) == s.textSha256) text else null
        }
    } catch (e: Exception) {
        null
    }

    /** What a [submissionUpdate] body asks for. */
    sealed class SubmissionChange {
        object None : SubmissionChange()
        /** Rewrite the record as [next] once [beforeWrite] (its audit line) said yes; [dropText]: then delete its text. */
        class Rewrite(val next: Submission, val dropText: Boolean, val beforeWrite: () -> Boolean) : SubmissionChange()
    }

    /**
     * Phase 2: one submission, under this object's lock (the lock of
     * [submissionTransaction] too, so a decision, a read, a consume and a new
     * submission never interleave). [body] sees the record with expiry
     * applied (an expiry is persisted first, with its audit line), or null
     * when there is none, plus a reader of its text ([readSubmissionText]).
     * A rewrite keeps the id; its audit line comes first and a failed one
     * writes nothing (fail closed). Never throws: null on any I/O failure.
     */
    @Synchronized
    fun <T> submissionUpdate(
        context: Context,
        id: String,
        body: (cur: Submission?, text: () -> String?, now: Long) -> Pair<T, SubmissionChange>,
        onResult: (T, SubmissionWriteResult) -> T,
    ): T? {
        return try {
            val now = System.currentTimeMillis()
            val dir = runsDir(context)
            val stored = if (isSubmissionId(id) && lexists(dir)) readSubmissionFile(dir, id) else null
            val cur = if (stored == null) {
                null
            } else {
                val expired = applySubmissionExpiry(stored, now)
                if (expired != stored) afterExpired(context, writeExpired(dir, listOf(stored), now))
                expired
            }
            val (answer, change) = body(cur, { if (cur == null) null else readSubmissionText(context, cur) }, now)
            if (change !is SubmissionChange.Rewrite) return onResult(answer, SubmissionWriteResult.NOT_WRITTEN)
            val next = change.next
            if (cur == null || next.id != cur.id || next.principal != cur.principal || !isValidSubmission(next)) {
                return onResult(answer, SubmissionWriteResult.FAILED)
            }
            if (!change.beforeWrite()) return onResult(answer, SubmissionWriteResult.REFUSED_BY_AUDIT)
            try {
                ClosePawRunResults.writePrivateAtomic(submissionFile(ensureRunsDir(context), id), encodeSubmission(next))
            } catch (e: Exception) {
                Log.w(TAG, "submission update failed type=${e.javaClass.simpleName}")
                return onResult(answer, SubmissionWriteResult.FAILED)
            }
            if (change.dropText) runCatching { submissionTextFile(context, id).delete() }
            onResult(answer, SubmissionWriteResult.WRITTEN)
        } catch (e: Exception) {
            Log.w(TAG, "submission update transaction failed type=${e.javaClass.simpleName}")
            null
        }
    }

    /** Every submission (expiry applied and persisted, with its audit line), for the inbox and the reader's list. Null on failure. */
    @Synchronized
    fun allSubmissionsCurrent(context: Context): List<Submission>? = try {
        val dir = runsDir(context)
        if (!lexists(dir)) {
            emptyList()
        } else {
            val now = System.currentTimeMillis()
            val all = allSubmissions(dir)
            afterExpired(context, writeExpired(dir, all, now))
            all.map { applySubmissionExpiry(it, now) }
        }
    } catch (e: Exception) {
        Log.w(TAG, "submission list failed type=${e.javaClass.simpleName}")
        null
    }

    /**
     * Keeps one synchronous refusal of a verified caller (see "Denial
     * records"): one small atomic write after the same combined retention
     * prune as a new submission. Called from the launcher Provider's Binder
     * thread after the answer is decided; false (logged by type only) never
     * changes that answer. Never throws.
     */
    @Synchronized
    fun recordDenial(context: Context, d: Denial): Boolean {
        return try {
            if (!isValidDenial(d)) return false
            val dir = ensureRunsDir(context)
            if (lexists(submissionFile(dir, d.id))) return false
            val now = System.currentTimeMillis()
            // Same precondition: no room within the cap, no denial record (best effort; the answer is unchanged).
            if (!pruneSubmissionRecords(context, dir, allSubmissions(dir), allDenials(dir), now)) return false
            ClosePawRunResults.writePrivateAtomic(submissionFile(dir, d.id), encodeDenial(d))
            true
        } catch (e: Exception) {
            Log.w(TAG, "denial record not written type=${e.javaClass.simpleName}")
            false
        }
    }

    /** Every denial record, for the inbox and the reader's list. Null on failure. */
    @Synchronized
    fun allDenialsCurrent(context: Context): List<Denial>? = try {
        allDenials(runsDir(context))
    } catch (e: Exception) {
        Log.w(TAG, "denial list failed type=${e.javaClass.simpleName}")
        null
    }

    /** The denial record [id], or null (none, or not a denial). Never throws. */
    @Synchronized
    fun readDenial(context: Context, id: String): Denial? = try {
        if (!isSubmissionId(id)) null else readDenialFile(runsDir(context), id)
    } catch (e: Exception) {
        null
    }

    /** Read-only snapshot of pending IDs for presentation. Records are written atomically. */
    fun pendingSubmissionIds(context: Context): Set<String>? = try {
        val dir = runsDir(context)
        val now = System.currentTimeMillis()
        allSubmissions(dir).filter { applySubmissionExpiry(it, now).state == SUB_PENDING }.map { it.id }.toSet()
    } catch (e: Exception) {
        null
    }

    /** The output snapshot, cut to [maxBytes] (at most [MAX_OUTPUT_BYTES]) on a UTF-8 boundary, or null. */
    fun readOutput(context: Context, handle: String, maxBytes: Int): String? = try {
        if (!isValidHandle(handle)) {
            null
        } else {
            val cap = maxBytes.coerceIn(0, MAX_OUTPUT_BYTES)
            val bytes = readCapped(File(runsDir(context), outputFileName(handle)), cap + 4)
            if (bytes == null) null else utf8Prefix(bytes, cap)
        }
    } catch (e: Exception) {
        Log.w(TAG, "output read failed type=${e.javaClass.simpleName}")
        null
    }
}
