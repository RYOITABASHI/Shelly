package expo.modules.terminalemulator

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import org.json.JSONObject

/**
 * What authorized one MCP `run_agent` launch, kept from the launch until the
 * service actually starts the run (TerminalSessionService -> McpRunTickets
 * .markRunning), and the decision whether it still holds at that moment.
 *
 * The launcher checks the grant under the ticket lock at acceptance. The
 * service takes it under the same lock at start and rechecks current facts.
 * An in-process delivery keeps the signed client deadline. A guarantor or
 * process restart can take a persisted grant within the drain window.
 *
 * The sidecar is stored in the shared shell home. A non-exportable Android
 * Keystore key authenticates each grant against its ticket identity. Taking
 * or revoking the grant deletes that key first, so restoring older files
 * cannot revive a spent grant. As with AgentIngressTaint, this protects
 * against shell file edits within the app's existing Keystore boundary.
 *
 * [refusal] is pure (McpRunAuthorizationTest); McpRunLauncher.currentFacts
 * reads the facts on the device.
 */
object McpRunAuthorization {
    /** Ticket reasons for a run refused when it was about to start (McpRunTickets.REASONS). */
    const val REASON_EXPIRED = McpRunTickets.REASON_EXPIRED
    const val REASON_TARGET_CHANGED = McpRunTickets.REASON_TARGET_CHANGED
    const val REASON_UNAUTHORIZED = McpRunTickets.REASON_UNAUTHORIZED

    /** Grants beyond this many live ones are refused (fail closed); far above 2 live runs per principal. */
    const val MAX_GRANTS = 256
    /** Bundle 4 allows wake redelivery for 30 minutes from acceptance. */
    const val DRAIN_WINDOW_MS = 30 * 60 * 1_000L
    private const val KEY_PREFIX = "shelly_mcp_run_grant_v1_"
    private const val MAX_SIDECAR_BYTES = 4_096

    private val BIND_RE = Regex("^[0-9a-f]{64}$")
    private val RULE_ID_RE = Regex("^r_[0-9a-f]{16}$")

    /**
     * [deadlineMs]: the signed receivedAt + 100 s (the client stops waiting
     * then). [bind]: the agent binding the tap or rule approved. [ruleId]: the
     * always-allow rule that authorized the run without a tap, with its
     * [target]; null = a tap on RN's dialog.
     */
    data class Grant(
        val agentId: String,
        val principal: String,
        val deadlineMs: Long,
        val bind: String,
        val ruleId: String?,
        val target: String?,
        /**
         * The `policy.json` state RN evaluated the deny classes against: the
         * SHA-256 of its bytes, "absent" when it did not exist; null = not
         * known (a headless launch of an agent that declares no action). A
         * headless "Skip all approvals" launch of a step-7-UNDECIDABLE agent
         * pins the file as the consumer read it (McpTypedOpDecision.launchGrant).
         * For an agent that declares actions the file on
         * disk must still be exactly this at acceptance and at the start:
         * native can't evaluate every POLICY-001 rule, so a policy changed
         * (or replaced / deleted) after RN's check never starts the run.
         */
        val policyPin: String? = null,
    )

    /** The facts at the moment of the check. Each read fails closed (see McpRunLauncher.currentFacts). */
    data class Facts(
        val nowMs: Long,
        /** `~/.shelly/agents/<id>.json` with a matching id and `enabled: true`. */
        val agentEnabled: Boolean,
        /** McpAgentBinding.bindingHash of that file; null when unreadable. */
        val currentBind: String?,
        /** STOP-ALL sentinel present (or not checkable). */
        val halted: Boolean,
        /** The agent's ingress taint mark (or the store unreadable). */
        val tainted: Boolean,
        /** McpTypedOpPolicy said POLICY_DENIED for the agent's declared actions. */
        val policyDenied: Boolean,
        /** The agent file declares at least one action (`action` / `actions`); true when unreadable. */
        val declaresActions: Boolean,
        /** `policy.json` now: SHA-256 of its bytes, "absent" when missing; null when unreadable. */
        val policyPin: String?,
        /**
         * `policy.json` now passes the native seal check (AgentPolicySeal,
         * [isSealed]) and is well-formed — RN's `unavailable` is false.
         */
        val policyVerified: Boolean,
        /** The typed-ops mirror (McpAutostartStore) says ON. */
        val typedOpsOn: Boolean,
        /** The id of the always-allow rule matching (principal, run_agent, target, bind) now; null = none. */
        val matchedRuleId: String?,
        val matchedActionPolicyPin: String? = null,
    )

