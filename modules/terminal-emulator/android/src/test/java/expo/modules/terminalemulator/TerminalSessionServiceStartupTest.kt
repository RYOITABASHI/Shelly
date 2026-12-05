package expo.modules.terminalemulator

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class TerminalSessionServiceStartupTest {
    @Test
    fun onCreateRequestsManagedServiceReconcileOnce() {
        // Local unit tests cannot run Android Service startup on the stub SDK.
        // Check its wiring without introducing a runtime test seam.
        val modulePath = "modules/terminal-emulator/android"
        val sourcePath = "src/main/java/expo/modules/terminalemulator/TerminalSessionService.kt"
        val source = generateSequence(File(".").canonicalFile) { it.parentFile }
            .flatMap { sequenceOf(it.resolve(sourcePath), it.resolve("$modulePath/$sourcePath")) }
            .first { it.isFile }
            .readText()
        val onCreate = source.substringAfter("override fun onCreate() {")
            .substringBefore("\n    private fun registerUserPresentReceiver()")
        val reconcile = Regex("""ManagedServiceSupervisor\.reconcileInBackground\(([^()]*)\)""")

        assertEquals(
            listOf("applicationContext, \"service-create\""),
            reconcile.findAll(onCreate).map { it.groupValues[1] }.toList(),
        )
    }
}
