package expo.modules.terminalemulator

import android.net.LocalServerSocket
import java.io.Closeable
import java.io.File
import java.security.MessageDigest

/** Shared with the Settings env rewrite. The kernel releases the abstract name on process death. */
internal object AgentEnvWriteLock {
    fun tryAcquire(agentsDir: File): Closeable? = try {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(agentsDir.canonicalPath.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val socket = LocalServerSocket("shelly-agent-env-$digest")
        Closeable { socket.close() }
    } catch (_: Exception) {
        null
    }
}
