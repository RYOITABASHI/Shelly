package expo.modules.terminalemulator

import android.app.Activity
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.ViewTreeObserver
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Debug APK only. The manifest requires DUMP and the request contains no operation or payload. */
class McpPresentationProbeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != "expo.modules.terminalemulator.TEST_MCP_PRESENTATION") return
        val request = PresentationProbe()
        if (!PresentationProbe.active.compareAndSet(null, request)) {
            request.record("probe_busy")
            return
        }
        val pending = goAsync()
        val app = context.applicationContext
        Thread({
            try {
                request.record(request.present(app))
            } finally {
                PresentationProbe.active.compareAndSet(request, null)
                pending.finish()
            }
        }, "McpPresentationProbe").start()
    }
}

private class PresentationProbe {
    companion object {
        val active = AtomicReference<PresentationProbe?>()
        private const val WINDOW_MS = 5_000L
    }

    val id: String = UUID.randomUUID().toString()
    private val deadline = SystemClock.elapsedRealtime() + WINDOW_MS
    private val visible = CountDownLatch(1)

    fun remainingMs(): Long = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0)

    fun reportVisible() {
        if (remainingMs() > 0) visible.countDown()
    }

    fun present(app: Context): String {
        McpApprovalForeground.blocker(app)?.let { return it }
        val destination = McpApprovalForeground.Destination.Native(McpPresentationProbeActivity::class.java, id, deadline)
        val overlay = McpApprovalForeground.show(app, System.currentTimeMillis() + remainingMs(), destination)
            ?: return "launch_unavailable"
        return try {
            if (visible.await(remainingMs(), TimeUnit.MILLISECONDS)) "presented" else "visibility_timeout"
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            "interrupted"
        } finally {
            McpApprovalForeground.hide(overlay)
        }
    }

    fun record(result: String) {
        Log.i("McpPresentationProbe", "requestId=$id destination=native_probe result=$result")
    }
}

/** An unlocked test window. Its only action closes the probe. */
class McpPresentationProbeActivity : Activity() {
    private lateinit var closeButton: Button
    private lateinit var probe: PresentationProbe
    private var resumed = false
    private var frameRendered = false
    private val main = Handler(Looper.getMainLooper())

    private val checkWindow = object : Runnable {
        override fun run() {
            val remaining = probe.remainingMs()
            if (remaining == 0L) {
                finish()
                return
            }
            if (isOperable()) probe.reportVisible()
            main.postDelayed(this, minOf(50L, remaining))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val request = PresentationProbe.active.get()
        if (request == null || request.remainingMs() == 0L ||
            intent.getStringExtra(McpApprovalForeground.EXTRA_PRESENTATION_REQUEST_ID) != request.id
        ) {
            finish()
            return
        }
        probe = request
        title = getString(R.string.mcp_presentation_probe_title)
        closeButton = Button(this).apply {
            setText(R.string.mcp_presentation_probe_close)
            setOnClickListener { finish() }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            addView(TextView(context).apply { setText(R.string.mcp_presentation_probe_title) })
            addView(closeButton)
        })
        val decor = window.decorView
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // Wait for attachment before checking hardware acceleration.
            decor.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
                override fun onPreDraw(): Boolean {
                    decor.viewTreeObserver.removeOnPreDrawListener(this)
                    if (decor.isHardwareAccelerated) {
                        decor.viewTreeObserver.registerFrameCommitCallback {
                            decor.post { frameRendered = true }
                        }
                    } else {
                        observeDraw(decor)
                    }
                    return true
                }
            })
        } else {
            observeDraw(decor)
        }
        main.post(checkWindow)
    }

    private fun observeDraw(decor: View) {
        decor.viewTreeObserver.addOnDrawListener(object : ViewTreeObserver.OnDrawListener {
            override fun onDraw() {
                decor.post {
                    if (decor.viewTreeObserver.isAlive) decor.viewTreeObserver.removeOnDrawListener(this)
                    frameRendered = true
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        resumed = true
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onDestroy() {
        main.removeCallbacks(checkWindow)
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun isOperable(): Boolean {
        if (!frameRendered || !resumed || isFinishing || !hasWindowFocus()) return false
        if (windowManager.defaultDisplay.displayId != Display.DEFAULT_DISPLAY) return false
        if (getSystemService(PowerManager::class.java)?.isInteractive != true ||
            getSystemService(KeyguardManager::class.java)?.isKeyguardLocked != false
        ) return false
        val visibleBounds = Rect()
        return closeButton.isAttachedToWindow && closeButton.windowVisibility == View.VISIBLE &&
            closeButton.isShown && closeButton.isEnabled && closeButton.isClickable &&
            closeButton.getGlobalVisibleRect(visibleBounds) &&
            visibleBounds.width() == closeButton.width && visibleBounds.height() == closeButton.height
    }
}