    /** Well-formed: fields in shape, deadline finite and positive. */
    fun isValid(g: Grant): Boolean =
        McpRunTickets.isValidAgentId(g.agentId) && McpRunTickets.isValidPrincipal(g.principal) &&
            g.deadlineMs > 0L && BIND_RE.matches(g.bind) &&
            (g.ruleId == null || (RULE_ID_RE.matches(g.ruleId) && g.target == "agent:${g.agentId}")) &&
            (g.policyPin == null || g.policyPin == POLICY_ABSENT || BIND_RE.matches(g.policyPin))

    /**
     * Why a launch may not start. [reason] is a ticket reason or the
     * acceptance-only backoff code. [detail] identifies the exact failed
     * check for the audit line (`^[a-z_]{1,40}$`).
     */
    data class Denial(val reason: String, val detail: String)

    /** Recheck backoff at acceptance only, after the normal grant checks. */
    internal fun acceptDenial(grant: Grant, agentId: String, principal: String?, f: Facts, homeDir: File): Denial? {
        denial(grant, agentId, principal, f)?.let { return it }
        val backoff = McpTypedOpDecision.BACKOFF_ACTIVE
        return if (NativeAgentFailureCounts.isBackoffActive(homeDir, agentId)) Denial(backoff.code, backoff.code) else null
    }

    /**
     * Null when the run may start now; otherwise the ticket reason. Order:
     * grant present and for this agent / principal, deadline, STOP-ALL, the
     * typed-ops setting, target (enabled, same binding), taint, policy deny,
     * for an agent with declared actions the very policy RN evaluated (pin),
     * then for a rule-based grant: a verified policy (when the agent declares
     * actions) and the very same rule.
     */
    fun refusal(grant: Grant?, agentId: String, principal: String?, f: Facts): String? = denial(grant, agentId, principal, f)?.reason

    /** [refusal] with the exact failed check ([Denial.detail]); the one source of the order. */
    fun denial(grant: Grant?, agentId: String, principal: String?, f: Facts): Denial? {
        fun no(reason: String, detail: String) = Denial(reason, detail)
        if (grant == null) return no(REASON_UNAUTHORIZED, "grant_missing")
        if (!isValid(grant)) return no(REASON_UNAUTHORIZED, "grant_invalid")
        if (grant.agentId != agentId || principal == null || grant.principal != principal) return no(REASON_UNAUTHORIZED, "grant_mismatch")
        if (f.nowMs > grant.deadlineMs) return no(REASON_EXPIRED, "deadline_passed")
        if (f.halted) return no(McpRunTickets.REASON_HALTED, "halted")
        if (!f.typedOpsOn) return no(McpRunTickets.REASON_DISABLED, "typed_ops_off")
        if (!f.agentEnabled) return no(McpRunTickets.REASON_DISABLED, "agent_not_enabled")
        if (f.currentBind == null || f.currentBind != grant.bind) return no(REASON_TARGET_CHANGED, "binding_changed")
        if (f.tainted) return no(McpRunTickets.REASON_REFUSED, "tainted")
        if (f.policyDenied) return no(McpRunTickets.REASON_REFUSED, "policy_denied")
        if (grant.ruleId != null && f.matchedActionPolicyPin != null &&
            (grant.policyPin != f.matchedActionPolicyPin || f.policyPin != f.matchedActionPolicyPin || !f.policyVerified)) {
            return no(McpRunTickets.REASON_REFUSED, "action_rule_policy_changed")
        }
        if (f.declaresActions) {
            if (grant.policyPin == null) return no(McpRunTickets.REASON_REFUSED, "policy_pin_missing")
            if (f.policyPin == null) return no(McpRunTickets.REASON_REFUSED, "policy_unreadable")
            if (f.policyPin != grant.policyPin) return no(McpRunTickets.REASON_REFUSED, "policy_changed")
            if (grant.ruleId != null && !f.policyVerified) return no(McpRunTickets.REASON_REFUSED, "policy_unverified")
        }
        if (grant.ruleId != null && f.matchedRuleId != grant.ruleId) return no(McpRunTickets.REASON_REVOKED, "rule_gone")
        return null
    }

    /** [Facts.policyPin] / [Grant.policyPin] of a missing `policy.json`. */
    const val POLICY_ABSENT = "absent"

    /**
     * RN's isSealedPolicyState (lib/agent-user-policy-store.ts) over the
     * verified AgentPolicySeal state: an invalid seal fails; an empty seal
     * passes only when nothing was ever sealed and the file is missing or
     * blank; otherwise the file must exist and its hash be in the seal.
     */
    fun isSealed(sealValid: Boolean, everSealed: Boolean, seal: String, filePin: String?, fileBlank: Boolean): Boolean {
        if (!sealValid || filePin == null) return false
        if (seal.isEmpty()) return !everSealed && (filePin == POLICY_ABSENT || fileBlank)
        if (filePin == POLICY_ABSENT || !BIND_RE.matches(filePin)) return false
        return seal.split(',').contains(filePin)
    }

