package expo.modules.terminalemulator

import android.content.Context
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.view.View
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Shared by the bridge, typed consumer and launcher, independently of the service. */
internal object IngressHaltCoordinator {
    val lock = Any()
    const val STOP_ALL = "stop_all_active"
    const val UNAVAILABLE = "presentation_unavailable"
    private const val HALT_SENTINEL = "halt sentinel"
    internal class StartRefused(val code: String) : RuntimeException(code)
    internal enum class State { PENDING, HANDOFF, TICKETED, STARTED }
    internal data class Record(
        val id: String,
        val principal: String,
        val op: String,
        val claim: String,
        val state: State,
        val deadline: Long,
        val ticket: String? = null,
    )
    private val live = mutableMapOf<String, Record>()
    private var ready = false
    private var haltsInProgress = 0
    private var haltFailed = false
    private var generation = 0L
    private val expiry = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "ShellyIngressExpiry").apply { isDaemon = true }
    }
    private val callIdPattern = Regex("^[0-9A-Za-z-]{1,64}$")

    internal class PresentationSlot {
        class Owner(val id: String, val deadline: Long, val lease: String) {
            var native = true
            var rn = false
            var closing = false
            var path: String? = null
            var close: (() -> Unit)? = null
        }
        private var generation = 0L
        var owner: Owner? = null
            private set

        fun acquire(id: String, deadline: Long): Owner? {
            if (owner != null) return null
            return Owner(id, deadline, (++generation).toString()).also { owner = it }
        }

        fun acknowledge(id: String, rn: Boolean) {
            val current = owner?.takeIf { it.id == id } ?: return
            if (rn) current.rn = false else {
                current.native = false
                current.close = null
            }
            if (!current.rn && !current.native) owner = null
        }

        fun expire(expected: Owner): (() -> Unit)? {
            if (owner !== expected) return null
            owner = null
            return expected.close
        }
    }

    // Mounted inside the dialog window. Android's RN Modal has no onDismiss event.
    internal class TeardownView(context: Context, appContext: expo.modules.kotlin.AppContext) :
        expo.modules.kotlin.views.ExpoView(context, appContext) {
        var ownerId: String? = null

        override fun onAttachedToWindow() {
            super.onAttachedToWindow()
            val decor = rootView
            var presentationLease = ownerId
            decor.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(view: View) { presentationLease = ownerId }

                override fun onViewDetachedFromWindow(view: View) {
                    view.removeOnAttachStateChangeListener(this)
                    (presentationLease ?: ownerId)?.let(::teardownRn)
                }
            })
        }
    }

    private val slot = PresentationSlot()

    fun acquire(context: Context, id: String, deadline: Long, path: String? = null): Boolean = synchronized(lock) {
        if (halted(context) || System.currentTimeMillis() >= deadline) return false
        val owner = slot.acquire(id, deadline) ?: return false
        owner.path = path
        expiry.schedule(Runnable {
            val close = synchronized(lock) {
                if (slot.owner !== owner) return@Runnable
                McpLockScreenPrompt.invalidate(id)
                if (McpRunTickets.isSubmissionId(id)) McpRunTickets.expireSubmissions(context)
                val record = live[id]
                if (record != null && record.state != State.STARTED) {
                    runCatching { settle(context, record, if (owner.path != null) "approval_expired" else "expired") }
                }
                if (owner.path != null && owner.close != null) {
                    owner.closing = true
                    owner.close
                } else slot.expire(owner)
            }
            close?.invoke()
        }, (deadline - System.currentTimeMillis()).coerceAtLeast(0L), TimeUnit.MILLISECONDS)
        true
    }

    fun leaseFor(id: String): String? = synchronized(lock) { slot.owner?.takeIf { it.id == id }?.lease }

    /** Another approval is being presented right now. */
    fun presenting(): Boolean = synchronized(lock) { slot.owner != null }

    fun launcherOwner(): String? = synchronized(lock) { slot.owner?.id?.takeIf(McpRunTickets::isSubmissionId) }

    fun owns(id: String): Boolean = synchronized(lock) {
        slot.owner?.let { it.id == id && !it.closing && System.currentTimeMillis() < it.deadline } == true
    }

    fun attachRn(context: Context, id: String, deadline: Long): String? = synchronized(lock) {
        if (!reconcile(context) || halted(context)) return null
        if (McpRunTickets.isSubmissionId(id)) {
            if (McpRunTickets.pendingSubmissionIds(context)?.contains(id) != true) return null
        } else if (live[id]?.state != State.HANDOFF) return null
        val newOwner = slot.owner?.id != id
        if (newOwner && !acquire(context, id, deadline)) {
            live[id]?.takeIf { slot.owner != null }?.let { check(settle(context, it, UNAVAILABLE)) }
            return null
        }
        val owner = slot.owner ?: return null
        if (!owns(id) || owner.rn) return null
        owner.rn = true
        if (newOwner) owner.native = false
        else if (McpRunTickets.isSubmissionId(id)) LauncherApprovalNotifier.refreshAsync(context)
        owner.lease
    }

    fun onClose(id: String, close: () -> Unit) {
        val closeNow = synchronized(lock) {
            val owner = slot.owner?.takeIf { it.id == id }
            if (owner == null || owner.closing) true else {
                owner.close = close
                false
            }
        }
        if (closeNow) close()
    }

    fun closing(id: String, lease: String? = null) = synchronized(lock) {
        slot.owner?.takeIf { it.id == id && (lease == null || it.lease == lease) }?.closing = true
    }

    fun closeNativePresentation(id: String, lease: String) {
        val close = synchronized(lock) {
            val owner = slot.owner?.takeIf { it.id == id && it.lease == lease } ?: return
            owner.closing = true
            owner.close
        }
        if (close == null) teardown(id, lease = lease) else close()
    }

    private fun teardownRn(lease: String) {
        val owner = synchronized(lock) { slot.owner?.takeIf { it.lease == lease } } ?: return
        teardown(owner.id, rn = true, lease = lease)
    }

    fun teardown(id: String, rn: Boolean = false, lease: String? = null) {
        val close = synchronized(lock) {
            val owner = slot.owner?.takeIf { it.id == id && (lease == null || it.lease == lease) } ?: return
            val close = if (rn && McpRunTickets.isSubmissionId(id) && owner.native) {
                owner.closing = true
                owner.close
            } else null
            slot.acknowledge(id, rn)
            close
        }
        close?.invoke()
    }

    fun halted(context: Context): Boolean = synchronized(lock) {
        haltsInProgress > 0 || haltFailed || StopAllSwitches.halted(context)
    }

    fun generation(): Long = synchronized(lock) { generation }

    private fun journal(context: Context) = File(context.noBackupFilesDir, "typed-ingress-v1")

    private fun sync(file: File) {
        val fd = Os.open(file.path, OsConstants.O_RDONLY or OsConstants.O_CLOEXEC or OsConstants.O_NOFOLLOW, 0)
        try { Os.fsync(fd) } finally { Os.close(fd) }
    }

    private fun durableWrite(file: File, value: String) {
        ClosePawRunResults.writePrivateAtomic(file, value)
        sync(file)
        sync(checkNotNull(file.parentFile))
    }

    private fun persist(context: Context, record: Record) {
        val dir = journal(context)
        check(dir.isDirectory || dir.mkdirs())
        durableWrite(File(dir, "${record.id}.json"), encode(record))
        live[record.id] = record
    }

    internal fun encode(record: Record): String = JSONObject()
        .put("callId", record.id)
        .put("principal", record.principal)
        .put("op", record.op)
        .put("claim", record.claim)
        .put("state", record.state.name)
        .put("deadline", record.deadline)
        .apply { record.ticket?.let { put("ticket", it) } }
        .toString()

    internal fun decode(name: String, content: String): Record {
        val row = JSONObject(content)
        val id = row.getString("callId")
        val claim = row.getString("claim")
        check(callIdPattern.matches(id) && name == "$id.json" &&
            claim.startsWith("$id.json.") && claim.substringAfterLast('.').matches(Regex("[0-9a-f]{16}")) &&
            claim.length == id.length + 22)
        return Record(id, row.getString("principal"), row.getString("op"), claim,
            State.valueOf(row.getString("state")), row.getLong("deadline"), row.optString("ticket").ifEmpty { null })
    }

    fun accept(context: Context, request: McpTypedOpDecision.Request, claim: File): Boolean = synchronized(lock) {
        check(reconcile(context))
        if (live.containsKey(request.callId) || resultExists(context, request.callId)) return false
        val budget = if (request.tool in McpInstallOpDecision.OPS) McpInstallOpDecision.PRE_APPROVAL_MS
            else McpTypedOpDecision.MAX_REQUEST_AGE_MS
        val row = Record(request.callId, request.principal, request.tool, claim.name, State.PENDING, request.receivedAtMs + budget)
        persist(context, row)
        if (halted(context)) {
            check(settle(context, row, STOP_ALL))
            return false
        }
        true
    }

    fun begin(context: Context, id: String, state: State, op: String? = null, ticket: String? = null): Boolean = synchronized(lock) {
        if (!ready || halted(context)) return false
        val row = live[id] ?: return false
        if (op != null && (row.op != op || row.state != State.HANDOFF)) return false
        if (System.currentTimeMillis() >= row.deadline) {
            check(settle(context, row, "expired"))
            return false
        }
        persist(context, row.copy(state = state, ticket = ticket))
        true
    }

    fun installGate(context: Context, id: String, start: Boolean): String? = synchronized(lock) {
        if (halted(context)) return STOP_ALL
        if (!ready) return "revoked"
        val row = live[id] ?: return "revoked"
        if (row.op !in McpInstallOpDecision.OPS || row.state != State.HANDOFF) return "revoked"
        if (System.currentTimeMillis() >= row.deadline) {
            check(settle(context, row, "expired"))
            return "expired"
        }
        if (start) persist(context, row.copy(state = State.STARTED))
        null
    }

    fun nativeExecutionGate(context: Context, request: McpTypedOpDecision.Request, lease: String, start: Boolean): String? =
        synchronized(lock) {
            if (halted(context)) return STOP_ALL
            val row = live[request.callId] ?: return "revoked"
            if (!ready || row.state != State.PENDING || row.op != request.tool ||
                row.principal != request.principal || slot.owner?.lease != lease) return "revoked"
            if (System.currentTimeMillis() >= row.deadline) return "approval_expired"
            if (start) persist(context, row.copy(state = State.STARTED))
            null
        }

    fun refusePresentation(context: Context, id: String) = synchronized(lock) {
        val row = live[id] ?: return@synchronized
        val code = when {
            halted(context) -> STOP_ALL
            System.currentTimeMillis() >= row.deadline -> "expired"
            else -> UNAVAILABLE
        }
        check(settle(context, row, code))
    }

    fun recoverClaim(context: Context, claim: String) = synchronized(lock) {
        live.values.firstOrNull { it.claim == claim }?.let {
            runCatching { settle(context, it, recoveryCode(it.state, halted(context))) }
        }
    }

    fun hasClaim(name: String): Boolean = synchronized(lock) { live.values.any { it.claim == name } }

    fun revokeEpoch(context: Context) {
        val close = synchronized(lock) {
            val code = if (halted(context)) STOP_ALL else "revoked"
            for (row in live.values.toList()) {
                if (!runCatching { settle(context, row, code) }.getOrDefault(false)) ready = false
            }
            slot.owner?.takeUnless { McpRunTickets.isSubmissionId(it.id) }?.also {
                it.closing = true
                McpLockScreenPrompt.invalidate(it.id)
            }?.close
        }
        close?.invoke()
    }

    fun isLive(context: Context, id: String, op: String? = null, principal: String? = null): Boolean = synchronized(lock) {
        if (!ready) return false
        val row = live[id] ?: return false
        if (row.state != State.HANDOFF || (op != null && row.op != op) ||
            (principal != null && row.principal != principal)) return false
        val refusal = when {
            halted(context) -> STOP_ALL
            System.currentTimeMillis() >= row.deadline -> "expired"
            else -> return true
        }
        check(settle(context, row, refusal))
        false
    }

    private fun result(context: Context, id: String) =
        File(McpTypedOpConsumer.queueDir(context), "results/$id.json")

    private fun resultExists(context: Context, id: String): Boolean = try {
        Os.lstat(result(context, id).path)
        true
    } catch (e: ErrnoException) {
        if (e.errno != OsConstants.ENOENT) throw e
        false
    }

    private fun publish(context: Context, id: String, body: String) {
        val file = result(context, id)
        check(file.parentFile!!.let { it.isDirectory || it.mkdirs() })
        val fd = try {
            Os.open(file.path, OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or
                OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 384)
        } catch (e: ErrnoException) {
            if (e.errno == OsConstants.EEXIST) return
            throw e
        }
        try {
            FileOutputStream(fd).use {
                it.write(body.toByteArray(Charsets.UTF_8))
                it.fd.sync()
            }
            sync(checkNotNull(file.parentFile))
        } catch (e: Exception) {
            runCatching { Os.remove(file.path) }
            throw e
        } finally {
            runCatching { Os.close(fd) }
        }
    }

    fun complete(context: Context, id: String, body: String): Boolean = synchronized(lock) {
        val row = live[id] ?: return false
        if (halted(context) && row.state != State.STARTED) return settle(context, row, STOP_ALL)
        publish(context, id, body)
        forget(context, row)
        true
    }

    private fun forget(context: Context, row: Record) {
        val queue = McpTypedOpConsumer.queueDir(context)
        for (file in listOf(
            File(McpTypedOpConsumer.claimedDir(context), row.claim),
            File(queue, "requests/${row.id}.json"),
            File(McpTypedOpConsumer.handoffsDir(context), row.id),
            File(McpTypedOpConsumer.lockApprovalsDir(context), row.id),
            File(journal(context), "${row.id}.json"),
        )) {
            try { Os.remove(file.path) } catch (e: ErrnoException) {
                if (e.errno != OsConstants.ENOENT) throw e
            }
        }
        live.remove(row.id)
    }

    internal fun recoveryCode(state: State, halted: Boolean): String = when {
        halted -> STOP_ALL
        state != State.PENDING -> "interrupted"
        else -> "cancelled"
    }

    private fun validResult(file: File): Boolean {
        val stat = Os.lstat(file.path)
        check(OsConstants.S_ISREG(stat.st_mode))
        if (stat.st_size <= 0 || stat.st_size > 16L * 1024 * 1024) return false
        val fd = Os.open(file.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
        try {
            val bytes = FileInputStream(fd).use { stream ->
                val content = ByteArray(stat.st_size.toInt())
                java.io.DataInputStream(stream).readFully(content)
                content
            }
            return runCatching { JSONObject(bytes.toString(Charsets.UTF_8)).opt("ok") is Boolean }.getOrDefault(false)
        } catch (e: java.io.EOFException) {
            return false
        } finally {
            runCatching { Os.close(fd) }
        }
    }

    private fun settle(context: Context, row: Record, code: String): Boolean {
        val recovered = row.ticket?.takeIf { code == "interrupted" && row.state == State.TICKETED }
            ?.let { McpRunTickets.recoverAcceptedTicket(context, it, row.principal) }
        if (row.ticket != null && recovered == null &&
            !McpRunTickets.closeUnstartedTicket(context, row.ticket, code == STOP_ALL)) return false
        val result = result(context, row.id)
        if (resultExists(context, row.id) && !validResult(result)) {
            // A process can die after O_EXCL and before its result is complete.
            check(OsConstants.S_ISREG(Os.lstat(result.path).st_mode))
            Os.remove(result.path)
        }
        if (resultExists(context, row.id)) {
            if (!IngressAuditWriter.appendTypedLifecycle(context, row.id, row.principal, "terminal_preserved")) return false
        } else if (recovered != null) {
            if (!IngressAuditWriter.appendTypedLifecycle(context, row.id, row.principal, "terminal_preserved")) return false
            publish(context, row.id, McpTypedOpDecision.existingResult(recovered, recovered.agentId))
        } else {
            val presentationPath = slot.owner?.takeIf { it.id == row.id }?.path
            if (!IngressAuditWriter.appendTypedLifecycle(context, row.id, row.principal, code, presentationPath)) return false
            val message = when (code) {
                STOP_ALL -> "all agents are stopped (STOP-ALL is on)"
                UNAVAILABLE -> "another approval is being presented"
                "revoked" -> "pending MCP request was revoked"
                "expired", "approval_expired" -> "approval expired"
                "interrupted" -> "request interrupted before its outcome was recorded"
                else -> "request cancelled before execution"
            }
            publish(context, row.id, McpTypedOpDecision.errorResult(McpTypedOpDecision.Refusal(code, message)))
        }
        forget(context, row)
        return true
    }

    private fun drain(context: Context, halted: Boolean, recover: Boolean): Boolean {
        var ok = true
        for (row in live.values.toList()) {
            if (!recover && row.state == State.STARTED) continue
            if (!runCatching { settle(context, row, recoveryCode(row.state, halted)) }.getOrDefault(false)) ok = false
        }
        return ok
    }

    fun reconcile(context: Context): Boolean = synchronized(lock) {
        if (ready) return true
        val halted = StopAllSwitches.halted(context)
        runCatching {
            val dir = journal(context)
            for (file in if (dir.exists()) checkNotNull(dir.listFiles()) else emptyArray()) {
                if (file.extension != "json") continue
                val record = decode(file.name, file.readText())
                live[record.id] = record
            }
            val off = !halted || StopAllSwitches.turnOff(context, "STOP-ALL at ingress start")
            val submissions = McpRunTickets.closeUnstartedSubmissions(context, if (halted) STOP_ALL else "cancelled")
            val typed = drain(context, halted, recover = true)
            val tickets = !halted || McpRunTickets.haltAccepted(context)
            ready = off && submissions && typed && tickets
            ready
        }.getOrDefault(false)
    }

    internal fun haltBoundary(
        finalize: ((String, () -> Boolean) -> Unit) -> (() -> Unit)?,
        after: ((String, () -> Boolean) -> Unit) -> Unit,
    ): List<String> {
        val failures = mutableListOf<String>()
        fun attempt(label: String, action: () -> Boolean) {
            if (!runCatching(action).getOrDefault(false)) failures.add(label)
        }
        val close = synchronized(lock) {
            haltsInProgress++
            generation++
            finalize(::attempt).also { haltFailed = failures.isNotEmpty() }
        }
        try {
            attempt("approval teardown") { close?.invoke(); true }
            after(::attempt)
        } finally {
            synchronized(lock) { haltsInProgress-- }
        }
        return failures
    }

    fun halt(context: Context, agentIds: List<String>): List<String> {
        var runHome: File? = null
        var runIds: Set<String> = emptySet()
        val failures = haltBoundary(
            finalize = { attempt ->
                attempt("MCP commands") { ShellyJNI.stopHaltableExecs(); true }
                attempt(HALT_SENTINEL) {
                    val file = StopAllSwitches.haltedSentinel(context)
                    check(file.parentFile!!.let { it.isDirectory || it.mkdirs() })
                    durableWrite(file, "halted\n")
                    StopAllSwitches.halted(context)
                }
                attempt("approval switches") { StopAllSwitches.turnOff(context, "STOP-ALL") }
                attempt("startup reconciliation") { reconcile(context) }
                attempt("typed requests") { drain(context, halted = true, recover = false) }
                attempt("launcher submissions") { McpRunTickets.closeUnstartedSubmissions(context, STOP_ALL) }
                attempt("run tickets") { McpRunTickets.haltAccepted(context) }
                attempt("run lock listing") {
                    val home = HomeInitializer.getHomeDir(context)
                    runHome = home
                    val dir = File(home, ".shelly/agents/locks")
                    val files = if (dir.exists()) dir.listFiles() else emptyArray()
                    runIds = (agentIds + files.orEmpty().filter { it.extension == "pid" }
                        .map { it.nameWithoutExtension })
                        .filter { McpRunTickets.isValidAgentId(it) || ContinuousStopPolicy.isImageRunLock(it) }.toSet()
                    files != null
                }
                slot.owner?.also {
                    it.closing = true
                    McpLockScreenPrompt.invalidate(it.id)
                }?.close
            },
            after = { attempt ->
                LauncherApprovalNotifier.refreshAsync(context)
                attempt("alarm cancellation") { AgentAlarmScheduler.cancelForHalt(context, agentIds) }
                runHome?.let { home ->
                    for (id in runIds) {
                        attempt("run termination $id") {
                            val file = File(home, ".shelly/agents/locks/$id.pid")
                            if (!file.exists()) return@attempt true
                            val pid = file.readText().trim().toIntOrNull()
                            pid == null || !File("/proc/$pid").isDirectory || ContinuousLoop.killInflightRun(home, id, strict = true)
                        }
                    }
                    // The retired shell sweep's tail: drop lock files whose
                    // process is gone (any stem), with their lockdirs.
                    attempt("run lock sweep") {
                        val dir = File(home, ".shelly/agents/locks")
                        val files = if (dir.exists()) dir.listFiles() else emptyArray()
                        for (f in files.orEmpty()) {
                            if (f.extension != "pid") continue
                            val pid = runCatching { f.readText().trim().toIntOrNull() }.getOrNull() ?: continue
                            if (pid <= 1 || File("/proc/$pid").isDirectory) continue
                            runCatching { Os.remove(f.path) }
                            runCatching { File(f.path + ".lockdir").deleteRecursively() }
                        }
                        true
                    }
                }
                attempt("MCP background processes") { killMcpLeftovers() }
                attempt("managed services") { ManagedServiceSupervisor.stopAllSupervised(context, "STOP-ALL") }
                attempt("Codex host wake") { CodexRemoteHost.wake(); true }
            },
        )
        // After the stop is applied; a line that is not written changes nothing.
        runCatching { IngressAuditWriter.appendStopAllLine(context, haltAuditCode(failures), failures.size) }
        return failures
    }

    internal fun haltAuditCode(failures: List<String>): String = when {
        failures.isEmpty() -> "on"
        HALT_SENTINEL in failures -> "on_failed"
        else -> "on_incomplete"
    }

    /** What a raw MCP command returned. [halted]: STOP-ALL refused it ([started] false) or killed it. */
    internal class RawExec(val output: Array<String>, val started: Boolean, val halted: Boolean)

    /**
     * Runs an MCP run_command. STOP-ALL and the start exclude each other under
     * [lock]: a stopped Shelly never starts it, and a halt that comes later
     * kills its process group (shelly-exec.c). [accepted] is [generation] when
     * the call was accepted: a STOP-ALL since then refuses it even after RESUME.
     */
    fun execRaw(context: Context, bash: String, lib: String, home: String, command: String, timeoutMs: Int, accepted: Long): RawExec {
        val output = try {
            ShellyJNI.execSubprocessHaltable("/system/bin/linker64", bash, lib, home, command, timeoutMs, lock) {
                if (generation != accepted || halted(context)) throw StartRefused(STOP_ALL)
            }
        } catch (refused: StartRefused) {
            return RawExec(arrayOf("1", "", ""), started = false, halted = true)
        }
        return RawExec(output, started = true, halted = output.getOrNull(3) == "1")
    }

    /** A process an MCP run_command started inherits this from its prefix (McpRawToolDecision.execScript). */
    internal fun startedByMcp(environ: String): Boolean = environ.split('\u0000').contains("SHELLY_INGRESS=mcp")

    /**
     * Kills what earlier run_command calls left running in the background
     * (`server &`): their command has returned, so no process group tracks
     * them. Repeats because a process can fork while the list is read.
     */
    private fun killMcpLeftovers(): Boolean {
        repeat(5) {
            val left = File("/proc").list().orEmpty().mapNotNull { it.toIntOrNull() }.filter { pid ->
                startedByMcp(runCatching { File("/proc/$pid/environ").readText() }.getOrDefault(""))
            }
            if (left.isEmpty()) return true
            for (pid in left) runCatching { Os.kill(pid, OsConstants.SIGKILL) }
            Thread.sleep(100)
        }
        return false
    }

    fun resume(context: Context) = synchronized(lock) {
        check(haltsInProgress == 0 && !haltFailed && reconcile(context))
        val file = StopAllSwitches.haltedSentinel(context)
        try { Os.remove(file.path) } catch (e: ErrnoException) {
            if (e.errno != OsConstants.ENOENT) throw e
            return@synchronized
        }
        runCatching { IngressAuditWriter.appendStopAllLine(context, "off", 0) }
        sync(checkNotNull(file.parentFile))
    }
}
