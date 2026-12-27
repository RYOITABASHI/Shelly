package expo.modules.terminalemulator

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log

/**
 * "An AI is waiting for your approval": posted by McpRawToolConsumer when a
 * run_command / write_file needs the tap and Shelly is not open, and by RN
 * (lib/mcp-approval-foregrounding.ts) when its dialog is waiting but Shelly is
 * not on screen. The tap only
 * opens Shelly (on the lock screen the system asks for the unlock first),
 * where RN's dialog shows the request; nothing can be approved from here. The
 * command, path and content are never put in the notification (lock screen,
 * other apps' listeners).
 */
internal object McpRawApprovalNotifier {
    private const val TAG = "McpRawApproval"
    const val CHANNEL_ID = "mcp_raw_approval"
    private const val NOTIFICATION_ID = 0x37C1A04A
    /** RN's own request; separate, so neither side cancels the other's. */
    const val DIALOG_NOTIFICATION_ID = 0x37C1A04C
    private const val REQUEST_CODE = 0x37C1A04B

    /** Sound / pop-up at most this often; a request in between only updates the shade. */
    private const val ALERT_COOLDOWN_MS = 30_000L
    private const val QUIET_GROUP = "mcp_raw_approval_quiet"
    @Volatile private var lastAlertAt = 0L

    /** False when it cannot be shown (notifications or this channel off). */
    fun post(context: Context, tool: String, remainingMs: Long, id: Int = NOTIFICATION_ID): Boolean = try {
        val nm = context.getSystemService(NotificationManager::class.java)
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        if (nm == null || launch == null || remainingMs <= 0L || !nm.areNotificationsEnabled() || !channelOn(context, nm)) {
            false
        } else {
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
            val tap = PendingIntent.getActivity(
                context, REQUEST_CODE, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val body = context.getString(
                when (tool) {
                    "run_command" -> R.string.mcp_raw_approval_body_command
                    "write_file", "put_file" -> R.string.mcp_raw_approval_body_write
                    else -> R.string.mcp_raw_approval_body_other
                },
            )
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, CHANNEL_ID).setTimeoutAfter(remainingMs)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH)
            }
            builder
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_REMINDER)
                .setContentTitle(context.getString(R.string.mcp_approval_foreground_overlay))
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setContentIntent(tap)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
            val now = SystemClock.elapsedRealtime()
            val quiet = lastAlertAt != 0L && now - lastAlertAt < ALERT_COOLDOWN_MS
            if (!quiet) {
                lastAlertAt = now
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                // What NotificationCompat.setSilent does: only the (absent) group summary may alert.
                builder.setGroup(QUIET_GROUP).setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            }
            nm.notify(id, builder.build())
            true
        }
    } catch (e: Exception) {
        Log.w(TAG, "approval notification not posted type=${e.javaClass.simpleName}")
        false
    }

    fun cancel(context: Context, id: Int = NOTIFICATION_ID) {
        runCatching { context.getSystemService(NotificationManager::class.java)?.cancel(id) }
    }

    private fun channelOn(context: Context, nm: NotificationManager): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID, context.getString(R.string.mcp_raw_approval_channel_name), NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = context.getString(R.string.mcp_raw_approval_channel_description)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
        return nm.getNotificationChannel(CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE
    }
}
