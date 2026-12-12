package expo.modules.terminalemulator

import org.json.JSONObject

/**
 * The pure native half of `put_agent_definition` (RS-3): an MCP typed op that
 * creates or updates one agent definition. Execution is RN's alone
 * (createAgent / updateAgent are RN logic): RN marks the agent as MCP-origin
 * BEFORE it exists, then does mark -> create (disabled) -> provenance record
 * -> optional enable. Natively there is no execution and no always-allow rule
 * matching; this object only does the coarse argument validation and the
 * decision order, then either refuses (native answers the request itself) or
 * hands the request file to RN, which re-runs every check (setting, arguments,
 * epoch, STOP-ALL, target agent, requestId) and then rule -> dialog ->
 * not_attended. "Skip all approvals" never applies to this op.
 *
 * Coarse on purpose: the full definition check (field shapes, tool and action
 * types, schedule, workspaceRoot) is lib/mcp-typed-ops.ts; native refuses only
 * what is unsafe to even hand over (unknown keys, `continuous`, any
 * `autonomous` other than false, missing create fields). The shared fixture
 * __tests__/fixtures/mcp-agent-definition-cases.json pins both sides.
 * No Android dependency (JVM test AgentDefinitionCoreTest).
 */
object AgentDefinitionCore {
    const val OP = IngressDecision.OP_PUT_AGENT_DEFINITION
    const val TARGET_NEW = "agentdef:new"
    private const val TARGET_PREFIX = "agentdef:"

    val DEFINITION_KEYS: Set<String> = setOf(
        "name", "description", "prompt", "schedule", "tool", "action", "workspaceRoot", "runOn", "autonomous",
    )
    private val ARG_KEYS = setOf("mode", "agentId", "definition", "enabled", "requestId")
    private val AGENT_ID_RE = Regex("^[A-Za-z0-9_-]{1,128}$")
    private val REQUEST_ID_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val CREATE_REQUIRED = listOf("name", "prompt", "tool")

    class Args(
        val mode: String,
        val agentId: String?,
        val definition: JSONObject,
        val enabled: Boolean?,
        val requestId: String?,
    )

    /** The always-allow target: `agentdef:new` for create, `agentdef:<agentId>` for update. */
    fun target(args: Args): String = if (args.mode == "create") TARGET_NEW else TARGET_PREFIX + args.agentId

    // ── Refusals ──────────────────────────────────────────────────────────

    private fun bad(m: String) = McpTypedOpDecision.Refusal("invalid_params", m)

    val DISABLED = McpTypedOpDecision.Refusal("disabled", McpTypedOpDecision.TYPED_OPS_DISABLED_MESSAGE)
    val REVOKED = McpTypedOpDecision.Refusal("revoked", "cancelled: the MCP token is no longer valid")
    val HALTED = McpTypedOpDecision.Refusal("halted", "all agents are stopped (STOP-ALL is on); nothing was created or changed")
    val NOT_ATTENDED = McpTypedOpDecision.Refusal(
        "not_attended",
        "Shelly is not in the foreground on the phone; put_agent_definition is decided in the app (always-allow rule or a tap), so nobody can decide this now",
    )

