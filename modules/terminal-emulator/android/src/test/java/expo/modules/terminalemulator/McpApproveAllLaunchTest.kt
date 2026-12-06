package expo.modules.terminalemulator

import expo.modules.terminalemulator.McpRunAuthorization.Facts
import expo.modules.terminalemulator.McpTypedOpDecision.Outcome
import expo.modules.terminalemulator.McpTypedOpPolicy.Decision
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * "Skip all approvals" for a step-7-UNDECIDABLE agent, past the decision:
 * the Execute outcome -> its launch grant (McpTypedOpDecision.launchGrant,
 * what McpTypedOpConsumer.execute passes McpRunLauncher.launch) -> the
 * launcher's authorization at acceptance and the service's at start (both
 * McpRunAuthorization.denial over the facts on disk) -> the audit line.
 *
 * Regression (build 3295): the switch launch carried no policy pin, so every
 * agent that declares actions was refused by the launch authorization
 * ("policy_pin_missing") and the client saw a bare launch_failed.
 */
class McpApproveAllLaunchTest {
    private val principal = "0123456789abcdef0123456789abcdef"
    private val now = 1_763_208_000_000L
    private val policyPin = "c".repeat(64)

    // A planning agent: it declares actions, so native step 7 is UNDECIDABLE.
    private val planner = JSONObject()
        .put("id", "dev-ja").put("enabled", true).put("prompt", "p")
        .put("action", JSONObject().put("type", "draft"))
    private val bind = McpAgentBinding.bindingHash(planner)

    private class Steps(
        val agent: JSONObject,
        val step7: Decision,
        val approveAll: Boolean,
    ) : McpTypedOpDecision.Steps {
        override fun typedOpsOn() = true
        override fun epochCurrent() = true
        override fun resolveAgent(agentId: String) = agent
        override fun halted() = false
        override fun tainted(agentId: String) = false
        override fun step7(agent: JSONObject) = step7
        override fun existingTicket(principal: String, requestId: String): McpRunTickets.Ticket? = null
        override fun matchRule(principal: String, target: String, bind: String): String? = null
        override fun approveAllOn() = approveAll
        override fun rnLive() = false
    }

    /** The facts McpRunLauncher.currentFacts would read for [planner] with [policyPin] on disk. */
    private fun facts(
        policyOnDisk: String? = policyPin,
        declaresActions: Boolean = true,
        policyDenied: Boolean = false,
        halted: Boolean = false,
        tainted: Boolean = false,
        currentBind: String? = bind,
    ) = Facts(
        nowMs = now + 1_000,
        agentEnabled = true,
        currentBind = currentBind,
        halted = halted,
        tainted = tainted,
        policyDenied = policyDenied,
        declaresActions = declaresActions,
        policyPin = policyOnDisk,
        policyVerified = false, // a switch launch never needs the seal (no rule)
        typedOpsOn = true,
        matchedRuleId = null,
    )

    private fun request() = McpTypedOpDecision.Request(
        "11111111-1111-4111-8111-111111111111", "run_agent",
        JSONObject().put("agentId", "dev-ja"), principal, now - 100L,
    )

    private fun decideUndecidableOn(): Outcome.Execute {
        val o = McpTypedOpDecision.decide(request(), Steps(planner, Decision.UNDECIDABLE, approveAll = true), now)
        assertTrue("UNDECIDABLE + switch on must reach Execute", o is Outcome.Execute)
        o as Outcome.Execute
        assertTrue(o.approveAll)
        assertTrue(o.step7Undecidable)
        return o
    }

    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun undecidableSwitchLaunchIsAuthorizedAtAcceptanceAndStartAndAuditedAsApproveAll() {
        val x = decideUndecidableOn()
        val grant = McpTypedOpDecision.launchGrant(x, principal, now - 100L, policyPinOnDisk = policyPin, actionRulePin = null)
        assertEquals(policyPin, grant.policyPin)
        assertNull(grant.ruleId)
        assertTrue(McpRunAuthorization.isValid(grant))
        // Acceptance (McpRunLauncher.launch, under the ticket lock).
        assertNull(McpRunAuthorization.denial(grant, "dev-ja", principal, facts()))
        // The grant is kept with the handle and taken once at the service start.
        val handle = "mr_" + "0123456789abcdef".repeat(2)
        val ticket = McpRunTickets.newTicket(handle, principal, null, "dev-ja", now)!!
            .copy(drainDeadlineMs = now + 1_800_000L)
        val store = McpRunAuthorization.GrantStore(McpRunAuthorizationTest.TestKeys(), File::readBytes)
        assertTrue(store.register(temp.root, ticket, grant, now))
        val taken = store.takeForStart(temp.root, ticket, false, now) as McpRunAuthorization.StartGrant.Taken
        assertNull(McpRunAuthorization.refusal(taken.grant, "dev-ja", principal, facts()))
        assertNull(store.readPersisted(temp.root, ticket))
        // The executing line, written before the launch, is well-formed.
        val line = IngressAuditWriter.buildNativeMcpLine(
            now, "mcp_typed_op_executing", "mcp_run_agent", "dev-ja", principal, "approve_all",
            null, x.target, step7 = "undecidable",
        )
        assertNotNull(line)
        val j = JSONObject(line!!)
        assertEquals("approve_all", j.getString("code"))
        assertEquals("undecidable", j.getString("step7"))
        assertEquals("agent:dev-ja", j.getString("target"))
        assertFalse(j.has("ruleId"))
    }

