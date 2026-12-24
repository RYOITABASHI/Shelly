package expo.modules.terminalemulator

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.FileObserver
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import expo.modules.terminalemulator.scouter.AgentActionApprovalBridge
import expo.modules.terminalemulator.scouter.NotificationDispatcher
import expo.modules.terminalemulator.scouter.ScouterStateStore
import expo.modules.terminalemulator.scouter.ScouterWidgetProvider
import expo.modules.terminalemulator.scouter.WidgetAgentRepository
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

/**
 * Foreground service that keeps the Shelly process alive when the user
 * swipes the app from the recent-tasks list.
 *
 * Behaviour mirrors Termux's TermuxService:
 * - Shows a persistent, silent, low-priority notification
 * - Holds the process via startForeground()
 * - Survives onTaskRemoved() by re-posting startForeground (Android restarts
 *   the service via START_STICKY even if the OS kills it)
 */
class TerminalSessionService : Service() {

    companion object {
        private const val TAG = "TerminalSessionService"
        const val CHANNEL_ID = "shelly_terminal_session"
        const val NOTIFICATION_ID = 7734  // "SHEL" on a phone keypad
        const val ACTION_UPDATE_NOTIFICATION = "expo.modules.terminalemulator.UPDATE_NOTIFICATION"
        const val ACTION_STOP = "expo.modules.terminalemulator.STOP"
        const val ACTION_RUN_AGENT = "expo.modules.terminalemulator.RUN_AGENT"
        // Continuous mode: the Stop action on a loop's ongoing notification
        // (ContinuousLoop.postRunning). Carries EXTRA_AGENT_ID.
        const val ACTION_STOP_CONTINUOUS = "expo.modules.terminalemulator.STOP_CONTINUOUS"
        // "Keep ChatGPT connected" (CodexRemoteHost.kt).
        const val ACTION_CODEX_REMOTE_START = "expo.modules.terminalemulator.CODEX_REMOTE_START"
        const val ACTION_CODEX_REMOTE_DISCONNECT = "expo.modules.terminalemulator.CODEX_REMOTE_DISCONNECT"
        // MCP service_control (ManagedServiceSupervisor.kt): a supervised service started; stay foreground while it runs.
        const val ACTION_MANAGED_SERVICE_KEEPALIVE = "expo.modules.terminalemulator.MANAGED_SERVICE_KEEPALIVE"
        const val ACTION_MANAGED_SERVICE_RESUME = "expo.modules.terminalemulator.MANAGED_SERVICE_RESUME"
        /** The live service, so CodexRemoteHost can refresh the notification / stop an idle service. */
        @Volatile var instance: TerminalSessionService? = null
        const val EXTRA_AGENT_ID = "agent_id"
        // Carried on the alarm-fired RUN_AGENT intent so the service can re-arm the
        // next fire itself (the alarm now targets the service directly, not the
        // receiver, so the re-schedule loop lives here).
        const val EXTRA_INTERVAL_MS = "interval_ms"
        const val EXTRA_CRON = "cron"
        // Catch-up reconcile (AgentAlarmScheduler.reconcile): boot, package
        // replace, exact-alarm grant, the hourly watchdog and the JS startup
        // repair all start the service with this action.
        const val ACTION_SCHEDULE_RECONCILE = "expo.modules.terminalemulator.SCHEDULE_RECONCILE"
        const val EXTRA_RECONCILE_REASON = "reconcile_reason"
        // Residency ledger tick (ResidencyLedger): a chained 10-minute exact
        // alarm samples the supervised services and re-arms itself.
        const val ACTION_RESIDENCY_TICK = "expo.modules.terminalemulator.RESIDENCY_TICK"
        // Set ONLY on a late run built by AgentAlarmScheduler.reconcile: the
        // run still carries interval/cron, so it is an ordinary "schedule"
        // origin run through every gate below; these only label it.
        const val EXTRA_LATE = "late"
        // On every alarm armed by AgentAlarmScheduler.schedule(): the trigger
        // time it was armed for (= the cron occurrence), used as the fire's
        // occurrence identity. Absent on alarms armed by an older build.
        const val EXTRA_SCHEDULED_AT = "scheduled_at"
        const val EXTRA_EXPECTED_AT = "expected_at"
        const val EXTRA_TAINTED = "tainted"
        const val EXTRA_MANUAL = "manual"
        // NOTIFY-001 Increment 3 (sender-gated notification text channel): the
        // sanitized, bounded body text of an authorized-sender notification and
        // its source package. Only ShellyNotificationListener sets these; any
        // run carrying text is FORCED tainted below regardless of EXTRA_TAINTED.
        const val EXTRA_NOTIFICATION_TEXT = "notification_text"
        const val EXTRA_NOTIFICATION_PACKAGE = "notification_package"
        const val EXTRA_NOTIFICATION_TRIGGER = "notification_trigger"
        // POLICY-001: positive "a human pressed Run now in the app" marker, set
        // ONLY by TerminalEmulatorModule.runAgent(). Absent ⇒ never "user".
        const val EXTRA_LOCAL_PLAN_SHA256 = "local_plan_sha256"
        const val EXTRA_RUN_ORIGIN = "run_origin"
        // MCP typed ops (McpRunTickets.kt): set ONLY by
        // TerminalEmulatorModule.runAgentForMcp(), together with NO
        // EXTRA_RUN_ORIGIN / EXTRA_TAINTED / schedule / widget / notification
        // extras. The run then maps to origin "event" (proactive) below, runs
        // with ingress-taint reason "mcp", and reports into its run ticket.
        const val EXTRA_MCP_RUN_HANDLE = "mcp_run_handle"
        const val EXTRA_MCP_PRINCIPAL = "mcp_principal"
        const val EXTRA_MCP_LOCAL_PLAN_PIN = "mcp_local_plan_pin"
        const val EXTRA_MCP_REDELIVERY = "mcp_redelivery"
        // S5 recovery (RunRecovery.dispatchRefires): set ONLY on the one-time
        // re-fire of a scheduled run that died without a trace. The re-fire is
        // an unattended "schedule" run of the same agent through every gate
        // below; it carries no interval/cron, so it never claims, arms or
        // counts an occurrence. REFIRE_OF is the dead run's id, LAUNCH_ID the
        // re-fire's own id, SCHEDULED_AT the slot it recovers.
        const val EXTRA_RECOVERY_REFIRE_OF = "recovery_refire_of"
        const val EXTRA_RECOVERY_LAUNCH_ID = "recovery_launch_id"
        const val EXTRA_RECOVERY_SCHEDULED_AT = "recovery_scheduled_at"
        // Mirrors ShellyNotificationListener.MAX_INBOUND_NOTIFICATION_TEXT /
        // lib/notification-inbound.ts MAX_INBOUND_TEXT — defensive re-bound at the
        // service boundary (the service is not exported, but bounding twice is
        // cheap and keeps a future caller honest).
        private const val MAX_NOTIFICATION_TEXT_CHARS = 1000
        private const val CIRCUIT_BREAKER_PREFS = "shelly_agent_circuit_breaker"
        private const val CIRCUIT_BREAKER_THRESHOLD = 3

        /**
         * Authoritative session registry. Lives here (Service companion) rather
         * than on [TerminalEmulatorModule] so that live PTY sessions survive
         * Module re-instantiation events (RN bridge reload, dev-client refresh,
         * or any future scenario where the Expo Module is recreated without the
         * OS process dying). As long as the foreground service is alive, the
         * Linux process — and with it the forked PTY children — stays alive,
         * so these ShellyTerminalSession handles remain valid.
         *
         * When the OS kernel OOM-kills the whole process, the companion object
         * resets too and callers fall back to Case C (transcript replay).
         */
        val sessionRegistry = mutableMapOf<String, ShellyTerminalSession>()
        private val activeAgentRuns = AtomicInteger(0)
    }