    /** [Args] or a Refusal(invalid_params). Never throws. */
    fun validate(args: JSONObject): Any {
        try {
            val keys = args.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                if (k !in ARG_KEYS) return bad("unknown argument: ${k.take(40)}")
            }
            val mode: String = (args.opt("mode") as? String)?.takeIf { it == "create" || it == "update" }
                ?: return bad("mode must be create or update")
            var agentId: String? = null
            if (mode == "create") {
                if (args.has("agentId")) return bad("agentId is not accepted for create")
            } else {
                agentId = args.opt("agentId") as? String ?: return bad("agentId is required for update")
                if (!AGENT_ID_RE.matches(agentId) || agentId == "new") return bad("agentId is not valid")
            }
            var enabled: Boolean? = null
            if (args.has("enabled")) {
                enabled = args.opt("enabled") as? Boolean ?: return bad("enabled must be a boolean")
            }
            var requestId: String? = null
            if (args.has("requestId")) {
                requestId = args.opt("requestId") as? String ?: return bad("requestId must be a string")
                if (!REQUEST_ID_RE.matches(requestId)) return bad("requestId must match ^[A-Za-z0-9_-]{8,64}\$")
            }
            val def = args.opt("definition") as? JSONObject ?: return bad("definition must be an object")
            if (def.has("continuous")) return bad("definition.continuous is not accepted over MCP")
            if (def.has("autonomous") && def.opt("autonomous") != false) return bad("definition.autonomous must be false")
            val dk = def.keys()
            while (dk.hasNext()) {
                val k = dk.next()
                if (k !in DEFINITION_KEYS) return bad("unknown definition field: ${k.take(40)}")
            }
            if (mode == "create") {
                for (k in CREATE_REQUIRED) {
                    if (!def.has(k)) return bad("definition.$k is required for create")
                }
            } else if (def.length() == 0) {
                return bad("definition must change at least one field")
            }
            return Args(mode, agentId, def, enabled, requestId)
        } catch (e: Exception) {
            return bad("invalid arguments")
        }
    }

    // ── Decision (McpTypedOpConsumer) ─────────────────────────────────────

    /** The facts, read lazily and in order. Implementations must not throw (fail closed inside). */
    interface Steps {
        fun typedOpsOn(): Boolean
        fun epochCurrent(): Boolean
        fun halted(): Boolean
        fun rnLive(): Boolean
    }

    sealed class Outcome {
        data class Refuse(val refusal: McpTypedOpDecision.Refusal, val agentId: String?) : Outcome()
        /** Move the original file into requests/ for RN, which decides and executes. */
        data class Handoff(val agentId: String?) : Outcome()
    }

    /**
     * Through the shared stage order (IngressDecision.evaluate). The
     * ALWAYS_ALLOW stage is only the handoff point: no rule is matched here.
     */
    fun decide(req: McpTypedOpDecision.Request, s: Steps, nowMs: Long): Outcome {
        var args: Args? = null
        val hooks: Map<IngressDecision.Stage, () -> Outcome?> = mapOf(
            IngressDecision.Stage.SETTING to { if (!s.typedOpsOn()) Outcome.Refuse(DISABLED, null) else null },
            IngressDecision.Stage.ARGS to {
                if (req.tool != OP) {
                    Outcome.Refuse(bad("unknown tool: ${req.tool.take(40)}"), null)
                } else {
                    when (val v = validate(req.args)) {
                        is Args -> { args = v; null }
                        is McpTypedOpDecision.Refusal -> Outcome.Refuse(v, null)
                        else -> Outcome.Refuse(bad("invalid arguments"), null)
                    }
                }
            },
            IngressDecision.Stage.EPOCH to { if (!s.epochCurrent()) Outcome.Refuse(REVOKED, args?.agentId) else null },
            IngressDecision.Stage.STOP_ALL to { if (s.halted()) Outcome.Refuse(HALTED, args?.agentId) else null },
            IngressDecision.Stage.ALWAYS_ALLOW to {
                if (nowMs - req.receivedAtMs <= McpTypedOpDecision.HANDOFF_MAX_AGE_MS && s.rnLive()) {
                    Outcome.Handoff(args?.agentId)
                } else {
                    Outcome.Refuse(NOT_ATTENDED, args?.agentId)
                }
            },
        )
        return IngressDecision.evaluate(OP, hooks) ?: Outcome.Refuse(NOT_ATTENDED, args?.agentId)
    }

    /** The RN bridge's JSON.stringify(ToolResult) shape. */
    fun errorResult(r: McpTypedOpDecision.Refusal): String =
        JSONObject().put("ok", false).put("error", r.message).put("code", r.code).toString()
}
