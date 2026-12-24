package expo.modules.terminalemulator

import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IngressHaltCoordinatorTest {
    @Test
    fun onlyProcessesWithTheMcpMarkerCountAsStartedByMcp() {
        assertTrue(IngressHaltCoordinator.startedByMcp("HOME=/h\u0000SHELLY_INGRESS=mcp\u0000SHELLY_INGRESS_CALL=c1\u0000"))
        assertFalse(IngressHaltCoordinator.startedByMcp("HOME=/h\u0000NOTE=SHELLY_INGRESS=mcp\u0000"))
        assertFalse(IngressHaltCoordinator.startedByMcp("SHELLY_INGRESS=mcp2\u0000"))
        assertFalse(IngressHaltCoordinator.startedByMcp(""))
    }

    @Test
    fun haltAcknowledgesOnlyAfterDurableLatchSwitchesAndBothDrainsWithoutAService() {
        val operations = mutableListOf<String>()
        val failures = IngressHaltCoordinator.haltBoundary(
            finalize = { attempt ->
                assertTrue(Thread.holdsLock(IngressHaltCoordinator.lock))
                for (step in listOf("latch", "switches", "typed", "launcher")) {
                    attempt(step) { operations.add(step) }
                }
                val teardown = { operations.add("teardown"); Unit }
                teardown
            },
            after = { attempt ->
                assertFalse(Thread.holdsLock(IngressHaltCoordinator.lock))
                attempt("scheduler") { operations.add("scheduler") }
            },
        )
        operations.add("ack")
        assertTrue(failures.isEmpty())
        assertEquals(listOf("latch", "switches", "typed", "launcher", "teardown", "scheduler", "ack"), operations)
    }

    @Test
    fun haltWinsAgainstAuthenticationAndTheExecutionStartGate() {
        val workers = Executors.newFixedThreadPool(2)
        val finalizing = CountDownLatch(1)
        val startWaiting = CountDownLatch(1)
        val authentication = McpLockScreenApproval.Machine(300_000L)
        val unlocked = McpLockScreenApproval.Machine(300_000L)
        val pending = mutableMapOf("auth" to "", "unlocked" to "", "pre-start" to "")
        assertTrue(authentication.approveTapped(1))
        try {
            val halt = workers.submit<List<String>> {
                IngressHaltCoordinator.haltBoundary(
                    finalize = { attempt ->
                        attempt("finish pending") {
                            finalizing.countDown()
                            check(startWaiting.await(5, TimeUnit.SECONDS))
                            authentication.invalidate()
                            unlocked.invalidate()
                            pending.replaceAll { _, _ -> IngressHaltCoordinator.STOP_ALL }
                            true
                        }
                        null
                    },
                    after = {},
                )
            }
            val started = workers.submit<Boolean> {
                check(finalizing.await(5, TimeUnit.SECONDS))
                startWaiting.countDown()
                synchronized(IngressHaltCoordinator.lock) { pending["pre-start"].isNullOrEmpty() }
            }
            assertTrue(halt.get(5, TimeUnit.SECONDS).isEmpty())
            assertFalse(started.get(5, TimeUnit.SECONDS))
            assertFalse(authentication.dismissSucceeded(2))
            assertFalse(unlocked.approveUnlocked(2))
            assertTrue(pending.values.all { it == IngressHaltCoordinator.STOP_ALL })
        } finally {
            workers.shutdownNow()
        }
    }

    @Test
    fun persistedHandoffWindowIsInterruptedAfterRestartEvenWhenTheClaimMoved() {
        val dir = Files.createTempDirectory("ingress-restart").toFile()
        try {
            val claim = File(dir, "test-call.json.0123456789abcdef").apply { writeText("request") }
            val journal = File(dir, "test-call.json")
            val accepted = IngressHaltCoordinator.Record("test-call", "a".repeat(32), "stage_install",
                claim.name, IngressHaltCoordinator.State.HANDOFF, 300_000L)
            journal.writeText(IngressHaltCoordinator.encode(accepted))
            val handedOff = File(dir, "handoff")
            assertTrue(claim.renameTo(handedOff))
            val recovered = IngressHaltCoordinator.decode(journal.name, journal.readText())
            assertEquals(accepted, recovered)
            assertFalse(File(dir, recovered.claim).exists())
            assertEquals("interrupted", IngressHaltCoordinator.recoveryCode(recovered.state, false))
            assertEquals(IngressHaltCoordinator.STOP_ALL, IngressHaltCoordinator.recoveryCode(recovered.state, true))
            assertEquals("cancelled", IngressHaltCoordinator.recoveryCode(IngressHaltCoordinator.State.PENDING, false))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun closingOwnerRejectsDuplicateUntilTheLastSurfaceAcknowledges() {
        val slot = IngressHaltCoordinator.PresentationSlot()
        val owner = checkNotNull(slot.acquire("first", 300_000L))
        owner.rn = true
        owner.closing = true
        assertNull(slot.acquire("second", 300_000L))
        slot.acknowledge("first", rn = false)
        assertNull(slot.acquire("second", 300_000L))
        slot.acknowledge("first", rn = true)
        val next = checkNotNull(slot.acquire("second", 300_000L))
        slot.expire(owner)
        assertEquals(next, slot.owner)
        slot.expire(next)
        assertNull(slot.owner)
    }
}