    /** ACTION_USER_PRESENT reaches runtime receivers only, so this service holds it. */
    private var userPresentReceiver: BroadcastReceiver? = null
    private var mcpRunWakeReceiver: BroadcastReceiver? = null

    /** startForeground() succeeded and stopForeground() has not been called since. */
    @Volatile var isForegroundNow = false
        private set

    override fun onCreate() {
        super.onCreate()
        Log.i(TAG, "Service created sessions=${sessionRegistry.size} ids=${sessionRegistry.keys.joinToString(",")}")
        createNotificationChannel()
        instance = this
        runCatching { IngressHaltCoordinator.reconcile(applicationContext) }
        // Residency evidence: the 10-minute tick is armed while a supervised
        // service is wanted running; overlay displays are reported (detection only).
        runCatching { ResidencyLedger.ensureArmedLater(applicationContext) }
        runCatching { OverlayGuard.register(applicationContext) }
        // Drop only ongoing loop notifications whose agent is no longer a
        // continuous, enabled agent on disk (a live loop between iterations
        // keeps its notification and Stop button).
        runCatching { ContinuousLoop.cancelStaleRunningNotifications(applicationContext) }
        try {
            CodexRemoteHost.ensureWatching(applicationContext)
        } catch (e: Exception) {
            Log.w(TAG, "Codex remote-control supervisor failed to start", e)
        }
        // fix/closepaw-background: drain `shelly closepaw` hand-offs natively
        // while a terminal session keeps this service (and the process) alive,
        // even when the RN JS thread is not running (app backgrounded).
        try {
            ClosePawHandoff.ensureWatching(applicationContext)
        } catch (e: Exception) {
            Log.w(TAG, "ClosePaw queue watcher failed to start", e)
        }
        // `shelly agent add` while backgrounded: post the confirm notification
        // (lib/agent-add-queue.ts / AgentAddHandoff.kt).
        try {
            AgentAddHandoff.ensureWatching(applicationContext)
        } catch (e: Exception) {
            Log.w(TAG, "agent-add queue watcher failed to start", e)
        }
        // `shelly device <command>` (battery / clipboard / notify / tts …,
        // DeviceApi.kt) answers while Shelly is backgrounded too.
        try {
            DeviceApi.ensureWatching(applicationContext)
        } catch (e: Exception) {
            Log.w(TAG, "device-api request watcher failed to start", e)
        }
        try {
            registerUserPresentReceiver()
            // An unlock this service did not see (it started later) still counts.
            if (ClosePawDecisionReceiver.isUnlocked(applicationContext)) ClosePawDrafts.onUnlock(applicationContext)
        } catch (e: Exception) {
            Log.w(TAG, "user-present receiver failed to start", e)
        }
        runCatching { ManagedServiceSupervisor.reconcileInBackground(applicationContext, "service-create") }
        runCatching { registerMcpRunWakeReceiver() }
            .onFailure { Log.w(TAG, "MCP run wake receiver failed type=${it.javaClass.simpleName}") }
        McpRunGuarantor.scanInBackground(applicationContext)
    }