    fun drainDeadline(signedDeadlineMs: Long, acceptedAt: Long): Long =
        maxOf(signedDeadlineMs, acceptedAt.coerceAtMost(Long.MAX_VALUE - DRAIN_WINDOW_MS) + DRAIN_WINDOW_MS)

    sealed interface StartGrant {
        /** A late original intent leaves the grant available for the next wake scan. */
        object Deferred : StartGrant

        data class Taken(val grant: Grant?) : StartGrant
    }

    private val store = GrantStore(AndroidGrantKeys)

    fun register(runsDir: File, ticket: McpRunTickets.Ticket, grant: Grant, nowMs: Long): Boolean =
        store.register(runsDir, ticket, grant, nowMs)

    fun readPersisted(runsDir: File, ticket: McpRunTickets.Ticket): Grant? =
        store.readPersisted(runsDir, ticket)

    fun takeForStart(runsDir: File, ticket: McpRunTickets.Ticket, redelivery: Boolean, nowMs: Long): StartGrant =
        store.takeForStart(runsDir, ticket, redelivery, nowMs)

    fun remove(runsDir: File, handle: String): Boolean = store.remove(runsDir, handle)

    fun revoke(runsDir: File, principal: String?): Boolean = store.revoke(runsDir, principal)

    internal interface GrantKeys {
        fun aliases(): List<String>
        fun create(alias: String): SecretKey
        fun get(alias: String): SecretKey?
        fun delete(alias: String)
    }

    private object AndroidGrantKeys : GrantKeys {
        private const val PROVIDER = "AndroidKeyStore"

        private fun keyStore() = KeyStore.getInstance(PROVIDER).apply { load(null) }

        override fun aliases(): List<String> = keyStore().aliases().toList()

