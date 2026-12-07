package expo.modules.terminalemulator

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NativeAgentFailureCountsTest {
    @get:Rule val folder = TemporaryFolder()

    private val homeDir get() = folder.root
    private val agentsDir get() = File(homeDir, ".shelly/agents").apply { mkdirs() }
    private val infra get() = File(agentsDir, ".native-failure-count-example")
    private val run get() = File(agentsDir, ".native-run-failure-count-example")

    @Test
    fun runFailuresAccumulateWithoutActivatingBackoff() {
        infra.writeText("2\n")
        repeat(4) { NativeAgentFailureCounts.recordRunFailure(homeDir, "example", unattended = true) }

        assertEquals("4", run.readText().trim())
        assertEquals("2", infra.readText().trim())
        assertFalse(NativeAgentFailureCounts.isBackoffActive(homeDir, "example"))
    }

    @Test
    fun infraBackoffReportsThresholdCrossingOnlyOnce() {
        infra.writeText("2\n")
        run.writeText("4\n")

        assertTrue(NativeAgentFailureCounts.recordInfraFailure(homeDir, "example", unattended = true))
        assertTrue(NativeAgentFailureCounts.isBackoffActive(homeDir, "example"))
        assertFalse(NativeAgentFailureCounts.recordInfraFailure(homeDir, "example", unattended = true))
        assertEquals("3", infra.readText().trim())
        assertEquals("4", run.readText().trim())
    }

    @Test
    fun attendedFailuresLeaveBothCountersUntouched() {
        infra.writeText("2\n")
        run.writeText("4\n")

        assertFalse(NativeAgentFailureCounts.recordInfraFailure(homeDir, "example", unattended = false))
        NativeAgentFailureCounts.recordRunFailure(homeDir, "example", unattended = false)

        assertEquals("2", infra.readText().trim())
        assertEquals("4", run.readText().trim())
    }

    @Test
    fun resetClearsBothCountersForTheSuccessfulAgent() {
        infra.writeText("3\n")
        run.writeText("4\n")
        val other = File(agentsDir, ".native-failure-count-other").apply { writeText("3\n") }

        NativeAgentFailureCounts.reset(homeDir, "example") { throw it }

        assertTrue(!infra.exists() || infra.readText().trim() == "0")
        assertFalse(NativeAgentFailureCounts.isBackoffActive(homeDir, "example"))
        assertTrue(!run.exists() || run.readText().trim() == "0")
        assertEquals("3", other.readText().trim())
    }
}
