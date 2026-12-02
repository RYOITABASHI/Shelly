package expo.modules.terminalemulator

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * The lock-screen approval prompt (owner decision 2026-11-29) for
 * update_pipeline_config / update_delivery_script / stage_install, opened by
 * McpLockScreenPrompt's full-screen notification over the keyguard. Shows
 * what RN's dialog shows (summary, detail, origin "外部 (MCP)", client token
 * id) with [拒否] [承認]:
 *  - 拒否: decided at once (no authentication) → RN's `denied`.
 *  - 承認: KeyguardManager.requestDismissKeyguard; ONLY onDismissSucceeded
 *    approves (McpLockScreenApproval.Machine). Cancelled / error = no
 *    decision (audited `lock_screen_auth_failed`), the prompt stays.
 * After an approval Shelly's own activity is started (so RN comes up and runs
 * the request without a second tap). The consumer owns everything else
 * (audit of the outcome, the token, the handoff, the answer). Launcher
 * ingress uses the same prompt to unlock and open its RN review modal.
 *
 * Not exported; its own empty task affinity, excluded from recents.
 */
class McpLockScreenApprovalActivity : Activity() {
    companion object {
        private const val TAG = "McpLockScreenApproval"
    }

    private var entry: McpLockScreenPrompt.Entry? = null
    private val onClosed: () -> Unit = { runOnUiThread { if (!isFinishing) finish() } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val e = McpLockScreenPrompt.get(
            intent?.getStringExtra(McpLockScreenPrompt.EXTRA_HANDLE)
                ?: intent?.getStringExtra(McpApprovalForeground.EXTRA_PRESENTATION_REQUEST_ID),
        )
        if (e == null || e.closed || e.lost || e.activity != null || !IngressHaltCoordinator.owns(e.callId)) {
            finish()
            return
        }
        if (e.launcherSubmissionId != null &&
            e.machine.state(System.currentTimeMillis()) == McpLockScreenApproval.State.EXPIRED
        ) {
            finish()
            return
        }
        entry = e
        e.closeListeners.add(onClosed)
        if (!e.unlocked && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else if (!e.unlocked) {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
            )
        }
        if (e.nativeCompletion) e.activity = this
        setContentView(buildContent(e))
        if (e.nativeCompletion) {
            val decor = window.decorView
            decor.viewTreeObserver.addOnDrawListener(object : android.view.ViewTreeObserver.OnDrawListener {
                override fun onDraw() {
                    decor.post {
                        if (decor.viewTreeObserver.isAlive) decor.viewTreeObserver.removeOnDrawListener(this)
                        drawn = true
                        updatePresentation()
                    }
                }
            })
        }
    }

    private var authAttempt = 0
    private var drawn = false
    private var resumed = false

    override fun onResume() {
        super.onResume()
        resumed = true
        updatePresentation()
    }

    override fun onPause() {
        resumed = false
        updatePresentation()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        updatePresentation()
    }

    private fun updatePresentation() {
        val e = entry?.takeIf { it.nativeCompletion && it.activity === this } ?: return
        if (e.closed || e.lost || (!e.confirmed && android.os.SystemClock.elapsedRealtime() >= e.confirmBy)) return
        e.visible = drawn && resumed && hasWindowFocus() && window.decorView.isShown &&
            window.decorView.windowVisibility == View.VISIBLE && !isFinishing
        if (e.confirmed && !e.visible && e.machine.state(System.currentTimeMillis()) == McpLockScreenApproval.State.PENDING) {
            e.lost = true
        }
        if (e.visible) {
            e.confirmed = true
            showInstaller(e.installerSessionId)
        }
    }

    internal fun showInstaller(sessionId: Int?) {
        val e = entry ?: return
        if (sessionId != null && e.visible && !e.closed && StageInstall.showNextConfirmation(this, sessionId)) {
            e.onInstallerShown?.invoke()
        }
    }

    override fun onDestroy() {
        authAttempt++
        entry?.let { e ->
            if (e.activity === this) {
                e.lost = true
                e.visible = false
                e.activity = null
            }
            e.closeListeners.remove(onClosed)
            // Abandon this authentication attempt when its Activity goes away.
            e.machine.dismissFailed(System.currentTimeMillis())
        }
        super.onDestroy()
        entry?.let { e -> with(McpLockScreenPrompt) { e.ackIfDestroyed() } }
    }

    private fun deny(e: McpLockScreenPrompt.Entry) {
        if (e.nativeCompletion && (e.activity !== this || !e.visible || e.closed || e.lost || !IngressHaltCoordinator.owns(e.callId))) return
        val denied = e.machine.deny(System.currentTimeMillis())
        if (denied) Log.i(TAG, "${e.tool} denied")
        if (denied || !e.nativeCompletion) finish()
    }