    @Test
    fun theUnpinnedGrantOfBuild3295IsWhatTheLaunchRefused() {
        val x = decideUndecidableOn()
        val unpinned = McpTypedOpDecision.launchGrant(x, principal, now - 100L, policyPinOnDisk = null, actionRulePin = null)
        val d = McpRunAuthorization.denial(unpinned, "dev-ja", principal, facts())
        assertEquals(McpRunAuthorization.Denial(McpRunTickets.REASON_REFUSED, "policy_pin_missing"), d)
        // And the refused line now says so instead of a bare launch_failed.
        val detail = McpTypedOpDecision.launchFailureDetail(x.approveAll, x.step7Undecidable, false, "auth_" + d!!.detail)
        assertEquals("approve_all_undecidable_auth_policy_pin_missing", detail)
        val line = IngressAuditWriter.buildNativeMcpLine(
            now, "mcp_typed_op_refused", "mcp_run_agent", "dev-ja", principal, "launch_failed", detail = detail,
        )
        assertEquals(detail, JSONObject(line!!).getString("detail"))
    }

    @Test
    fun aPolicyEditedAfterTheDecisionStopsTheLaunchWithAReason() {
        val x = decideUndecidableOn()
        val grant = McpTypedOpDecision.launchGrant(x, principal, now - 100L, policyPinOnDisk = policyPin, actionRulePin = null)
        val changed = McpRunAuthorization.denial(grant, "dev-ja", principal, facts(policyOnDisk = "d".repeat(64)))
        assertEquals("policy_changed", changed?.detail)
        assertEquals(McpRunTickets.REASON_REFUSED, changed?.reason)
        assertEquals("policy_unreadable", McpRunAuthorization.denial(grant, "dev-ja", principal, facts(policyOnDisk = null))?.detail)
        assertEquals(
            "approve_all_undecidable_auth_policy_changed",
            McpTypedOpDecision.launchFailureDetail(true, true, false, "auth_policy_changed"),
        )
    }

    @Test
    fun theLaunchStillRefusesPolicyDeniedStopAllTaintAndAnEditedAgent() {
        val x = decideUndecidableOn()
        val grant = McpTypedOpDecision.launchGrant(x, principal, now - 100L, policyPinOnDisk = policyPin, actionRulePin = null)
        assertEquals("policy_denied", McpRunAuthorization.denial(grant, "dev-ja", principal, facts(policyDenied = true))?.detail)
        assertEquals("halted", McpRunAuthorization.denial(grant, "dev-ja", principal, facts(halted = true))?.detail)
        assertEquals("tainted", McpRunAuthorization.denial(grant, "dev-ja", principal, facts(tainted = true))?.detail)
        assertEquals("binding_changed", McpRunAuthorization.denial(grant, "dev-ja", principal, facts(currentBind = "e".repeat(64)))?.detail)
    }

    @Test
    fun policyDeniedWithTheSwitchOnNeverReachesALaunch() {
        val o = McpTypedOpDecision.decide(request(), Steps(planner, Decision.POLICY_DENIED, approveAll = true), now)
        assertEquals("policy_denied", (o as Outcome.Refuse).refusal.code)
    }

    @Test
    fun switchOffIsStillNotAttended() {
        val o = McpTypedOpDecision.decide(request(), Steps(planner, Decision.UNDECIDABLE, approveAll = false), now)
        assertEquals("not_attended", (o as Outcome.Refuse).refusal.code)
    }

    @Test
    fun clearableSwitchLaunchesAndRuleLaunchesKeepTheirGrants() {
        val plain = JSONObject().put("id", "approve-all-test").put("enabled", true).put("prompt", "p")
        val o = McpTypedOpDecision.decide(
            request().copy(args = JSONObject().put("agentId", "approve-all-test")),
            Steps(plain, Decision.CLEARABLE, approveAll = true), now,
        ) as Outcome.Execute
        assertFalse(o.step7Undecidable)
        // A cleared agent declares no action: no pin, as before, even when one is offered.
        val g = McpTypedOpDecision.launchGrant(o, principal, now - 100L, policyPinOnDisk = policyPin, actionRulePin = null)
        assertNull(g.policyPin)
        val plainFacts = facts(declaresActions = false, policyOnDisk = policyPin, currentBind = McpAgentBinding.bindingHash(plain))
        assertNull(McpRunAuthorization.denial(g, "approve-all-test", principal, plainFacts))
        // A rule launch carries the action consent's pin, never the file read here.
        val rule = Outcome.Execute("dev-ja", null, "r_0123456789abcdef", "agent:dev-ja", bind)
        assertEquals("f".repeat(64), McpTypedOpDecision.launchGrant(rule, principal, now, policyPinOnDisk = policyPin, actionRulePin = "f".repeat(64)).policyPin)
        assertNull(McpTypedOpDecision.launchGrant(rule, principal, now, policyPinOnDisk = policyPin, actionRulePin = null).policyPin)
    }

    @Test
    fun theLaunchFailureDetailIsAlwaysAValidAuditField() {
        for (launcher in listOf(null, "auth_policy_pin_missing", "grant_not_registered", "ticket_write_failed", "service_start_failed", "Bad Value!")) {
            for (aa in listOf(true, false)) for (u in listOf(true, false)) for (r in listOf(true, false)) {
                val d = McpTypedOpDecision.launchFailureDetail(aa, u, r, launcher)
                assertNotNull(IngressAuditWriter.buildNativeMcpLine(now, "mcp_typed_op_refused", "mcp_run_agent", "dev-ja", principal, "launch_failed", detail = d))
            }
        }
        assertEquals("rule_recheck", McpTypedOpDecision.launchFailureDetail(false, false, true, null))
        assertEquals("approve_all_unknown", McpTypedOpDecision.launchFailureDetail(true, false, false, null))
        assertEquals("approve_all_other", McpTypedOpDecision.launchFailureDetail(true, false, false, "Bad Value!"))
    }
}
