package expo.modules.terminalemulator

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** AgentDefinitionCore: put_agent_definition validation (shared fixture), decision order, always-allow store shapes. */
class AgentDefinitionCoreTest {
    private val principal = "0123456789abcdef0123456789abcdef"
    private val fixture = McpFixtures.load("mcp-agent-definition-cases.json")

    private fun createArgs(): JSONObject = JSONObject(
        """{"mode":"create","definition":{"name":"Digest","prompt":"p","tool":{"type":"auto"}}}""",
    )

    private fun updateArgs(): JSONObject = JSONObject(
        """{"mode":"update","agentId":"agent-abc123","definition":{"prompt":"new"}}""",
    )

    // ── fixture ───────────────────────────────────────────────────────────

    @Test
    fun fixtureCases() {
        val cases = fixture.getJSONArray("cases")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val name = c.getString("name")
            val result = AgentDefinitionCore.validate(JSONObject(c.getJSONObject("args").toString()))
            if (c.getString("native") == "ok") {
                assertTrue("$name: expected Args", result is AgentDefinitionCore.Args)
                if (c.has("target")) {
                    assertEquals(name, c.getString("target"), AgentDefinitionCore.target(result as AgentDefinitionCore.Args))
                }
            } else {
                assertTrue("$name: expected a refusal", result is McpTypedOpDecision.Refusal)
                assertEquals(name, "invalid_params", (result as McpTypedOpDecision.Refusal).code)
            }
        }
    }

    @Test
    fun definitionKeysMatchFixture() {
        val arr = fixture.getJSONArray("definitionKeys")
        val keys = (0 until arr.length()).map { arr.getString(it) }.toSet()
        assertEquals(keys, AgentDefinitionCore.DEFINITION_KEYS)
    }

    // ── decision order ────────────────────────────────────────────────────

    private class FakeSteps(
        var on: Boolean = true,
        var current: Boolean = true,
        var halted: Boolean = false,
        var live: Boolean = true,
    ) : AgentDefinitionCore.Steps {
        override fun typedOpsOn() = on
        override fun epochCurrent() = current
        override fun halted() = halted
        override fun rnLive() = live
    }

    private fun req(a: JSONObject = updateArgs(), tool: String = AgentDefinitionCore.OP, at: Long = 1_000L) =
        McpTypedOpDecision.Request("c1", tool, a, principal, at)

    private fun refuse(o: AgentDefinitionCore.Outcome) = o as AgentDefinitionCore.Outcome.Refuse

    @Test
    fun typedOpsOffRefusesEvenWithBadArgs() {
        val o = refuse(AgentDefinitionCore.decide(req(JSONObject("""{"bogus":1}""")), FakeSteps(on = false), 1_000L))
        assertEquals("disabled", o.refusal.code)
        assertNull(o.agentId)
    }

    @Test
    fun badArgsAndWrongToolAreInvalidParams() {
        val bad = refuse(AgentDefinitionCore.decide(req(JSONObject("""{"bogus":1}""")), FakeSteps(), 1_000L))
        assertEquals("invalid_params", bad.refusal.code)
        val wrong = refuse(AgentDefinitionCore.decide(req(tool = "run_agent"), FakeSteps(), 1_000L))
        assertEquals("invalid_params", wrong.refusal.code)
    }

    @Test
    fun epochThenHaltedThenHandoff() {
        val revoked = refuse(AgentDefinitionCore.decide(req(), FakeSteps(current = false, halted = true), 1_000L))
        assertEquals("revoked", revoked.refusal.code)
        assertEquals("agent-abc123", revoked.agentId)
        val halted = refuse(AgentDefinitionCore.decide(req(), FakeSteps(halted = true), 1_000L))
        assertEquals("halted", halted.refusal.code)
        val upd = AgentDefinitionCore.decide(req(), FakeSteps(), 1_000L)
        assertEquals(AgentDefinitionCore.Outcome.Handoff("agent-abc123"), upd)
        val create = AgentDefinitionCore.decide(req(createArgs()), FakeSteps(), 1_000L)
        assertEquals(AgentDefinitionCore.Outcome.Handoff(null), create)
    }

    @Test
    fun notAttendedWhenRnIsNotLiveOrTheRequestIsOld() {
        val notLive = refuse(AgentDefinitionCore.decide(req(), FakeSteps(live = false), 1_000L))
        assertEquals("not_attended", notLive.refusal.code)
        val old = refuse(AgentDefinitionCore.decide(req(at = 1_000L), FakeSteps(), 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS + 1))
        assertEquals("not_attended", old.refusal.code)
        val edge = AgentDefinitionCore.decide(req(at = 1_000L), FakeSteps(), 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS)
        assertTrue(edge is AgentDefinitionCore.Outcome.Handoff)
    }

    @Test
    fun errorResultShape() {
        val o = JSONObject(AgentDefinitionCore.errorResult(AgentDefinitionCore.HALTED))
        assertFalse(o.getBoolean("ok"))
        assertEquals("halted", o.getString("code"))
    }

    // ── always-allow store shapes ─────────────────────────────────────────

    @Test
    fun alwaysAllowStoreAcceptsTheTargets() {
        val op = AgentDefinitionCore.OP
        assertTrue(McpAlwaysAllowStore.isTypedOp(op))
        assertTrue(McpAlwaysAllowStore.isValidTarget(op, "agentdef:new"))
        assertTrue(McpAlwaysAllowStore.isValidTarget(op, "agentdef:agent-abc"))
        for (t in listOf("agent:agent-abc", "agentdef:", "agentdef:a b", "agentdef:new/x")) {
            assertFalse(t, McpAlwaysAllowStore.isValidTarget(op, t))
        }
        assertTrue(McpAlwaysAllowStore.isValidPrincipalFor(op, principal))
        assertFalse(McpAlwaysAllowStore.isValidPrincipalFor(op, "launcher:$principal"))
    }
}
