package expo.modules.terminalemulator

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Launcher ingress Phase 2 (phase 2 fact sheet P2-A1 (b)): the "please
 * review" notification for a pending launcher submission while Shelly is in
 * the background, the same shape as AgentAddHandoff's: its tap only opens
 * Shelly, where the foreground approval prompt (RN, hooks/use-launcher-approval.ts)
 * shows the oldest pending submission. The notification never carries the
 * instruction text (lock screen, other apps' listeners); it is cancelled once
 * nothing is pending and times out with the approval window. The separate
 * handoff uses an overlay when unlocked and a full-screen prompt when locked.
 *
 * Everything runs on one background thread: the Binder thread of the
 * launcher Provider only enqueues ([onPending]) and never waits (R4).
 */
object LauncherApprovalNotifier {
    private const val TAG = "LauncherApproval"
    const val CHANNEL_ID = "launcher_submission_review"
    // Next to AgentAddHandoff / ClosePaw's 0x37C1A0xx ids, unused elsewhere.
    const val NOTIFICATION_ID = 0x37C1A048
    private const val REQUEST_CODE = 0x37C1A049

    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "ShellyLauncherApproval").apply { isDaemon = true }
    }

    // Owned by the presentation thread. Each entry closes only its own handoff.
    private val handoffs = mutableMapOf<String, () -> Unit>()

    /** A pending submission was just written. Queue its review presentation without waiting. */
    fun onPending(context: Context, submission: McpRunTickets.Submission) {
        try {
            val app = context.applicationContext
            executor.execute {
                val deadline = LauncherSubmissionCore.expiresAt(submission)
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0L || !IngressHaltCoordinator.owns(submission.id)) return@execute
                val pending = McpRunTickets.pendingSubmissionIds(app)
                if (pending != null && submission.id !in pending) return@execute
                runCatching {
                    if (!AgentAddHandoff.isForeground()) post(app, remaining)
                }.onFailure { Log.w(TAG, "review notification failed type=${it.javaClass.simpleName}") }
                IngressHaltCoordinator.onClose(submission.id) {
                    executor.execute { finishPresentation(app, submission.id) }
                }
                runCatching {
                    if (pending != null) present(app, submission.id, deadline)
                }.onFailure { Log.w(TAG, "review handoff failed type=${it.javaClass.simpleName}") }
            }
        } catch (e: Exception) {
            Log.w(TAG, "review presentation not queued type=${e.javaClass.simpleName}")
        }
    }

    private fun present(app: Context, id: String, deadline: Long) {
        if (!IngressHaltCoordinator.owns(id) || AgentAddHandoff.isForeground()) return
        val lease = IngressHaltCoordinator.leaseFor(id) ?: return
        val close: () -> Unit = when (McpApprovalForeground.blocker(app)) {
            null -> {
                val overlay = McpApprovalForeground.show(app, deadline, canPresent = { IngressHaltCoordinator.owns(id) }) ?: return
                ({ McpApprovalForeground.hide(overlay) { IngressHaltCoordinator.teardown(id, lease = lease) } })
            }
            McpInstallOpDecision.FG_LOCKED -> {
                if (McpLockScreenPrompt.blocker(app) != null) return
                val prompt = McpLockScreenPrompt.openLauncher(app, id, deadline) ?: return
                ({ McpLockScreenPrompt.close(app, prompt) { IngressHaltCoordinator.teardown(id, lease = lease) } })
            }
            else -> return
        }
        handoffs[id] = close
        executor.schedule(
            Runnable { finishPresentation(app, id) },
            (deadline - System.currentTimeMillis()).coerceAtLeast(0L),
            TimeUnit.MILLISECONDS,
        )
    }

    private fun finishPresentation(app: Context, id: String) {
        val owner = IngressHaltCoordinator.launcherOwner()
        if (owner == null || owner == id) cancel(app)
        val close = handoffs.remove(id)
        if (close == null) IngressHaltCoordinator.teardown(id) else close()
    }

    /** After a decision or expiry, close completed handoffs and refresh the fallback notification. */
    fun refreshAsync(context: Context) {
        try {
            val app = context.applicationContext
            executor.execute {
                try {
                    val pending = McpRunTickets.pendingSubmissionIds(app)
                    if (pending.isNullOrEmpty()) cancel(app)
                    if (pending != null) {
                        val reserved = IngressHaltCoordinator.launcherOwner()
                        if (reserved != null && reserved !in pending) finishPresentation(app, reserved)
                        for (id in handoffs.keys - pending) finishPresentation(app, id)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "review notification refresh failed type=${e.javaClass.simpleName}")
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "review notification refresh not queued type=${e.javaClass.simpleName}")
        }
    }

    fun cancel(context: Context) {
        runCatching { context.getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID) }
    }

    private fun post(context: Context, remainingMs: Long): Boolean {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return false
        if (!nm.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.launcher_review_channel_name),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply { description = context.getString(R.string.launcher_review_channel_description) }
            nm.createNotificationChannel(channel)
            if (nm.getNotificationChannel(CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        // The tap only opens Shelly; RN then shows the oldest pending submission.
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return false
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        val tap = PendingIntent.getActivity(
            context,
            REQUEST_CODE,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_ID).setTimeoutAfter(remainingMs)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH)
        }
        builder
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentTitle(context.getString(R.string.launcher_review_notification_title))
            .setContentText(context.getString(R.string.launcher_review_notification_body))
            .setStyle(Notification.BigTextStyle().bigText(context.getString(R.string.launcher_review_notification_body)))
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentIntent(tap)
            .setAutoCancel(true)
        nm.notify(NOTIFICATION_ID, builder.build())
        return true
    }
}
