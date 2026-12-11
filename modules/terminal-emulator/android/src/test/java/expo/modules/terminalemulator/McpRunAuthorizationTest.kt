package expo.modules.terminalemulator

import expo.modules.terminalemulator.McpRunAuthorization.Facts
import expo.modules.terminalemulator.McpRunAuthorization.Grant
import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The launch grant of an MCP run_agent run and its start-time decision (gate
 * finding 4): what authorized the launch (signed deadline, approved binding,
 * the rule of a run without a tap) is kept with the handle and re-checked when
 * the service actually starts the run. Pure half; McpRunLauncher reads the
 * facts on the device. Not compiled on the VM this was written on (no Gradle).
 */
class McpRunAuthorizationTest {
    private val p1 = "0123456789abcdef0123456789abcdef"
    private val p2 = "fedcba9876543210fedcba9876543210"
    private val bind = "a".repeat(64)
    private val t0 = 1_763_208_000_000L
    private val deadline = t0 + 100_000L
    private val ruleId = "r_0123456789abcdef"
    private val handle = "mr_" + "0123456789abcdef".repeat(2)

    private val pin = "c".repeat(64)
    private fun tapGrant() = Grant("daily", p1, deadline, bind, null, null, pin)
    private fun ruleGrant() = Grant("daily", p1, deadline, bind, ruleId, "agent:daily", pin)

    private fun facts(
        now: Long = t0 + 1_000,
        enabled: Boolean = true,
        currentBind: String? = bind,
        halted: Boolean = false,
        tainted: Boolean = false,
        policyDenied: Boolean = false,
        declaresActions: Boolean = true,
        policyPin: String? = pin,
        policyVerified: Boolean = true,
        typedOps: Boolean = true,
        matched: String? = ruleId,
    ) = Facts(now, enabled, currentBind, halted, tainted, policyDenied, declaresActions, policyPin, policyVerified, typedOps, matched)

    @get:Rule
    val temp = TemporaryFolder()

    internal class TestKeys : McpRunAuthorization.GrantKeys {
        private val keys = mutableMapOf<String, SecretKey>()
        var rejectDeletion = false
        override fun aliases(): List<String> = keys.keys.toList()
        override fun create(alias: String): SecretKey =
            KeyGenerator.getInstance("HmacSHA256").generateKey().also { keys[alias] = it }
        override fun get(alias: String): SecretKey? = keys[alias]
        override fun delete(alias: String) {
            check(!rejectDeletion)
            keys.remove(alias)
        }
    }

    private val keys = TestKeys()
    private fun store() = McpRunAuthorization.GrantStore(keys, File::readBytes)

    private fun ticket(handle: String = this.handle, principal: String = p1, acceptedAt: Long = t0) =
        McpRunTickets.newTicket(handle, principal, "request-1", "daily", acceptedAt)!!
            .copy(drainDeadlineMs = acceptedAt + 1_800_000L)