    private fun registerUserPresentReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                // onUnlock trusts nothing from this broadcast and re-reads the queue.
                if (intent.action == Intent.ACTION_USER_PRESENT) ClosePawDrafts.onUnlock(context.applicationContext)
            }
        }
        val filter = IntentFilter(Intent.ACTION_USER_PRESENT)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Protected: only the system can send it, and it comes from outside this app.
            registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
        } else {
            registerReceiver(receiver, filter)
        }
        userPresentReceiver = receiver
    }

    private fun registerMcpRunWakeReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action == Intent.ACTION_SCREEN_ON || intent.action == Intent.ACTION_USER_PRESENT) {
                    McpRunGuarantor.scanInBackground(context)
                }
            }
        }
        val filter = IntentFilter(Intent.ACTION_SCREEN_ON).apply {
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Both broadcasts are protected system actions.
            registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
        } else {
            registerReceiver(receiver, filter)
        }
        mcpRunWakeReceiver = receiver
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i(TAG, "onStartCommand action=${intent?.action ?: "default"} sessions=${sessionRegistry.size} ids=${sessionRegistry.keys.joinToString(",")}")
        when (intent?.action) {
            ACTION_STOP -> {
                Log.i(TAG, "Stop action received — stopping service")
                // Exit also stops a ChatGPT remote-control host (until the next
                // app start, like `shelly codex stop`).
                Thread { runCatching { CodexRemoteHost.stopUntilNextStart(applicationContext) } }.start()
                // Exit also stops the services MCP service_control started. Stay
                // in the foreground until they are down (a graceful stop takes
                // up to ~5 s); dropping it first could let Android kill the app
                // and leave a child running unprotected. Always swept (not only
                // when one is running): a start still in progress is waited for
                // and caught. With no service the sweep returns at once.
                Thread {
                    runCatching { ManagedServiceSupervisor.stopAllSupervised(applicationContext, "notification exit") }
                    android.os.Handler(android.os.Looper.getMainLooper()).post {
                        stopForegroundAndMark()
                        stopSelf()
                    }
                }.start()
                return START_NOT_STICKY
            }
            ACTION_CODEX_REMOTE_START -> {
                startForegroundWithNotification(null)
                CodexRemoteHost.ensureWatching(applicationContext)
                CodexRemoteHost.wake()
                if (!hasProtectedWork()) {
                    stopForegroundAndMark()
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                return START_STICKY
            }
            ACTION_MANAGED_SERVICE_KEEPALIVE, ACTION_MANAGED_SERVICE_RESUME -> {
                startForegroundWithNotification(null)
                if (intent.action == ACTION_MANAGED_SERVICE_RESUME) {
                    runCatching { ManagedServiceSupervisor.reconcileInBackground(applicationContext, "resume") }
                        .onFailure { Log.e(TAG, "Service reconcile (resume) failed to start", it) }
                }
                if (!hasProtectedWork()) {
                    stopForegroundAndMark()
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                return START_STICKY
            }
            ACTION_CODEX_REMOTE_DISCONNECT -> {
                Log.i(TAG, "Disconnect ChatGPT action received")
                startForegroundWithNotification(null)
                Thread {
                    runCatching { CodexRemoteHost.disconnect(applicationContext) }
                        .onFailure { Log.w(TAG, "Codex remote disconnect failed", it) }
                    onCodexRemoteChanged()
                }.start()
                return START_STICKY
            }
            ACTION_UPDATE_NOTIFICATION -> {
                val info = intent.getStringExtra("session_info") ?: ""
                updateNotification(info)
                return START_STICKY
            }
            ACTION_STOP_CONTINUOUS -> {
                val agentId = intent.getStringExtra(EXTRA_AGENT_ID)
                Log.i(TAG, "Continuous-loop Stop action for ${agentId ?: "-"}")
                // Started by a notification action PendingIntent (getService),
                // so no startForeground is required. The kill waits ~1s: off
                // the main thread, then drop the service if nothing else runs.
                Thread {
                    if (!agentId.isNullOrBlank()) {
                        runCatching { ContinuousLoop.requestStop(applicationContext, agentId) }
                            .onFailure { Log.e(TAG, "Continuous-loop stop failed for $agentId", it) }
                    }
                    android.os.Handler(android.os.Looper.getMainLooper()).post {
                        if (!hasProtectedWork()) stopSelf(startId)
                    }
                }.start()
                return if (hasProtectedWork()) START_STICKY else START_NOT_STICKY
            }
            ACTION_SCHEDULE_RECONCILE -> {
                val reason = intent.getStringExtra(EXTRA_RECONCILE_REASON)?.take(40) ?: "unknown"
                // Started via startForegroundService (receiver / watchdog alarm
                // / bridge): enter the foreground before anything else.
                startForegroundWithNotification(null)
                val result = runCatching { AgentAlarmScheduler.reconcile(applicationContext, reason) }
                    .onFailure { Log.e(TAG, "Schedule reconcile ($reason) failed", it) }
                    .getOrNull()
                // Late runs go through the SAME ACTION_RUN_AGENT handling as an
                // alarm fire (STOP-ALL, enabled re-check, backoff, circuit
                // breaker, origin "schedule", unattended).
                result?.lateRuns?.forEach { late ->
                    runCatching { onStartCommand(late, 0, startId) }
                        .onFailure { Log.e(TAG, "Late run dispatch failed for ${late.getStringExtra(EXTRA_AGENT_ID)}", it) }
                }
                // S5 recovery: close runs a dead executor / dead process left
                // open, end the MCP run tickets it left running, and re-fire a
                // fresh scheduled one once (RunRecovery, off the main thread).
                runCatching { RunRecovery.sweepInBackground(applicationContext, reason) }
                    .onFailure { Log.e(TAG, "Run recovery sweep ($reason) failed to start", it) }
                // S2: bring back the supervised services (MCP service_control)
                // that should be running. Off the main thread; while it runs the
                // service counts as having work (keepsServiceAlive), so the
                // check below keeps the foreground for the starts it makes.
                runCatching { ManagedServiceSupervisor.reconcileInBackground(applicationContext, reason) }
                    .onFailure { Log.e(TAG, "Service reconcile ($reason) failed to start", it) }
                if (!hasProtectedWork()) {
                    stopForegroundAndMark()
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                return START_STICKY
            }
            ACTION_RESIDENCY_TICK -> {
                // Started via startForegroundService (the tick alarm): enter the
                // foreground first, sample off the main thread, then drop the
                // service again if nothing else keeps it.
                startForegroundWithNotification(null)
                ResidencyLedger.onTick(applicationContext) {
                    android.os.Handler(android.os.Looper.getMainLooper()).post {
                        if (instance === this && !hasProtectedWork()) {
                            stopForegroundAndMark()
                            stopSelf(startId)
                        }
                    }
                }
                return if (hasProtectedWork()) START_STICKY else START_NOT_STICKY
            }
            ACTION_RUN_AGENT -> {
                val agentId = intent.getStringExtra(EXTRA_AGENT_ID)
                if (agentId.isNullOrBlank()) {
                    Log.w(TAG, "RUN_AGENT action received without agent id")
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                if (isGloballyHalted()) {
                    // STOP-ALL kill-switch (lib/agent-manager.ts haltAllAgents()).
                    // Scheduled runs are already blocked by alarm uninstall + the JS
                    // manual-run gate, but this is the single native chokepoint every
                    // OTHER dispatch source funnels through — currently the
                    // notification-listener trigger (NOTIFY-001), and any future
                    // native trigger — so it must fail closed here too rather than
                    // rely on each caller remembering to check upstream.
                    Log.i(TAG, "RUN_AGENT for $agentId suppressed: globally halted (STOP-ALL)")
                    val haltedMcpHandle = intent.getStringExtra(EXTRA_MCP_RUN_HANDLE)
                    val haltedMcpPrincipal = intent.getStringExtra(EXTRA_MCP_PRINCIPAL)
                    // Continuous mode: record why the loop did not continue (the
                    // agent stays enabled so RESUME brings it back).
                    Thread {
                        // An MCP run_agent launch: its ticket ends as skipped/halted.
                        if (haltedMcpHandle != null) {
                            McpRunTickets.markEndedWithoutRun(
                                applicationContext, haltedMcpHandle, agentId, haltedMcpPrincipal,
                                McpRunTickets.STATE_SKIPPED, McpRunTickets.REASON_HALTED
                            )
                        }
                        runCatching {
                            if (ContinuousLoop.configFor(applicationContext, agentId) != null) {
                                ContinuousLoop.finalizeStop(applicationContext, agentId, ContinuousStopReason.HALTED)
                            }
                        }
                    }.start()
                    if (!hasProtectedWork()) {
                        startForegroundWithNotification(null)
                        stopForegroundAndMark()
                        stopSelf(startId)
                        return START_NOT_STICKY
                    }
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                // MCP run_agent (McpRunTickets.kt). An extra that is present but
                // malformed refuses the run (fail closed); the ticket, if any,
                // can still be delivered by the guarantor.
                val mcpRunHandle = intent.getStringExtra(EXTRA_MCP_RUN_HANDLE)
                val mcpPrincipal = intent.getStringExtra(EXTRA_MCP_PRINCIPAL)
                if (intent.hasExtra(EXTRA_MCP_RUN_HANDLE) &&
                    (!McpRunTickets.isValidHandle(mcpRunHandle) || !McpRunTickets.isValidPrincipal(mcpPrincipal))
                ) {
                    Log.w(TAG, "RUN_AGENT for $agentId refused: malformed MCP run extras")
                    if (!hasProtectedWork()) {
                        startForegroundWithNotification(null)
                        stopForegroundAndMark()
                        stopSelf(startId)
                        return START_NOT_STICKY
                    }
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                val notificationText = intent.getStringExtra(EXTRA_NOTIFICATION_TEXT)
                    ?.take(MAX_NOTIFICATION_TEXT_CHARS)?.takeIf { it.isNotBlank() }
                val notificationPackage = intent.getStringExtra(EXTRA_NOTIFICATION_PACKAGE)
                    ?.take(256)?.takeIf { it.isNotBlank() }
                // Inbound notification text is untrusted third-party content by
                // definition — force the taint even if a caller forgot the extra.
                val tainted = intent.getBooleanExtra(EXTRA_TAINTED, false) || notificationText != null
                val intervalMs = intent.getLongExtra(EXTRA_INTERVAL_MS, 0L)
                val cron = intent.getStringExtra(EXTRA_CRON)
                val manual = intent.getBooleanExtra(EXTRA_MANUAL, false)
                // One-shot (lib/agent-oneshot.ts): dedupe + start marker BEFORE
                // the run (see AgentAlarmScheduler.gateOneShotFire) so a stale
                // RN re-arm or a reboot mid-run can never produce a second run.
                if (!manual && AgentAlarmScheduler.isOneShotCron(cron) &&
                    AgentAlarmScheduler.gateOneShotFire(applicationContext, agentId, cron) == AgentAlarmScheduler.OneShotFireGate.SKIP
                ) {
                    if (!hasProtectedWork()) {
                        startForegroundWithNotification(null)
                        stopForegroundAndMark()
                        stopSelf(startId)
                        return START_NOT_STICKY
                    }
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                val scheduled = intervalMs > 0 || !cron.isNullOrBlank()
                // Continuous mode: an alarm-fired iteration (interval, no cron)
                // of an agent whose json carries `continuous`. Stop conditions
                // are evaluated natively BEFORE the run; a stop is recorded and
                // never re-armed.
                val continuousConfig = if (!manual && intervalMs > 0 && cron.isNullOrBlank()) {
                    runCatching { ContinuousLoop.configFor(applicationContext, agentId) }.getOrNull()
                } else null
                if (continuousConfig != null) {
                    val gate = runCatching {
                        ContinuousLoop.gateBeforeRun(applicationContext, agentId, continuousConfig, circuitBreakerFailures(agentId))
                    }.getOrElse {
                        Log.e(TAG, "Continuous-loop gate failed for $agentId; stopping the loop (fail closed)", it)
                        ContinuousLoop.Gate.Stop(ContinuousStopReason.USER_STOP)
                    }
                    if (gate is ContinuousLoop.Gate.Stop) {
                        Log.i(TAG, "Continuous iteration for $agentId not started: ${gate.reason.code}")
                        runCatching { ContinuousLoop.finalizeStop(applicationContext, agentId, gate.reason) }
                            .onFailure { Log.e(TAG, "Failed to record continuous stop for $agentId", it) }
                        if (!hasProtectedWork()) {
                            startForegroundWithNotification(null)
                            stopForegroundAndMark()
                            stopSelf(startId)
                            return START_NOT_STICKY
                        }
                        startForegroundWithNotification(null)
                        return START_STICKY
                    }
                }
                // Arm-before-run (doze-scheduler-diagnosis Option 1): a recurring
                // cron fire arms its NEXT occurrence now, before the run, so a
                // run killed mid-way (process death, update, OEM kill) no longer
                // ends the chain. The post-run re-arm below stays as an
                // idempotent safety net, and a circuit-breaker trip still
                // cancels after it (cancel runs later, so it wins). Continuous
                // loops (interval, no cron), one-shots and manual/widget runs
                // are excluded and keep their own scheduling.
                if (!manual && !cron.isNullOrBlank() && !AgentAlarmScheduler.isOneShotCron(cron) && continuousConfig == null) {
                    try {
                        AgentAlarmScheduler.scheduleNextIfAgentEnabled(applicationContext, agentId, intervalMs, cron)
                    } catch (e: Exception) {
                        Log.e(TAG, "Arm-before-run failed for $agentId (post-run re-arm will retry)", e)
                    }
                }
                // The occurrence this run is for (late run or regular recurring
                // fire); marked STARTED right before runAgentInBackground so it
                // never runs again (claim lifecycle, AgentAlarmScheduler
                // .claimOccurrence / markOccurrenceStarted).
                var occurrenceToStart: Long? = null
                if (intent.getBooleanExtra(EXTRA_LATE, false)) {
                    // Reconcile already reserved this occurrence.
                    val expectedAt = intent.getLongExtra(EXTRA_EXPECTED_AT, 0L)
                    occurrenceToStart = expectedAt.takeIf { it > 0 }
                    Log.w(TAG, "SCHEDULE_LATE_RUN starting agent=$agentId expectedAt=$expectedAt lateBy=${System.currentTimeMillis() - expectedAt}ms")
                } else if (!manual && !cron.isNullOrBlank() && !AgentAlarmScheduler.isOneShotCron(cron) && continuousConfig == null) {
                    // A regular recurring fire claims the occurrence it was
                    // ARMED for (EXTRA_SCHEDULED_AT, not the delivery time), so
                    // a late run reconcile already dispatched for it (or would
                    // dispatch later) never runs it a second time. An alarm
                    // armed by an older build carries no identity: it runs
                    // unclaimed (the run locks and run logs still apply). A
                    // NOT_DURABLE claim still runs (the fire is the schedule).
                    val occurrence = intent.getLongExtra(EXTRA_SCHEDULED_AT, 0L).takeIf { it > 0 }
                    occurrenceToStart = occurrence
                    val claim = occurrence?.let { AgentAlarmScheduler.claimOccurrence(applicationContext, agentId, it) }
                    if (claim == AgentAlarmScheduler.Claim.CLAIMED) {
                        // Recovery tick in case this run never starts; relaxed
                        // again when it does (markOccurrenceStarted).
                        runCatching { AgentAlarmScheduler.armReservationRecovery(applicationContext, agentId) }
                            .onFailure { Log.e(TAG, "Reservation recovery tick failed for $agentId", it) }
                    }
                    if (claim == AgentAlarmScheduler.Claim.ALREADY_CLAIMED) {
                        Log.i(TAG, "SCHEDULE_DUPLICATE_SUPPRESSED agent=$agentId occurrence=$occurrence: already started, or reserved by a late-run dispatch")
                        AgentAlarmScheduler.audit(applicationContext, agentId, "duplicate_suppressed", JSONObject().put("expectedAt", occurrence))
                        if (!hasProtectedWork()) {
                            startForegroundWithNotification(null)
                            stopForegroundAndMark()
                            stopSelf(startId)
                            return START_NOT_STICKY
                        }
                        startForegroundWithNotification(null)
                        return START_STICKY
                    }
                }
                // S5 recovery re-fire (RunRecovery.dispatchRefires). All three
                // extras or none; anything malformed refuses the run.
                val refireOf = intent.getStringExtra(EXTRA_RECOVERY_REFIRE_OF)
                val isRefire = intent.hasExtra(EXTRA_RECOVERY_REFIRE_OF)
                val refireLaunchId = intent.getStringExtra(EXTRA_RECOVERY_LAUNCH_ID)
                val refireScheduledAt = intent.getLongExtra(EXTRA_RECOVERY_SCHEDULED_AT, 0L)
                if (isRefire && (!RunRecovery.isValidRunId(refireOf) || !RunRecovery.isValidRunId(refireLaunchId) ||
                        refireScheduledAt <= 0L || manual || scheduled || intent.hasExtra(EXTRA_MCP_RUN_HANDLE))
                ) {
                    Log.w(TAG, "RUN_AGENT for $agentId refused: malformed recovery re-fire extras")
                    if (!hasProtectedWork()) {
                        startForegroundWithNotification(null)
                        stopForegroundAndMark()
                        stopSelf(startId)
                        return START_NOT_STICKY
                    }
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                val notificationTriggered = intent.getBooleanExtra(EXTRA_NOTIFICATION_TRIGGER, false)
                val widgetAgent = if (manual) WidgetAgentRepository.scheduledById(applicationContext, agentId) else null
                if (manual && widgetAgent == null) {
                    // A widget PendingIntent can outlive the rendered RemoteViews.
                    // Re-read disk at tap time and refuse deleted, disabled,
                    // malformed, or no-longer-scheduled agents rather than trusting
                    // stale extras or an RN in-memory reference.
                    Log.i(TAG, "Manual widget RUN_AGENT for $agentId refused: registered scheduled agent not found")
                    if (!hasProtectedWork()) {
                        startForegroundWithNotification(null)
                        stopForegroundAndMark()
                        stopSelf(startId)
                        return START_NOT_STICKY
                    }
                    startForegroundWithNotification(null)
                    return START_STICKY
                }
                // A widget tap runs without an Activity/attending user. Mark it
                // unattended so per-action approval remains fail-closed exactly as
                // for an AlarmManager fire, even though it intentionally carries no
                // interval/cron extras and must not re-arm the schedule.
                val unattended = scheduled || manual || (notificationTriggered && !isAppUiForeground()) || isRefire
                startForegroundWithNotification("Agent running in background")
                if (manual) {
                    ScouterStateStore(applicationContext).recordWidgetAgentRunStarted(
                        agentId,
                        widgetAgent!!.name
                    )
                    ScouterWidgetProvider.updateAll(applicationContext, force = true)
                }
                // POLICY-001 run origin (lib/agent-action-policy.ts RunOrigin).
                // Most-proactive signal wins: an inbound notification (trigger
                // or text) beats a schedule, a schedule beats a widget tap, and
                // only a run with NO automatic signal at all — the in-app "Run
                // now" / @agent path through TerminalEmulatorModule.runAgent()
                // — is "user". A tainted run with no other signal is some other
                // inbound event. Boot re-arms alarms, so a post-boot fire
                // arrives here as "schedule".
                // "user" additionally requires the POSITIVE marker that only
                // TerminalEmulatorModule.runAgent() sets — an alarm PendingIntent
                // always carries EXTRA_INTERVAL_MS (even 0 for a one-shot), and
                // any other/future caller without the marker falls through to
                // "event" (proactive), never to "user" (fail-closed).
                // MCP run_agent launches (EXTRA_MCP_RUN_HANDLE) carry none of
                // these extras and use origin "event" explicitly. Local-plan
                // launches always pass ingress reason "mcp" to AgentRuntime,
                // including when the launch grant came from an always-allow rule.
                val origin = when {
                    mcpRunHandle != null -> "event"
                    notificationTriggered || notificationText != null -> "notification"
                    scheduled || intent.hasExtra(EXTRA_INTERVAL_MS) || intent.hasExtra(EXTRA_CRON) -> "schedule"
                    // S5 recovery: the re-fire of a scheduled run is that schedule's run.
                    isRefire -> "schedule"
                    manual -> "widget"
                    tainted -> "event"
                    intent.getStringExtra(EXTRA_RUN_ORIGIN) == "user" -> "user"
                    else -> "event"
                }
                // Every service gate above has passed; the worker thread marks
                // the occurrence STARTED immediately before AgentRuntime.runAgent.
                if (!isRefire) {
                    runAgentInBackground(agentId, tainted, unattended, manual, widgetAgent?.name, notificationText, notificationPackage, intervalMs, cron, origin, mcpRunHandle, mcpPrincipal, occurrenceToStart,
                        localPlanSha256 = if (mcpRunHandle == null) intent.getStringExtra(EXTRA_LOCAL_PLAN_SHA256) else null,
                        mcpLocalPlanPinSha = if (mcpRunHandle != null) intent.getStringExtra(EXTRA_MCP_LOCAL_PLAN_PIN) else null,
                        mcpRedelivery = intent.getBooleanExtra(EXTRA_MCP_REDELIVERY, false))
                } else {
                    // S5 recovery re-fire: no occurrence of its own (never claimed / STARTED).
                    runAgentInBackground(
                        agentId, tainted, unattended, manual, widgetAgent?.name, notificationText, notificationPackage, intervalMs, cron, origin, mcpRunHandle, mcpPrincipal, null,
                        recoveryScheduledAt = refireScheduledAt,
                        refireOf = refireOf,
                        recoveryLaunchId = refireLaunchId
                    )
                }
                return START_STICKY
            }
        }

        // Default: start/restart with base notification. A null intent is the
        // system's sticky restart after this process was killed: bring the
        // supervised services back (S2) before deciding whether to stay.
        if (intent == null) {
            runCatching { ManagedServiceSupervisor.reconcileInBackground(applicationContext, "sticky") }
                .onFailure { Log.e(TAG, "Service reconcile (sticky) failed to start", it) }
        }
        if (!hasProtectedWork()) {
            Log.i(TAG, "Default start with no sessions — not keeping empty service sticky")
            startForegroundWithNotification(null)
            stopForegroundAndMark()
            stopSelf(startId)
            return START_NOT_STICKY
        }
        startForegroundWithNotification(null)
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // This is the key method — called when user swipes app from recents.
        // Re-assert foreground status so Android doesn't kill the process.
        Log.i(TAG, "onTaskRemoved — re-asserting foreground service")
        if (!hasProtectedWork()) {
            stopSelf()
        } else {
            startForegroundWithNotification(null)
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isForegroundNow = false
        if (instance === this) instance = null
        userPresentReceiver?.let { runCatching { unregisterReceiver(it) } }
        userPresentReceiver = null
        mcpRunWakeReceiver?.let { runCatching { unregisterReceiver(it) } }
        mcpRunWakeReceiver = null
        runCatching { OverlayGuard.unregister(applicationContext) }
        CodexRemoteHost.wake()
        Log.i(TAG, "Service destroyed sessions=${sessionRegistry.size} ids=${sessionRegistry.keys.joinToString(",")}")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ── Private helpers ─────────────────────────────────────────────────

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Terminal Session",
                NotificationManager.IMPORTANCE_LOW      // no sound, no heads-up
            ).apply {
                description = "Keeps terminal sessions alive in the background"
                setShowBadge(false)
                setSound(null, null)
                enableLights(false)
                enableVibration(false)
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(extraInfo: String?): Notification {
        // Tapping the notification opens the app
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val pendingLaunch = if (launchIntent != null) {
            PendingIntent.getActivity(
                this, 0, launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        } else null

        // "Exit" action to stop the service + kill sessions
        val stopIntent = Intent(this, TerminalSessionService::class.java).apply {
            action = ACTION_STOP
        }
        val pendingStop = PendingIntent.getService(
            this, 1, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val sessionCount = sessionRegistry.size
        val codexActive = CodexRemoteHost.isHostActive()
        val contentText = when {
            extraInfo?.isNotBlank() == true -> extraInfo
            codexActive -> "ChatGPT connected: ChatGPT can run commands on this phone while this is on. Tap Disconnect to stop."
            sessionCount == 1 -> "Terminal session active"
            sessionCount > 1 -> "$sessionCount terminal sessions active"
            else -> "Terminal running"
        }

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this).setPriority(Notification.PRIORITY_LOW)
        }

        if (codexActive) {
            val disconnectIntent = Intent(this, TerminalSessionService::class.java).apply {
                action = ACTION_CODEX_REMOTE_DISCONNECT
            }
            val pendingDisconnect = PendingIntent.getService(
                this, 2, disconnectIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(Notification.Action.Builder(null, "Disconnect ChatGPT", pendingDisconnect).build())
            builder.setStyle(Notification.BigTextStyle().bigText(contentText))
        }
        return builder
            .setContentTitle(if (codexActive) "Shelly - ChatGPT remote control on" else "Shelly")
            .setContentText(contentText)
            .setSmallIcon(android.R.drawable.ic_menu_manage) // system icon — replace with your own later
            .setOngoing(true)
            .setContentIntent(pendingLaunch)
            .addAction(
                Notification.Action.Builder(
                    null, "Exit", pendingStop
                ).build()
            )
            .build()
    }

    private fun stopForegroundAndMark() {
        isForegroundNow = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        CodexRemoteHost.wake()
    }

    private fun startForegroundWithNotification(info: String?) {
        val notification = buildNotification(info)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                // API 34+: must specify foregroundServiceType
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            isForegroundNow = true
        } catch (e: Exception) {
            isForegroundNow = false
            Log.e(TAG, "Failed to start foreground", e)
        }
        CodexRemoteHost.wake()
    }

    private fun updateNotification(info: String) {
        val notification = buildNotification(info)
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, notification)
    }

    private fun runAgentInBackground(
        agentId: String,
        tainted: Boolean,
        unattended: Boolean,
        widgetManual: Boolean = false,
        widgetAgentName: String? = null,
        notificationText: String? = null,
        notificationPackage: String? = null,
        intervalMs: Long = 0L,
        cron: String? = null,
        origin: String = "event",
        /** MCP run_agent (McpRunTickets.kt): the run ticket to report into. */
        mcpRunHandle: String? = null,
        mcpPrincipal: String? = null,
        /** The schedule occurrence this run is for (late run / regular
         *  recurring fire), marked STARTED right before AgentRuntime.runAgent. */
        scheduledOccurrence: Long? = null,
        /** S5 recovery re-fire: the slot it recovers (RunRecovery). */
        recoveryScheduledAt: Long? = null,
        refireOf: String? = null,
        recoveryLaunchId: String? = null,
        localPlanSha256: String? = null,
        mcpLocalPlanPinSha: String? = null,
        mcpRedelivery: Boolean = false,
    ) {
        activeAgentRuns.incrementAndGet()
        // Fable5 review (2026-08-29): recorded before the run starts so
        // scheduledRunFailed() can require a run-log written at or after
        // this point — see its own doc comment for why a stale log from a
        // PREVIOUS run must never be misread as this run's outcome.
        val runStartMs = System.currentTimeMillis()
        Thread {
            val wakeLock = acquireAgentWakeLock(agentId)
            // B: watch the action-approval request dir natively from the FGS so a
            // draft/notify/webhook approval notification still posts when the app is
            // backgrounded or the RN JS thread is paused/thermal-killed (the RN
            // 500ms poll in app/_layout.tsx only runs while the Activity is alive).
            val approvalObserver = startAgentActionApprovalObserver()
            var runResult: AgentRunResult? = null
            var crashType: String? = null
            // MCP run_agent: only an `accepted` ticket of this agent and principal
            // may start the run (accepted -> running), and only while the launch
            // grant still holds (signed deadline, approved binding, enabled
            // target, rule; McpRunLauncher.authorizeStart, under the ticket lock
            // shared with token revoke). Anything else skips it.
            var mcpStarted = false
            var mcpHaltGeneration: Long? = null
            var mcpActionsPreapproved = false
            // Taken the moment the run returns (before any cleanup): bounds which
            // run log / result file belong to this MCP run.
            var runEndMs = 0L
            try {
                if (mcpRunHandle != null) {
                    mcpStarted = synchronized(IngressHaltCoordinator.lock) {
                        mcpHaltGeneration = IngressHaltCoordinator.generation()
                        McpRunTickets.markRunning(applicationContext, mcpRunHandle, agentId, mcpPrincipal) { ticket ->
                            if (IngressHaltCoordinator.halted(applicationContext)) McpRunTickets.REASON_HALTED
                            else if (ticket.localPlanPinSha != mcpLocalPlanPinSha) McpRunTickets.REASON_UNAUTHORIZED
                            else McpRunLauncher.authorizeStart(applicationContext, ticket, mcpRedelivery) { mcpActionsPreapproved = it }
                        }
                    }
                }
                if (mcpRunHandle != null && !mcpStarted) {
                    Log.w(TAG, "MCP run of $agentId not started: its run ticket does not allow it")
                } else {
                    // AgentRuntime announces the run outcome itself (agent-result /
                    // error notification); we don't need its return value here.
                    runResult = AgentRuntime.runAgent(
                        applicationContext,
                        agentId,
                        tainted = tainted,
                        unattended = unattended || mcpActionsPreapproved,
                        mcpActionsPreapproved = mcpActionsPreapproved,
                        mcpHaltGeneration = mcpHaltGeneration,
                        localPlanSha256 = localPlanSha256,
                        mcpLocalPlanPinSha = mcpLocalPlanPinSha,
                        notificationText = notificationText,
                        notificationPackage = notificationPackage,
                        origin = origin,
                        ingressRunReason = if (mcpRunHandle != null && (!mcpActionsPreapproved || mcpLocalPlanPinSha != null)) AgentIngressTaint.RUN_REASON_MCP else null,
                        // Claim lifecycle: AgentRuntime calls this after every
                        // gate and preparation step (extraction, stale-lock
                        // cleanup, local-LLM preflight), immediately before the
                        // executor process launches — from then on the
                        // occurrence never runs again. A death before it
                        // leaves only a reservation, which is recoverable
                        // (AgentAlarmScheduler.claimOccurrence); while this
                        // process is inside AgentRuntime the run counts as live
                        // (NativeAgentRunRegistry, isAgentRunLive).
                        onExecutionStart = scheduledOccurrence?.let { occ ->
                            val markStarted: () -> Unit = { AgentAlarmScheduler.markOccurrenceStarted(applicationContext, agentId, occ) }
                            markStarted
                        },
                        // Refused inside AgentRuntime before any executor
                        // launched: "previous run still active" DEFERS the
                        // occurrence (recoverable once that run ends); every
                        // other refusal SETTLES it (the failure / backoff /
                        // circuit-breaker path owns it; never re-dispatched).
                        // A dispatch with no runtime outcome at all (crash,
                        // process death) leaves the reservation, which is
                        // re-dispatched inside its window once abandoned.
                        onRefusedBeforeLaunch = scheduledOccurrence?.let { occ ->
                            val markRefused: (Boolean, String) -> Unit = { previousRunActive, reason ->
                                if (previousRunActive) {
                                    AgentAlarmScheduler.markOccurrenceDeferred(applicationContext, agentId, occ)
                                } else {
                                    AgentAlarmScheduler.markOccurrenceSettled(applicationContext, agentId, occ, reason)
                                }
                            }
                            markRefused
                        },
                        // S5 recovery: the slot this run is for (a re-fire
                        // recovers its dead run's slot), for the launch record.
                        scheduledAtMs = scheduledOccurrence ?: recoveryScheduledAt,
                        refireOf = refireOf,
                        recoveryLaunchId = recoveryLaunchId
                    )
                    runEndMs = System.currentTimeMillis()
                }
            } catch (e: Exception) {
                if (runEndMs == 0L) runEndMs = System.currentTimeMillis()
                Log.e(TAG, "Agent $agentId crashed while running", e)
                crashType = e.javaClass.simpleName
            } finally {
                runCatching { approvalObserver?.stopWatching() }
                releaseAgentWakeLock(wakeLock, agentId)
            }
            // A crash or a null result ends the ticket failed/crashed.
            if (mcpRunHandle != null && mcpStarted) {
                McpRunTickets.markFinished(applicationContext, mcpRunHandle, runResult, runStartMs, runEndMs)
            }

            // Decide the next alarm only after the unattended run outcome is
            // known. This makes the circuit breaker independent of RN/foreground
            // log sync. The counter is native-persistent across process death;
            // the third consecutive failure disables metadata and cancels both
            // live and boot-restored schedules before another alarm can be armed.
            if (AgentAlarmScheduler.isOneShotCron(cron)) {
                // One-shot (lib/agent-oneshot.ts): its single fire is spent —
                // retire it and never re-arm. "done" when the run started
                // (success or failure); "missed" + one notification when it
                // was refused before starting (disabled / backoff / previous
                // run still active) or crashed before returning. No
                // circuit-breaker bookkeeping: there is no next run.
                try {
                    val status = AgentAlarmScheduler.oneShotOutcomeStatus(runResult)
                    val wrote = AgentAlarmScheduler.completeOneShot(applicationContext, agentId, status, cron)
                    if (wrote && status == AgentAlarmScheduler.ONE_SHOT_STATUS_MISSED) {
                        val reason = runResult?.stderr?.takeIf { it.isNotBlank() }?.take(160)
                            ?: "runtime ${crashType ?: "unavailable"}"
                        AgentAlarmScheduler.notifyOneShotNotRun(applicationContext, agentId, reason)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to retire one-shot $agentId", e)
                }
            } else if (!widgetManual && intervalMs > 0 && cron.isNullOrBlank() &&
                runCatching { ContinuousLoop.configFor(applicationContext, agentId) != null }.getOrDefault(false)
            ) {
                // Continuous mode: the same circuit breaker counts this
                // iteration, then the loop either re-arms at now + cooldown
                // (exact when permitted) or records why it stopped. The config
                // is re-read so an edit made during the run applies.
                try {
                    val shouldRearm = recordScheduledRunOutcome(agentId, !scheduledRunFailed(agentId, runResult, runStartMs))
                    val config = ContinuousLoop.configFor(applicationContext, agentId)
                    if (config == null) {
                        // No longer continuous (edited / deleted mid-run): do NOT
                        // re-arm here — an interval re-arm would turn the old
                        // loop into an unlimited interval agent past every stop
                        // gate (and could replace a cron alarm JS just armed).
                        // Scheduling an edited agent is installSchedule's job.
                        ContinuousLoop.cancelRunningNotification(applicationContext, agentId)
                    } else {
                        ContinuousLoop.afterRun(applicationContext, agentId, config, circuitBreakerFailures(agentId), !shouldRearm)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to settle continuous iteration for $agentId", e)
                    // Never leave a "running" notification behind a loop that
                    // could not be settled.
                    runCatching { ContinuousLoop.cancelRunningNotification(applicationContext, agentId) }
                }
            } else if (intervalMs > 0 || !cron.isNullOrBlank()) {
                // The next occurrence was already armed when this fire arrived
                // (arm-before-run above); re-arming the same time again here is
                // an idempotent safety net. A circuit-breaker trip cancels it.
                val shouldRearm = recordScheduledRunOutcome(agentId, !scheduledRunFailed(agentId, runResult, runStartMs))
                if (shouldRearm) {
                    try {
                        AgentAlarmScheduler.scheduleNextIfAgentEnabled(applicationContext, agentId, intervalMs, cron)
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed to re-arm next alarm for $agentId", e)
                    }
                }
            }

            if (widgetManual) {
                val result = runResult
                ScouterStateStore(applicationContext).recordWidgetAgentRunFinished(
                    agentId = agentId,
                    agentName = widgetAgentName ?: agentId,
                    success = result?.success == true,
                    error = when {
                        crashType != null -> "runtime $crashType"
                        result == null -> "runtime unavailable"
                        result.success -> null
                        else -> "exit ${result.exitCode}"
                    }
                )
                ScouterWidgetProvider.updateAll(applicationContext, force = true)
            }

            // The run outcome (success/failure + a readable preview) is announced
            // exactly once by the agent-result notification (NotificationDispatcher),
            // so we deliberately do NOT post a separate "Agent completed: <id>" card
            // here — that was duplicate noise. We only manage the ongoing foreground
            // notification's lifecycle.
            val remainingAgents = activeAgentRuns.decrementAndGet()
            if (sessionRegistry.isEmpty() && remainingAgents <= 0 &&
                !runCatching { CodexRemoteHost.keepsServiceAlive(applicationContext) }.getOrDefault(false) &&
                !ManagedServiceSupervisor.keepsServiceAlive()
            ) {
                stopForegroundAndMark()
                stopSelf()
            } else {
                // Terminals are still alive (or another agent is running): revert the
                // ongoing notification to its base text instead of leaving it on the
                // "Agent running" line.
                updateNotification("")
            }
        }.apply {
            name = "ShellyAgent-$agentId"
            isDaemon = true
            start()
        }
    }

    private fun hasProtectedWork(): Boolean =
        sessionRegistry.isNotEmpty() || activeAgentRuns.get() > 0 ||
            // Queued drafts wait for an unlock only this service can observe.
            runCatching { ClosePawDrafts.hasWork(applicationContext) }.getOrDefault(false) ||
            runCatching { CodexRemoteHost.keepsServiceAlive(applicationContext) }.getOrDefault(false) ||
            // MCP service_control: a supervised service is running.
            ManagedServiceSupervisor.keepsServiceAlive()

    /** ClosePawDrafts: the queue emptied, so re-check whether to stay. */
    fun onDraftQueueDrained() = onCodexRemoteChanged()

    /** CodexRemoteHost: the host started/stopped or is no longer wanted. */
    fun onCodexRemoteChanged() {
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            if (instance !== this) return@post
            if (!hasProtectedWork()) {
                Log.i(TAG, "Codex remote host gone and nothing else to keep - stopping service")
                stopForegroundAndMark()
                stopSelf()
            } else {
                updateNotification("")
            }
        }
    }

    /**
     * Mirrors lib/agent-manager.ts's haltSentinelPath() ($HOME/.shelly/agents/.halted).
     * Written/removed by haltAllAgents()/resumeAllAgents() on the JS side; this is a
     * plain file existence check so a JS-thread pause/kill can never mask the halt.
     * Fails closed on unexpected I/O: losing the ability to verify a kill switch
     * must never be interpreted as permission to execute.
     */
    private fun isGloballyHalted(): Boolean {
        return try {
            val homeDir = HomeInitializer.getHomeDir(applicationContext)
            File(homeDir, ".shelly/agents/.halted").exists()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to check global halt sentinel; defaulting to halted (fail closed)", e)
            true
        }
    }

    private fun isAppUiForeground(): Boolean {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        return state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    private fun scheduledRunFailed(agentId: String, result: AgentRunResult?, runStartMs: Long): Boolean {
        if (result == null) return true
        // Fable5 review A-7 (2026-08-29, tracked in DEFERRED.md since
        // 2026-08-14): this used to `if (result.success) return false` before
        // ever looking at the run-log, so a "soft failure" — the script
        // itself exits 0 but writes status:"error" to its run-log (e.g. a
        // missing/invalid API key it catches and reports rather than
        // crashing on) — could never be counted by this circuit breaker no
        // matter how many times it repeated. The run-log's own status is now
        // always consulted first; exitCode is only a fallback for when no
        // run-log is found at all (e.g. the script crashed before it could
        // write one).
        return try {
            val homeDir = HomeInitializer.getHomeDir(applicationContext)
            val logDir = File(homeDir, ".shelly/agents/logs/$agentId")
            val latestStatus = logDir.listFiles { file -> file.isFile && file.extension == "json" }
                ?.mapNotNull { file ->
                    runCatching {
                        val json = JSONObject(file.readText())
                        if (json.optString("agentId") != agentId || !json.has("timestamp")) null
                        else json.optLong("timestamp") to json.optString("status")
                    }.getOrNull()
                }
                // Fable5 follow-up (2026-08-29): only a log written at or
                // after THIS run started may be trusted as this run's
                // outcome — every writer (both PlanSpec executor's Date.now()
                // and the legacy .sh executor's `${TS}000`) uses millisecond
                // epoch, matching runStartMs, so this comparison is safe
                // across both executors. Without this filter, a script that
                // crashes before writing its own log (before its `finish`/
                // `write_failure_log` trap fires) would fall through to the
                // PREVIOUS run's now-stale log — silently miscounting today's
                // crash as yesterday's outcome, or missing a failure entirely
                // if the stale log happened to say "ok".
                //
                // Fable5 3rd-pass review (2026-08-29): the legacy .sh executor's
                // `${TS}000` has second precision (its sub-second digits are
                // always 000), but runStartMs is millisecond-precise. A script
                // that starts and finishes within the SAME second as this run
                // began could log e.g. 45000ms against a runStartMs of 45678ms
                // and get wrongly filtered out as "before this run started".
                // Floor runStartMs to the second before comparing -- a log from
                // the genuinely previous run is always at least tens of seconds
                // older, so this can't reintroduce a stale-log false positive.
                ?.filter { (timestamp, _) -> timestamp >= (runStartMs / 1000) * 1000 }
                ?.maxByOrNull { it.first }
                ?.second
            if (latestStatus != null) {
                // Match the JS circuit breaker: skipped and transient unavailable
                // outcomes break the error streak; only status=error increments it.
                latestStatus == "error"
            } else {
                !result.success
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not classify scheduled outcome for $agentId; counting as failure", e)
            true
        }
    }

    private fun circuitBreakerFailures(agentId: String): Int =
        getSharedPreferences(CIRCUIT_BREAKER_PREFS, Context.MODE_PRIVATE).getInt(agentId, 0)

    @Synchronized
    private fun recordScheduledRunOutcome(agentId: String, success: Boolean): Boolean {
        val prefs = getSharedPreferences(CIRCUIT_BREAKER_PREFS, Context.MODE_PRIVATE)
        if (success) {
            prefs.edit().remove(agentId).commit()
            return true
        }
        val failures = prefs.getInt(agentId, 0) + 1
        if (!prefs.edit().putInt(agentId, failures).commit()) {
            Log.e(TAG, "Circuit breaker counter persistence failed for $agentId; suppressing re-arm")
            disableScheduledAgent(agentId)
            return false
        }
        if (failures < CIRCUIT_BREAKER_THRESHOLD) return true

        Log.e(TAG, "Circuit breaker tripped for $agentId after $failures consecutive failures")
        // A later explicit re-enable starts a fresh consecutive-failure window.
        prefs.edit().remove(agentId).commit()
        disableScheduledAgent(agentId)
        return false
    }

    private fun disableScheduledAgent(agentId: String) {
        try {
            AgentAlarmScheduler.cancel(applicationContext, agentId)
        } catch (e: Exception) {
            Log.e(TAG, "Circuit breaker failed to cancel alarm for $agentId", e)
        }
        try {
            val homeDir = HomeInitializer.getHomeDir(applicationContext)
            val agentFile = File(homeDir, ".shelly/agents/$agentId.json")
            val json = JSONObject(agentFile.readText())
            if (json.optString("id") == agentId) {
                json.put("enabled", false)
                agentFile.writeText(json.toString(2))
            } else {
                Log.e(TAG, "Circuit breaker refused metadata update for $agentId: id mismatch")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Circuit breaker failed to persist disabled state for $agentId", e)
        }
    }

    private fun acquireAgentWakeLock(agentId: String): PowerManager.WakeLock? {
        return try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "shelly:agent:$agentId").also {
                it.setReferenceCounted(false)
                it.acquire(35 * 60 * 1000L)
                Log.i(TAG, "Agent WakeLock acquired: $agentId")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to acquire agent WakeLock for $agentId", e)
            null
        }
    }

    private fun releaseAgentWakeLock(wakeLock: PowerManager.WakeLock?, agentId: String) {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock.release()
                Log.i(TAG, "Agent WakeLock released: $agentId")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to release agent WakeLock for $agentId", e)
        }
    }

    /**
     * B: native FileObserver on the agent-action-approval request dir. Posts the
     * approval notification via NotificationDispatcher independent of the RN JS
     * thread, so approvals survive backgrounding / thermal throttling (the RN
     * 500ms poll only runs while the Activity is alive). Dedupes by runId; the RN
     * poll still handles cancel/cleanup + foreground responsiveness.
     */
    private fun startAgentActionApprovalObserver(): FileObserver? {
        return try {
            val dir = AgentActionApprovalBridge.requestDir(applicationContext)
            val mask = FileObserver.CREATE or FileObserver.MOVED_TO or FileObserver.CLOSE_WRITE
            val seen = java.util.Collections.synchronizedSet(HashSet<String>())
            val observer = if (Build.VERSION.SDK_INT >= 29) {
                object : FileObserver(dir, mask) {
                    override fun onEvent(event: Int, path: String?) = onApprovalRequestEvent(dir, path, seen)
                }
            } else {
                @Suppress("DEPRECATION")
                object : FileObserver(dir.absolutePath, mask) {
                    override fun onEvent(event: Int, path: String?) = onApprovalRequestEvent(dir, path, seen)
                }
            }
            observer.startWatching()
            observer
        } catch (e: Exception) {
            Log.w(TAG, "Failed to start agent action approval observer", e)
            null
        }
    }

    private fun onApprovalRequestEvent(dir: File, path: String?, seen: MutableSet<String>) {
        if (path == null || !path.startsWith("action-") || !path.endsWith(".json")) return
        try {
            val request = AgentActionApprovalBridge.fromRequestFile(applicationContext, File(dir, path)) ?: return
            if (!seen.add(request.runId)) return
            NotificationDispatcher(applicationContext).notifyAgentActionApprovalNeeded(request)
            Log.i(TAG, "Approval notification posted via FGS observer run=${request.runId}")
        } catch (e: Exception) {
            Log.w(TAG, "FGS approval observer dispatch failed for $path", e)
        }
    }
}
