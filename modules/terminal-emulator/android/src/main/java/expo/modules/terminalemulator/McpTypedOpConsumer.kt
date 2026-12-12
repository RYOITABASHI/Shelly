package expo.modules.terminalemulator

import android.content.Context
import android.os.Build
import android.os.FileObserver
import android.os.Handler
import android.os.HandlerThread
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.SecureRandom
import org.json.JSONObject

/**
 * The ONLY consumer of `$HOME/.shelly-mcp-queue/typed-requests/` (PR 6,
 * headless typed ops; plan section (b2) and the 2026-11-15 addendum, Option 2).
 * Owned by McpServerSupervisor: one instance per wanted server with typed ops
 * on, bound to that server's bridge key; it runs whether the server was
 * started by the app or headless, because the script always routes run_agent
 * here and RN never reads this directory.
 *
 * Per request file (all on one HandlerThread, so requests are handled one at a
 * time):
 *  1. Claim: rename `typed-requests/<callId>.json` to
 *     `typed-requests/claimed/<callId>.json.<random>`. The rename is the
 *     single-consumer lock: a failed rename means someone else has it, and
 *     nothing else is touched. The random suffix means a second file with the
 *     same name can never replace a claimed one.
 *  2. Verify (McpTypedOpDecision.parseRequest = RN's verifyMcpRequest, MAC
 *     first). A file that fails is dropped without an answer, exactly as RN's
 *     processRequestFile does (it logs and deletes), plus an audit line.
 *  3. Decide (McpTypedOpDecision.decide, RN's order; the always-allow store is
 *     read only after every deny class) and finish with exactly one of:
 *     - refuse: one error result + audit line, claimed file deleted;
 *     - existing run (repeated requestId): one ok result, deleted;
 *     - execute: audit line (rule id, principal, op, target) BEFORE the launch
 *       — a failed audit write refuses instead — then McpRunLauncher (accepted
 *       ticket before the intent, no origin / tainted extras), one result,
 *       deleted;
 *     - hand off (no match, RN live): audit line, the single-use handoff token
 *       `handoffs/<callId>` (RN runs a typed op from requests/ only with it, so
 *       a same-uid copy of the signed file can never run twice), then the
 *       ORIGINAL file is moved from claimed/ into `requests/` without
 *       overwriting. One way: after the move this class never writes that
 *       request's result. If the move (or the token write) fails while the
 *       file is still in claimed/ and nothing is at the destination, the token
 *       is removed and the request refused with its own code `handoff_failed`
 *       (logcat + an `mcp_typed_op_handoff_failed` audit line carry the errno
 *       name) — never `not_attended`, which means nobody was there to approve;
 *       otherwise nothing is written (ambiguous = no second writer).
 *  A result file is created in place with O_EXCL and never replaces one (the
 *  script retries a torn read until its deadline). The handoff move is
 *  McpHandoffMove: renameat2(RENAME_NOREPLACE) (atomic, EEXIST = not handed
 *  off). It used to be Os.link + unlink, which SELinux refuses to apps on
 *  app_data_file, so every handoff on device failed (build 2964). Only where
 *  renameat2 is unavailable (API < 30, ENOSYS, EINVAL) it is lstat-absent then
 *  rename — a same-uid-only check-then-rename window; the moved file still
 *  needs a valid bridge-key MAC and the single-use handoff token before RN
 *  acts on it (see McpHandoffMove).
 *
 * Commit vs. retirement: the last re-check, the audit line, the ticket and the
 * intent happen inside [commitLock]; [stop] sets `stopped` and then takes
 * [commitLock], so once stop() returns no launch of this instance can start
 * (a stalled worker past the join timeout included).
 *
 * Orphans: claimed files older than 120 s (the script gave up after 100 s)
 * are deleted with an audit line and no result — never re-run — at start and
 * on each rescan. Younger ones are never touched.
 *
 * Epoch (plan Q-G): RN's queueEpoch is RN memory. Natively the epoch is this
 * instance: a token regeneration always stops the server (supervisor.stop)
 * and starts it with a new bridge key, which stops this consumer, waits for
 * the request in progress, clears typed-requests/, and starts a new one.
 * [isCurrent] (not stopped and still the supervisor's consumer) is checked at
 * step 3 and again right before the ticket is written.
 */
/**
 * [token]: the server's MCP token, only to verify the RN snapshot that lists
 * the Sidebar repos (put_file's allowed roots, as McpRawToolConsumer); null =
 * the home dir only.
 */
