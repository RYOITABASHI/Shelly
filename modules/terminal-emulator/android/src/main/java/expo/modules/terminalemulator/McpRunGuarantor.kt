package expo.modules.terminalemulator

import android.content.Context
import java.util.concurrent.atomic.AtomicBoolean

/** Re-delivers accepted MCP runs at existing wake points. */
internal object McpRunGuarantor {
    private val backgroundScanQueued = AtomicBoolean(false)

    fun scanInBackground(context: Context) {
        val app = context.applicationContext
        if (!backgroundScanQueued.compareAndSet(false, true)) return
        Thread({
            try {
                scan(app)
            } finally {
                backgroundScanQueued.set(false)
            }
        }, "ShellyMcpRunGuarantor").apply { isDaemon = true; start() }
    }

    // Serialize overlapping wake triggers. The ticket transition at service
    // start still arbitrates delivery against the original intent and revoke.
    @Synchronized
    fun scan(context: Context) {
        for (ticket in McpRunTickets.drainCandidates(context)) {
            McpRunLauncher.redeliver(context, ticket)
        }
    }
}
