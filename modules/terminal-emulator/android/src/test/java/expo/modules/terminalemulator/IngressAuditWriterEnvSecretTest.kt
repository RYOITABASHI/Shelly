package expo.modules.terminalemulator

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** IngressAuditWriter's mcp_env_secret lines (apply_staged_env_secret): fixed fields only, never a value. */
class IngressAuditWriterEnvSecretTest {
    private val p = "0123456789abcdef0123456789abcdef"
    private val ts = 1_731_650_000_000L

    private fun build(
        principal: String? = p,
        code: String = "applied",
        name: String? = "AIDB_API_KEY",
        before: Int? = 10,
        after: Int? = 52,
        deleted: Boolean? = true,
        verify: String? = "ok",
    ) = IngressAuditWriter.buildEnvSecretLine(ts, principal, code, name, before, after, deleted, verify)

    @Test
    fun buildsTheFixedLine() {
        val o = JSONObject(build()!!)
        assertEquals("mcp_env_secret", o.getString("kind"))
        assertEquals("mcp_env_secret", o.getString("event"))
        assertEquals(p, o.getString("principal"))
        assertEquals("applied", o.getString("code"))
        assertEquals("AIDB_API_KEY", o.getString("name"))
        assertEquals(10, o.getInt("envBytesBefore"))
        assertEquals(52, o.getInt("envBytesAfter"))
        assertTrue(o.getBoolean("stageDeleted"))
        assertEquals("ok", o.getString("verify"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
    }

    @Test
    fun optionalFieldsMayBeAbsent() {
        val o = JSONObject(build(principal = null, name = null, before = null, after = null, deleted = null, verify = null)!!)
        assertEquals(setOf("ts", "kind", "event", "code"), o.keys().asSequence().toSet())
    }

    @Test
    fun rejectsNamesOutsideTheAllowList() {
        assertNull(build(name = "OTHER_KEY"))
        assertNull(build(name = "aidb_api_key"))
        assertNull(build(name = "AIDB_API_KEY=x"))
        assertNull(build(name = ""))
    }

    @Test
    fun rejectsBadPrincipalCodeAndStatus() {
        assertNull(build(principal = "XYZ"))
        assertNull(build(principal = p.uppercase()))
        assertNull(build(code = ""))
        assertNull(build(code = "Applied"))
        assertNull(build(code = "a".repeat(33)))
        assertNull(build(code = "value=secret"))
        assertNull(build(verify = "pwned"))
        assertNotNull(build(verify = "tool_failed"))
        assertNotNull(build(verify = "not_run"))
    }

    @Test
    fun rejectsOutOfRangeSizes() {
        assertNull(build(before = -1))
        assertNull(build(before = StagedEnvSecretCore.MAX_ENV_BYTES + 1))
        assertNull(build(after = -1))
        assertNull(build(after = StagedEnvSecretCore.MAX_ENV_BYTES + 1025))
        assertNotNull(build(before = StagedEnvSecretCore.MAX_ENV_BYTES, after = StagedEnvSecretCore.MAX_ENV_BYTES + 1024))
    }

    @Test
    fun fromJsonRebuildsOnlyKindEventPrincipalCodeName() {
        val ok = JSONObject().put("kind", "mcp_env_secret").put("event", "mcp_env_secret").put("principal", p)
            .put("code", "denied").put("name", "AIDB_API_KEY").toString()
        val line = IngressAuditWriter.buildEnvSecretLineFromJson(ts, ok)
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("denied", o.getString("code"))
        assertFalse(o.has("envBytesBefore"))
        assertFalse(o.has("verify"))
    }

    @Test
    fun fromJsonRefusesNativeOnlyCodes() {
        for (c in listOf("applied", "applying", "already_present", "verified", "approved")) {
            val j = JSONObject().put("kind", "mcp_env_secret").put("event", "mcp_env_secret").put("principal", p)
                .put("code", c).put("name", "AIDB_API_KEY").toString()
            assertNull(c, IngressAuditWriter.buildEnvSecretLineFromJson(ts, j))
        }
    }

    @Test
    fun fromJsonRejectsExtraKeysAndBadShapes() {
        fun base() = JSONObject().put("kind", "mcp_env_secret").put("event", "mcp_env_secret").put("principal", p).put("code", "denied").put("name", "AIDB_API_KEY")
        for (k in listOf("value", "envBytesBefore", "verify", "sha256", "stageDeleted")) {
            assertNull(k, IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put(k, "x").toString()))
        }
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("kind", "other").toString()))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("event", "other").toString()))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("name", "OTHER").toString()))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("code", 5).toString()))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("principal", 5).toString()))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, "not json"))
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, base().put("code", "a".repeat(600)).toString()))
    }

    @Test
    fun verifyReasonIsAcceptedFromTheClosedListOnly() {
        val ok = IngressAuditWriter.buildEnvSecretLine(ts, p, "verified", "AIDB_API_KEY", 10, 10, true, "codex_failed", "preflight_mcp_exit")
        assertEquals("preflight_mcp_exit", JSONObject(ok!!).getString("verifyReason"))
        assertNull(IngressAuditWriter.buildEnvSecretLine(ts, p, "verified", "AIDB_API_KEY", 10, 10, true, "ok", "not-a-reason"))
        assertFalse(JSONObject(build()!!).has("verifyReason"))
    }

    @Test
    fun rnJsonNeverAcceptsVerifyReason() {
        val j = JSONObject().put("kind", "mcp_env_secret").put("event", "mcp_env_secret").put("code", "denied")
            .put("name", "AIDB_API_KEY").put("verifyReason", "internal_error")
        assertNull(IngressAuditWriter.buildEnvSecretLineFromJson(ts, j.toString()))
    }
}