class McpTypedOpConsumer(context: Context, private val bridgeKey: String, private val token: String? = null) {
    companion object {
        private const val TAG = "McpTypedOpConsumer"
        private const val RESCAN_MS = 5_000L
        private const val STOP_JOIN_MS = 3_000L
        private const val MAX_REQUEST_BYTES = 64 * 1024
        private const val MAX_AGENT_BYTES = 1024 * 1024
        private const val MAX_POLICY_BYTES = 256 * 1024
        private const val HEARTBEAT_MAX_BYTES = 64
        private const val TOKEN_RE_SRC = "^[0-9a-f]{64}$"

        fun queueDir(context: Context): File = File(HomeInitializer.getHomeDir(context), ".shelly-mcp-queue")
        fun typedDir(context: Context): File = File(queueDir(context), "typed-requests")
        fun claimedDir(context: Context): File = File(typedDir(context), "claimed")
        fun handoffsDir(context: Context): File = File(queueDir(context), "handoffs")
        /** Lock-screen approvals for RN (McpLockScreenApproval.token), one per callId. */
        fun lockApprovalsDir(context: Context): File = File(queueDir(context), "lock-approvals")

        /**
         * Deletes every pending typed request and claimed file (token revoke /
         * new bridge key; the counterpart of RN's revokePendingMCPRequests for
         * requests/). Call only after the owning consumer stopped.
         */
        fun clearPending(context: Context) {
            try {
                for (dir in listOf(typedDir(context), claimedDir(context), handoffsDir(context), lockApprovalsDir(context))) {
                    val files = dir.listFiles() ?: continue
                    for (f in files) {
                        if (isRegular(f)) runCatching { Os.remove(f.path) }
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "clearing pending typed requests failed type=${e.javaClass.simpleName}")
            }
        }

        private fun lstatOrNull(f: File): android.system.StructStat? = try { Os.lstat(f.path) } catch (e: Exception) { null }
        private fun isRegular(f: File): Boolean = lstatOrNull(f)?.let { OsConstants.S_ISREG(it.st_mode) } ?: false
        private fun lexists(f: File): Boolean = lstatOrNull(f) != null

        /**
         * The device file system for McpHandoffMove (see its doc for the two
         * routes). renameat2 only on API 30+: below that bionic has no
         * renameat2 and the app seccomp filter may not allow the syscall.
         */
        internal val handoffFs = object : McpHandoffMove.Fs {
            override fun renameNoReplace(src: String, dst: String): Int {
                if (Build.VERSION.SDK_INT < 30) return McpHandoffMove.UNAVAILABLE
                return try {
                    ShellyJNI.renameNoReplace(src, dst)
                } catch (e: Throwable) {
                    // UnsatisfiedLinkError / ExceptionInInitializerError: no native route.
                    Log.w(TAG, "renameNoReplace unavailable type=${e.javaClass.simpleName}")
                    McpHandoffMove.UNAVAILABLE
                }
            }

            override fun exists(path: String): Boolean = try {
                Os.lstat(path)
                true
            } catch (e: android.system.ErrnoException) {
                e.errno != OsConstants.ENOENT
            } catch (e: Exception) {
                true
            }

            override fun rename(src: String, dst: String): Int = try {
                Os.rename(src, dst)
                0
            } catch (e: android.system.ErrnoException) {
                e.errno
            } catch (e: Exception) {
                McpHandoffMove.EIO
            }
        }

        fun agentsDir(context: Context): File = File(HomeInitializer.getHomeDir(context), ".shelly/agents")

        /**
         * `~/.shelly/agents/<id>.json` with a matching id and `enabled: true`,
         * else null (also on any read error). Shared with McpRunLauncher's
         * start-time check.
         */
        internal fun resolveAgentOnDisk(agentsDir: File, agentId: String): JSONObject? = try {
            val bytes = readRegular(File(agentsDir, "$agentId.json"), MAX_AGENT_BYTES)
            if (bytes == null) {
                null
            } else {
                val o = JSONObject(String(bytes, Charsets.UTF_8))
                if (o.opt("id") == agentId && o.opt("enabled") == true) o else null
            }
        } catch (e: Exception) {
            null
        }

        /** The STOP-ALL sentinel; true when it can't be checked. */
        internal fun haltedOnDisk(agentsDir: File): Boolean = try {
            lexists(File(agentsDir, ".halted"))
        } catch (e: Exception) {
            true
        }

        /** Step 7 for [agent] from `policy.json` (McpTypedOpPolicy); UNDECIDABLE on any error. */
        internal fun policyDecisionOnDisk(agentsDir: File, agent: JSONObject): McpTypedOpPolicy.Decision = try {
            val actions = McpTypedOpPolicy.declaredActions(agent)
            val policy = File(agentsDir, "policy.json")
            if (actions.isEmpty() || !lexists(policy)) {
                McpTypedOpPolicy.decide(actions, null)
            } else {
                val bytes = try { readRegular(policy, MAX_POLICY_BYTES) } catch (e: Exception) { null }
                if (bytes == null) {
                    McpTypedOpPolicy.decide(actions, null, policyUnreadable = true)
                } else {
                    McpTypedOpPolicy.decide(actions, String(bytes, Charsets.UTF_8))
                }
            }
        } catch (e: Exception) {
            McpTypedOpPolicy.Decision.UNDECIDABLE
        }

        /** `policy.json` as McpRunLauncher's start-time check sees it. */
        data class PolicyFile(
            /** SHA-256 hex of the bytes, or McpRunAuthorization.POLICY_ABSENT when it does not exist. */
            val pin: String,
            /** Missing, or only whitespace (RN: the empty policy). */
            val blank: Boolean,
            /** Not blank and not a `shelly.user-policy` document with `userPolicy.rules` (McpTypedOpPolicy.isMalformed). */
            val malformed: Boolean,
        )

        /** Null when it exists but can't be read (not regular, symlink, too big, I/O error). */
        internal fun policyFileOnDisk(agentsDir: File): PolicyFile? = try {
            val policy = File(agentsDir, "policy.json")
            if (!lexists(policy)) {
                PolicyFile(McpRunAuthorization.POLICY_ABSENT, blank = true, malformed = false)
            } else {
                readRegular(policy, MAX_POLICY_BYTES)?.let { b ->
                    val text = String(b, Charsets.UTF_8)
                    val pin = java.security.MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
                    PolicyFile(pin, blank = text.isBlank(), malformed = McpTypedOpPolicy.isMalformed(text))
                }
            }
        } catch (e: Exception) {
            null
        }

        /** At most [max] bytes of a regular, not symlinked file; null when missing / not regular / larger. */
        private fun readRegular(f: File, max: Int): ByteArray? {
            val st = lstatOrNull(f) ?: return null
            if (!OsConstants.S_ISREG(st.st_mode) || st.st_size > max) return null
            val fd = Os.open(f.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
            // A stream over a FileDescriptor does not own it on Android: closing
            // the stream leaves the fd open, so close it here (as IngressAuditWriter).
            try {
                FileInputStream(fd).use { input ->
                    val buf = ByteArray(max + 1)
                    var n = 0
                    while (n < buf.size) {
                        val r = input.read(buf, n, buf.size - n)
                        if (r < 0) break
                        n += r
                    }
                    if (n > max) return null
                    return buf.copyOf(n)
                }
            } finally {
                runCatching { Os.close(fd) }
            }
        }
    }

    private val app: Context = context.applicationContext
    private val home: File = HomeInitializer.getHomeDir(app)
    private val typedDir = typedDir(app)
    private val claimedDir = claimedDir(app)
    private val requestsDir = File(queueDir(app), "requests")
    private val resultsDir = File(queueDir(app), "results")
    private val heartbeatFile = File(queueDir(app), "bridge-heartbeat")
    private val handoffsDir = handoffsDir(app)
    private val lockApprovalsDir = lockApprovalsDir(app)
    /** Held across the final re-check → audit → ticket → intent; see the class doc. */
    private val commitLock = Any()

    private inline fun <T> commit(block: () -> T): T = synchronized(commitLock) {
        synchronized(IngressHaltCoordinator.lock, block)
    }
    private val agentsDir = File(home, ".shelly/agents")
    private val random = SecureRandom()

    /**
     * callIds this instance accepted (one per bridge key), each kept until its
     * signed request can no longer be fresh — never evicted by count; full of
     * live entries = new requests are dropped (McpReplayGuard). Handler thread only.
     */
    private val seen = McpReplayGuard()

    @Volatile private var stopped = false
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var observer: FileObserver? = null
    @Volatile private var scanQueued = false

    fun hasKey(key: String): Boolean = key == bridgeKey

    /** The native epoch: false once stopped or replaced. */
    fun isCurrent(): Boolean = !stopped && McpServerSupervisor.isCurrentTypedOpConsumer(this)

    // ── Lifecycle ─────────────────────────────────────────────────────────

    @Synchronized
    fun start() {
        if (stopped || thread != null) return
        try {
            ensurePrivateDir(typedDir)
            ensurePrivateDir(claimedDir)
        } catch (e: Exception) {
            Log.w(TAG, "typed-requests dir not usable type=${e.javaClass.simpleName}; consumer not started")
            return
        }
        val t = HandlerThread("ShellyMcpTypedOps").also { it.start() }
        val h = Handler(t.looper)
        thread = t
        handler = h
        observer = startObserver()
        h.post { sweepOrphans() }
        requestScan()
        h.postDelayed(object : Runnable {
            override fun run() {
                if (stopped) return
                sweepOrphans()
                scanNow()
                h.postDelayed(this, RESCAN_MS)
            }
        }, RESCAN_MS)
        McpRunGuarantor.scanInBackground(app)
        Log.i(TAG, "started")
    }

    /**
     * Stops watching, drops queued work and waits (bounded) for the request in
     * progress. [clearPending]: also delete every pending typed request (new
     * bridge key / token revoke); skipped when the worker did not finish in
     * time (the sweep resolves what is left).
     */
    fun stop(clearPending: Boolean) {
        stopped = true
        // Barrier: wait for a launch already committing (it re-checked before
        // `stopped` flipped); none can begin after this returns.
        synchronized(commitLock) { }
        // An in-flight env-secret job may still finish and write its result.
        runCatching { envSecretExecutor.shutdown() }
        val t: HandlerThread? = synchronized(this) {
            stopped = true
            runCatching { observer?.stopWatching() }
            observer = null
            handler?.removeCallbacksAndMessages(null)
            handler = null
            val th = thread
            thread = null
            th
        }
        var finished = true
        if (t != null) {
            t.quitSafely()
            if (Thread.currentThread() !== t) {
                runCatching { t.join(STOP_JOIN_MS) }
                finished = !t.isAlive
            }
        }
        // Requests waiting for RN after the foreground step: the epoch ended,
        // answer `revoked` (RN's answer) — only once the worker is gone, so the
        // poll can no longer hand one off. Otherwise just remove the overlays
        // (each also removes itself after its wait).
        if (finished) {
            revokeForegroundWaits()
        } else {
            for (w in foregroundWaits.values) closeForeground(w)
            for (w in lockWaits.values) closeLock(w)
        }
        if (clearPending) IngressHaltCoordinator.revokeEpoch(app)
        if (clearPending && finished) McpTypedOpConsumer.clearPending(app)
        Log.i(TAG, "stopped clearPending=$clearPending finished=$finished")
    }

    private fun startObserver(): FileObserver? = try {
        // inotify can drop events; the periodic rescan (RESCAN_MS) covers that.
        val mask = FileObserver.CREATE or FileObserver.MOVED_TO or FileObserver.CLOSE_WRITE
        val o = if (Build.VERSION.SDK_INT >= 29) {
            object : FileObserver(typedDir, mask) {
                override fun onEvent(event: Int, path: String?) = onDirEvent(event, path)
            }
        } else {
            @Suppress("DEPRECATION")
            object : FileObserver(typedDir.absolutePath, mask) {
                override fun onEvent(event: Int, path: String?) = onDirEvent(event, path)
            }
        }
        o.startWatching()
        o
    } catch (e: Exception) {
        Log.w(TAG, "typed-requests observer not started (the periodic rescan still runs) type=${e.javaClass.simpleName}")
        null
    }

    private fun onDirEvent(event: Int, path: String?) {
        if (path != null && McpTypedOpDecision.REQUEST_FILE_RE.matches(path)) requestScan()
    }

    private fun requestScan() {
        if (stopped || scanQueued) return
        val h = synchronized(this) { handler } ?: return
        scanQueued = true
        h.post {
            scanQueued = false
            scanNow()
        }
    }

    // ── Scan, claim, sweep ────────────────────────────────────────────────

    private fun scanNow() {
        if (stopped || !IngressHaltCoordinator.reconcile(app)) return
        val names = try { typedDir.list() } catch (e: Exception) { null } ?: return
        for (name in names.sorted()) {
            if (stopped) return
            if (!McpTypedOpDecision.REQUEST_FILE_RE.matches(name)) continue
            val claimed = claim(name) ?: continue
            try {
                process(name, claimed)
            } catch (e: Throwable) {
                // The durable claim is settled by reconciliation without replay.
                Log.w(TAG, "typed request failed type=${e.javaClass.simpleName}")
                IngressHaltCoordinator.recoverClaim(app, claimed.name)
            }
        }
    }

    /** rename(typed-requests/X, claimed/X.<rand>): the lock. Null = not ours. */
    private fun claim(name: String): File? {
        val source = File(typedDir, name)
        if (!isRegular(source)) return null
        val bytes = ByteArray(8).also { random.nextBytes(it) }
        val target = File(claimedDir, "$name.${bytes.joinToString("") { "%02x".format(it) }}")
        return try {
            Os.rename(source.path, target.path)
            target
        } catch (e: Exception) {
            null
        }
    }

    private fun sweepOrphans() {
        if (!IngressHaltCoordinator.reconcile(app)) return
        val now = System.currentTimeMillis()
        val claimed = try { claimedDir.listFiles() } catch (e: Exception) { null }
        for (f in claimed ?: emptyArray()) {
            val st = lstatOrNull(f) ?: continue
            if (!McpTypedOpDecision.isOrphan(st.st_mtime * 1000L, now)) continue
            // Still waiting for a decision (the lock-screen prompt may stay up to 5 min).
            if (waitingClaimedPaths().contains(f.path) || IngressHaltCoordinator.hasClaim(f.name)) continue
            audit("mcp_typed_op_dropped", null, null, "orphan")
            runCatching { Os.remove(f.path) }
        }
        // Unconsumed handoff tokens past the client's wait: useless, removed (no audit; no request).
        val tokens = try { handoffsDir.listFiles() } catch (e: Exception) { null }
        for (f in tokens ?: emptyArray()) {
            val st = lstatOrNull(f) ?: continue
            if (McpTypedOpDecision.isOrphan(st.st_mtime * 1000L, now)) runCatching { Os.remove(f.path) }
        }
        // Lock-screen approvals RN never consumed, past any request's approval deadline.
        val approvals = try { lockApprovalsDir.listFiles() } catch (e: Exception) { null }
        for (f in approvals ?: emptyArray()) {
            val st = lstatOrNull(f) ?: continue
            val mtime = st.st_mtime * 1000L
            if (mtime > 0L && now - mtime > McpInstallOpDecision.PRE_APPROVAL_MS + McpTypedOpDecision.ORPHAN_AGE_MS) runCatching { Os.remove(f.path) }
        }
    }

    private fun waitingClaimedPaths(): Set<String> =
        (foregroundWaits.values.map { it.claimed.path } + lockWaits.values.map { it.claimed.path }).toSet()

    // ── One request ───────────────────────────────────────────────────────

    private fun process(name: String, claimed: File) {
        val now = System.currentTimeMillis()
        // put_file carries its content inline (base64), so its request may be
        // larger; every other tool keeps MAX_REQUEST_BYTES (checked after parsing).
        val bytes = try { readRegular(claimed, maxOf(MAX_REQUEST_BYTES, PutFileCore.MAX_REQUEST_BYTES)) } catch (e: Exception) { null }
        val text = bytes?.let { String(it, Charsets.UTF_8) }
        val parsed = if (text == null) {
            McpTypedOpDecision.Parsed.Drop("bad_request")
        } else {
            McpTypedOpDecision.parseRequest(text, name, bridgeKey, now) { seen.isSeen(it) }
        }
        val request = when (parsed) {
            is McpTypedOpDecision.Parsed.Drop -> {
                // RN's processRequestFile: unauthenticated / stale / replayed
                // files are dropped without an answer.
                Log.w(TAG, "dropped typed request file (${parsed.reason})")
                audit("mcp_typed_op_dropped", null, null, parsed.reason)
                delete(claimed)
                return
            }
            is McpTypedOpDecision.Parsed.Ok -> parsed.request
        }
        if (bytes != null && bytes.size > MAX_REQUEST_BYTES && request.tool != PutFileCore.OP) {
            Log.w(TAG, "dropped typed request file (too large)")
            audit("mcp_typed_op_dropped", null, request.principal, "bad_request")
            delete(claimed)
            return
        }
        if (!seen.admit(request.callId, request.receivedAtMs, now)) {
            // Every remembered callId is still inside its validity window:
            // forgetting one would make its captured request replayable, so
            // this one is not run (fail closed, unanswered like a replay).
            Log.w(TAG, "dropped typed request file (replay set full)")
            audit("mcp_typed_op_dropped", null, request.principal, "replay_capacity")
            delete(claimed)
            return
        }
        // Answered already (e.g. a copy of an answered file): never a second writer.
        if (lexists(resultFile(request.callId))) {
            audit("mcp_typed_op_dropped", null, request.principal, "replay")
            delete(claimed)
            return
        }
        if (!commit { isCurrent() && IngressHaltCoordinator.accept(app, request, claimed) }) {
            delete(claimed)
            return
        }
        // put_stream_feed (StreamFeedCore, C7) has its own decision; everything
        // else is run_agent's (an unknown tool is refused there at ARGS).
        if (request.tool == StreamFeedCore.OP) {
            processStreamFeed(request, name, claimed, now)
            return
        }
        // put_file (PutFileCore, RS-2): its own decision; a rule or a tap.
        if (request.tool == PutFileCore.OP) {
            processPutFile(request, name, claimed, now)
            return
        }
        // apply_staged_env_secret (StagedEnvSecretCore): its own decision, rule only.
        if (request.tool == StagedEnvSecretCore.OP) {
            processEnvSecret(request, name, claimed, now)
            return
        }
        // put_agent_definition (AgentDefinitionCore): coarse checks here, then RN decides and executes.
        if (request.tool == AgentDefinitionCore.OP) {
            processAgentDefinition(request, name, claimed, now)
            return
        }
        // The launcher submission reader (phase 2 D2) is answered here, never handed to RN.
        if (request.tool in LauncherSubmissionCore.READER_OPS) {
            processSubmissionReader(request, claimed)
            return
        }
        // read_terminal_output while RN is not live (McpNativeReadDecision; phase B-1).
        if (request.tool in McpNativeReadDecision.OPS) {
            processNativeRead(request, claimed)
            return
        }
        // service_control / request_pipeline_refire (ServiceControlDecision; phase A).
        if (request.tool in ServiceControlDecision.OPS) {
            processServiceOp(request, name, claimed, now)
            return
        }
        // update_delivery_script / update_pipeline_config (McpInstallOpDecision; phase B-2)
        // and stage_install (with the foreground-for-approval step).
        if (request.tool in McpInstallOpDecision.OPS) {
            processInstallOp(request, name, claimed, now)
            return
        }
        // "Skip all approvals" is read once, as an ApprovalSwitchCore token,
        // when the decision reaches it (after every deny class and a rule
        // miss); the launch then runs only through that token (execute).
        var approveAllToken: Long? = null
        val decisionSteps = object : McpTypedOpDecision.Steps by steps {
            override fun approveAllOn(): Boolean {
                approveAllToken = try { ApprovalSwitches.approveAllToken(app) } catch (e: Exception) { null }
                return approveAllToken != null
            }
        }
        when (val outcome = McpTypedOpDecision.decide(request, decisionSteps, now)) {
            is McpTypedOpDecision.Outcome.Refuse -> {
                refuse(request, claimed, outcome.refusal, outcome.agentId, outcome.taint)
            }
            is McpTypedOpDecision.Outcome.Existing -> {
                writeResult(request.callId, McpTypedOpDecision.existingResult(outcome.ticket, outcome.agentId))
                delete(claimed)
                Log.i(TAG, "run_agent requestId repeated; answered with the existing run")
            }
            is McpTypedOpDecision.Outcome.Execute -> execute(request, claimed, outcome, if (outcome.approveAll) approveAllToken else null)
            is McpTypedOpDecision.Outcome.Handoff -> handOff(request, name, claimed, outcome.agentId)
        }
    }

    /** [detail]: for an Execute whose launch did not happen, which check stopped it (McpTypedOpDecision.launchFailureDetail), audited only. */
    private fun refuse(request: McpTypedOpDecision.Request, claimed: File, r: McpTypedOpDecision.Refusal, agentId: String?, taint: Boolean, detail: String? = null) {
        audit(if (taint) "ingress_tainted_refused" else "mcp_typed_op_refused", agentId, request.principal, r.code, detail)
        writeResult(request.callId, McpTypedOpDecision.errorResult(r))
        delete(claimed)
        Log.i(TAG, "run_agent refused (" + r.code + (if (detail != null) "/" + detail else "") + ")")
    }

    /**
     * [approveAllToken]: for an [McpTypedOpDecision.Outcome.Execute.approveAll]
     * outcome, the ApprovalSwitchCore token taken when the decision read the
     * switch; null otherwise. A "Skip all approvals" launch runs entirely
     * inside ApprovalSwitches.withApproveAllToken, so a switch OFF / STOP-ALL
     * / switch write after the decision refuses it (nothing written, nothing
     * sent). Lock order: commitLock -> ApprovalSwitchCore -> McpRunTickets,
     * the same switch -> tickets order as the launcher ingress.
     */
    private fun execute(request: McpTypedOpDecision.Request, claimed: File, x: McpTypedOpDecision.Outcome.Execute, approveAllToken: Long?) {
        if (x.approveAll && approveAllToken == null) {
            refuse(request, claimed, McpTypedOpDecision.APPROVE_ALL_WITHDRAWN, x.agentId, false)
            return
        }
        val handle = newHandle()
        var refusal: McpTypedOpDecision.Refusal? = null
        var taint = false
        // Step 7 as the last re-check saw it, for the approve_all audit line.
        var step7Undecidable = x.step7Undecidable
        // beforeWrite runs under McpRunTickets' lock after the requestId and
        // busy checks: the last re-check of everything the rule match relied
        // on, then the audit line — the launch happens only if it was written.
        // What authorized this launch, re-checked by the launcher under the
        // ticket lock and again when the service starts the run.
        val grant = McpTypedOpDecision.launchGrant(
            x, request.principal, request.receivedAtMs,
            policyPinOnDisk = if (x.approveAll && x.step7Undecidable) policyFileOnDisk(agentsDir(app))?.pin else null,
            actionRulePin = if (x.approveAll) null else McpRunLauncher.actionRule(app, request.principal, x.target, x.bind)?.actionPolicyPin,
        )
        // The launcher's own reason when it, not the recheck, stopped the launch (audit only).
        var launcherDenied: String? = null
        val result = commit {
            if (!IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.TICKETED, ticket = handle)) return
            underApproveAll(approveAllToken) {
                McpRunLauncher.launch(app, x.agentId, handle, request.principal, x.requestId, grant, onLaunchDenied = { launcherDenied = it }) {
                    refusal = recheck(request.principal, x) { step7Undecidable = true }
                    if (refusal?.code == "tainted") taint = true
                    // The epoch once more, last, under commitLock (stop() waits on it).
                    if (refusal == null && !isCurrent()) refusal = McpTypedOpDecision.REVOKED
                    // The client stops waiting at the signed deadline: never launch after it.
                    if (refusal == null && McpTypedOpDecision.isExpired(request.receivedAtMs, System.currentTimeMillis())) {
                        refusal = McpTypedOpDecision.EXPIRED
                    }
                    if (refusal == null &&
                        !IngressAuditWriter.appendNativeMcpLine(app, "mcp_typed_op_executing", x.agentId, request.principal, if (x.approveAll) "approve_all" else null, x.ruleId, x.target, step7 = if (x.approveAll && step7Undecidable) "undecidable" else null)
                    ) {
                        refusal = McpTypedOpDecision.AUDIT_FAILED
                    }
                    refusal == null
                }
            } ?: run {
                // The token no longer holds: nothing was written or sent.
                refusal = McpTypedOpDecision.APPROVE_ALL_WITHDRAWN
                McpRunLauncher.Result.Refused
            }
        }
        when (result) {
            McpRunLauncher.Result.Started -> {
                writeResult(request.callId, McpTypedOpDecision.startedResult(handle, x.agentId, x.requestId))
                delete(claimed)
                if (x.approveAll) Log.i(TAG, "run_agent ${x.agentId} auto-approved once (approveAllWithoutAsking${if (step7Undecidable) ", step 7 undecidable" else ""}); started headless")
                else Log.i(TAG, "always-allow rule ${x.ruleId} matched; run_agent started headless")
            }
            is McpRunLauncher.Result.Existing -> {
                writeResult(request.callId, McpTypedOpDecision.existingResult(result.ticket, x.agentId))
                delete(claimed)
            }
            McpRunLauncher.Result.Busy -> refuse(request, claimed, McpTypedOpDecision.BUSY, x.agentId, false)
            McpRunLauncher.Result.BackoffRefused -> refuse(request, claimed, McpTypedOpDecision.BACKOFF_ACTIVE, x.agentId, false)
            McpRunLauncher.Result.Refused -> refuse(
                request, claimed, refusal ?: McpTypedOpDecision.LAUNCH_FAILED, x.agentId, taint,
                McpTypedOpDecision.launchFailureDetail(x.approveAll, x.step7Undecidable, refusal != null, launcherDenied),
            )
            McpRunLauncher.Result.Failed -> refuse(
                request, claimed, McpTypedOpDecision.LAUNCH_FAILED, x.agentId, false,
                McpTypedOpDecision.launchFailureDetail(x.approveAll, x.step7Undecidable, false, launcherDenied),
            )
        }
    }

    /**
     * Runs [launch] as is for a rule match ([token] null), or for a "Skip all
     * approvals" launch only while its token still holds (ApprovalSwitchCore:
     * switch on, STOP-ALL off, no switch write since the decision). Null =
     * the token no longer holds; [launch] did not run.
     */
    private fun underApproveAll(token: Long?, launch: () -> McpRunLauncher.Result): McpRunLauncher.Result? =
        if (token == null) launch() else ApprovalSwitches.withApproveAllToken(app, token, launch)

    /**
     * Null when the request may still run exactly as matched. A switch launch
     * tolerates step 7 UNDECIDABLE (reported through [onUndecidable]);
     * POLICY_DENIED refuses every launch.
     */
    private fun recheck(
        principal: String,
        x: McpTypedOpDecision.Outcome.Execute,
        onUndecidable: () -> Unit = {},
    ): McpTypedOpDecision.Refusal? {
        if (!isCurrent()) return McpTypedOpDecision.REVOKED
        if (!steps.typedOpsOn()) return McpTypedOpDecision.DISABLED
        val agent = steps.resolveAgent(x.agentId) ?: return McpTypedOpDecision.UNKNOWN_AGENT
        if (steps.halted()) return McpTypedOpDecision.HALTED
        if (steps.tainted(x.agentId)) return McpTypedOpDecision.TAINTED
        // Only a rule-based launch can be an action consent; a switch launch
        // (no rule) always takes the conservative step 7 below.
        val approved = x.ruleId != null && steps.actionRule(principal, x.target, x.bind) == x.ruleId
        if (!approved) when (steps.step7(agent)) {
            McpTypedOpPolicy.Decision.POLICY_DENIED -> return McpTypedOpDecision.POLICY_DENIED
            McpTypedOpPolicy.Decision.UNDECIDABLE -> if (x.approveAll) onUndecidable() else return McpTypedOpDecision.TARGET_CHANGED
            McpTypedOpPolicy.Decision.CLEARABLE -> Unit
        }
        val bind = try { McpAgentBinding.bindingHash(agent) } catch (e: Exception) { null }
        if (bind != x.bind) return McpTypedOpDecision.TARGET_CHANGED
        // A switch launch has no rule to re-match: the switch itself is
        // re-checked by underApproveAll's token around the whole launch.
        if (!approved && !x.approveAll && steps.matchRule(principal, x.target, x.bind) != x.ruleId) return McpTypedOpDecision.TARGET_CHANGED
        return null
    }

    private fun handOff(
        request: McpTypedOpDecision.Request,
        name: String,
        claimed: File,
        agentId: String?,
        feed: Boolean = false,
        svc: ServiceControlDecision.Args? = null,
        install: Boolean = false,
        envSecret: String? = null,
        agentDef: Boolean = false,
        putFile: Boolean = false,
    ) {
        val dest = File(requestsDir, name)
        val token = File(handoffsDir, request.callId)
        // The line first: a line without a move is harmless, a move without a line is not.
        when {
            svc != null -> svcAudit(svc.op, request.principal, svc, "handed_off")
            install -> installAudit(request, "handed_off")
            envSecret != null -> envSecretAudit(request.principal, "handed_off", envSecret)
            putFile -> putFileAudit(request.principal, "handed_off")
            feed -> feedAudit(request.principal, "handed_off")
            agentDef -> IngressAuditWriter.appendNativeMcpLine(app, "mcp_typed_op_handed_off", agentId, request.principal, null, event = "mcp_put_agent_definition")
            else -> audit("mcp_typed_op_handed_off", agentId, request.principal, null)
        }
        val result = commit {
            if (!isCurrent() || !IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.HANDOFF)) return
            if (writeHandoffToken(token, request.callId)) McpHandoffMove.move(claimed.path, dest.path, handoffFs) else null
        }
        if (result is McpHandoffMove.Result.Moved) {
            // One way: from here on RN alone answers this request.
            Log.i(TAG, "${request.tool} handed to RN (no rule match) route=${result.route}")
            return
        }
        // Its own code and errno, never `not_attended` (that hid this on device, build 2964).
        val why = McpHandoffMove.failureCode(result)
        val errno = (result as? McpHandoffMove.Result.Failed)?.errno ?: -1
        val route = (result as? McpHandoffMove.Result.Failed)?.route ?: "-"
        Log.w(TAG, "handoff move failed code=$why errno=$errno route=$route")
        when {
            svc != null -> svcAudit(svc.op, request.principal, svc, "handoff_failed")
            install -> installAudit(request, "handoff_failed")
            envSecret != null -> envSecretAudit(request.principal, "handoff_failed", envSecret)
            putFile -> putFileAudit(request.principal, "handoff_failed")
            feed -> feedAudit(request.principal, "handoff_failed")
            agentDef -> IngressAuditWriter.appendNativeMcpLine(app, "mcp_typed_op_handoff_failed", agentId, request.principal, why, event = "mcp_put_agent_definition")
            else -> audit("mcp_typed_op_handoff_failed", agentId, request.principal, why)
        }
        val refusal = McpHandoffMove.refusalAfterFailure(lexists(claimed), lexists(dest))
        if (refusal != null) {
            // Still ours and not in RN's queue: refuse instead (and void the token).
            runCatching { Os.remove(token.path) }
            when {
                // The handoff_failed line was just written: answer without a second one.
                svc != null -> svcAnswer(request, claimed, ServiceControlDecision.errorResult(
                    ServiceControlDecision.Refusal(refusal.code, ServiceControlDecision.HANDOFF_FAILED_MESSAGE)))
                install -> svcAnswer(request, claimed, McpInstallOpDecision.errorResult(
                    McpInstallOpDecision.Refusal(refusal.code, McpInstallOpDecision.HANDOFF_FAILED_MESSAGE)))
                feed -> feedRefuse(request, claimed, refusal)
                agentDef -> {
                    // The handoff_failed line was just written: answer without a second one.
                    writeResult(request.callId, AgentDefinitionCore.errorResult(refusal))
                    delete(claimed)
                }
                putFile -> putFileRefuse(request, claimed, refusal, audited = true)
                else -> refuse(request, claimed, refusal, agentId, false)
            }
        } else {
            Log.w(TAG, "handoff state unknown; not answering (no second writer)")
        }
    }

