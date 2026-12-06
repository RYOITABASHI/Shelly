package expo.modules.terminalemulator

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class InitializationSerializationTest {
    @Test
    fun `extraction waits for initialization then runs its block`() {
        val initializationEntered = CountDownLatch(1)
        val releaseInitialization = CountDownLatch(1)
        val extractionEntered = CountDownLatch(1)
        val initialize = FutureTask {
            HomeInitializer.withInitializationLock {
                initializationEntered.countDown()
                assertTrue("Initialization was never released", releaseInitialization.await(10, TimeUnit.SECONDS))
            }
        }
        val extract = FutureTask {
            LibExtractor.withExtractionLock { extractionEntered.countDown() }
        }
        val initializer = thread(isDaemon = true, name = "test-initializer") { initialize.run() }
        val extractor = thread(start = false, isDaemon = true, name = "test-extractor") { extract.run() }

        try {
            assertTrue("Initialization never entered", initializationEntered.await(5, TimeUnit.SECONDS))
            extractor.start()

            // Wait for the monitor attempt to distinguish contention from delayed scheduling.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (extractor.state != Thread.State.BLOCKED && !extract.isDone && System.nanoTime() < deadline) {
                Thread.sleep(1)
            }
            assertEquals("Extraction should wait for initialization", Thread.State.BLOCKED, extractor.state)
            assertEquals("Extraction entered while initialization held the lock", 1L, extractionEntered.count)

            releaseInitialization.countDown()
            initialize.get(5, TimeUnit.SECONDS)
            extract.get(5, TimeUnit.SECONDS)
            assertEquals("Extraction should run after initialization releases the lock", 0L, extractionEntered.count)
        } finally {
            releaseInitialization.countDown()
            initializer.join(1_000)
            extractor.join(1_000)
        }
    }

    @Test(timeout = 5_000)
    fun `each sequential caller runs its own block`() {
        val calls = mutableListOf<String>()

        HomeInitializer.withInitializationLock { calls.add("initialize first") }
        LibExtractor.withExtractionLock { calls.add("extract first") }
        HomeInitializer.withInitializationLock { calls.add("initialize again") }
        LibExtractor.withExtractionLock { calls.add("extract again") }

        assertEquals(listOf("initialize first", "extract first", "initialize again", "extract again"), calls)
    }

    @Test(timeout = 5_000)
    fun `same thread can nest both entry points`() {
        val result = HomeInitializer.withInitializationLock {
            LibExtractor.withExtractionLock {
                HomeInitializer.withInitializationLock { "finished" }
            }
        }

        assertEquals("finished", result)
    }
}