    private fun approve(e: McpLockScreenPrompt.Entry) {
        if (e.nativeCompletion && (e.activity !== this || !e.visible || e.closed || e.lost || !IngressHaltCoordinator.owns(e.callId))) return
        if (e.unlocked) {
            synchronized(IngressHaltCoordinator.lock) {
                val km = getSystemService(KeyguardManager::class.java)
                if (km?.isKeyguardLocked == false && !e.closed && IngressHaltCoordinator.owns(e.callId)) {
                    e.machine.approveUnlocked(System.currentTimeMillis())
                }
            }
            return
        }
        val canAuthenticate = synchronized(IngressHaltCoordinator.lock) {
            IngressHaltCoordinator.owns(e.callId) && e.machine.approveTapped(System.currentTimeMillis())
        }
        if (!canAuthenticate) return
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        if (km == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            // No way to authenticate: never an approval.
            e.machine.dismissFailed(System.currentTimeMillis())
            if (e.launcherSubmissionId == null) McpLockScreenPrompt.auditLine(this, e, "lock_screen_auth_failed")
            return
        }
        val attempt = ++authAttempt
        km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() {
                if (attempt != authAttempt) return
                authAttempt++
                val approved = synchronized(IngressHaltCoordinator.lock) {
                    IngressHaltCoordinator.owns(e.callId) &&
                        (!e.nativeCompletion || e.activity === this@McpLockScreenApprovalActivity) &&
                        e.machine.dismissSucceeded(System.currentTimeMillis())
                }
                if (approved && IngressHaltCoordinator.owns(e.callId)) {
                    if (e.launcherSubmissionId == null) {
                        Log.i(TAG, "${e.tool} approved on the lock screen")
                    }
                    if (!e.nativeCompletion) openShelly()
                    if (e.launcherSubmissionId != null) {
                        McpLockScreenPrompt.close(this@McpLockScreenApprovalActivity, e)
                    }
                }
                if (!e.nativeCompletion) finish()
            }

            override fun onDismissCancelled() {
                if (attempt != authAttempt) return
                authAttempt++
                authFailed(e)
            }

            override fun onDismissError() = onDismissCancelled()
        })
    }

    private fun authFailed(e: McpLockScreenPrompt.Entry) {
        if (e.machine.dismissFailed(System.currentTimeMillis())) {
            if (e.launcherSubmissionId == null) McpLockScreenPrompt.auditLine(this, e, "lock_screen_auth_failed")
        }
    }

    /** Bring the main Shelly activity to the front after unlocking. */
    private fun openShelly() {
        try {
            val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
            startActivity(launch)
        } catch (ex: Exception) {
            Log.w(TAG, "Shelly not started type=${ex.javaClass.simpleName}")
        }
    }

    private fun dp(v: Float): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics).toInt()

    private fun text(s: String, sizeSp: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s
        setTextColor(color)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
        setPadding(0, dp(6f), 0, dp(6f))
    }

    private fun buildContent(e: McpLockScreenPrompt.Entry): ViewGroup {
        val fg = Color.WHITE
        val dim = Color.parseColor("#B0BEC5")
        val warn = Color.parseColor("#FF8A80")
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24f), dp(48f), dp(24f), dp(24f))
        }
        column.addView(text(getString(R.string.mcp_approval_foreground_overlay), 14f, dim))
        column.addView(text(e.summary, 20f, fg, bold = true))
        column.addView(text(e.detail, 15f, fg).apply { setTextIsSelectable(true) })
        if (e.launcherSubmissionId == null) {
            column.addView(text(getString(R.string.mcp_lock_origin), 14f, warn))
            column.addView(text(getString(R.string.mcp_lock_principal, e.principal), 14f, dim))
        }
        if (!e.unlocked) column.addView(text(getString(R.string.mcp_lock_auth_note), 13f, dim))
        val buttons = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
            setPadding(0, dp(16f), 0, 0)
        }
        buttons.addView(Button(this).apply {
            if (e.launcherSubmissionId == null) {
                text = getString(R.string.mcp_lock_deny)
                setOnClickListener { deny(e) }
            } else {
                text = getString(android.R.string.cancel)
                setOnClickListener { finish() }
            }
        })
        buttons.addView(Button(this).apply {
            text = getString(
                if (e.launcherSubmissionId == null) R.string.mcp_lock_approve else R.string.launcher_review_unlock,
            )
            setOnClickListener { approve(e) }
        })
        column.addView(buttons)
        return ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#000C04"))
            addView(column)
        }
    }
}
