package expo.modules.terminalemulator

import java.io.File
import java.io.IOException

internal object NativeAgentFailureCounts {
    // Keep the threshold in sync with the MCP server's visibility check.
    const val BACKOFF_THRESHOLD = 3
    const val BACKOFF_REASON = "native failure backoff active after $BACKOFF_THRESHOLD consecutive errors; open Shelly to reconcile credentials and review this agent"

    fun isBackoffActive(homeDir: File, agentId: String): Boolean =
        read(infraFile(homeDir, agentId)) >= BACKOFF_THRESHOLD

    /** Returns true only after the persisted INFRA count first reaches the threshold. */
    @Synchronized
    fun recordInfraFailure(homeDir: File, agentId: String, unattended: Boolean): Boolean {
        if (!unattended) return false
        val file = infraFile(homeDir, agentId)
        val previous = read(file)
        if (previous >= BACKOFF_THRESHOLD) return false
        val next = previous + 1
        write(file, next)
        return next == BACKOFF_THRESHOLD
    }

    @Synchronized
    fun recordRunFailure(homeDir: File, agentId: String, unattended: Boolean) {
        if (!unattended) return
        val file = runFile(homeDir, agentId)
        val previous = read(file)
        if (previous < Int.MAX_VALUE) write(file, previous + 1)
    }

    @Synchronized
    fun reset(homeDir: File, agentId: String, onError: (Exception) -> Unit) {
        for (file in listOf(infraFile(homeDir, agentId), runFile(homeDir, agentId))) {
            try {
                if (file.exists() && !file.delete()) file.writeText("0\n")
            } catch (e: Exception) {
                onError(e)
            }
        }
    }

    private fun infraFile(homeDir: File, agentId: String): File =
        File(homeDir, ".shelly/agents/.native-failure-count-$agentId")

    private fun runFile(homeDir: File, agentId: String): File =
        File(homeDir, ".shelly/agents/.native-run-failure-count-$agentId")

    private fun read(file: File): Int =
        try {
            file.readText().trim().toIntOrNull()?.coerceAtLeast(0) ?: 0
        } catch (_: Exception) {
            0
        }

    private fun write(file: File, value: Int) {
        // Readers in MCP can see either complete integer while a count changes.
        val tmp = File.createTempFile(".native-failure-", ".tmp", file.parentFile)
        try {
            tmp.writeText("$value\n")
            if (!tmp.renameTo(file)) throw IOException("Failed to replace ${file.name}")
        } finally {
            tmp.delete()
        }
    }
}
