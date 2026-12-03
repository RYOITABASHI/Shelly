package expo.modules.terminalemulator

import expo.modules.terminalemulator.McpAlwaysAllowStore.AddResult
import expo.modules.terminalemulator.McpAlwaysAllowStore.Rule
import expo.modules.terminalemulator.McpAlwaysAllowStore.Status
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The pure half of McpAlwaysAllowStore (encode / decode / classify / match /
 * add / remove / purge). The Keystore + prefs half needs a device. Like
 * ClosePawDraftPreapprovalTest, not wired into CI's Gradle run yet, and not
 * compiled on the VM this was written on (no Gradle there).
 */
class McpAlwaysAllowStoreTest {
    private val p1 = "0123456789abcdef0123456789abcdef"
    private val p2 = "fedcba9876543210fedcba9876543210"
    private val bindA = "a".repeat(64)
    private val bindB = "b".repeat(64)

    private fun rule(
        id: String = "r_0000000000000001",
        principal: String = p1,
        op: String = "run_agent",
        target: String = "agent:daily",
        bind: String? = bindA,
        label: String = "Daily",
        createdAt: Long = 1_731_650_000_000L,
        actionPolicyPin: String? = null,
    ) = Rule(id, principal, op, target, bind, label, createdAt, actionPolicyPin)

    private fun ruleObj(r: Rule): JSONObject {
        val o = JSONObject().put("id", r.id).put("principal", r.principal).put("op", r.op).put("target", r.target)
            .put("label", r.label).put("createdAt", r.createdAt)
        if (r.bind != null) o.put("bind", r.bind)
        return o
    }

    private fun state(vararg rules: JSONObject): String =
        JSONObject().put("version", 1).put("rules", JSONArray().also { a -> rules.forEach { a.put(it) } }).toString()