    // ── put_stream_feed (StreamFeedCore / StreamFeedStore; C7) ────────────

    private fun processStreamFeed(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        when (val outcome = StreamFeedCore.decide(request, feedSteps, now)) {
            is StreamFeedCore.Outcome.Refuse -> feedRefuse(request, claimed, outcome.refusal)
            is StreamFeedCore.Outcome.Execute -> feedExecute(request, claimed, outcome)
            StreamFeedCore.Outcome.Handoff -> handOff(request, name, claimed, null, feed = true)
        }
    }

    private fun feedRefuse(request: McpTypedOpDecision.Request, claimed: File, r: McpTypedOpDecision.Refusal) {
        feedAudit(request.principal, r.code)
        writeResult(request.callId, StreamFeedCore.errorResult(r))
        delete(claimed)
        Log.i(TAG, "put_stream_feed refused (${r.code})")
    }

    /**
     * A rule matched: under [commitLock] re-check the epoch, the setting, the
     * deadline and that the same rule still matches, then store (the store
     * re-checks STOP-ALL and writes the `storing` audit line before the
     * write; previous feed kept on any failure).
     */
    private fun feedExecute(request: McpTypedOpDecision.Request, claimed: File, x: StreamFeedCore.Outcome.Execute) {
        val put: Any = commit {
            if (!IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.STARTED)) return
            when {
                !isCurrent() -> StreamFeedCore.REVOKED
                !feedSteps.typedOpsOn() -> StreamFeedCore.DISABLED
                McpTypedOpDecision.isExpired(request.receivedAtMs, System.currentTimeMillis()) -> StreamFeedCore.EXPIRED
                feedSteps.matchRule(request.principal) != x.ruleId -> StreamFeedCore.TARGET_CHANGED
                else -> StreamFeedStore.put(app, x.feed, request.principal, request.receivedAtMs + McpTypedOpDecision.MAX_REQUEST_AGE_MS)
            }
        }
        when (put) {
            is StreamFeedStore.PutResult.Stored -> {
                writeResult(request.callId, StreamFeedCore.storedResult(put.sha256, put.bytes, put.receivedAt))
                delete(claimed)
                Log.i(TAG, "always-allow rule ${x.ruleId} matched; stream feed stored headless bytes=${put.bytes}")
            }
            // The store wrote its own audit line for these.
            is StreamFeedStore.PutResult.Refused -> {
                writeResult(request.callId, StreamFeedCore.errorResult(put.refusal))
                delete(claimed)
                Log.i(TAG, "put_stream_feed not stored (${put.refusal.code})")
            }
            is McpTypedOpDecision.Refusal -> feedRefuse(request, claimed, put)
            else -> feedRefuse(request, claimed, StreamFeedCore.STORE_FAILED)
        }
    }

    private val feedSteps = object : StreamFeedCore.Steps {
        override fun typedOpsOn(): Boolean = steps.typedOpsOn()
        override fun epochCurrent(): Boolean = isCurrent()
        // Strict (only ENOENT is "off"), unlike haltedOnDisk.
        override fun halted(): Boolean = StreamFeedStore.haltedStrict(app)
        override fun matchRule(principal: String): String? = try {
            McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(app).rules, principal, StreamFeedCore.OP, StreamFeedCore.TARGET, null)?.id
        } catch (e: Exception) {
            null
        }
        override fun rnLive(): Boolean = steps.rnLive()
    }

    private fun feedAudit(principal: String?, code: String) {
        if (!IngressAuditWriter.appendStreamFeedLine(app, principal, code, null, null, null)) {
            Log.w(TAG, "audit line not written (${IngressAuditWriter.STREAM_FEED_KIND} $code)")
        }
    }

    // ── put_file (PutFileCore / PutFileStore; RS-2) ──────────────────────

    private fun processPutFile(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        val roots = PutFileStore.allowedRoots(app, token)
        when (val outcome = PutFileCore.decide(request, putFileSteps(roots), now)) {
            is PutFileCore.Outcome.Refuse -> putFileRefuse(request, claimed, outcome.refusal)
            is PutFileCore.Outcome.Existing -> {
                val r = outcome.remembered
                putFileAudit(request.principal, "existing")
                writeResult(request.callId, PutFileCore.writtenResult(r.pathSha256, r.sha256, r.bytes, r.requestId, existing = true))
                delete(claimed)
                Log.i(TAG, "put_file requestId repeated; answered with the earlier result")
            }
            is PutFileCore.Outcome.Execute -> putFileExecute(request, claimed, outcome, roots)
            PutFileCore.Outcome.Handoff -> handOff(request, name, claimed, null, putFile = true)
        }
    }

    private fun putFileRefuse(request: McpTypedOpDecision.Request, claimed: File, r: McpTypedOpDecision.Refusal, audited: Boolean = false) {
        if (!audited) putFileAudit(request.principal, r.code)
        writeResult(request.callId, PutFileCore.errorResult(r))
        delete(claimed)
        Log.i(TAG, "put_file refused (${r.code})")
    }

    /**
     * A rule matched. Under [commitLock] the request is marked started, then
     * the store writes in the fixed order (temp file → provenance record →
     * rename), calling back here right before the record and before the
     * rename to re-check the epoch, the setting, the signed deadline and that
     * the same rule still matches the same real directory.
     */
    private fun putFileExecute(request: McpTypedOpDecision.Request, claimed: File, x: PutFileCore.Outcome.Execute, roots: List<String>) {
        val deadline = request.receivedAtMs + McpTypedOpDecision.MAX_REQUEST_AGE_MS
        val target = x.resolved.target
        val put: Any = commit {
            if (!IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.STARTED)) return
            Log.i(TAG, "always-allow rule ${x.ruleId} matched put_file")
            PutFileStore.write(app, x.args, x.resolved.realPath, roots, request.principal, request.callId, deadline) {
                when {
                    !isCurrent() -> PutFileCore.REVOKED
                    !steps.typedOpsOn() -> PutFileCore.DISABLED
                    McpTypedOpDecision.isExpired(request.receivedAtMs, System.currentTimeMillis()) -> PutFileCore.EXPIRED
                    target == null || matchPutFileRule(request.principal, target) != x.ruleId -> PutFileCore.TARGET_CHANGED
                    else -> null
                }
            }
        }
        // The store wrote the outcome line itself.
        val json = when (put) {
            is PutFileStore.WriteResult.Written -> PutFileCore.writtenResult(put.pathSha256, put.sha256, put.bytes, x.args.requestId, existing = false)
            is PutFileStore.WriteResult.Existing -> put.remembered.let { PutFileCore.writtenResult(it.pathSha256, it.sha256, it.bytes, it.requestId, existing = true) }
            is PutFileStore.WriteResult.Refused -> PutFileCore.errorResult(put.refusal)
            else -> PutFileCore.errorResult(PutFileCore.WRITE_FAILED)
        }
        writeResult(request.callId, json)
        delete(claimed)
        Log.i(TAG, "put_file headless done (${if (put is PutFileStore.WriteResult.Refused) put.refusal.code else "ok"})")
    }

    private fun matchPutFileRule(principal: String, target: String): String? = try {
        McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(app).rules, principal, PutFileCore.OP, target, null)?.id
    } catch (e: Exception) {
        null
    }

    private fun putFileSteps(roots: List<String>) = object : PutFileCore.Steps {
        override fun typedOpsOn(): Boolean = steps.typedOpsOn()
        override fun epochCurrent(): Boolean = isCurrent()
        // Strict (only ENOENT is "off"), as put_stream_feed.
        override fun halted(): Boolean = StreamFeedStore.haltedStrict(app)
        override fun resolve(path: String): Any = PutFileStore.resolve(app, path, roots)
        override fun existing(principal: String, requestId: String): PutFileCore.Remembered? = PutFileStore.existing(app, principal, requestId)
        override fun landed(r: PutFileCore.Remembered, realPath: String): Boolean = PutFileStore.retryAnswers(app, r, realPath)
        override fun matchRule(principal: String, target: String): String? = matchPutFileRule(principal, target)
        override fun rnLive(): Boolean = steps.rnLive()
    }

    private fun putFileAudit(principal: String?, code: String) {
        if (!IngressAuditWriter.appendPutFileLine(app, principal, code, null, null, null)) {
            Log.w(TAG, "audit line not written (${IngressAuditWriter.PUT_FILE_KIND} $code)")
        }
    }

    // ── apply_staged_env_secret (StagedEnvSecretCore / StagedEnvSecretStore) ──

    private fun processEnvSecret(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        when (val outcome = StagedEnvSecretCore.decide(request, envSecretSteps, now)) {
            is StagedEnvSecretCore.Outcome.Refuse -> envSecretRefuse(request, claimed, outcome.refusal, outcome.name)
            is StagedEnvSecretCore.Outcome.Execute -> envSecretExecute(request, claimed, outcome)
            is StagedEnvSecretCore.Outcome.Handoff -> handOff(request, name, claimed, null, envSecret = outcome.name)
        }
    }

    private fun envSecretRefuse(request: McpTypedOpDecision.Request, claimed: File, r: McpTypedOpDecision.Refusal, envName: String?) {
        envSecretAudit(request.principal, r.code, envName)
        writeResult(request.callId, StagedEnvSecretCore.errorResult(r))
        delete(claimed)
        Log.i(TAG, "apply_staged_env_secret refused (${r.code})")
    }

    /**
     * A rule matched. Under [commitLock] the request is marked started; the
     * store then re-checks STOP-ALL, the deadline, the epoch, the setting and
     * that the same rule still matches right before the rename (it writes the
     * `applying` line first). The Codex check runs after the write, outside
     * the commit lock (stop() never waits on it), and its result is part of
     * this request's one answer.
     */
    private fun envSecretExecute(request: McpTypedOpDecision.Request, claimed: File, x: StagedEnvSecretCore.Outcome.Execute) {
        val started = commit {
            IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.STARTED)
        }
        if (!started) return
        envSecretAudit(request.principal, "always_allowed", x.args.name)
        Log.i(TAG, "always-allow rule ${x.ruleId} matched apply_staged_env_secret ${x.args.name}")
        val deadline = request.receivedAtMs + McpTypedOpDecision.MAX_REQUEST_AGE_MS
        // The write and the Codex check (up to ~200 s) run off the handler thread so
        // other typed ops and stop() are not blocked. The row stays STARTED (and the
        // claimed file is skipped by the orphan sweep via hasClaim) until
        // writeResult -> IngressHaltCoordinator.complete.
        val job = Runnable {
            val json = try {
                StagedEnvSecretStore.applyAndVerify(app, x.args, request.principal, deadline) {
                    synchronized(commitLock) {
                        when {
                            !isCurrent() -> StagedEnvSecretCore.REVOKED
                            !envSecretSteps.typedOpsOn() -> StagedEnvSecretCore.DISABLED
                            envSecretSteps.matchRule(request.principal, x.args.name) != x.ruleId -> StagedEnvSecretCore.TARGET_CHANGED
                            else -> null
                        }
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "env secret job failed type=${e.javaClass.simpleName}")
                StagedEnvSecretCore.errorResult(StagedEnvSecretCore.WRITE_FAILED)
            }
            writeResult(request.callId, json)
            delete(claimed)
        }
        try {
            envSecretExecutor.execute(job)
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            // stop() shut the executor down: nothing was written.
            writeResult(request.callId, StagedEnvSecretCore.errorResult(StagedEnvSecretCore.REVOKED))
            delete(claimed)
        }
    }

    /** One worker for apply_staged_env_secret jobs; shut down (not awaited) by stop(). */
    private val envSecretExecutor: java.util.concurrent.ExecutorService =
        java.util.concurrent.Executors.newSingleThreadExecutor { r ->
            Thread(r, "ShellyEnvSecret").also { it.isDaemon = true }
        }

    private val envSecretSteps = object : StagedEnvSecretCore.Steps {
        override fun typedOpsOn(): Boolean = steps.typedOpsOn()
        override fun epochCurrent(): Boolean = isCurrent()
        // Strict (only ENOENT is "off"), as put_stream_feed.
        override fun halted(): Boolean = StreamFeedStore.haltedStrict(app)
        override fun matchRule(principal: String, name: String): String? = try {
            McpAlwaysAllowStore.findMatch(
                McpAlwaysAllowStore.read(app).rules, principal, StagedEnvSecretCore.OP, StagedEnvSecretCore.target(name), null,
            )?.id
        } catch (e: Exception) {
            null
        }
        override fun rnLive(): Boolean = steps.rnLive()
    }

    private fun envSecretAudit(principal: String?, code: String, envName: String?) {
        if (!IngressAuditWriter.appendEnvSecretLine(app, principal, code, envName)) {
            Log.w(TAG, "audit line not written (${IngressAuditWriter.ENV_SECRET_KIND} $code)")
        }
    }

    // ── put_agent_definition (AgentDefinitionCore) ────────────────────────
    // Native only refuses or hands off; RN matches rules, shows the dialog and executes.

    private fun processAgentDefinition(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        when (val outcome = AgentDefinitionCore.decide(request, agentDefSteps, now)) {
            is AgentDefinitionCore.Outcome.Refuse -> agentDefRefuse(request, claimed, outcome.refusal, outcome.agentId)
            is AgentDefinitionCore.Outcome.Handoff -> handOff(request, name, claimed, outcome.agentId, agentDef = true)
        }
    }

    private fun agentDefRefuse(request: McpTypedOpDecision.Request, claimed: File, r: McpTypedOpDecision.Refusal, agentId: String?) {
        if (!IngressAuditWriter.appendNativeMcpLine(app, "mcp_typed_op_refused", agentId, request.principal, r.code, event = "mcp_put_agent_definition")) {
            Log.w(TAG, "audit line not written (mcp_typed_op_refused ${r.code})")
        }
        writeResult(request.callId, AgentDefinitionCore.errorResult(r))
        delete(claimed)
        Log.i(TAG, "put_agent_definition refused (${r.code})")
    }

    private val agentDefSteps = object : AgentDefinitionCore.Steps {
        override fun typedOpsOn(): Boolean = steps.typedOpsOn()
        override fun epochCurrent(): Boolean = isCurrent()
        // Strict (only ENOENT is "off"), as put_stream_feed.
        override fun halted(): Boolean = StreamFeedStore.haltedStrict(app)
        override fun rnLive(): Boolean = steps.rnLive()
    }

    // ── Launcher submission reader (LauncherSubmissionCore; phase 2 D2) ───

    /**
     * get / list / mark-consumed: the shared stage order (setting → arguments
     * → epoch → STOP-ALL), no always-allow and no approval; then, under
     * [commitLock] and again under the record lock, the epoch, the setting,
     * STOP-ALL and the signed deadline once more before anything is returned
     * or written. One result, the claimed file deleted. Never the text in a
     * log or audit line.
     */
    private fun processSubmissionReader(request: McpTypedOpDecision.Request, claimed: File) {
        val result = commit {
            when (val outcome = LauncherSubmissionCore.decideReader(request, readerSteps)) {
                is LauncherSubmissionCore.ReaderOutcome.Refuse ->
                    // Every reader answer is audited; a refusal whose line could not be written is audit_failed.
                    if (LauncherSubmissions.auditRefusal(app, request.tool, request.principal, outcome.id, outcome.refusal.code)) {
                        LauncherSubmissionCore.errorResult(outcome.refusal)
                    } else {
                        LauncherSubmissionCore.errorResult(LauncherSubmissionCore.AUDIT_FAILED)
                    }
                is LauncherSubmissionCore.ReaderOutcome.Proceed -> LauncherSubmissions.answerReader(app, request.principal, outcome.args) {
                    when {
                        !isCurrent() -> LauncherSubmissionCore.REVOKED
                        !readerSteps.typedOpsOn() -> LauncherSubmissionCore.DISABLED
                        readerSteps.halted() -> LauncherSubmissionCore.HALTED
                        McpTypedOpDecision.isExpired(request.receivedAtMs, System.currentTimeMillis()) -> LauncherSubmissionCore.EXPIRED
                        else -> null
                    }
                }
            }
        }
        writeResult(request.callId, result)
        delete(claimed)
        Log.i(TAG, "${request.tool} answered")
    }

    private val readerSteps = object : LauncherSubmissionCore.ReaderSteps {
        override fun typedOpsOn(): Boolean = steps.typedOpsOn()
        override fun epochCurrent(): Boolean = isCurrent()
        // Strict (only ENOENT is "off"; any other lstat failure is STOP-ALL), as put_stream_feed.
        override fun halted(): Boolean = StreamFeedStore.haltedStrict(app)
    }

    // ── read_terminal_output (McpNativeReadDecision, phase B-1) ──────────

    /**
     * The transcript straight from the native session registry: no approval,
     * no handoff, no audit line (RN writes none for reads). One result, the
     * claimed file deleted. Never the text in a log line.
     */
    private fun processNativeRead(request: McpTypedOpDecision.Request, claimed: File) {
        val result = McpNativeReadDecision.answerTerminal(request.args, nativeReadSteps)
        writeResult(request.callId, result)
        delete(claimed)
        Log.i(TAG, "${request.tool} answered natively")
    }

    private val nativeReadSteps = object : McpNativeReadDecision.Steps {
        // RN's settings.mcpReadTerminalEnabled: the wanted server's switch and
        // the Keystore mirror (McpAutostartStore; missing / unreadable = OFF).
        override fun readTerminalOn(): Boolean = try {
            McpServerSupervisor.readTerminalWanted() && (McpAutostartStore.read(app)?.readTerminal == true)
        } catch (e: Exception) {
            false
        }

        override fun epochCurrent(): Boolean = isCurrent()

        // The registry is a plain map the module also touches; read one entry.
        override fun transcript(sessionId: String, maxLines: Int): String? {
            val session = synchronized(TerminalSessionService.sessionRegistry) {
                TerminalSessionService.sessionRegistry[sessionId]
            } ?: return null
            return session.getTranscriptText(maxLines)
        }
    }

    // ── service_control / request_pipeline_refire (ServiceControlDecision) ──

    /**
     * RN's ladder without RN (see ServiceControlDecision): a refusal or
     * `not_attended` is answered here; a rule / "Skip all approvals" match
     * runs here after RN's re-checks (under [commitLock], so once stop()
     * returns nothing of this instance runs); the dialog case is handed to RN
     * only while it is live. Same result JSON and audit codes as RN.
     */
    private fun processServiceOp(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        val outcome = try {
            ServiceControlDecision.decide(request, svcSteps, now)
        } catch (e: Exception) {
            // RN's catch around the ladder: native_error (with the checked fields).
            val a = ServiceControlDecision.validate(request.tool, request.args) as? ServiceControlDecision.Args
            ServiceControlDecision.Outcome.Refuse(nativeErrorFor(request.tool), a, audit = a != null)
        }
        when (outcome) {
            is ServiceControlDecision.Outcome.Refuse -> svcRefuse(request, claimed, outcome.refusal, outcome.args, outcome.audit)
            is ServiceControlDecision.Outcome.Execute -> svcExecute(request, claimed, outcome)
            is ServiceControlDecision.Outcome.Handoff -> handOff(request, name, claimed, null, svc = outcome.args)
        }
    }

    private fun nativeErrorFor(tool: String) = ServiceControlDecision.Refusal(
        "native_error",
        if (tool == ServiceControlDecision.OP_PIPELINE_REFIRE) ServiceControlDecision.REFIRE_NATIVE_ERROR else ServiceControlDecision.SERVICE_NATIVE_ERROR,
    )

    /**
     * RN's refuse(): with checked arguments, a request whose epoch ended
     * meanwhile is answered (and audited) as `revoked`; then one line with the
     * code, the error result, the claimed file deleted.
     */
    private fun svcRefuse(
        request: McpTypedOpDecision.Request,
        claimed: File,
        r: ServiceControlDecision.Refusal,
        args: ServiceControlDecision.Args?,
        auditIt: Boolean = true,
    ) {
        val refusal = if (args != null && r.code != "revoked" && !isCurrent()) {
            ServiceControlDecision.Refusal("revoked", ServiceControlDecision.REVOKED_ERROR)
        } else {
            r
        }
        if (auditIt) svcAudit(request.tool, request.principal, args, refusal.code)
        svcAnswer(request, claimed, ServiceControlDecision.errorResult(refusal))
        Log.i(TAG, "${request.tool} refused (${refusal.code})")
    }

    private fun svcAnswer(request: McpTypedOpDecision.Request, claimed: File, json: String) {
        writeResult(request.callId, json)
        delete(claimed)
    }

    private fun svcExecute(request: McpTypedOpDecision.Request, claimed: File, x: ServiceControlDecision.Outcome.Execute) {
        val a = x.args
        // RN writes the stage line before its execute().
        svcAudit(a.op, request.principal, a, x.auditCode)
        if (x.via == ServiceControlDecision.Via.RULE) Log.i(TAG, "always-allow rule ${x.ruleId} matched ${a.op} ${a.target}")
        else Log.i(TAG, "${a.op} ${a.target} auto-approved once (approveAllWithoutAsking)")
        // A Refusal goes through svcRefuse (audited); a String is the final answer (its lines are written).
        val answer = synchronized(commitLock) {
            val refusal = synchronized(IngressHaltCoordinator.lock) {
                ServiceControlDecision.recheck(request, x, svcSteps, System.currentTimeMillis()).also {
                    if (it == null && !IngressHaltCoordinator.begin(app, request.callId, IngressHaltCoordinator.State.STARTED)) return
                }
            }
            refusal ?: when (a) {
                is ServiceControlDecision.Args.Service -> runService(request, a)
                is ServiceControlDecision.Args.Refire -> runRefire(request, a)
            }
        }
        when (answer) {
            is ServiceControlDecision.Refusal -> svcRefuse(request, claimed, answer, a)
            is String -> {
                svcAnswer(request, claimed, answer)
                Log.i(TAG, "${a.op} answered headless")
            }
            else -> svcRefuse(request, claimed, nativeErrorFor(a.op), a)
        }
    }

    /** RN's execute() for service_control after the re-checks. Refusal or the final result JSON. */
    private fun runService(request: McpTypedOpDecision.Request, a: ServiceControlDecision.Args.Service): Any {
        val raw = try {
            ManagedServiceSupervisor.control(app, a.action, a.serviceId, request.principal)
        } catch (e: Exception) {
            Log.w(TAG, "service_control native call failed type=${e.javaClass.simpleName}")
            return nativeErrorFor(a.op)
        }
        if (!isCurrent()) return ServiceControlDecision.Refusal("revoked", ServiceControlDecision.REVOKED_ERROR)
        val st = ServiceControlDecision.parseServiceResult(raw, a.serviceId)
            ?: return ServiceControlDecision.Refusal("native_error", ServiceControlDecision.SERVICE_STATE_UNREADABLE)
        // The supervisor wrote the start / stop outcome line; status gets one here.
        if (a.action == "status") svcAudit(a.op, request.principal, a, "status")
        return ServiceControlDecision.serviceResult(a.action, st)
    }

    /** RN's execute() for request_pipeline_refire after the re-checks. */
    private fun runRefire(request: McpTypedOpDecision.Request, a: ServiceControlDecision.Args.Refire): Any {
        val raw = try {
            McpPipelineRefire.request(app, a.pipelineId, request.principal)
        } catch (e: Exception) {
            Log.w(TAG, "request_pipeline_refire native call failed type=${e.javaClass.simpleName}")
            return nativeErrorFor(a.op)
        }
        if (!isCurrent()) return ServiceControlDecision.Refusal("revoked", ServiceControlDecision.REVOKED_ERROR)
        val parsed = ServiceControlDecision.parseRefireResult(raw.code, raw.requestId)
            ?: return ServiceControlDecision.Refusal("native_error", ServiceControlDecision.REFIRE_OUTCOME_UNREADABLE)
        if (!ServiceControlDecision.isRefireAccepted(parsed.code)) return ServiceControlDecision.refireRefusal(a.pipelineId, parsed.code)
        svcAudit(a.op, request.principal, a, parsed.code, parsed.requestId)
        return ServiceControlDecision.refireResult(a.pipelineId, parsed)
    }

    /** The op's own line (`mcp_service_control` / `mcp_pipeline_refire`), as RN writes it. */
    private fun svcAudit(op: String, principal: String?, args: ServiceControlDecision.Args?, code: String, requestId: String? = null) {
        val ok = when (args) {
            is ServiceControlDecision.Args.Service ->
                IngressAuditWriter.appendServiceControlDrainLine(app, principal, args.action, args.serviceId, code)
            is ServiceControlDecision.Args.Refire ->
                IngressAuditWriter.appendPipelineRefireLine(app, principal, args.pipelineId, code, requestId)
            null -> if (op == ServiceControlDecision.OP_PIPELINE_REFIRE) {
                IngressAuditWriter.appendPipelineRefireLine(app, principal, null, code, null)
            } else {
                IngressAuditWriter.appendServiceControlDrainLine(app, principal, null, null, code)
            }
        }
        if (!ok) Log.w(TAG, "audit line not written ($op $code)")
    }

    // ── update_delivery_script / update_pipeline_config (McpInstallOpDecision) ──

    /**
     * RN's ladder up to its tap (see McpInstallOpDecision): a refusal, the
     * pre-approval timeout or `not_attended` is answered here with RN's result
     * JSON and audit line. APK staging and script replacement use native
     * approval and execution. Pipeline config retains the RN handoff.
     */
    private fun processInstallOp(request: McpTypedOpDecision.Request, name: String, claimed: File, now: Long) {
        if (request.tool == McpInstallOpDecision.OP_STAGE_INSTALL || request.tool == McpInstallOpDecision.OP_DELIVERY_SCRIPT) {
            try {
                startNativeWrite(request, name, claimed)
            } catch (e: Exception) {
                Log.w(TAG, "native write presentation failed type=${e.javaClass.simpleName}")
                IngressHaltCoordinator.recoverClaim(app, claimed.name)
            }
            return
        }
        val outcome = try {
            McpInstallOpDecision.decide(request, installSteps, now)
        } catch (e: Exception) {
            Log.w(TAG, "${request.tool} decision failed type=${e.javaClass.simpleName}")
            null
        }
        when (outcome) {
            is McpInstallOpDecision.Outcome.Answer -> installAnswer(request, claimed, outcome)
            McpInstallOpDecision.Outcome.Handoff -> handOff(request, name, claimed, null, install = true)
            is McpInstallOpDecision.Outcome.Foreground -> startForeground(request, name, claimed, outcome.waitUntilMs)
            is McpInstallOpDecision.Outcome.LockScreen -> startLockScreen(request, name, claimed, outcome.waitUntilMs)
            // Not returned by decide().
            McpInstallOpDecision.Outcome.Wait -> IngressHaltCoordinator.recoverClaim(app, claimed.name)
            null -> IngressHaltCoordinator.recoverClaim(app, claimed.name)
        }
    }

    private fun startNativeWrite(request: McpTypedOpDecision.Request, name: String, claimed: File) {
        val deadline = request.receivedAtMs + McpInstallOpDecision.PRE_APPROVAL_MS
        val id = request.callId
        val foregroundBlocker = installSteps.foregroundBlocker()
        val unlocked = foregroundBlocker != McpInstallOpDecision.FG_LOCKED
        val path = if (unlocked) "native_unlocked" else "native_lock_screen"
        fun answer(code: String, message: String, blocker: String? = null) = synchronized(IngressHaltCoordinator.lock) {
            if (!IngressHaltCoordinator.hasClaim(claimed.name)) return@synchronized
            val event = when (code) {
                "presentation_unavailable" -> "foreground_failed"
                "approval_expired" -> "timeout"
                "user_denied" -> "denied"
                else -> code
            }
            nativeInstallAudit(request, path, event, code, blocker)
            // The MCP text adapter forwards the error message and code.
            val clientMessage = if (blocker == null) message else "$message ($blocker)"
            val result = JSONObject(McpInstallOpDecision.errorResult(McpInstallOpDecision.Refusal(code, clientMessage)))
            if (blocker != null) result.put("blocker", blocker)
            svcAnswer(request, claimed, result.toString())
        }

        if (!isCurrent()) return answer("revoked", McpInstallOpDecision.REVOKED_ERROR)
        if (!installSteps.execOn()) return answer("disabled", McpInstallOpDecision.EXEC_DISABLED_ERROR)
        McpInstallOpDecision.validate(request.tool, request.args)?.let { return installAnswer(
            request, claimed, McpInstallOpDecision.Outcome.Answer(it.code, McpInstallOpDecision.refusalResult(request.tool, it)),
        ) }
        if (System.currentTimeMillis() >= deadline) return answer("approval_expired", "approval expired")
        if (!IngressHaltCoordinator.acquire(app, id, deadline, path)) {
            return if (System.currentTimeMillis() >= deadline) answer("approval_expired", "approval expired")
                else answer("presentation_unavailable", "approval could not be presented", "slot_busy")
        }
        val lease = IngressHaltCoordinator.leaseFor(id) ?: return
        IngressHaltCoordinator.onClose(id) { IngressHaltCoordinator.teardown(id, lease = lease) }
        val blocker = if (unlocked) foregroundBlocker else installSteps.lockScreenBlocker()
        if (blocker != null) {
            answer("presentation_unavailable", "approval could not be presented", blocker)
            IngressHaltCoordinator.teardown(id, lease = lease)
            return
        }
        val h = synchronized(this) { handler }
        if (h == null) {
            IngressHaltCoordinator.teardown(id, lease = lease)
            return answer("revoked", McpInstallOpDecision.REVOKED_ERROR)
        }

        Thread({
            try {
                presentNativeWrite(request, name, claimed, deadline, path, unlocked, lease, h, ::answer)
            } catch (e: Exception) {
                try {
                    answer("presentation_unavailable", "approval could not be presented", "start_failed")
                } finally {
                    IngressHaltCoordinator.closeNativePresentation(id, lease)
                }
            }
        }, "ShellyMcpWritePresentation").start()
    }

    private fun presentNativeWrite(
        request: McpTypedOpDecision.Request,
        name: String,
        claimed: File,
        deadline: Long,
        path: String,
        unlocked: Boolean,
        lease: String,
        h: Handler,
        reply: (String, String, String?) -> Unit,
    ) {
        val id = request.callId
        fun answer(code: String, message: String, blocker: String? = null) = reply(code, message, blocker)
        val args = request.args.toString()
        val expected = request.args.opt("expectedSha256") as? String
        val generation = StageInstall.currentGeneration()
        if (!isCurrent() || !IngressHaltCoordinator.owns(id)) return
        val prepareBy = minOf(deadline, System.currentTimeMillis() + McpInstallOpDecision.FOREGROUND_WAIT_MS)
        val isApk = request.tool == McpInstallOpDecision.OP_STAGE_INSTALL
        val resolved = if (isApk) StageInstall.resolvePath(app, request.args.getString("path"), prepareBy)
            else mapOf("path" to request.args.getString("stagedPath"), "sha256" to requireNotNull(expected))
        val target = resolved["path"]
        val digest = resolved["sha256"]
        if (target == null || digest == null || (expected != null && expected != digest)) {
            when {
                System.currentTimeMillis() >= deadline -> answer("approval_expired", "approval expired")
                resolved["code"] == "timeout" -> answer("presentation_unavailable", "approval could not be presented", "preparation_timeout")
                else -> answer("invalid_path", "APK could not be resolved or its digest did not match")
            }
            IngressHaltCoordinator.teardown(id, lease = lease)
            return
        }
        fun closeEntry(entry: McpLockScreenPrompt.Entry) {
            IngressHaltCoordinator.closing(id, lease)
            McpLockScreenPrompt.close(app, entry) { IngressHaltCoordinator.teardown(id, lease = lease) }
        }
        val confirmBy = android.os.SystemClock.elapsedRealtime() + McpLockScreenApproval.CONFIRM_MS
        val entry = synchronized(IngressHaltCoordinator.lock) {
            if (!isCurrent() || IngressHaltCoordinator.halted(app) || !IngressHaltCoordinator.owns(id)) null
            else McpLockScreenPrompt.nativeWrite(app, request, target, digest, deadline, confirmBy, unlocked)?.also {
                IngressHaltCoordinator.onClose(id) { closeEntry(it) }
                it.onInstallerShown = { closeEntry(it) }
            }
        }
        if (entry == null) {
            answer("presentation_unavailable", "approval could not be presented", "start_failed")
            IngressHaltCoordinator.teardown(id, lease = lease)
            return
        }

        fun close() = closeEntry(entry)
        nativeInstallAudit(request, path, "approval_requested")
        if (unlocked) {
            val overlay = McpApprovalForeground.show(
                app, System.currentTimeMillis() + McpLockScreenApproval.CONFIRM_MS,
                McpApprovalForeground.Destination.Native(McpLockScreenApprovalActivity::class.java, entry.handle, confirmBy),
                canPresent = { !entry.closed && IngressHaltCoordinator.owns(id) },
            )
            McpApprovalForeground.hide(overlay)
            if (overlay == null) {
                answer("presentation_unavailable", "approval could not be presented", "start_failed")
                close()
                return
            }
        }

        fun executionGate(start: Boolean): String? {
            if (IngressHaltCoordinator.halted(app)) return IngressHaltCoordinator.STOP_ALL
            if (!isCurrent()) return "revoked"
            if (System.currentTimeMillis() >= deadline) return "approval_expired"
            if (!installSteps.execOn()) return "disabled"
            if (entry.closed || entry.machine.state(System.currentTimeMillis()) != McpLockScreenApproval.State.APPROVED) {
                return "approval_mismatch"
            }
            val bytes = readRegular(claimed, MAX_REQUEST_BYTES) ?: return "revoked"
            val binding = McpTypedOpDecision.parseRequest(String(bytes, Charsets.UTF_8), name, bridgeKey, request.receivedAtMs) { false }
            val current = (binding as? McpTypedOpDecision.Parsed.Ok)?.request ?: return "approval_mismatch"
            if (request.args.toString() != args || current.args.toString() != args ||
                current.copy(args = request.args) != request) return "approval_mismatch"
            return IngressHaltCoordinator.nativeExecutionGate(app, request, lease, start)
        }

        fun execute() {
            val resultDeadline = minOf(
                System.currentTimeMillis() + 150_000L, request.receivedAtMs + 450_000L,
            )
            Thread({
                try {
                    if (!isApk) {
                        val result = McpNativeDeliveryScript.replace(app, target, digest, request.args.getLong("expectedBytes")) {
                            executionGate(true)
                        }
                        val code = result.optString("code")
                        if (code.isNotEmpty()) {
                            answer(code, result.getString("error"))
                        } else {
                            nativeInstallAudit(request, path, result.getString("status"))
                            svcAnswer(request, claimed, JSONObject().put("ok", true).put("data", result).toString())
                        }
                        return@Thread
                    }
                    val install = StageInstall.install(
                        app, target, digest, expected, resultDeadline, generation,
                        nativeGate = ::executionGate, onSession = { entry.installerSessionId = it },
                    )
                    val sessionId = install["sessionId"] as? Int
                    if (sessionId == null) {
                        val code = install["code"] as? String ?: "staging_failed"
                        answer(code, "could not stage the APK")
                    } else {
                        while (isCurrent()) {
                            val result = StageInstall.result(app, sessionId)
                            val status = result["status"]
                            val elapsed = System.currentTimeMillis() >= resultDeadline
                            if (status == "success" || status == "failure" || elapsed) {
                                val outcome = if (!elapsed || status == "success" || status == "failure") result
                                    else mapOf("status" to if (status == "user_action_required") status else "timeout")
                                val data = JSONObject(outcome - "at" - "message").put("sessionId", sessionId)
                                if (status == "failure") data.put("message", "APK installation failed")
                                nativeInstallAudit(request, path, data.getString("status"))
                                svcAnswer(request, claimed, JSONObject().put("ok", true).put("data", data).toString())
                                break
                            }
                            Thread.sleep(McpLockScreenApproval.POLL_MS)
                        }
                    }
                } catch (e: Exception) {
                    answer("native_error", if (isApk) "could not stage the APK or read its install result"
                        else "could not update the delivery script")
                } finally {
                    close()
                }
            }, "ShellyMcpWriteExecution").start()
        }

        val poll = object : Runnable {
            private var reported = false

            override fun run() {
                if (entry.closed || !IngressHaltCoordinator.owns(id)) return
                val state = entry.machine.state(System.currentTimeMillis())
                if (entry.confirmed && !reported) {
                    reported = true
                    nativeInstallAudit(request, path, if (unlocked) "foregrounded" else "lock_screen_shown")
                }
                when (state) {
                    McpLockScreenApproval.State.APPROVED -> {
                        nativeInstallAudit(request, path, if (unlocked) "approved" else "lock_screen_approved")
                        execute()
                        return
                    }
                    McpLockScreenApproval.State.DENIED -> {
                        if (!unlocked) nativeInstallAudit(request, path, "lock_screen_denied")
                        answer("user_denied", "denied by user")
                        close()
                        return
                    }
                    McpLockScreenApproval.State.EXPIRED -> {
                        answer("approval_expired", "approval expired")
                        close()
                        return
                    }
                    else -> Unit
                }
                val failure = McpLockScreenApproval.presentationBlocker(
                    entry.confirmed, entry.visible && !entry.lost,
                    !entry.lost && state == McpLockScreenApproval.State.AUTHENTICATING,
                    android.os.SystemClock.elapsedRealtime() >= confirmBy,
                )
                if (failure != null) {
                    answer("presentation_unavailable", "approval could not be presented", failure)
                    close()
                } else {
                    val now = android.os.SystemClock.elapsedRealtime()
                    val delay = if (reported) McpInstallOpDecision.FOREGROUND_POLL_MS
                        else minOf(McpInstallOpDecision.FOREGROUND_POLL_MS, (confirmBy - now).coerceAtLeast(0))
                    h.postDelayed(this, delay)
                }
            }
        }
        h.post(poll)
    }

    private fun nativeInstallAudit(
        request: McpTypedOpDecision.Request, path: String, event: String, reason: String? = null, blocker: String? = null,
    ) {
        if (!IngressAuditWriter.appendNativeWriteApproval(app, request, event, path, reason, blocker)) {
            Log.w(TAG, "native approval audit write failed")
        }
    }

    /** RN's refusal / timeout / `not_attended` answer, with its audit line(s). */
    private fun installAnswer(request: McpTypedOpDecision.Request, claimed: File, outcome: McpInstallOpDecision.Outcome.Answer) {
        outcome.foregroundFailure?.let { installAudit(request, "foreground_failed", it) }
        installAudit(request, outcome.auditCode)
        val (extra, result) = McpInstallOpDecision.afterAudit(request.tool, outcome, isCurrent())
        if (extra != null) installAudit(request, extra)
        svcAnswer(request, claimed, result)
        Log.i(TAG, "${request.tool} answered natively (${outcome.auditCode}${outcome.foregroundFailure?.let { " after foreground_failed $it" } ?: ""})")
    }

    // ── Foreground for approval (McpApprovalForeground; owner decision 2026-11-29) ──

    /** A request waiting for RN after Shelly was brought to the front. Handler thread only (plus [stop]). */
    private class ForegroundWait(
        val request: McpTypedOpDecision.Request,
        val name: String,
        val claimed: File,
        val waitUntilMs: Long,
        val overlay: McpApprovalForeground.Handle,
        val lease: String,
        var rnLiveSinceMs: Long? = null,
    )

    private val foregroundWaits = java.util.concurrent.ConcurrentHashMap<String, ForegroundWait>()

    /**
     * RN is not live and the phone is interactive, unlocked and Shelly may draw
     * overlays (McpInstallOpDecision.decide): show the overlay, start the
     * activity, then poll the heartbeat on this thread (other typed requests
     * are not held up) until afterForeground() hands off or answers.
     */
    private fun startForeground(request: McpTypedOpDecision.Request, name: String, claimed: File, waitUntilMs: Long) {
        if (!IngressHaltCoordinator.acquire(app, request.callId, request.receivedAtMs + McpInstallOpDecision.PRE_APPROVAL_MS)) {
            IngressHaltCoordinator.refusePresentation(app, request.callId)
            return
        }
        val lease = IngressHaltCoordinator.leaseFor(request.callId) ?: return
        val overlay = try {
            McpApprovalForeground.show(
                app, waitUntilMs,
                canPresent = { IngressHaltCoordinator.owns(request.callId) },
                onFailureTeardown = { IngressHaltCoordinator.teardown(request.callId, lease = lease) },
            )
        } catch (e: Exception) {
            Log.w(TAG, "${request.tool} foreground failed type=${e.javaClass.simpleName}")
            null
        }
        if (overlay == null) {
            IngressHaltCoordinator.closing(request.callId)
            installAnswer(request, claimed, McpInstallOpDecision.notAttended(request.tool, McpInstallOpDecision.FG_START_FAILED))
            return
        }
        installAudit(request, "foregrounded")
        Log.i(TAG, "${request.tool} needs the tap: Shelly brought to the front, waiting for RN")
        val w = ForegroundWait(request, name, claimed, waitUntilMs, overlay, lease)
        foregroundWaits[request.callId] = w
        IngressHaltCoordinator.onClose(request.callId) {
            foregroundWaits.remove(request.callId, w)
            closeForeground(w)
        }
        pollForeground(w)
    }

    private fun closeForeground(w: ForegroundWait) {
        McpApprovalForeground.hide(w.overlay) { IngressHaltCoordinator.teardown(w.request.callId, lease = w.lease) }
    }

    private fun pollForeground(w: ForegroundWait) {
        if (stopped || !IngressHaltCoordinator.owns(w.request.callId)) return
        val now = System.currentTimeMillis()
        if (w.rnLiveSinceMs == null && steps.rnLive()) w.rnLiveSinceMs = now
        val outcome = try {
            McpInstallOpDecision.afterForeground(w.request, installSteps, now, w.waitUntilMs, w.rnLiveSinceMs)
        } catch (e: Exception) {
            Log.w(TAG, "${w.request.tool} foreground poll failed type=${e.javaClass.simpleName}")
            null
        }
        if (outcome == McpInstallOpDecision.Outcome.Wait) {
            val h = synchronized(this) { handler }
            if (h != null && h.postDelayed({ pollForeground(w) }, McpInstallOpDecision.FOREGROUND_POLL_MS)) return
            // No thread to poll on (stopping): stop() answers what is left.
            return
        }
        if (foregroundWaits.remove(w.request.callId) == null) return
        try {
            if (outcome != McpInstallOpDecision.Outcome.Handoff) IngressHaltCoordinator.closing(w.request.callId)
            when (outcome) {
                is McpInstallOpDecision.Outcome.Answer -> installAnswer(w.request, w.claimed, outcome)
                McpInstallOpDecision.Outcome.Handoff -> handOff(w.request, w.name, w.claimed, null, install = true)
                else -> IngressHaltCoordinator.recoverClaim(app, w.claimed.name)
            }
        } catch (e: Exception) {
            Log.w(TAG, "approval finalization failed type=${e.javaClass.simpleName}")
            IngressHaltCoordinator.recoverClaim(app, w.claimed.name)
        } finally {
            closeForeground(w)
        }
    }

    /** stop(): the epoch ended while requests waited (for RN or a lock-screen decision) — RN's answer is `revoked`. */
    private fun revokeForegroundWaits() {
        for (callId in foregroundWaits.keys.toList()) {
            val w = foregroundWaits.remove(callId) ?: continue
            closeForeground(w)
            runCatching {
                installAudit(w.request, "revoked")
                svcAnswer(w.request, w.claimed, McpInstallOpDecision.revokedResult())
            }
        }
        for (callId in lockWaits.keys.toList()) {
            val w = lockWaits.remove(callId) ?: continue
            closeLock(w)
            runCatching {
                installAudit(w.request, "revoked")
                svcAnswer(w.request, w.claimed, McpInstallOpDecision.revokedResult())
            }
        }
    }

    // -- Lock-screen approval (McpLockScreenApproval / McpLockScreenPrompt; owner decision 2026-11-29) --

    private class LockWait(
        val request: McpTypedOpDecision.Request,
        val name: String,
        val claimed: File,
        val waitUntilMs: Long,
        val entry: McpLockScreenPrompt.Entry,
        val lease: String,
    )

    private val lockWaits = java.util.concurrent.ConcurrentHashMap<String, LockWait>()

    /**
     * Locked (or screen off), RN not live, notifications and the full-screen
     * intent allowed (McpInstallOpDecision.decide): post the full-screen
     * prompt, then poll its decision on this thread until afterLockScreen()
     * hands off (approved after the keyguard was dismissed), answers RN's
     * `denied`, or gives up at the wait's end.
     */
    private fun startLockScreen(request: McpTypedOpDecision.Request, name: String, claimed: File, waitUntilMs: Long) {
        if (!IngressHaltCoordinator.acquire(app, request.callId, request.receivedAtMs + McpInstallOpDecision.PRE_APPROVAL_MS)) {
            IngressHaltCoordinator.refusePresentation(app, request.callId)
            return
        }
        val lease = IngressHaltCoordinator.leaseFor(request.callId) ?: return
        val entry = try {
            McpLockScreenPrompt.open(app, request, waitUntilMs)
        } catch (e: Exception) {
            Log.w(TAG, "${request.tool} lock-screen prompt failed type=${e.javaClass.simpleName}")
            null
        }
        if (entry == null) {
            IngressHaltCoordinator.teardown(request.callId, lease = lease)
            installAnswer(request, claimed, McpInstallOpDecision.notAttended(request.tool, McpInstallOpDecision.FG_START_FAILED))
            return
        }
        installAudit(request, "lock_screen_shown")
        Log.i(TAG, "${request.tool} needs the tap: lock-screen prompt shown")
        val w = LockWait(request, name, claimed, waitUntilMs, entry, lease)
        lockWaits[request.callId] = w
        IngressHaltCoordinator.onClose(request.callId) {
            lockWaits.remove(request.callId, w)
            closeLock(w)
        }
        pollLock(w)
    }

    private fun closeLock(w: LockWait) {
        McpLockScreenPrompt.close(app, w.entry) { IngressHaltCoordinator.teardown(w.request.callId, lease = w.lease) }
    }

    private fun pollLock(w: LockWait) {
        if (stopped || !IngressHaltCoordinator.owns(w.request.callId)) return
        val now = System.currentTimeMillis()
        val outcome = try {
            McpInstallOpDecision.afterLockScreen(w.request, installSteps, now, w.waitUntilMs, w.entry.machine.state(now))
        } catch (e: Exception) {
            Log.w(TAG, "${w.request.tool} lock-screen poll failed type=${e.javaClass.simpleName}")
            null
        }
        if (outcome == McpInstallOpDecision.Outcome.Wait) {
            val h = synchronized(this) { handler }
            if (h != null && h.postDelayed({ pollLock(w) }, McpLockScreenApproval.POLL_MS)) return
            return // stopping: stop() answers what is left
        }
        if (lockWaits.remove(w.request.callId) == null) return
        try {
            IngressHaltCoordinator.closing(w.request.callId)
            when (outcome) {
                McpInstallOpDecision.Outcome.Handoff -> {
                    installAudit(w.request, "lock_screen_approved")
                    val expiresAt = w.request.receivedAtMs + McpInstallOpDecision.PRE_APPROVAL_MS
                    val moved = commit {
                        if (IngressHaltCoordinator.halted(app) || !IngressHaltCoordinator.hasClaim(w.claimed.name)) false
                        else if (writeLockApproval(w.request, expiresAt)) {
                            handOff(w.request, w.name, w.claimed, null, install = true)
                            true
                        } else false
                    }
                    if (!moved && !IngressHaltCoordinator.halted(app)) {
                        // Without the token RN would ask again; nobody is there to tap: say so.
                        installAudit(w.request, "handoff_failed")
                        svcAnswer(w.request, w.claimed, McpInstallOpDecision.errorResult(
                            McpInstallOpDecision.Refusal("handoff_failed", McpInstallOpDecision.HANDOFF_FAILED_MESSAGE)))
                    }
                }
                is McpInstallOpDecision.Outcome.Answer -> {
                    if (outcome.auditCode == "denied") installAudit(w.request, "lock_screen_denied")
                    installAnswer(w.request, w.claimed, outcome)
                }
                else -> IngressHaltCoordinator.recoverClaim(app, w.claimed.name)
            }
        } catch (e: Exception) {
            Log.w(TAG, "approval finalization failed type=${e.javaClass.simpleName}")
            IngressHaltCoordinator.recoverClaim(app, w.claimed.name)
        } finally {
            closeLock(w)
        }
    }

    /** `lock-approvals/<callId>` = McpLockScreenApproval.token, created 0600, never over an existing file. */
    private fun writeLockApproval(request: McpTypedOpDecision.Request, expiresAtMs: Long): Boolean = try {
        ensurePrivateDir(lockApprovalsDir)
        val file = File(lockApprovalsDir, request.callId)
        if (lexists(file)) Os.remove(file.path) // stale or planted: never trusted, replaced
        val fd = Os.open(
            file.path,
            OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC,
            384, /* 0600 */
        )
        try {
            val value = McpLockScreenApproval.token(bridgeKey, request.callId, request.tool, expiresAtMs)
            FileOutputStream(fd).use { it.write(value.toByteArray(Charsets.US_ASCII)) }
        } finally {
            runCatching { Os.close(fd) } // the stream does not own the fd
        }
        true
    } catch (e: Exception) {
        Log.w(TAG, "lock-screen approval not written type=${e.javaClass.simpleName}")
        false
    }

    /** The op's own line (`mcp_update_delivery_script` / `mcp_update_pipeline_config` / `mcp_stage_install`), RN's shape. */
    private fun installAudit(request: McpTypedOpDecision.Request, code: String, reason: String? = null) {
        val ok = IngressAuditWriter.appendMcpLine(app, null, McpInstallOpDecision.auditJson(request.tool, request.principal, code, reason))
        if (!ok) Log.w(TAG, "audit line not written (${request.tool} $code)")
    }

    private val installSteps = object : McpInstallOpDecision.Steps {
        override fun epochCurrent(): Boolean = isCurrent()
        override fun execOn(): Boolean = svcSteps.execOn()
        override fun rnLive(): Boolean = steps.rnLive()
        override fun foregroundBlocker(): String? = try {
            McpApprovalForeground.blocker(app)
        } catch (e: Exception) {
            McpInstallOpDecision.FG_START_FAILED
        }
        override fun lockScreenBlocker(): String? = try {
            McpLockScreenPrompt.blocker(app)
        } catch (e: Exception) {
            McpInstallOpDecision.FG_START_FAILED
        }
    }

    private val svcSteps = object : ServiceControlDecision.Steps {
        override fun epochCurrent(): Boolean = isCurrent()

        // RN's settings.mcpExecEnabled: the wanted server's switch and the
        // Keystore mirror RN writes on every settings change and app start
        // (McpAutostartStore; missing / unreadable = OFF, fail closed).
        override fun execOn(): Boolean = try {
            McpServerSupervisor.execWanted() && (McpAutostartStore.read(app)?.exec == true)
        } catch (e: Exception) {
            false
        }

        override fun typedOpsOn(): Boolean = steps.typedOpsOn()

        // `.halted` present, or it cannot be checked.
        override fun halted(): Boolean = StopAllSwitches.halted(app)

        override fun matchRule(principal: String, op: String, target: String, bind: String): String? = try {
            McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(app).rules, principal, op, target, bind)?.id
        } catch (e: Exception) {
            null
        }

        override fun approveAllOn(): Boolean = try {
            ApproveAllStore.isOn(app)
        } catch (e: Exception) {
            false
        }

        override fun rnLive(): Boolean = steps.rnLive()
    }

    // ── Facts (each fails closed) ─────────────────────────────────────────

    private val steps = object : McpTypedOpDecision.Steps {
        // Both the wanted server's switch and the Keystore mirror RN writes on
        // every settings change (OFF / unreadable = disabled, fail closed).
        override fun typedOpsOn(): Boolean = try {
            McpServerSupervisor.typedOpsWanted() && (McpAutostartStore.read(app)?.typedOps == true)
        } catch (e: Exception) {
            false
        }

        override fun epochCurrent(): Boolean = isCurrent()

        override fun resolveAgent(agentId: String): JSONObject? = resolveAgentOnDisk(agentsDir, agentId)

        override fun halted(): Boolean = haltedOnDisk(agentsDir)

        override fun backoffActive(agentId: String): Boolean =
            NativeAgentFailureCounts.isBackoffActive(HomeInitializer.getHomeDir(app), agentId)

        override fun tainted(agentId: String): Boolean = AgentIngressTaint.runTaintReason(app, agentId) != null

        override fun actionRule(principal: String, target: String, bind: String): String? = try {
            McpRunLauncher.actionRule(app, principal, target, bind)?.id
        } catch (e: Exception) { null }

        override fun step7(agent: JSONObject): McpTypedOpPolicy.Decision = policyDecisionOnDisk(agentsDir, agent)

        override fun existingTicket(principal: String, requestId: String): McpRunTickets.Ticket? =
            McpRunTickets.findIdempotentForMcp(app, principal, requestId)

        override fun matchRule(principal: String, target: String, bind: String): String? = try {
            McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(app).rules, principal, "run_agent", target, bind)?.takeIf { it.actionPolicyPin == null }?.id
        } catch (e: Exception) {
            null
        }

        override fun rnLive(): Boolean = try {
            val bytes = readRegular(heartbeatFile, HEARTBEAT_MAX_BYTES)
            McpTypedOpDecision.isRnLive(bytes?.let { String(it, Charsets.US_ASCII) }, System.currentTimeMillis())
        } catch (e: Exception) {
            false
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    private fun newHandle(): String {
        val b = ByteArray(16).also { random.nextBytes(it) }
        return "mr_" + b.joinToString("") { "%02x".format(it) }
    }

    private fun resultFile(callId: String): File = File(resultsDir, "$callId.json")

    private fun writeResult(callId: String, json: String) {
        IngressHaltCoordinator.complete(app, callId, json)
    }

    /** handoffs/<callId> = the HMAC token, created fresh (0600, no symlink follow). */
    private fun writeHandoffToken(token: File, callId: String): Boolean = try {
        ensurePrivateDir(handoffsDir)
        if (lexists(token)) Os.remove(token.path) // stale or planted: never trusted, replaced
        val fd = Os.open(
            token.path,
            OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC,
            384, /* 0600 */
        )
        try {
            val value = McpTypedOpDecision.handoffToken(bridgeKey, callId)
            if (!Regex(TOKEN_RE_SRC).matches(value)) throw IllegalStateException("token")
            FileOutputStream(fd).use { it.write(value.toByteArray(Charsets.US_ASCII)) }
        } finally {
            runCatching { Os.close(fd) } // the stream does not own the fd
        }
        true
    } catch (e: Exception) {
        Log.w(TAG, "handoff token not written type=${e.javaClass.simpleName}")
        false
    }

    private fun delete(f: File) {
        try {
            Os.remove(f.path)
        } catch (e: Exception) {
            // The sweep removes it after 120 s; it is never re-run (it is in claimed/).
        }
    }

    private fun audit(kind: String, agentId: String?, principal: String?, code: String?, detail: String? = null) {
        if (!IngressAuditWriter.appendNativeMcpLine(app, kind, agentId, principal, code, detail = detail)) {
            Log.w(TAG, "audit line not written ($kind ${code ?: ""})")
        }
    }

    private fun ensurePrivateDir(dir: File) {
        dir.mkdirs()
        val st = Os.lstat(dir.path)
        if (!OsConstants.S_ISDIR(st.st_mode)) throw java.io.IOException("not a directory")
        Os.chmod(dir.path, 448 /* 0700 */)
    }
}