    @Test
    fun actionConsentRequiresTheExactVerifiedPolicySnapshotAtStart() {
        val current = facts().copy(matchedActionPolicyPin = pin)
        assertNull(McpRunAuthorization.refusal(ruleGrant(), "daily", p1, current))
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, current.copy(matchedActionPolicyPin = "d".repeat(64))))
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, current.copy(policyVerified = false)))
    }

    @Test
    fun currentGrantsMayStart() {
        assertNull(McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(matched = null)))
        assertNull(McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts()))
        // Exactly at the deadline is still inside the client's wait.
        assertNull(McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(now = deadline)))
    }

    @Test
    fun acceptanceRefusesOnlyAtTheInfraThreshold() {
        val home = temp.newFolder()
        val agents = File(home, ".shelly/agents").apply { mkdirs() }
        val infra = File(agents, ".native-failure-count-daily")
        File(agents, ".native-run-failure-count-daily").writeText("12")
        for (grant in listOf(tapGrant(), ruleGrant())) {
            infra.writeText("2")
            assertNull(McpRunAuthorization.acceptDenial(grant, "daily", p1, facts(), home))
            infra.writeText("3")
            assertEquals("backoff_active", McpRunAuthorization.acceptDenial(grant, "daily", p1, facts(), home)?.reason)
            assertEquals(McpRunTickets.REASON_HALTED, McpRunAuthorization.acceptDenial(grant, "daily", p1, facts(halted = true), home)?.reason)
            assertNull(McpRunAuthorization.refusal(grant, "daily", p1, facts()))
        }
    }

    @Test
    fun delayedPastTheSignedDeadlineNeverStarts() {
        assertEquals(McpRunTickets.REASON_EXPIRED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(now = deadline + 1)))
        assertEquals(McpRunTickets.REASON_EXPIRED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(now = deadline + 60_000)))
    }

    @Test
    fun targetDisabledOrEditedAfterApprovalNeverStarts() {
        // unattended=false runs skip AgentRuntime's enabled backstop: this is the check.
        assertEquals(McpRunTickets.REASON_DISABLED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(enabled = false, currentBind = null)))
        assertEquals(McpRunTickets.REASON_TARGET_CHANGED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(currentBind = "b".repeat(64))))
        assertEquals(McpRunTickets.REASON_TARGET_CHANGED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(currentBind = null)))
    }

    @Test
    fun ruleRemovedOrReplacedOrSettingOffNeverStartsARuleBasedRun() {
        assertEquals(McpRunTickets.REASON_REVOKED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(matched = null)))
        assertEquals(McpRunTickets.REASON_REVOKED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(matched = "r_ffffffffffffffff")))
        assertEquals(McpRunTickets.REASON_DISABLED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(typedOps = false)))
    }

    @Test
    fun typedOpsTurnedOffBeforeTheStartStopsEveryGrant() {
        // Codex round 1: a tapped run accepted before the owner disabled typed ops.
        assertEquals(McpRunTickets.REASON_DISABLED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(typedOps = false, matched = null)))
    }

    @Test
    fun policyChangedReplacedOrDeletedAfterRnCheckedItNeverStarts() {
        // Codex round 1: native can't evaluate every POLICY-001 rule (conditional
        // deny, draft_only), so the file must still be the one RN evaluated.
        for (g in listOf(tapGrant(), ruleGrant())) {
            assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(g, "daily", p1, facts(policyPin = "d".repeat(64))))
            assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(g, "daily", p1, facts(policyPin = McpRunAuthorization.POLICY_ABSENT)))
            assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(g, "daily", p1, facts(policyPin = null)))
            // RN could not say which file it read: an agent with actions never starts.
            assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(g.copy(policyPin = null), "daily", p1, facts()))
        }
        // Deleted before RN read it, still absent: allowed (RN read "no rules", sealed).
        val absent = tapGrant().copy(policyPin = McpRunAuthorization.POLICY_ABSENT)
        assertNull(McpRunAuthorization.refusal(absent, "daily", p1, facts(policyPin = McpRunAuthorization.POLICY_ABSENT, matched = null)))
        // An agent with no declared action: the policy can't match anything (headless grants carry no pin).
        assertNull(McpRunAuthorization.refusal(ruleGrant().copy(policyPin = null), "daily", p1, facts(declaresActions = false, policyPin = null, policyVerified = false)))
    }

    @Test
    fun unverifiedPolicyStopsOnlyARuleBasedRunOfAnAgentWithActions() {
        // Gate finding 1 at the start boundary: no tap + unsealed / malformed policy.
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(policyVerified = false)))
        // A tap was the owner's own decision (RN shows the dialog with an unavailable policy too).
        assertNull(McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(policyVerified = false, matched = null)))
    }

    @Test
    fun sealCheckMirrorsRnIsSealedPolicyState() {
        val h = "e".repeat(64)
        val absent = McpRunAuthorization.POLICY_ABSENT
        // Never sealed: only a missing or blank file.
        assertTrue(McpRunAuthorization.isSealed(true, false, "", absent, true))
        assertTrue(McpRunAuthorization.isSealed(true, false, "", h, true))
        assertFalse(McpRunAuthorization.isSealed(true, false, "", h, false))
        // Sealed once, now empty (seal deleted): unavailable even with no file.
        assertFalse(McpRunAuthorization.isSealed(true, true, "", absent, true))
        // A seal: the file must exist and its hash be listed (either of [new, old]).
        assertTrue(McpRunAuthorization.isSealed(true, true, h, h, false))
        assertTrue(McpRunAuthorization.isSealed(true, true, "${"f".repeat(64)},$h", h, false))
        assertFalse(McpRunAuthorization.isSealed(true, true, h, "d".repeat(64), false))
        assertFalse(McpRunAuthorization.isSealed(true, true, h, absent, true))
        // MAC failure / unreadable file.
        assertFalse(McpRunAuthorization.isSealed(false, true, h, h, false))
        assertFalse(McpRunAuthorization.isSealed(true, true, h, null, false))
    }

    @Test
    fun stopAllTaintAndPolicyDenyRefuse() {
        assertEquals(McpRunTickets.REASON_HALTED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(halted = true)))
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(tapGrant(), "daily", p1, facts(tainted = true)))
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(ruleGrant(), "daily", p1, facts(policyDenied = true)))
    }

    @Test
    fun noGrantOrAnotherAgentOrPrincipalIsUnauthorized() {
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(null, "daily", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant(), "other", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant(), "daily", p2, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant(), "daily", null, facts()))
        // Malformed grants: no deadline, bad bind, a rule without its own target.
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant().copy(deadlineMs = 0L), "daily", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant().copy(bind = "x"), "daily", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(ruleGrant().copy(target = "agent:other"), "daily", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(ruleGrant().copy(ruleId = "r_bad"), "daily", p1, facts()))
        assertEquals(McpRunTickets.REASON_UNAUTHORIZED, McpRunAuthorization.refusal(tapGrant().copy(policyPin = "x"), "daily", p1, facts()))
    }

    @Test
    fun everyRefusalIsAValidTicketReason() {
        for (r in listOf(McpRunAuthorization.REASON_EXPIRED, McpRunAuthorization.REASON_TARGET_CHANGED, McpRunAuthorization.REASON_UNAUTHORIZED)) {
            assertTrue(r in McpRunTickets.REASONS)
        }
        // A start refused at markRunning ends the ticket skipped with the reason.
        val t = McpRunTickets.newTicket(handle, p1, null, "daily", t0)!!
        val ended = McpRunTickets.withFinished(t, McpRunTickets.STATE_SKIPPED, McpRunTickets.REASON_EXPIRED, null, null, null, t0 + 1)!!
        assertEquals(ended, McpRunTickets.decode(McpRunTickets.encode(ended)))
    }

    @Test
    fun persistenceRehydratesAndRechecksCurrentAuthorization() {
        val dir = temp.root
        val t = ticket()
        assertTrue(store().register(dir, t, ruleGrant(), t0))
        val start = store().takeForStart(dir, t, false, deadline + 1) as McpRunAuthorization.StartGrant.Taken
        assertEquals(ruleGrant().copy(deadlineMs = t0 + 1_800_000L), start.grant)
        val current = facts(now = deadline + 1)
        assertNull(McpRunAuthorization.refusal(start.grant, "daily", p1, current))
        assertEquals(McpRunTickets.REASON_TARGET_CHANGED, McpRunAuthorization.refusal(start.grant, "daily", p1, current.copy(currentBind = "b".repeat(64))))
        assertEquals(McpRunTickets.REASON_REFUSED, McpRunAuthorization.refusal(start.grant, "daily", p1, current.copy(policyPin = "d".repeat(64))))
        assertEquals(McpRunTickets.REASON_REVOKED, McpRunAuthorization.refusal(start.grant, "daily", p1, current.copy(matchedRuleId = null)))
        assertEquals(McpRunTickets.REASON_HALTED, McpRunAuthorization.refusal(start.grant, "daily", p1, current.copy(halted = true)))
        assertEquals(McpRunTickets.REASON_EXPIRED, McpRunAuthorization.refusal(start.grant, "daily", p1, current.copy(nowMs = t0 + 1_800_001L)))
    }

    @Test
    fun aLateOriginalIntentDoesNotConsumeTheGrantWhileRedeliveryCanStart() {
        val dir = temp.root
        val t = ticket()
        val store = store()
        assertTrue(store.register(dir, t, tapGrant(), t0))
        assertSame(McpRunAuthorization.StartGrant.Deferred, store.takeForStart(dir, t, false, deadline + 1))
        val start = store.takeForStart(dir, t, true, deadline + 1) as McpRunAuthorization.StartGrant.Taken
        assertEquals(tapGrant().copy(deadlineMs = t0 + 1_800_000L), start.grant)
    }

    @Test
    fun anAttendedStartKeepsTheSignedDeadline() {
        val dir = temp.root
        val t = ticket()
        val store = store()
        assertTrue(store.register(dir, t, tapGrant(), t0))
        val start = store.takeForStart(dir, t, false, deadline) as McpRunAuthorization.StartGrant.Taken
        assertEquals(tapGrant(), start.grant)
    }

    @Test
    fun aSidecarCannotBeForgedOrUsedWithAnotherTicket() {
        val dir = temp.root
        val t = ticket()
        assertTrue(store().register(dir, t, ruleGrant(), t0))
        val reader = store()
        assertEquals(ruleGrant(), reader.readPersisted(dir, t))
        assertNull(reader.readPersisted(dir, t.copy(principal = p2)))
        assertNull(reader.readPersisted(dir, t.copy(agentId = "another")))
        assertNull(reader.readPersisted(dir, t.copy(requestId = "request-2")))
        assertNull(reader.readPersisted(dir, t.copy(acceptedAt = t0 + 1)))
        assertNull(reader.readPersisted(dir, t.copy(drainDeadlineMs = t0 + 1_800_001L)))
        val sidecar = File(dir, "$handle.grant.json")
        sidecar.writeText(sidecar.readText().replace(ruleId, "r_ffffffffffffffff"))
        assertNull(reader.readPersisted(dir, t))
    }

    @Test
    fun persistedGrantBindsTheAcceptTimeLocalPlanPin() {
        val dir = temp.root
        val t = ticket().copy(localPlanPinSha = "a".repeat(64))
        assertTrue(store().register(dir, t, ruleGrant(), t0))
        val reader = store()
        assertEquals(ruleGrant(), reader.readPersisted(dir, t))
        assertNull(reader.readPersisted(dir, t.copy(localPlanPinSha = null)))
        assertNull(reader.readPersisted(dir, t.copy(localPlanPinSha = "b".repeat(64))))
    }

    @Test
    fun deletingOrRestoringFilesCannotUndoConsumptionOrRevocation() {
        val dir = temp.root
        val t = ticket()
        val sidecar = File(dir, "$handle.grant.json")
        assertTrue(store().register(dir, t, ruleGrant(), t0))
        val saved = sidecar.readText()
        assertFalse(store().register(dir, t, tapGrant(), t0))
        val start = store().takeForStart(dir, t, true, t0) as McpRunAuthorization.StartGrant.Taken
        assertEquals(ruleGrant().copy(deadlineMs = t0 + 1_800_000L), start.grant)
        assertFalse(sidecar.exists())
        sidecar.writeText(saved)
        assertNull(store().readPersisted(dir, t))
        assertTrue(store().register(dir, t, ruleGrant(), t0))
        val latest = sidecar.readText()
        assertTrue(sidecar.delete())
        assertTrue(store().revoke(dir, p1))
        sidecar.writeText(latest)
        assertNull(store().readPersisted(dir, t))
    }
    @Test
    fun aKeyThatCannotBeConsumedCannotAuthorizeTheRun() {
        val dir = temp.root
        val t = ticket()
        val store = store()
        assertTrue(store.register(dir, t, tapGrant(), t0))
        keys.rejectDeletion = true
        val attended = store.takeForStart(dir, t, false, t0) as McpRunAuthorization.StartGrant.Taken
        assertNull(attended.grant)
        val redelivered = store().takeForStart(dir, t, true, t0) as McpRunAuthorization.StartGrant.Taken
        assertNull(redelivered.grant)
        assertFalse(store.revoke(dir, p1))
    }

    @Test
    fun registrationIsBoundedAndPrunesSpentWindows() {
        val dir = temp.root
        val store = store()
        for (n in 0 until McpRunAuthorization.MAX_GRANTS) {
            val t = ticket(handle = "mr_" + "%032x".format(n))
            assertTrue(store.register(dir, t, tapGrant(), t0))
        }
        assertFalse(store.register(dir, ticket(), tapGrant(), t0))
        val later = t0 + 1_800_001L
        assertTrue(store.register(dir, ticket(acceptedAt = later), tapGrant().copy(deadlineMs = later + 100_000L), later))
        assertNull(store.readPersisted(dir, ticket(handle = "mr_" + "0".repeat(32))))
    }
}