    @Test
    fun retiredServiceRulesAreSkippedOnlyWhenReadingExistingState() {
        val retired = rule(op = "service_control", target = "service:council-executor:start")
        val delivery = retired.copy(id = "r_0000000000000002", target = "service:article-delivery:start")
        assertEquals(listOf(delivery), McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(listOf(retired, delivery))))
        assertFalse(McpAlwaysAllowStore.isValidRule(retired))
        assertNull(McpAlwaysAllowStore.findMatch(listOf(retired), retired.principal, retired.op, retired.target, retired.bind))
        assertNull(McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(listOf(retired.copy(principal = "bad"), delivery))))
    }

    @Test
    fun actionConsentIsExplicitBoundMetadataAndLegacyRulesStayLegacy() {
        val legacy = rule()
        assertNull(McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(listOf(legacy)))!![0].actionPolicyPin)
        for (pin in listOf("absent", "c".repeat(64))) {
            val approved = legacy.copy(actionPolicyPin = pin)
            assertEquals(listOf(approved), McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(listOf(approved))))
        }
        assertFalse(McpAlwaysAllowStore.isValidRule(legacy.copy(bind = null, actionPolicyPin = "absent")))
        assertFalse(McpAlwaysAllowStore.isValidRule(legacy.copy(actionPolicyPin = "unavailable")))
    }

    @Test
    fun encodeDecodeRoundTrip() {
        val rules = listOf(rule(), rule(id = "r_0000000000000002", target = "agent:other", bind = null, label = ""))
        assertEquals(rules, McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(rules)))
        assertEquals(emptyList<Rule>(), McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(emptyList())))
    }

    @Test
    fun decodeRejectsRawAndUnknownOps() {
        for (op in listOf("run_command", "write_file", "list_agents", "RUN_AGENT", "")) {
            val bad = ruleObj(rule()).put("op", op)
            assertNull(op, McpAlwaysAllowStore.decode(state(ruleObj(rule(id = "r_0000000000000009", target = "agent:x")), bad)))
        }
    }

    @Test
    fun decodeRejectsMalformedFields() {
        val good = ruleObj(rule())
        val bads = listOf(
            JSONObject(good.toString()).put("principal", "0123"),
            JSONObject(good.toString()).put("principal", p1.uppercase()),
            JSONObject(good.toString()).put("target", "agent:*"),
            JSONObject(good.toString()).put("target", "agent:"),
            JSONObject(good.toString()).put("target", "repo:x"),
            JSONObject(good.toString()).put("target", "agent:" + "a".repeat(129)),
            JSONObject(good.toString()).put("bind", "zz"),
            JSONObject(good.toString()).put("bind", ""),
            JSONObject(good.toString()).put("bind", JSONObject.NULL),
            JSONObject(good.toString()).put("id", "r_xyz"),
            JSONObject(good.toString()).put("label", "x".repeat(65)),
            JSONObject(good.toString()).put("label", "a\u202Eb"),
            JSONObject(good.toString()).put("createdAt", -1),
            JSONObject(good.toString()).put("createdAt", 1.5),
            JSONObject(good.toString()).put("createdAt", "1"),
            JSONObject(good.toString()).put("extra", true),
            JSONObject(good.toString()).also { it.remove("target") },
        )
        for (bad in bads) assertNull(bad.toString(), McpAlwaysAllowStore.decode(state(bad)))
        assertNotNull(McpAlwaysAllowStore.decode(state(good)))
    }

    @Test
    fun decodeRejectsDuplicatesVersionsAndExtraKeys() {
        val a = ruleObj(rule())
        // Same key, different id.
        assertNull(McpAlwaysAllowStore.decode(state(a, ruleObj(rule(id = "r_0000000000000002", bind = bindB)))))
        // Same id, different key.
        assertNull(McpAlwaysAllowStore.decode(state(a, ruleObj(rule(target = "agent:other")))))
        // Same target for another principal is a different key.
        assertNotNull(McpAlwaysAllowStore.decode(state(a, ruleObj(rule(id = "r_0000000000000002", principal = p2)))))
        assertNull(McpAlwaysAllowStore.decode(JSONObject(state(a)).put("version", 2).toString()))
        assertNull(McpAlwaysAllowStore.decode(JSONObject(state(a)).put("version", "1").toString()))
        assertNull(McpAlwaysAllowStore.decode(JSONObject(state(a)).put("more", 1).toString()))
        assertNull(McpAlwaysAllowStore.decode("not json"))
        assertNull(McpAlwaysAllowStore.decode("{\"version\":1}"))
    }

    @Test
    fun decodeEnforcesTheLimits() {
        val many = (0..McpAlwaysAllowStore.MAX_RULES).map {
            ruleObj(rule(id = "r_%016x".format(it + 1), target = "agent:a$it", bind = null, label = ""))
        }
        assertNull(McpAlwaysAllowStore.decode(state(*many.toTypedArray())))
        assertNotNull(McpAlwaysAllowStore.decode(state(*many.dropLast(1).toTypedArray())))
        val padded = state(ruleObj(rule())) + " ".repeat(McpAlwaysAllowStore.MAX_STATE_CHARS)
        assertNull(McpAlwaysAllowStore.decode(padded))
    }

    @Test
    fun classifyFailsToEmpty() {
        val s = McpAlwaysAllowStore.encode(listOf(rule()))
        assertEquals(Status.EMPTY, McpAlwaysAllowStore.classify(null, null, null).status)
        assertEquals(Status.OK, McpAlwaysAllowStore.classify(s, "m", "m").status)
        assertEquals(1, McpAlwaysAllowStore.classify(s, "m", "m").rules.size)
        for (c in listOf(
            McpAlwaysAllowStore.classify(s, "m", "other"), // bad MAC (rolled-back prefs, new key)
            McpAlwaysAllowStore.classify(s, "m", null), // no key
            McpAlwaysAllowStore.classify(s, null, "m"), // MAC missing
            McpAlwaysAllowStore.classify(null, "m", "m"), // state missing
            McpAlwaysAllowStore.classify("{corrupt", "m", "m"), // verifies but does not decode
            McpAlwaysAllowStore.classify(state(ruleObj(rule()).put("op", "run_command")), "m", "m"),
        )) {
            assertEquals(Status.UNREADABLE, c.status)
            assertTrue(c.rules.isEmpty())
        }
    }

    @Test
    fun matchSemantics() {
        val bound = rule()
        val unbound = rule(id = "r_0000000000000002", target = "agent:free", bind = null)
        val rules = listOf(bound, unbound)
        assertEquals(bound, McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:daily", bindA))
        assertNull(McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:daily", bindB)) // definition changed
        assertNull(McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:daily", null))
        assertNull(McpAlwaysAllowStore.findMatch(rules, p2, "run_agent", "agent:daily", bindA)) // other client
        assertNull(McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:Daily", bindA)) // case-sensitive
        assertNull(McpAlwaysAllowStore.findMatch(rules, p1, "run_command", "agent:daily", bindA))
        // A rule without a bind matches any bind, and none.
        assertEquals(unbound, McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:free", bindB))
        assertEquals(unbound, McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:free", null))
        // Malformed inputs match nothing.
        assertNull(McpAlwaysAllowStore.findMatch(rules, p1, "run_agent", "agent:free", "nothex"))
        assertNull(McpAlwaysAllowStore.findMatch(rules, null, "run_agent", "agent:free", null))
        assertNull(McpAlwaysAllowStore.findMatch(emptyList(), p1, "run_agent", "agent:daily", bindA))
    }

    @Test
    fun addReplacesTheSameKeyAndKeepsItsId() {
        val first = McpAlwaysAllowStore.withAdded(emptyList(), rule()) as AddResult.Added
        assertFalse(first.replaced)
        val again = McpAlwaysAllowStore.withAdded(
            first.rules,
            rule(id = "r_0000000000000002", bind = bindB, label = "Renamed", createdAt = 5),
        ) as AddResult.Added
        assertTrue(again.replaced)
        assertEquals(1, again.rules.size)
        assertEquals(rule(bind = bindB, label = "Renamed", createdAt = 5), again.rules[0])
        // Another principal is another rule.
        val other = McpAlwaysAllowStore.withAdded(again.rules, rule(id = "r_0000000000000003", principal = p2)) as AddResult.Added
        assertEquals(2, other.rules.size)
    }

    @Test
    fun aReplacingGrantStoresTheNewActionPolicyPin() {
        val h2 = "c".repeat(64)
        // Granted before any policy write: pin "absent".
        val first = McpAlwaysAllowStore.withAdded(emptyList(), rule(actionPolicyPin = "absent")) as AddResult.Added
        // Re-granted after a policy edit: RN evaluated h2, so the rule must carry h2.
        val again = McpAlwaysAllowStore.withAdded(
            first.rules,
            rule(id = "r_0000000000000002", createdAt = 7, actionPolicyPin = h2),
        ) as AddResult.Added
        assertTrue(again.replaced)
        assertEquals(1, again.rules.size)
        assertEquals("r_0000000000000001", again.rule.id)
        assertEquals(h2, again.rule.actionPolicyPin)
        assertEquals(rule(createdAt = 7, actionPolicyPin = h2), again.rules[0])
        // A legacy rule (no pin) re-granted with action consent becomes a pinned rule.
        val legacy = McpAlwaysAllowStore.withAdded(emptyList(), rule()) as AddResult.Added
        val pinned = McpAlwaysAllowStore.withAdded(legacy.rules, rule(id = "r_0000000000000002", actionPolicyPin = h2)) as AddResult.Added
        assertEquals("r_0000000000000001", pinned.rule.id)
        assertEquals(h2, pinned.rules[0].actionPolicyPin)
    }

    @Test
    fun addRefusesRawOpsMalformedRulesAndAFullStore() {
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(op = "run_command")))
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(op = "write_file")))
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(target = "agent:../x")))
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(principal = "x")))
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(bind = "x")))
        // An empty bind is malformed, never "any definition" (only null means that).
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(emptyList(), rule(bind = "")))
        // An id clash with a different key.
        assertEquals(AddResult.Refused("invalid"), McpAlwaysAllowStore.withAdded(listOf(rule()), rule(target = "agent:other")))

        val full = (0 until McpAlwaysAllowStore.MAX_RULES).map {
            rule(id = "r_%016x".format(it + 1), target = "agent:a$it", bind = null, label = "")
        }
        assertEquals(AddResult.Refused("full"), McpAlwaysAllowStore.withAdded(full, rule(id = "r_ffffffffffffffff", target = "agent:new")))
        // Replacing an existing key is not refused for count.
        assertTrue(McpAlwaysAllowStore.withAdded(full, rule(id = "r_ffffffffffffffff", target = "agent:a0", bind = null)) is AddResult.Added)

        // The size limit: long targets, binds and labels fill 64 KiB before 200 rules.
        var big = emptyList<Rule>()
        var refused: AddResult? = null
        for (i in 0 until McpAlwaysAllowStore.MAX_RULES) {
            val r = rule(id = "r_%016x".format(i + 1), target = "agent:" + "%03d".format(i) + "x".repeat(125), label = "L".repeat(64))
            when (val res = McpAlwaysAllowStore.withAdded(big, r)) {
                is AddResult.Added -> big = res.rules
                is AddResult.Refused -> { refused = res; break }
            }
        }
        assertEquals(AddResult.Refused("full"), refused)
        assertTrue(McpAlwaysAllowStore.encode(big).length <= McpAlwaysAllowStore.MAX_STATE_CHARS)
        assertNotNull(McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(big)))
    }

    @Test
    fun removeAndPurge() {
        val a = rule()
        val b = rule(id = "r_0000000000000002", principal = p2)
        val c = rule(id = "r_0000000000000003", target = "agent:other")
        val all = listOf(a, b, c)
        assertEquals(listOf(a, c), McpAlwaysAllowStore.withRemoved(all, listOf(b.id, "r_ffffffffffffffff")))
        assertEquals(all, McpAlwaysAllowStore.withRemoved(all, emptyList()))
        assertEquals(listOf(a, c), McpAlwaysAllowStore.purgedExcept(all, p1))
        assertEquals(listOf(b), McpAlwaysAllowStore.purgedExcept(all, p2))
        // Token revoked: nothing survives.
        assertEquals(emptyList<Rule>(), McpAlwaysAllowStore.purgedExcept(all, null))
    }

    @Test
    fun labelsAndIds() {
        assertEquals("ab", McpAlwaysAllowStore.sanitizeLabel(" a\u0000\u202Eb\n "))
        assertEquals(64, McpAlwaysAllowStore.sanitizeLabel("x".repeat(100)).length)
        // A surrogate pair is never split at the cut.
        val emoji = "x".repeat(63) + "\uD83D\uDE00"
        assertEquals("x".repeat(63), McpAlwaysAllowStore.sanitizeLabel(emoji))
        assertTrue(McpAlwaysAllowStore.isValidLabel(McpAlwaysAllowStore.sanitizeLabel(emoji)))
        val id = McpAlwaysAllowStore.newRuleId(emptyList())
        assertTrue(Regex("^r_[0-9a-f]{16}$").matches(id))
        assertTrue(McpAlwaysAllowStore.isTypedOp("run_agent"))
        assertTrue(McpAlwaysAllowStore.isTypedOp("service_control"))
        assertTrue(McpAlwaysAllowStore.isValidTarget("service_control", "service:article-delivery:start"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("service_control", "service:article-delivery:*"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("run_agent", "service:article-delivery:start"))
        // Search parity item 4: one pipeline per rule, the id form only.
        assertTrue(McpAlwaysAllowStore.isTypedOp("request_pipeline_refire"))
        assertTrue(McpAlwaysAllowStore.isValidTarget("request_pipeline_refire", "pipeline:devja"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("request_pipeline_refire", "pipeline:*"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("request_pipeline_refire", "pipeline:Dev JA"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("request_pipeline_refire", "agent:devja"))
        assertFalse(McpAlwaysAllowStore.isTypedOp("run_command"))
        assertFalse(McpAlwaysAllowStore.isTypedOp("write_file"))
    }

    @Test
    fun statusJsonIsWhatTheRnParserExpects() {
        val json = JSONObject(McpAlwaysAllowStore.statusJson(McpAlwaysAllowStore.Classified(Status.OK, listOf(rule(bind = null)))))
        assertEquals(1, json.getInt("version"))
        assertEquals("ok", json.getString("status"))
        val r = json.getJSONArray("rules").getJSONObject(0)
        assertFalse(r.has("bind"))
        assertEquals("agent:daily", r.getString("target"))
        assertEquals("unreadable", JSONObject(McpAlwaysAllowStore.statusJson(McpAlwaysAllowStore.Classified(Status.UNREADABLE, emptyList()))).getString("status"))
    }

    // ── Launcher rules (C3): principal(origin=launcher) × submit_instruction × hayato ──

    private val lp = "launcher:$p1"
    private fun launcherRule(id: String = "r_00000000000000a1", principal: String = lp) =
        rule(id = id, principal = principal, op = "submit_instruction", target = "hayato", bind = null, label = "Launcher")

    @Test
    fun aLauncherRuleIsOneRowBoundToTheLauncherOrigin() {
        assertTrue(McpAlwaysAllowStore.isValidRule(launcherRule()))
        assertTrue(McpAlwaysAllowStore.isTypedOp("submit_instruction"))
        assertTrue(McpAlwaysAllowStore.isValidTarget("submit_instruction", "hayato"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("submit_instruction", "agent:daily"))
        assertFalse(McpAlwaysAllowStore.isValidTarget("submit_instruction", "hayato2"))
        // Origins can't cross: an MCP principal can't hold the launcher op, a launcher principal can't hold an MCP op.
        assertFalse(McpAlwaysAllowStore.isValidRule(launcherRule(principal = p1)))
        assertFalse(McpAlwaysAllowStore.isValidRule(rule(principal = lp)))
        assertFalse(McpAlwaysAllowStore.isValidRule(rule(principal = lp, op = "service_control", target = "service:article-delivery:start", bind = null)))
        assertFalse(McpAlwaysAllowStore.isValidRule(launcherRule(principal = "mcp:$p1")))
        // Same id hex under two origins is two different principals (no collision).
        val mcpRule = rule()
        val both = listOf(mcpRule, launcherRule())
        assertEquals(launcherRule(), McpAlwaysAllowStore.findMatch(both, lp, "submit_instruction", "hayato", null))
        assertNull(McpAlwaysAllowStore.findMatch(both, p1, "submit_instruction", "hayato", null))
        assertNull(McpAlwaysAllowStore.findMatch(both, lp, "run_agent", "agent:daily", bindA))
        // It round-trips through the sealed state codec.
        assertEquals(both, McpAlwaysAllowStore.decode(McpAlwaysAllowStore.encode(both)))
    }

    @Test
    fun theMcpTokenCascadeKeepsLauncherRulesAndTheRegistryPurgeKeepsMcpRules() {
        val a = rule(id = "r_0000000000000001", principal = p1)
        val b = rule(id = "r_0000000000000002", principal = p2, target = "agent:other")
        val l = launcherRule()
        val lOld = launcherRule(id = "r_00000000000000a2", principal = "launcher:$p2")
        val all = listOf(a, b, l, lOld)
        assertEquals(listOf(a, l, lOld), McpAlwaysAllowStore.purgedExcept(all, p1))
        assertEquals(listOf(l, lOld), McpAlwaysAllowStore.purgedExcept(all, null))
        assertEquals(listOf(a, b, l), McpAlwaysAllowStore.purgedOriginExcept(all, IngressOrigin.LAUNCHER, lp))
        assertEquals(listOf(a, b), McpAlwaysAllowStore.purgedOriginExcept(all, IngressOrigin.LAUNCHER, null))
    }
}