        override fun create(alias: String): SecretKey =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, PROVIDER).apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN).build())
            }.generateKey()

        override fun get(alias: String): SecretKey? = keyStore().getKey(alias, null) as? SecretKey

        override fun delete(alias: String) = keyStore().deleteEntry(alias)
    }

    /** Open without following symlinks or blocking on a path swapped for a FIFO. */
    private fun readSidecar(file: File): ByteArray? {
        val flags = OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK or OsConstants.O_CLOEXEC
        val fd = Os.open(file.path, flags, 0)
        try {
            if (!OsConstants.S_ISREG(Os.fstat(fd).st_mode)) return null
            val buffer = ByteArray(MAX_SIDECAR_BYTES + 1)
            var used = 0
            while (used < buffer.size) {
                val count = Os.read(fd, buffer, used, buffer.size - used)
                if (count <= 0) break
                used += count
            }
            return buffer.copyOf(used)
        } finally {
            Os.close(fd)
        }
    }

    internal class GrantStore(
        private val keys: GrantKeys,
        private val readFile: (File) -> ByteArray? = ::readSidecar,
    ) {
        private data class Registered(val ticket: McpRunTickets.Ticket, val grant: Grant)

        private val grants = HashMap<String, Registered>()

        private fun sidecar(dir: File, handle: String) = File(dir, "$handle.grant.json")

        private fun alias(t: McpRunTickets.Ticket) = "$KEY_PREFIX${t.principal}_${t.handle}_${t.drainDeadlineMs}"

        private fun grantAliases() = keys.aliases().filter { it.startsWith(KEY_PREFIX) }

        private fun aliasHandle(alias: String) = alias.removePrefix(KEY_PREFIX).substringAfter('_', "").substringBeforeLast('_', "")

        private fun matches(ticket: McpRunTickets.Ticket, grant: Grant): Boolean =
            McpRunTickets.isValidTicket(ticket) && ticket.state == McpRunTickets.STATE_ACCEPTED &&
                grant.agentId == ticket.agentId && grant.principal == ticket.principal &&
                isValid(grant) && ticket.drainDeadlineMs == drainDeadline(grant.deadlineMs, ticket.acceptedAt)

        private fun payload(ticket: McpRunTickets.Ticket, grant: Grant): String = JSONObject()
            .put("handle", ticket.handle)
            .put("requestId", ticket.requestId ?: JSONObject.NULL)
            .put("acceptedAt", ticket.acceptedAt)
            .put("drainDeadlineMs", ticket.drainDeadlineMs)
            .put("agentId", grant.agentId)
            .put("principal", grant.principal)
            .put("deadlineMs", grant.deadlineMs)
            .put("bind", grant.bind)
            .put("ruleId", grant.ruleId ?: JSONObject.NULL)
            .put("target", grant.target ?: JSONObject.NULL)
            .put("policyPin", grant.policyPin ?: JSONObject.NULL)
            .apply { ticket.localPlanPinSha?.let { put("localPlanPinSha", it) } }
            .toString()

        private fun mac(key: SecretKey, payload: String): ByteArray = Mac.getInstance("HmacSHA256").run {
            init(key)
            doFinal((KEY_PREFIX + payload).toByteArray(Charsets.UTF_8))
        }

        private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

        @Synchronized
        fun register(dir: File, ticket: McpRunTickets.Ticket, grant: Grant, nowMs: Long): Boolean {
            if (!matches(ticket, grant) || nowMs > grant.deadlineMs) return false
            val handle = ticket.handle
            return try {
                val aliases = grantAliases()
                val live = aliases.filter { name ->
                    val deadlineMs = name.substringAfterLast('_').toLongOrNull()
                    if (deadlineMs != null && nowMs <= deadlineMs) {
                        true
                    } else {
                        discard(dir, name)
                        false
                    }
                }
                if (live.size >= MAX_GRANTS || live.any { aliasHandle(it) == handle }) return false
                val name = alias(ticket)
                try {
                    val data = payload(ticket, grant)
                    val signature = hex(mac(keys.create(name), data))
                    val encoded = JSONObject().put("data", data).put("mac", signature).toString()
                    ClosePawRunResults.writePrivateAtomic(sidecar(dir, handle), encoded)
                    grants[handle] = Registered(ticket, grant)
                    true
                } catch (e: Exception) {
                    runCatching { discard(dir, name) }
                    false
                }
            } catch (e: Exception) {
                false
            }
        }

        @Synchronized
        fun readPersisted(dir: File, ticket: McpRunTickets.Ticket): Grant? {
            if (!McpRunTickets.isValidTicket(ticket) || ticket.state != McpRunTickets.STATE_ACCEPTED ||
                ticket.drainDeadlineMs == null) return null
            return try {
                val key = keys.get(alias(ticket)) ?: return null
                val bytes = readFile(sidecar(dir, ticket.handle)) ?: return null
                if (bytes.size > MAX_SIDECAR_BYTES) return null
                val encoded = JSONObject(bytes.toString(Charsets.UTF_8))
                val data = encoded.getString("data")
                val expected = hex(mac(key, data)).toByteArray(Charsets.US_ASCII)
                if (!MessageDigest.isEqual(expected, encoded.getString("mac").toByteArray(Charsets.US_ASCII))) return null
                val body = JSONObject(data)
                val grant = Grant(
                    agentId = body.getString("agentId"),
                    principal = body.getString("principal"),
                    deadlineMs = body.getLong("deadlineMs"),
                    bind = body.getString("bind"),
                    ruleId = body.opt("ruleId") as? String,
                    target = body.opt("target") as? String,
                    policyPin = body.opt("policyPin") as? String,
                )
                if (matches(ticket, grant) && data == payload(ticket, grant)) grant else null
            } catch (e: Exception) {
                null
            }
        }

        @Synchronized
        fun takeForStart(dir: File, ticket: McpRunTickets.Ticket, redelivery: Boolean, nowMs: Long): StartGrant {
            val cached = grants[ticket.handle]?.takeIf { it.ticket == ticket }?.grant
            if (!redelivery && cached != null && nowMs <= cached.deadlineMs) {
                return StartGrant.Taken(cached.takeIf { consume(dir, ticket) })
            }
            val persisted = readPersisted(dir, ticket)
            val drain = ticket.drainDeadlineMs
            if (persisted != null && drain != null && !redelivery && cached != null && nowMs <= drain) {
                return StartGrant.Deferred
            }
            val effective = if (drain == null) null else persisted?.copy(deadlineMs = drain)
            return StartGrant.Taken(effective?.takeIf { consume(dir, ticket) })
        }

        private fun consume(dir: File, ticket: McpRunTickets.Ticket): Boolean = try {
            discard(dir, alias(ticket))
            true
        } catch (e: Exception) {
            false
        }

        @Synchronized
        fun remove(dir: File, handle: String): Boolean {
            if (!McpRunTickets.isValidHandle(handle)) return false
            grants.remove(handle)
            return try {
                for (name in grantAliases()) {
                    if (aliasHandle(name) == handle) keys.delete(name)
                }
                sidecar(dir, handle).delete()
                true
            } catch (e: Exception) {
                false
            }
        }

        @Synchronized
        fun revoke(dir: File, principal: String?): Boolean {
            if (principal != null && !McpRunTickets.isValidPrincipal(principal)) return false
            grants.entries.removeAll { principal == null || it.value.grant.principal == principal }
            return try {
                for (name in grantAliases()) {
                    if (principal == null || name.startsWith("$KEY_PREFIX${principal}_")) discard(dir, name)
                }
                true
            } catch (e: Exception) {
                false
            }
        }

        private fun discard(dir: File, name: String) {
            keys.delete(name)
            val handle = aliasHandle(name)
            if (!McpRunTickets.isValidHandle(handle)) return
            grants.remove(handle)
            sidecar(dir, handle).delete()
        }
    }
}
