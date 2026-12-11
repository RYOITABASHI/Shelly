package expo.modules.terminalemulator

import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * The one native launch of an MCP `run_agent` run, shared by RN's
 * TerminalEmulatorModule.runAgentForMcp (foreground path, PR 5) and the
 * headless McpTypedOpConsumer (PR 6). Invariants (plan (c) "How a run is
 * started"), kept in exactly this one place:
 *  - McpRunTickets.acceptForMcp checks requestId and capacity, then writes the
 *    grant and the `accepted` ticket before the intent is sent. McpRunGuarantor
 *    can retry a deferred delivery;
 *  - the intent carries EXTRA_MCP_RUN_HANDLE / EXTRA_MCP_PRINCIPAL and NO
 *    EXTRA_RUN_ORIGIN (so the run is origin "event", proactive) and NO
 *    EXTRA_TAINTED (the run is ingress-tainted by AgentRuntime's
 *    ingressRunReason = "mcp" instead);
 *  - a failed service start ends the ticket failed/launch_failed;
 *  - the launch [McpRunAuthorization.Grant] (signed deadline, approved
 *    binding, rule id for a rule-based run) is checked against the current
 *    state under the ticket lock before the ticket is written, kept with the
 *    handle, and checked again by [authorizeStart] when the service actually
 *    starts the run (McpRunTickets.markRunning, under the same lock as
 *    cancelLive). A launch delayed past its deadline, whose agent was disabled
 *    or edited, whose rule was removed, or whose ticket was revoked in between
 *    never starts.
 */
object McpRunLauncher {
    private const val TAG = "McpRunLauncher"

    sealed class Result {
        object Started : Result()
        data class Existing(val ticket: McpRunTickets.Ticket) : Result()
        object Busy : Result()
        object BackoffRefused : Result()
        /** The caller's beforeWrite refused; nothing written, nothing sent. */
        object Refused : Result()
        object Failed : Result()
    }

    fun launch(
        context: Context,
        agentId: String,
        handle: String,
        principal: String,
        requestId: String?,
        grant: McpRunAuthorization.Grant,
        /**
         * Why the launch did not happen, when it was the launcher's own check
         * (not [beforeWrite]): `auth_<McpRunAuthorization.Denial.detail>`,
         * `grant_not_registered`, `ticket_write_failed` or
         * `service_start_failed`. For the caller's audit line only.
         */
        onLaunchDenied: (String) -> Unit = {},
        beforeWrite: () -> Boolean = { true },
    ): Result {
        var backoffRefused = false
        val accept = McpRunTickets.acceptForMcp(
            context, handle, principal, requestId, agentId, grant,
            beforeTicket = {
                // Recheck the original grant and backoff under the ticket lock.
                val denied = authorizeNowDetail(context, grant, agentId, principal, accepting = true)
                if (denied != null) {
                    backoffRefused = denied.reason == McpTypedOpDecision.BACKOFF_ACTIVE.code
                    if (!backoffRefused) {
                        Log.w(TAG, "MCP run: launch authorization does not hold (${denied.reason}/${denied.detail})")
                        onLaunchDenied("auth_${denied.detail}")
                    }
                }
                denied == null
            },
            beforeWrite = beforeWrite,
        )
        return when (accept) {
            is McpRunTickets.Accept.Existing -> Result.Existing(accept.ticket)
            McpRunTickets.Accept.Busy -> Result.Busy
            McpRunTickets.Accept.Refused -> if (backoffRefused) Result.BackoffRefused else Result.Refused
            McpRunTickets.Accept.GrantNotRegistered -> {
                onLaunchDenied("grant_not_registered")
                Result.Refused
            }
            McpRunTickets.Accept.Failed -> {
                onLaunchDenied("ticket_write_failed")
                Result.Failed
            }
            is McpRunTickets.Accept.Written -> {
                if (send(context, accept.ticket, redelivery = false)) Result.Started else {
                    onLaunchDenied("service_start_failed")
                    Result.Failed
                }
            }
        }
    }

    internal fun redeliver(context: Context, ticket: McpRunTickets.Ticket) {
        send(context, ticket, redelivery = true)
    }

    private fun send(context: Context, ticket: McpRunTickets.Ticket, redelivery: Boolean): Boolean {
        val intent = Intent(context, TerminalSessionService::class.java).apply {
            action = TerminalSessionService.ACTION_RUN_AGENT
            putExtra(TerminalSessionService.EXTRA_AGENT_ID, ticket.agentId)
            putExtra(TerminalSessionService.EXTRA_MCP_RUN_HANDLE, ticket.handle)
            putExtra(TerminalSessionService.EXTRA_MCP_PRINCIPAL, ticket.principal)
            ticket.localPlanPinSha?.let { putExtra(TerminalSessionService.EXTRA_MCP_LOCAL_PLAN_PIN, it) }
            if (redelivery) putExtra(TerminalSessionService.EXTRA_MCP_REDELIVERY, true)
            // Deliberately no EXTRA_RUN_ORIGIN and no EXTRA_TAINTED (see the class doc).
        }
        val ageMs = (System.currentTimeMillis() - ticket.acceptedAt).coerceAtLeast(0L)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
            val event = if (redelivery) "re-drained" else "intent sent"
            Log.i(TAG, "MCP run: $event handle=${ticket.handle} age=${ageMs}ms")
            true
        } catch (e: Exception) {
            Log.w(TAG, "MCP run: service start failed type=${e.javaClass.simpleName}")
            McpRunTickets.markLaunchFailed(context, ticket.handle, ticket.agentId, ticket.principal)
            false
        }
    }

    /**
     * Called under the ticket lock immediately before marking the run started.
     * Both grant paths use the same decision against current facts. An original
     * delivery past its signed deadline can leave the ticket for the guarantor.
     */
    fun authorizeStart(
        context: Context,
        ticket: McpRunTickets.Ticket,
        redelivery: Boolean,
        onAuthorized: (Boolean) -> Unit = {},
    ): String? = try {
        val now = System.currentTimeMillis()
        when (val start = McpRunAuthorization.takeForStart(
            McpRunTickets.runsDir(context), ticket, redelivery, now,
        )) {
            McpRunAuthorization.StartGrant.Deferred -> McpRunTickets.DEFER_ATTENDED_EXPIRED
            is McpRunAuthorization.StartGrant.Taken -> {
                val grant = start.grant
                if (grant == null) McpRunAuthorization.REASON_UNAUTHORIZED else {
                    val refusal = authorizeNowDetail(context, grant, ticket.agentId, ticket.principal, now)?.reason
                    if (refusal == null) {
                        onAuthorized(grant.ruleId != null && actionRule(context, grant.principal, "agent:${ticket.agentId}", grant.bind)?.id == grant.ruleId)
                    }
                    refusal
                }
            }
        }
    } catch (e: Exception) {
        McpRunAuthorization.REASON_UNAUTHORIZED
    }

    /** Exact RN-evaluated snapshot, not a native approximation of policy. */
    fun actionRule(context: Context, principal: String, target: String, bind: String): McpAlwaysAllowStore.Rule? {
        val rule = McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(context).rules, principal, "run_agent", target, bind) ?: return null
        if (rule.bind != bind || rule.actionPolicyPin == null) return null
        val file = McpTypedOpConsumer.policyFileOnDisk(McpTypedOpConsumer.agentsDir(context)) ?: return null
        if (file.malformed || file.pin != rule.actionPolicyPin) return null
        val seal = AgentPolicySeal.read(context)
        if (!McpRunAuthorization.isSealed(seal.valid, seal.everSealed, seal.seal, file.pin, file.blank)) return null
        return rule
    }

    private fun authorizeNowDetail(
        context: Context,
        grant: McpRunAuthorization.Grant,
        agentId: String,
        principal: String?,
        now: Long = System.currentTimeMillis(),
        accepting: Boolean = false,
    ): McpRunAuthorization.Denial? = try {
        if (accepting) {
            McpRunAuthorization.acceptDenial(
                grant, agentId, principal, currentFacts(context, grant, now), HomeInitializer.getHomeDir(context),
            )
        } else {
            McpRunAuthorization.denial(grant, agentId, principal, currentFacts(context, grant, now))
        }
    } catch (e: Exception) {
        McpRunAuthorization.Denial(McpRunAuthorization.REASON_UNAUTHORIZED, "facts_unreadable")
    }

    /** The facts [McpRunAuthorization.refusal] needs, each read failing closed. */
    private fun currentFacts(context: Context, grant: McpRunAuthorization.Grant, now: Long): McpRunAuthorization.Facts {
        val agentsDir = McpTypedOpConsumer.agentsDir(context)
        val agent = McpTypedOpConsumer.resolveAgentOnDisk(agentsDir, grant.agentId)
        val bind = agent?.let { a -> try { McpAgentBinding.bindingHash(a) } catch (e: Exception) { null } }
        val policyDenied = agent?.let { a ->
            McpTypedOpConsumer.policyDecisionOnDisk(agentsDir, a) == McpTypedOpPolicy.Decision.POLICY_DENIED
        } ?: false
        val tainted = try { AgentIngressTaint.runTaintReason(context, grant.agentId) != null } catch (e: Exception) { true }
        val ruleBased = grant.ruleId != null
        val declaresActions = agent?.let { a -> try { McpTypedOpPolicy.declaredActions(a).isNotEmpty() } catch (e: Exception) { true } } ?: true
        val policyFile = McpTypedOpConsumer.policyFileOnDisk(agentsDir)
        val policyVerified = policyFile != null && !policyFile.malformed && try {
            val seal = AgentPolicySeal.read(context)
            McpRunAuthorization.isSealed(seal.valid, seal.everSealed, seal.seal, policyFile.pin, policyFile.blank)
        } catch (e: Exception) {
            false
        }
        val typedOpsOn = try { McpAutostartStore.read(context)?.typedOps == true } catch (e: Exception) { false }
        val matched = if (ruleBased && bind != null && grant.target != null) {
            try {
                McpAlwaysAllowStore.findMatch(McpAlwaysAllowStore.read(context).rules, grant.principal, "run_agent", grant.target, bind)
            } catch (e: Exception) {
                null
            }
        } else {
            null
        }
        return McpRunAuthorization.Facts(
            nowMs = now,
            agentEnabled = agent != null,
            currentBind = bind,
            halted = McpTypedOpConsumer.haltedOnDisk(agentsDir),
            tainted = tainted,
            policyDenied = policyDenied,
            declaresActions = declaresActions,
            policyPin = policyFile?.pin,
            policyVerified = policyVerified,
            typedOpsOn = typedOpsOn,
            matchedRuleId = matched?.id,
            matchedActionPolicyPin = matched?.actionPolicyPin,
        )
    }
}
