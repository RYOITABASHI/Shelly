package expo.modules.terminalemulator

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ManagedServiceReconcileAuditTest {
    private val now = 1_764_000_000_000L
    private val serviceId = "article-delivery"

    @Test
    fun supervisorRoutesSilentOutcomesToTheNativeAuditWriter() {
        // Android's stub SDK cannot run the supervisor against a service context in a JVM test.
        val modulePath = "modules/terminal-emulator/android"
        val sourcePath = "src/main/java/expo/modules/terminalemulator/ManagedServiceSupervisor.kt"
        val source = generateSequence(File(".").canonicalFile) { it.parentFile }
            .flatMap { sequenceOf(it.resolve(sourcePath), it.resolve("$modulePath/$sourcePath")) }
            .first { it.isFile }
            .readText()
        val reconcile = source.substringAfter("fun reconcile(context:")
            .substringBefore("private fun requestForegroundService(")
        val wiring = listOf(
            "reconcileOne(app, base, reason)",
            "if (outcome != null) auditReconcileOutcome(app, base.id, outcome)",
            "auditReconcileOutcome(app, base.id, ServiceReconcileReason.RECONCILE_EXCEPTION, it)",
            "IngressAuditWriter.appendServiceReconcileLine(context, serviceId, outcome, failure)",
            "if (ownsService(spec.id)) return ServiceReconcileReason.OWNED",
            "readRecord(context, spec.id) ?: return ServiceReconcileReason.RECORD_MISSING",
            "if (record.stoppedAt != null && !record.haltStop) return ServiceReconcileReason.INTENTIONALLY_STOPPED",
            "ManagedServices.ReconcileAction.NONE -> return ServiceReconcileReason.NONE",
        )

        for (line in wiring) assertTrue(line, reconcile.contains(line))
    }

    @Test
    fun skippedReconcilesUseTheServiceControlAuditFormat() {
        val cases = mapOf(
            IngressAuditWriter.ServiceReconcileReason.OWNED to "owned",
            IngressAuditWriter.ServiceReconcileReason.RECORD_MISSING to "record_missing",
            IngressAuditWriter.ServiceReconcileReason.INTENTIONALLY_STOPPED to "intentionally_stopped",
            IngressAuditWriter.ServiceReconcileReason.NONE to "none",
        )

        for ((reason, expected) in cases) {
            val audit = JSONObject(requireNotNull(IngressAuditWriter.buildServiceReconcileLine(now, serviceId, reason)))
            assertEquals("mcp_service_control", audit.getString("kind"))
            assertEquals("mcp_service_control", audit.getString("event"))
            assertEquals("start", audit.getString("action"))
            assertEquals(serviceId, audit.getString("serviceId"))
            assertEquals("reconcile_skipped", audit.getString("code"))
            assertEquals(expected, audit.getString("reason"))
            assertFalse(audit.has("principal"))
            assertFalse(audit.has("exceptionClass"))
        }
        assertNull(IngressAuditWriter.buildServiceReconcileLine(now, "unregistered", cases.keys.first()))
    }

    @Test
    fun exceptionAuditContainsOnlyTheExceptionClass() {
        val payload = "private service payload"
        val failure = IllegalStateException(payload, IllegalArgumentException("private cause"))
        val raw = requireNotNull(
            IngressAuditWriter.buildServiceReconcileLine(
                now, serviceId, IngressAuditWriter.ServiceReconcileReason.RECONCILE_EXCEPTION,
                failure,
            ),
        )
        val audit = JSONObject(raw)
        assertEquals("reconcile_exception", audit.getString("code"))
        assertEquals("reconcile_exception", audit.getString("reason"))
        assertEquals("java.lang.IllegalStateException", audit.getString("exceptionClass"))
        assertEquals(
            setOf("ts", "kind", "event", "action", "serviceId", "code", "reason", "exceptionClass"),
            audit.keys().asSequence().toSet(),
        )
        assertFalse(raw.contains(payload))
        assertFalse(raw.contains("private cause"))
        assertNull(IngressAuditWriter.buildServiceReconcileLine(now, serviceId, IngressAuditWriter.ServiceReconcileReason.RECONCILE_EXCEPTION))
        assertNull(IngressAuditWriter.buildServiceReconcileLine(now, serviceId, IngressAuditWriter.ServiceReconcileReason.NONE, failure))
    }

    @Test
    fun nativeReconcileFieldsAreRejectedByTheBridgeParser() {
        val bridge = JSONObject()
            .put("kind", "mcp_service_control")
            .put("event", "mcp_service_control")
            .put("principal", "1".repeat(32))
            .put("action", "start")
            .put("serviceId", serviceId)
            .put("code", "started")

        assertNull(IngressAuditWriter.buildServiceControlLineFromJson(now, JSONObject(bridge.toString()).put("reason", "none").toString()))
        assertNull(IngressAuditWriter.buildServiceControlLineFromJson(now, JSONObject(bridge.toString()).put("exceptionClass", "IllegalStateException").toString()))
    }
}
