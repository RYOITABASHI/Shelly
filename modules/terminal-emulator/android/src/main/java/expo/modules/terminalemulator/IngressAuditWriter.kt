package expo.modules.terminalemulator

import android.content.Context
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import org.json.JSONArray
import org.json.JSONObject

/**
 * The safe audit-line appender shared by AgentIngressTaint (mark / clear /
 * reset lines) and the MCP typed-op refusals (appendMcpIngressAudit in
 * TerminalEmulatorModule; plan "typed MCP operations", section (b) "Audit
 * writer"). Factored out of AgentIngressTaint.audit so the two can't drift.
 *
 * Where a line goes: the live per-agent file `~/.shelly/agents/logs/<id>/
 * agent-driver-audit.jsonl` if that directory exists, otherwise the deletion
 * mirror `~/.shelly/agents/audits/<id>-agent-driver-audit.jsonl` (a deleted
 * agent's log directory is never re-created). A line with no agent goes to
 * `audits/<agentlessFileName>`. The parent must resolve to itself under the
 * canonical home (no symlinked directory), and the file is opened O_NOFOLLOW;
 * android.system.Os has no openat, so a per-component O_DIRECTORY|O_NOFOLLOW
 * walk is not done (same limit as before the refactor).
 *
 * Best effort: false when the line was not written. Callers never block or
 * undo anything on a failed audit write.
 */
object IngressAuditWriter {
    private const val TAG = "IngressAuditWriter"

    private val AGENT_ID_RE = Regex("^[A-Za-z0-9_-]{1,128}$")
    private val FILE_NAME_RE = Regex("^[a-z0-9-]{1,64}\\.jsonl$")

    // ---- MCP typed-op lines (pure) -------------------------------------------------

    private const val AGENT_DEFINITION_KIND = "mcp_agent_definition"
    private const val AGENT_DEFINITION_EVENT = "mcp_put_agent_definition"

    /** Kinds an MCP typed-op refusal may write. */
    // "mcp_agent_definition": RN's outcome lines of put_agent_definition (approval_requested, always_allowed, created, updated, provenance_failed, enabled, ...); only with its own event.
    val MCP_KINDS: Set<String> = setOf("ingress_tainted_refused", "mcp_typed_op_refused", "mcp_typed_op_approved", AGENT_DEFINITION_KIND)
    /** Events (the typed op that was refused). */
    val MCP_EVENTS: Set<String> = setOf("mcp_run_agent", AGENT_DEFINITION_EVENT)
    // `reason`: only on a `foreground_failed` line (McpInstallOpDecision FG_*), same charset as `code`.
    private val MCP_KEYS: Set<String> = setOf("kind", "event", "agentId", "principal", "code", "reason", "callId")
    private val PRESENTATION_PATHS = setOf("native_unlocked", "native_lock_screen")
    private val PRESENTATION_BLOCKERS = setOf(
        "slot_busy", "no_overlay_permission", "notifications_off", "no_full_screen_intent",
        "start_failed", "preparation_timeout", "screen_not_confirmed", "screen_lost",
    )
    private const val PIPELINE_CONFIG_KIND = "mcp_update_pipeline_config"
    private val PIPELINE_CONFIG_REBIND_KEYS = setOf("webSearchRebound", "webSearchRebindFailed")
    private val PIPELINE_CONFIG_AGENT_ID_KEYS = setOf("rebuiltAgentIds", "failedAgentIds")
    private const val MAX_PIPELINE_CONFIG_AGENT_IDS = 33
    // The bridge can send 33 rebuild outcomes and 33 changed pipeline IDs.
    private const val MAX_PIPELINE_CONFIG_JSON_LENGTH = 8 * 1024
    private val PIPELINE_CONFIG_KEYS = setOf(
        "changedPipelineIds", "rebuiltCount", "rebuildFailedCount", "swapStatus", "failedReasonCodes",
        "sha256", "bytes", "backupCreated", "previousSha256",
    ) + PIPELINE_CONFIG_AGENT_ID_KEYS + PIPELINE_CONFIG_REBIND_KEYS
    private val PIPELINE_CONFIG_FAILED_REASON_CODES = setOf("timeout", "revoked", "agent_not_found", "other")
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    private val PIPELINE_ID_RE = Regex("^[a-z0-9-]{1,32}$")
    private val PRINCIPAL_RE = Regex("^[0-9a-f]{32}$")
    private val MCP_CALL_ID_RE = Regex("^[0-9A-Za-z-]{1,64}$")
    private val CODE_RE = Regex("^[a-z_]{1,32}$")

    /** Agent-less MCP lines go here (under `audits/`). */
    const val MCP_AGENTLESS_FILE = "mcp-ingress-audit.jsonl"

    private fun isoUtc(ts: Long): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
        return fmt.format(Date(ts))
    }

    /**
     * Rebuilds an MCP typed-op audit line from [json] (sent by RN) with only the
     * fixed, short fields: kind and event from closed sets, agentId (must equal
     * [agentId]), a 32-hex principal, a short code, and an optional callId.
     * Anything else (an unknown or
     * malformed field, a mismatched agentId) is refused: null. The timestamp is
     * this side's clock, never the caller's.
     */
    fun buildMcpLine(ts: Long, agentId: String?, json: String): String? = try {
        if (json.length > MAX_PIPELINE_CONFIG_JSON_LENGTH) throw IllegalArgumentException("too long")
        val o = JSONObject(json)
        val keys = HashSet<String>()
        val it = o.keys()
        while (it.hasNext()) keys.add(it.next())
        val kind = o.get("kind") as? String ?: throw IllegalArgumentException("kind")
        val event = o.get("event") as? String ?: throw IllegalArgumentException("event")
        val pipelineConfig = agentId == null && kind == PIPELINE_CONFIG_KIND && event == kind
        val allowedKeys = if (pipelineConfig) MCP_KEYS + PIPELINE_CONFIG_KEYS + "observedSha256" else MCP_KEYS
        if ((!pipelineConfig && json.length > 1024) || !allowedKeys.containsAll(keys)) {
            throw IllegalArgumentException("invalid fields")
        }
        val agentlessOp = agentId == null && kind == event &&
            (kind == "mcp_stage_install" || kind == "mcp_stage_install_result" || kind == "mcp_update_delivery_script" || pipelineConfig)
        if (!agentlessOp && (kind !in MCP_KINDS || event !in MCP_EVENTS)) throw IllegalArgumentException("kind/event")
        if (kind == AGENT_DEFINITION_KIND && event != AGENT_DEFINITION_EVENT) throw IllegalArgumentException("kind/event")
        val lineAgent = if (o.has("agentId")) o.get("agentId") as? String ?: throw IllegalArgumentException("agentId") else null
        if (lineAgent != agentId) throw IllegalArgumentException("agentId mismatch")
        if (agentId != null && !AGENT_ID_RE.matches(agentId)) throw IllegalArgumentException("agentId")
        val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException("principal") else null
        if (principal != null && !PRINCIPAL_RE.matches(principal)) throw IllegalArgumentException("principal")
        val code = if (o.has("code")) o.get("code") as? String ?: throw IllegalArgumentException("code") else null
        if (code != null && !CODE_RE.matches(code)) throw IllegalArgumentException("code")
        val out = JSONObject().put("ts", isoUtc(ts)).put("kind", kind).put("event", event)
        if (agentId != null) out.put("agentId", agentId)
        if (principal != null) out.put("principal", principal)
        if (code != null) out.put("code", code)
        if (o.has("reason")) {
            val reason = o.get("reason") as? String ?: throw IllegalArgumentException("reason")
            if (code != "foreground_failed" || !CODE_RE.matches(reason)) throw IllegalArgumentException("reason")
            out.put("reason", reason)
        }
        if (o.has("callId")) {
            val callId = o.get("callId") as? String ?: throw IllegalArgumentException("callId")
            if (!MCP_CALL_ID_RE.matches(callId)) throw IllegalArgumentException("callId")
            out.put("callId", callId)
        }
        if (pipelineConfig && o.has("observedSha256")) {
            val hash = o.get("observedSha256") as? String ?: throw IllegalArgumentException("observedSha256")
            if (code != "native_error" || !SHA256_RE.matches(hash)) throw IllegalArgumentException("observedSha256")
            out.put("observedSha256", hash)
        }
        if (pipelineConfig && keys.any { it in PIPELINE_CONFIG_KEYS }) {
            if (code != "created" && code != "updated" && code != "revoked" && code != "timeout") throw IllegalArgumentException("code")
            val sha256 = o.get("sha256") as? String ?: throw IllegalArgumentException("sha256")
            if (!SHA256_RE.matches(sha256)) throw IllegalArgumentException("sha256")
            out.put("sha256", sha256)
            val bytes = o.get("bytes") as? Int ?: throw IllegalArgumentException("bytes")
            if (bytes !in 1..262144) throw IllegalArgumentException("bytes")
            out.put("bytes", bytes)
            val backupCreated = o.get("backupCreated") as? Boolean ?: throw IllegalArgumentException("backupCreated")
            out.put("backupCreated", backupCreated)
            if (o.has("previousSha256")) {
                val hash = o.get("previousSha256") as? String ?: throw IllegalArgumentException("previousSha256")
                if (!SHA256_RE.matches(hash)) throw IllegalArgumentException("previousSha256")
                out.put("previousSha256", hash)
            }
            val ids = o.getJSONArray("changedPipelineIds")
            // Up to sixteen old and sixteen new pipeline IDs, plus digest.
            if (ids.length() > 33) throw IllegalArgumentException("pipeline ids")
            for (index in 0 until ids.length()) {
                val id = ids.get(index) as? String ?: throw IllegalArgumentException("pipeline id")
                if (!PIPELINE_ID_RE.matches(id)) throw IllegalArgumentException("pipeline id")
            }
            out.put("changedPipelineIds", ids)
            val changedIds = (0 until ids.length()).map { ids.getString(it) }.toSet()
            val rebindIds = mutableSetOf<String>()
            for (key in PIPELINE_CONFIG_REBIND_KEYS) {
                if (!o.has(key)) continue
                val pipelineIds = o.getJSONArray(key)
                if (pipelineIds.length() > 16) throw IllegalArgumentException(key)
                for (index in 0 until pipelineIds.length()) {
                    val id = pipelineIds.get(index) as? String ?: throw IllegalArgumentException(key)
                    if (id !in changedIds || !rebindIds.add(id)) throw IllegalArgumentException(key)
                }
                out.put(key, pipelineIds)
            }
            for (key in listOf("rebuiltCount", "rebuildFailedCount")) {
                val count = o.get(key) as? Int ?: throw IllegalArgumentException("count")
                if (count < 0) throw IllegalArgumentException("count")
                out.put(key, count)
            }
            for (key in PIPELINE_CONFIG_AGENT_ID_KEYS) {
                if (!o.has(key)) continue
                val agentIds = o.getJSONArray(key)
                if (agentIds.length() > MAX_PIPELINE_CONFIG_AGENT_IDS) throw IllegalArgumentException(key)
                for (index in 0 until agentIds.length()) {
                    val id = agentIds.get(index) as? String ?: throw IllegalArgumentException(key)
                    if (!AGENT_ID_RE.matches(id)) throw IllegalArgumentException(key)
                }
                out.put(key, agentIds)
            }
            if (o.has("swapStatus")) {
                val status = o.get("swapStatus") as? String ?: throw IllegalArgumentException("swapStatus")
                if (status != "created" && status != "updated") throw IllegalArgumentException("swapStatus")
                if ((status == "updated") != o.has("previousSha256")) throw IllegalArgumentException("previousSha256")
                out.put("swapStatus", status)
            }
            if (o.has("failedReasonCodes")) {
                val reasons = o.get("failedReasonCodes") as? JSONArray ?: throw IllegalArgumentException("failedReasonCodes")
                if (!o.has("failedAgentIds") || reasons.length() != o.getJSONArray("failedAgentIds").length()) {
                    throw IllegalArgumentException("failedReasonCodes")
                }
                for (index in 0 until reasons.length()) {
                    val reason = reasons.get(index) as? String ?: throw IllegalArgumentException("failedReasonCodes")
                    if (reason !in PIPELINE_CONFIG_FAILED_REASON_CODES) throw IllegalArgumentException("failedReasonCodes")
                }
                out.put("failedReasonCodes", reasons)
            }
        }
        out.toString()
    } catch (e: Exception) {
        null
    }

    // ---- Headless typed-op lines (McpTypedOpConsumer; pure) -------------------------

    /**
     * Kinds only the native consumer writes (RN's appendMcpLine cannot): a rule
     * matched and the run is about to start (written BEFORE the launch; a failed
     * write stops the launch), the request was handed to RN, or a request file
     * was dropped without an answer (bad MAC, stale, replay, orphan sweep), or
     * the handoff move to RN failed (code = the errno name, McpHandoffMove.failureCode).
     */
    val NATIVE_MCP_KINDS: Set<String> = setOf(
        "mcp_typed_op_executing", "mcp_typed_op_handed_off", "mcp_typed_op_handoff_failed", "mcp_typed_op_dropped",
        "mcp_typed_op_lifecycle",
        // Headless raw tools (McpRawToolConsumer, "MCP: Run without approval"):
        // about to run (written BEFORE the command / write; a failed write
        // stops it), finished (code ok / failed), refused (code), handed to RN
        // for the approval tap, shown to the owner while Shelly was not open
        // (code notification / foreground), or dropped unanswered (bad MAC, stale, replay, orphan).
        "mcp_raw_tool_executing", "mcp_raw_tool_done", "mcp_raw_tool_refused",
        "mcp_raw_tool_handed_off", "mcp_raw_tool_handoff_failed", "mcp_raw_tool_dropped",
        "mcp_raw_tool_approval_shown",
    )
    /** Events only native lines carry: [MCP_EVENTS] plus the raw tools. No command, path or content is ever written. */
    val NATIVE_MCP_EVENTS: Set<String> = MCP_EVENTS + setOf("mcp_run_command", "mcp_write_file", "mcp_typed_op_lifecycle")
    private val RULE_ID_RE = Regex("^r_[0-9a-f]{16}$")
    private val TARGET_RE = Regex("^agent:[A-Za-z0-9_-]{1,128}$")
    /** step7 on an approve_all line: step 7 could not clear the agent and only the switch answered. */
    val NATIVE_STEP7_VALUES: Set<String> = setOf("undecidable")
    /** detail on a refused line: which launch check stopped it (McpTypedOpDecision.launchFailureDetail). Fixed vocabulary, no free text. */
    private val DETAIL_RE = Regex("^[a-z_]{1,64}$")

    /**
     * One headless typed-op line from fixed, validated fields only (null when
     * any is off). [kind] from [MCP_KINDS] or [NATIVE_MCP_KINDS], [event] from
     * [MCP_EVENTS]; principal 32 hex; code short; ruleId / target in the
     * always-allow store's shapes. No free text.
     */
    fun buildNativeMcpLine(
        ts: Long,
        kind: String,
        event: String,
        agentId: String?,
        principal: String?,
        code: String?,
        ruleId: String? = null,
        target: String? = null,
        step7: String? = null,
        detail: String? = null,
    ): String? {
        if (kind !in MCP_KINDS && kind !in NATIVE_MCP_KINDS) return null
        if (event !in NATIVE_MCP_EVENTS) return null
        if (kind == AGENT_DEFINITION_KIND && event != AGENT_DEFINITION_EVENT) return null
        if (agentId != null && !AGENT_ID_RE.matches(agentId)) return null
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (code != null && !CODE_RE.matches(code)) return null
        if (ruleId != null && !RULE_ID_RE.matches(ruleId)) return null
        if (target != null && !TARGET_RE.matches(target)) return null
        if (step7 != null && step7 !in NATIVE_STEP7_VALUES) return null
        if (detail != null && !DETAIL_RE.matches(detail)) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", kind).put("event", event)
            if (agentId != null) out.put("agentId", agentId)
            if (principal != null) out.put("principal", principal)
            if (code != null) out.put("code", code)
            if (ruleId != null) out.put("ruleId", ruleId)
            if (target != null) out.put("target", target)
            if (step7 != null) out.put("step7", step7)
            if (detail != null) out.put("detail", detail)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildNativeMcpLine] line. False when invalid or not written. */
    fun appendNativeMcpLine(
        context: Context,
        kind: String,
        agentId: String?,
        principal: String?,
        code: String?,
        ruleId: String? = null,
        target: String? = null,
        event: String = "mcp_run_agent",
        step7: String? = null,
        detail: String? = null,
    ): Boolean {
        val line = buildNativeMcpLine(System.currentTimeMillis(), kind, event, agentId, principal, code, ruleId, target, step7, detail)
            ?: return false
        return append(context, agentId, MCP_AGENTLESS_FILE, line)
    }

    internal fun appendNativeWriteApproval(
        context: Context, request: McpTypedOpDecision.Request, code: String,
        path: String, reason: String?, blocker: String?,
    ): Boolean {
        if (request.tool !in McpInstallOpDecision.OPS || path !in PRESENTATION_PATHS) return false
        if (reason != null && !CODE_RE.matches(reason)) return false
        if (blocker != null && blocker !in PRESENTATION_BLOCKERS) return false
        val event = JSONObject(McpInstallOpDecision.auditJson(request.tool, request.principal, code)).put("callId", request.callId)
        val base = buildMcpLine(System.currentTimeMillis(), null, event.toString()) ?: return false
        val line = JSONObject(base).put("presentationPath", path)
        if (reason != null) line.put("reason", reason)
        if (blocker != null) line.put("blocker", blocker)
        return append(context, null, MCP_AGENTLESS_FILE, line.toString())
    }

    internal fun appendTypedLifecycle(
        context: Context, callId: String, principal: String, code: String, presentationPath: String? = null,
    ): Boolean {
        if (!MCP_CALL_ID_RE.matches(callId)) return false
        val line = buildNativeMcpLine(System.currentTimeMillis(), "mcp_typed_op_lifecycle", "mcp_typed_op_lifecycle",
            null, principal, code) ?: return false
        val record = JSONObject(line).put("callId", callId)
        if (presentationPath != null && presentationPath in PRESENTATION_PATHS) {
            record.put("presentationPath", presentationPath).put("reason", code)
        }
        return append(context, null, MCP_AGENTLESS_FILE, record.toString())
    }

    // ---- service_control lines (ManagedServiceSupervisor + RN bridge; pure) ---------

    const val SERVICE_CONTROL_KIND = "mcp_service_control"
    private val SERVICE_CONTROL_ACTIONS = setOf("start", "status", "stop")

    /**
     * One `mcp_service_control` line: kind == event, no agent, principal 32 hex
     * (or absent: a STOP-ALL stop), action from the closed set, serviceId a
     * registered id, code short. Action and serviceId are absent only on a
     * refusal of unchecked arguments (`invalid_params`). Null when any field is
     * off. No path, command or output is ever written.
     */
    fun buildServiceControlLine(ts: Long, principal: String?, action: String?, serviceId: String?, code: String): String? =
        buildServiceControlLine(ts, principal, action, serviceId, code, reason = null, exceptionClass = null)

    private fun buildServiceControlLine(
        ts: Long,
        principal: String?,
        action: String?,
        serviceId: String?,
        code: String,
        reason: String?,
        exceptionClass: String?,
    ): String? {
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (action != null && action !in SERVICE_CONTROL_ACTIONS) return null
        if (serviceId != null && ManagedServices.spec(serviceId) == null) return null
        if ((action == null || serviceId == null) && code != "invalid_params") return null
        if (!CODE_RE.matches(code)) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", SERVICE_CONTROL_KIND).put("event", SERVICE_CONTROL_KIND)
            if (principal != null) out.put("principal", principal)
            if (action != null) out.put("action", action)
            if (serviceId != null) out.put("serviceId", serviceId)
            out.put("code", code)
            if (reason != null) out.put("reason", reason)
            if (exceptionClass != null) out.put("exceptionClass", exceptionClass)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildServiceControlLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendServiceControlLine(context: Context, principal: String?, action: String, serviceId: String, code: String): Boolean {
        val line = buildServiceControlLine(System.currentTimeMillis(), principal, action, serviceId, code) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    internal enum class ServiceReconcileReason {
        OWNED,
        RECORD_MISSING,
        INTENTIONALLY_STOPPED,
        NONE,
        RECONCILE_EXCEPTION,
    }

    /** Native reconcile observations use the service-control envelope and omit the principal. */
    internal fun buildServiceReconcileLine(
        ts: Long, serviceId: String, reason: ServiceReconcileReason, failure: Throwable? = null,
    ): String? {
        val failed = reason == ServiceReconcileReason.RECONCILE_EXCEPTION
        if (failed != (failure != null)) return null
        val code = if (failed) "reconcile_exception" else "reconcile_skipped"
        return buildServiceControlLine(
            ts, null, "start", serviceId, code,
            reason = reason.name.lowercase(Locale.ROOT),
            exceptionClass = failure?.javaClass?.name,
        )
    }

    internal fun appendServiceReconcileLine(
        context: Context, serviceId: String, reason: ServiceReconcileReason, failure: Throwable? = null,
    ): Boolean {
        val line = buildServiceReconcileLine(System.currentTimeMillis(), serviceId, reason, failure) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * The headless drain's lines for this op (McpTypedOpConsumer: the same
     * stages and codes RN writes through appendMcpIngressAudit). Action and
     * serviceId are null only for `invalid_params`, as RN's.
     */
    fun appendServiceControlDrainLine(context: Context, principal: String?, action: String?, serviceId: String?, code: String): Boolean {
        val line = buildServiceControlLine(System.currentTimeMillis(), principal, action, serviceId, code) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * RN's lines for this op (approval stages, refusals before the native call)
     * arrive as JSON through appendMcpIngressAudit: rebuilt here from the same
     * closed fields, or refused (null).
     */
    fun buildServiceControlLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 1024) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!setOf("kind", "event", "principal", "action", "serviceId", "code").containsAll(keys)) null
            else if (o.optString("kind") != SERVICE_CONTROL_KIND || o.optString("event") != SERVICE_CONTROL_KIND) null
            else {
                val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException() else null
                val action = if (o.has("action")) o.get("action") as? String ?: throw IllegalArgumentException() else null
                val serviceId = if (o.has("serviceId")) o.get("serviceId") as? String ?: throw IllegalArgumentException() else null
                val code = o.get("code") as? String ?: throw IllegalArgumentException()
                buildServiceControlLine(ts, principal, action, serviceId, code)
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- request_pipeline_refire lines (RN bridge; pure) ----------------------------

    const val PIPELINE_REFIRE_KIND = "mcp_pipeline_refire"
    private val REFIRE_REQUEST_ID_RE = Regex("^rq-[0-9]{1,16}-[0-9a-f]{8}$")

    /**
     * One `mcp_pipeline_refire` line (search parity item 4): kind == event, no
     * agent, principal 32 hex, pipelineId the op's closed id form (absent only
     * on `invalid_params`), code short, requestId only the script's own form.
     * Null when any field is off. No free text is ever written.
     */
    fun buildPipelineRefireLine(ts: Long, principal: String?, pipelineId: String?, code: String, requestId: String?): String? {
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (pipelineId != null && !PIPELINE_ID_RE.matches(pipelineId)) return null
        if (pipelineId == null && code != "invalid_params") return null
        if (!CODE_RE.matches(code)) return null
        if (requestId != null && !REFIRE_REQUEST_ID_RE.matches(requestId)) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", PIPELINE_REFIRE_KIND).put("event", PIPELINE_REFIRE_KIND)
            if (principal != null) out.put("principal", principal)
            if (pipelineId != null) out.put("pipelineId", pipelineId)
            out.put("code", code)
            if (requestId != null) out.put("requestId", requestId)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** The headless drain's request_pipeline_refire lines (same stages and codes as RN's). */
    fun appendPipelineRefireLine(context: Context, principal: String?, pipelineId: String?, code: String, requestId: String?): Boolean {
        val line = buildPipelineRefireLine(System.currentTimeMillis(), principal, pipelineId, code, requestId) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /** RN's lines for request_pipeline_refire, rebuilt from the closed fields, or refused (null). */
    fun buildPipelineRefireLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 1024) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!setOf("kind", "event", "principal", "pipelineId", "code", "requestId").containsAll(keys)) null
            else if (o.optString("kind") != PIPELINE_REFIRE_KIND || o.optString("event") != PIPELINE_REFIRE_KIND) null
            else {
                val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException() else null
                val pipelineId = if (o.has("pipelineId")) o.get("pipelineId") as? String ?: throw IllegalArgumentException() else null
                val requestId = if (o.has("requestId")) o.get("requestId") as? String ?: throw IllegalArgumentException() else null
                val code = o.get("code") as? String ?: throw IllegalArgumentException()
                buildPipelineRefireLine(ts, principal, pipelineId, code, requestId)
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- service_control spec resolution (native-only, pure) -------

    const val SERVICE_CONTROL_SPEC_KIND = "mcp_service_control_spec"

    /**
     * Builds a native spec audit line for a registered service. The reason is a short
     * code, and a successful read requires the SHA-256 digest of the spec file.
     */
    fun buildServiceControlSpecLine(ts: Long, serviceId: String, ok: Boolean, reason: String, digest: String?): String? {
        if (ManagedServices.spec(serviceId) == null) return null
        if (!CODE_RE.matches(reason)) return null
        if (digest != null && !SHA256_RE.matches(digest)) return null
        if (ok && digest == null) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", SERVICE_CONTROL_SPEC_KIND).put("event", SERVICE_CONTROL_SPEC_KIND)
                .put("serviceId", serviceId).put("ok", ok).put("reason", reason)
            if (digest != null) out.put("digest", digest)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildServiceControlSpecLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendServiceControlSpecLine(context: Context, serviceId: String, ok: Boolean, reason: String, digest: String?): Boolean {
        val line = buildServiceControlSpecLine(System.currentTimeMillis(), serviceId, ok, reason, digest) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    // ---- Residency guard lines (ResidencyLedger; native-only, pure) ----

    const val RESIDENCY_GUARD_KIND = "residency_guard"
    private val RESIDENCY_GUARD_EVENTS = setOf("residency")

    /**
     * One `residency_guard` line, written only natively: [event] `residency`
     * (the ledger's own checks, [serviceId] a registered id). Null when any field is off.
     */
    fun buildResidencyGuardLine(ts: Long, event: String, code: String, serviceId: String?): String? {
        if (event !in RESIDENCY_GUARD_EVENTS || !CODE_RE.matches(code)) return null
        if (serviceId != null && ManagedServices.spec(serviceId) == null) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", RESIDENCY_GUARD_KIND).put("event", event)
                .put("action", event).put("code", code)
            if (serviceId != null) out.put("serviceId", serviceId)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildResidencyGuardLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendResidencyGuardLine(context: Context, event: String, code: String, serviceId: String?): Boolean {
        val line = buildResidencyGuardLine(System.currentTimeMillis(), event, code, serviceId) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    // ---- run_command / write_file handled by the app (RN bridge) --------------------

    private val RN_RAW_TOOL_KINDS = setOf("mcp_raw_tool_executing", "mcp_raw_tool_done", "mcp_raw_tool_refused")
    private val RN_RAW_TOOL_EVENTS = setOf("mcp_run_command", "mcp_write_file")
    private val RN_RAW_TOOL_KEYS = setOf("kind", "event", "principal", "callId", "code", "signals")
    /** KEEP IN SYNC: BoundarySignal in lib/agent-boundary-policy.ts. */
    private val GATE_SIGNALS = setOf(
        "destructive", "leaves-root", "network-send", "opaque-script-exec",
        "indirect-exec", "secret-read", "policy-write", "write-or-exec",
    )

    /**
     * The app's own run_command / write_file lines, in the shape the headless
     * consumer writes, plus the gate's signals. Fixed fields only: never the
     * command, the path or the content.
     */
    fun buildRnRawToolLine(ts: Long, json: String): String? = try {
        if (json.length > 1024) throw IllegalArgumentException("too long")
        val o = JSONObject(json)
        val it = o.keys()
        while (it.hasNext()) if (it.next() !in RN_RAW_TOOL_KEYS) throw IllegalArgumentException("invalid fields")
        val kind = o.get("kind") as? String
        val event = o.get("event") as? String
        val principal = o.get("principal") as? String
        val callId = o.get("callId") as? String
        val code = o.get("code") as? String
        if (kind == null || kind !in RN_RAW_TOOL_KINDS || event == null || event !in RN_RAW_TOOL_EVENTS) throw IllegalArgumentException("kind/event")
        if (principal == null || !PRINCIPAL_RE.matches(principal)) throw IllegalArgumentException("principal")
        if (callId == null || !MCP_CALL_ID_RE.matches(callId)) throw IllegalArgumentException("callId")
        if (code == null || !CODE_RE.matches(code)) throw IllegalArgumentException("code")
        val out = JSONObject().put("ts", isoUtc(ts)).put("kind", kind).put("event", event)
            .put("principal", principal).put("code", code).put("callId", callId)
        if (o.has("signals")) {
            val signals = o.get("signals") as? JSONArray ?: throw IllegalArgumentException("signals")
            if (signals.length() > GATE_SIGNALS.size) throw IllegalArgumentException("signals")
            for (index in 0 until signals.length()) {
                if (signals.get(index) as? String !in GATE_SIGNALS) throw IllegalArgumentException("signals")
            }
            out.put("signals", signals)
        }
        out.toString()
    } catch (e: Exception) {
        null
    }

    // ---- Continuous mode (ContinuousLoop) and STOP-ALL (IngressHaltCoordinator) ----

    const val CONTINUOUS_KIND = "continuous_loop"
    private const val CONTINUOUS_MAX_ITERATION = 1_000_000

    /** One line of a continuous loop: `start`, `pass` (ok / failed, as its breaker counted it) or `stop` (the reason). */
    fun buildContinuousLine(ts: Long, agentId: String, event: String, code: String?, iteration: Int): String? {
        if (!AGENT_ID_RE.matches(agentId) || iteration !in 0..CONTINUOUS_MAX_ITERATION) return null
        val known = when (event) {
            "start" -> code == null
            "pass" -> code == "ok" || code == "failed"
            "stop" -> ContinuousStopReason.fromCode(code) != null
            else -> false
        }
        if (!known) return null
        val out = JSONObject().put("ts", isoUtc(ts)).put("kind", CONTINUOUS_KIND).put("event", event)
            .put("agentId", agentId).put("iteration", iteration)
        if (code != null) out.put("code", code)
        return out.toString()
    }

    /** Appends a [buildContinuousLine] line to the agent's own audit file. */
    fun appendContinuousLine(context: Context, agentId: String, event: String, code: String?, iteration: Int): Boolean {
        val line = buildContinuousLine(System.currentTimeMillis(), agentId, event, code, iteration) ?: return false
        return append(context, agentId, MCP_AGENTLESS_FILE, line)
    }

    const val STOP_ALL_KIND = "stop_all"
    private val STOP_ALL_CODES = setOf("on", "on_incomplete", "on_failed", "off")

    /** The owner turned STOP-ALL on or off. [failures]: how many parts of the stop failed. */
    fun buildStopAllLine(ts: Long, code: String, failures: Int): String? {
        if (code !in STOP_ALL_CODES || failures !in 0..10_000) return null
        val out = JSONObject().put("ts", isoUtc(ts)).put("kind", STOP_ALL_KIND).put("event", STOP_ALL_KIND).put("code", code)
        if (failures > 0) out.put("failures", failures)
        return out.toString()
    }

    /** Appends a [buildStopAllLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendStopAllLine(context: Context, code: String, failures: Int): Boolean {
        val line = buildStopAllLine(System.currentTimeMillis(), code, failures) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /** Reason-coded expiry of an accepted run. The line contains no grant facts or run output. */
    internal fun buildRunTicketExpiryLine(ts: Long, ticket: McpRunTickets.Ticket): String? {
        if (!McpRunTickets.isValidTicket(ticket) || ticket.state != McpRunTickets.STATE_ACCEPTED) return null
        val deadline = McpRunTickets.acceptedDeadline(ticket)
        if (ts <= deadline) return null
        return JSONObject()
            .put("ts", isoUtc(ts))
            .put("kind", "mcp_run_ticket")
            .put("code", "run_ticket_expired")
            .put("handle", ticket.handle)
            .put("agentId", ticket.agentId)
            .put("principal", ticket.principal)
            .put("acceptedAt", ticket.acceptedAt)
            .put("deadline", deadline)
            .toString()
    }

    internal fun appendRunTicketExpiryLine(context: Context, ts: Long, ticket: McpRunTickets.Ticket): Boolean {
        val line = buildRunTicketExpiryLine(ts, ticket) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    // ---- Stream feed lines (put_stream_feed: StreamFeedStore, McpTypedOpConsumer, RN; pure) ----

    const val STREAM_FEED_KIND = "mcp_stream_feed"

    /**
     * One `mcp_stream_feed` line: kind == event, no agent, principal 32 hex
     * (or absent), a short code, and for a feed that passed validation its
     * sha256, size and item count. Never any of the feed's content (fact
     * sheet §6.2 P4). Null when any field is off.
     */
    fun buildStreamFeedLine(ts: Long, principal: String?, code: String, sha256: String?, bytes: Int?, items: Int?): String? {
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (!CODE_RE.matches(code)) return null
        if (sha256 != null && !SHA256_RE.matches(sha256)) return null
        if (bytes != null && bytes !in 1..LauncherIngressLimits.MAX_FEED_BYTES) return null
        if (items != null && items !in 0..LauncherIngressLimits.MAX_FEED_BYTES) return null
        if ((sha256 == null) != (bytes == null)) return null
        if (items != null && sha256 == null) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", STREAM_FEED_KIND).put("event", STREAM_FEED_KIND)
            if (principal != null) out.put("principal", principal)
            out.put("code", code)
            if (sha256 != null) out.put("sha256", sha256)
            if (bytes != null) out.put("bytes", bytes)
            if (items != null) out.put("items", items)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildStreamFeedLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendStreamFeedLine(context: Context, principal: String?, code: String, sha256: String?, bytes: Int?, items: Int?): Boolean {
        val line = buildStreamFeedLine(System.currentTimeMillis(), principal, code, sha256, bytes, items) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * RN's lines for this op (approval stages, its refusals) through
     * appendMcpIngressAudit: exactly {kind, event, principal?, code}, rebuilt
     * here. RN never sends a digest or size; native writes those itself.
     */
    fun buildStreamFeedLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 512) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!setOf("kind", "event", "principal", "code").containsAll(keys)) null
            else if (o.optString("kind") != STREAM_FEED_KIND || o.optString("event") != STREAM_FEED_KIND) null
            else {
                val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException() else null
                val code = o.get("code") as? String ?: throw IllegalArgumentException()
                buildStreamFeedLine(ts, principal, code, null, null, null)
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- Staged env secret lines (apply_staged_env_secret: StagedEnvSecretStore, consumer, RN; pure) ----

    const val ENV_SECRET_KIND = "mcp_env_secret"
    private val ENV_SECRET_NAME_RE = Regex("^[A-Z][A-Z0-9_]{0,63}$")

    /**
     * One `mcp_env_secret` line: kind == event, no agent, principal 32 hex (or
     * absent), a short code, the allow-listed name, the .env sizes before and
     * after, whether the staged file was deleted and the Codex check's status.
     * Never the value, its digest or any part of .env (the caller's declared
     * digest is not recorded either). Null when any field is off.
     */
    fun buildEnvSecretLine(
        ts: Long,
        principal: String?,
        code: String,
        name: String?,
        envBytesBefore: Int?,
        envBytesAfter: Int?,
        stageDeleted: Boolean?,
        verify: String?,
        verifyReason: String? = null,
    ): String? {
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (!CODE_RE.matches(code)) return null
        if (name != null && (!ENV_SECRET_NAME_RE.matches(name) || !StagedEnvSecretCore.isAllowedName(name))) return null
        if (envBytesBefore != null && envBytesBefore !in 0..StagedEnvSecretCore.MAX_ENV_BYTES) return null
        if (envBytesAfter != null && envBytesAfter !in 0..(StagedEnvSecretCore.MAX_ENV_BYTES + 1024)) return null
        if (verify != null && verify !in StagedEnvSecretCore.VERIFY_STATUSES) return null
        if (verifyReason != null && verifyReason !in StagedEnvSecretCore.VERIFY_REASONS) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", ENV_SECRET_KIND).put("event", ENV_SECRET_KIND)
            if (principal != null) out.put("principal", principal)
            out.put("code", code)
            if (name != null) out.put("name", name)
            if (envBytesBefore != null) out.put("envBytesBefore", envBytesBefore)
            if (envBytesAfter != null) out.put("envBytesAfter", envBytesAfter)
            if (stageDeleted != null) out.put("stageDeleted", stageDeleted)
            if (verify != null) out.put("verify", verify)
            if (verifyReason != null) out.put("verifyReason", verifyReason)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildEnvSecretLine] line to `audits/mcp-ingress-audit.jsonl`. */
    fun appendEnvSecretLine(
        context: Context,
        principal: String?,
        code: String,
        name: String?,
        envBytesBefore: Int? = null,
        envBytesAfter: Int? = null,
        stageDeleted: Boolean? = null,
        verify: String? = null,
        verifyReason: String? = null,
    ): Boolean {
        val line = buildEnvSecretLine(System.currentTimeMillis(), principal, code, name, envBytesBefore, envBytesAfter, stageDeleted, verify, verifyReason)
            ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * RN's lines for this op (approval stages, its refusals) through
     * appendMcpIngressAudit: exactly {kind, event, principal?, code, name?},
     * rebuilt here. RN never sends sizes or outcomes; native writes those.
     */
    val ENV_SECRET_RN_CODES: Set<String> = setOf(
        "approval_requested", "always_allowed", "always_allow_saved", "always_allow_not_saved", "denied",
        "timeout", "not_attended", "revoked", "disabled", "halted", "invalid_params", "native_error", "target_changed",
    )

    fun buildEnvSecretLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 512) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!setOf("kind", "event", "principal", "code", "name").containsAll(keys)) null
            else if (o.optString("kind") != ENV_SECRET_KIND || o.optString("event") != ENV_SECRET_KIND) null
            else {
                val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException() else null
                val code = o.get("code") as? String ?: throw IllegalArgumentException()
                val name = if (o.has("name")) o.get("name") as? String ?: throw IllegalArgumentException() else null
                // Native-only outcomes (applying, applied, verified, ...) are never accepted from RN.
                if (code !in ENV_SECRET_RN_CODES) null
                else buildEnvSecretLine(ts, principal, code, name, null, null, null, null)
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- put_file outcome lines (RS-2: PutFileStore, consumer, RN; pure) -------------

    const val PUT_FILE_KIND = "mcp_put_file"
    /** Outcomes only native writes (RN's lines are its approval stages and refusals). */
    private val PUT_FILE_NATIVE_CODES = setOf("written", "existing")

    /**
     * One `mcp_put_file` line: kind == event, no agent, principal 32 hex (or
     * absent), a short code, and for a written / existing file the hash of
     * its real path, the content's sha256 and size. Never the path or the
     * content. Null when any field is off.
     */
    fun buildPutFileLine(ts: Long, principal: String?, code: String, pathSha256: String?, sha256: String?, bytes: Int?): String? {
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (!CODE_RE.matches(code)) return null
        if (pathSha256 != null && !SHA256_RE.matches(pathSha256)) return null
        if (sha256 != null && !SHA256_RE.matches(sha256)) return null
        if (bytes != null && bytes !in 0..PutFileCore.MAX_BYTES) return null
        if ((pathSha256 == null) != (sha256 == null) || (sha256 == null) != (bytes == null)) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", PUT_FILE_KIND).put("event", PUT_FILE_KIND)
            if (principal != null) out.put("principal", principal)
            out.put("code", code)
            if (pathSha256 != null) out.put("pathSha256", pathSha256)
            if (sha256 != null) out.put("sha256", sha256)
            if (bytes != null) out.put("bytes", bytes)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    fun appendPutFileLine(context: Context, principal: String?, code: String, pathSha256: String?, sha256: String?, bytes: Int?): Boolean {
        val line = buildPutFileLine(System.currentTimeMillis(), principal, code, pathSha256, sha256, bytes) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * RN's lines for this op (approval stages, its refusals) through
     * appendMcpIngressAudit: exactly {kind, event, principal?, code}, rebuilt
     * here; the native-only outcomes (written / existing) are refused.
     */
    fun buildPutFileLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 512) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!setOf("kind", "event", "principal", "code").containsAll(keys)) null
            else if (o.optString("kind") != PUT_FILE_KIND || o.optString("event") != PUT_FILE_KIND) null
            else {
                val principal = if (o.has("principal")) o.get("principal") as? String ?: throw IllegalArgumentException() else null
                val code = o.get("code") as? String ?: throw IllegalArgumentException()
                if (code in PUT_FILE_NATIVE_CODES) null else buildPutFileLine(ts, principal, code, null, null, null)
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- MCP write provenance lines (RS-1, record-only; native and RN; pure) --------

    const val WRITE_PROVENANCE_KIND = "mcp_write_provenance"
    /** The only state this increment can write: no path to a `clean` line exists. */
    const val WRITE_PROVENANCE_STATE = "unverifiable"
    /** op -> the one targetKind it writes. */
    private val WRITE_PROVENANCE_OPS: Map<String, String> = mapOf(
        "put_file" to "file",
        "put_agent_definition" to "agent",
        "artifact_save" to "artifact",
    )
    private val WRITE_PROVENANCE_INSTANCE_ID_RE = Regex("^wp_[0-9a-f]{32}$")
    private val WRITE_PROVENANCE_ARTIFACT_ID_RE = Regex("^[A-Za-z0-9_-]{1,128}$")
    const val WRITE_PROVENANCE_MAX_BYTES = 16_777_216
    private val WRITE_PROVENANCE_KEYS = setOf(
        "kind", "event", "principal", "callId", "op", "instanceId", "state", "targetKind",
        "pathSha256", "agentId", "artifactId", "sha256", "bytes",
    )

    /**
     * One `mcp_write_provenance` line: kind == event, no agent file (the
     * target's agentId is a field, the line goes to the agentless file), a
     * 32-hex principal, an optional callId, the op and its own targetKind, a
     * `wp_` instance id, state `unverifiable` only, the target's id for its
     * kind only (pathSha256 for a file, never the raw path; agentId for an
     * agent; an optional artifactId for an artifact), and the written
     * content's sha256 and size. No free text. Null when any field is off.
     */
    fun buildWriteProvenanceLine(
        ts: Long,
        principal: String?,
        callId: String?,
        op: String?,
        instanceId: String?,
        state: String?,
        targetKind: String?,
        pathSha256: String?,
        agentId: String?,
        artifactId: String?,
        sha256: String?,
        bytes: Int?,
    ): String? {
        if (principal == null || !PRINCIPAL_RE.matches(principal)) return null
        if (callId != null && !MCP_CALL_ID_RE.matches(callId)) return null
        if (op == null || targetKind == null || WRITE_PROVENANCE_OPS[op] != targetKind) return null
        if (instanceId == null || !WRITE_PROVENANCE_INSTANCE_ID_RE.matches(instanceId)) return null
        if (state != WRITE_PROVENANCE_STATE) return null
        if (sha256 == null || !SHA256_RE.matches(sha256)) return null
        if (bytes == null || bytes !in 0..WRITE_PROVENANCE_MAX_BYTES) return null
        when (targetKind) {
            "file" -> if (pathSha256 == null || !SHA256_RE.matches(pathSha256) || agentId != null || artifactId != null) return null
            "agent" -> if (agentId == null || !AGENT_ID_RE.matches(agentId) || pathSha256 != null || artifactId != null) return null
            "artifact" -> if ((artifactId != null && !WRITE_PROVENANCE_ARTIFACT_ID_RE.matches(artifactId)) || pathSha256 != null || agentId != null) return null
            else -> return null
        }
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", WRITE_PROVENANCE_KIND).put("event", WRITE_PROVENANCE_KIND)
                .put("principal", principal)
            if (callId != null) out.put("callId", callId)
            out.put("op", op).put("instanceId", instanceId).put("state", WRITE_PROVENANCE_STATE).put("targetKind", targetKind)
            if (pathSha256 != null) out.put("pathSha256", pathSha256)
            if (agentId != null) out.put("agentId", agentId)
            if (artifactId != null) out.put("artifactId", artifactId)
            out.put("sha256", sha256).put("bytes", bytes)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Appends a [buildWriteProvenanceLine] line to `audits/mcp-ingress-audit.jsonl`.
     * False when the line was refused or not written; a future caller that must
     * not write without a record checks this synchronously.
     */
    fun appendWriteProvenanceLine(
        context: Context,
        principal: String?,
        callId: String?,
        op: String?,
        instanceId: String?,
        state: String?,
        targetKind: String?,
        pathSha256: String?,
        agentId: String?,
        artifactId: String?,
        sha256: String?,
        bytes: Int?,
    ): Boolean {
        val line = buildWriteProvenanceLine(
            System.currentTimeMillis(), principal, callId, op, instanceId, state, targetKind,
            pathSha256, agentId, artifactId, sha256, bytes,
        ) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    /**
     * RN's lines (lib/mcp-write-provenance.ts) through appendMcpIngressAudit:
     * exactly the closed key set above, each of its own type (strings, bytes an
     * Int), rebuilt by [buildWriteProvenanceLine]. Null on anything else.
     */
    fun buildWriteProvenanceLineFromJson(ts: Long, json: String): String? = try {
        if (json.length > 1024) null else {
            val o = JSONObject(json)
            val keys = HashSet<String>()
            val it = o.keys()
            while (it.hasNext()) keys.add(it.next())
            if (!WRITE_PROVENANCE_KEYS.containsAll(keys)) null
            else if (o.opt("kind") != WRITE_PROVENANCE_KIND || o.opt("event") != WRITE_PROVENANCE_KIND) null
            else {
                fun str(k: String): String? = if (o.has(k)) o.get(k) as? String ?: throw IllegalArgumentException(k) else null
                val bytes = if (o.has("bytes")) o.get("bytes") as? Int ?: throw IllegalArgumentException("bytes") else null
                buildWriteProvenanceLine(
                    ts, str("principal"), str("callId"), str("op"), str("instanceId"), str("state"), str("targetKind"),
                    str("pathSha256"), str("agentId"), str("artifactId"), str("sha256"), bytes,
                )
            }
        }
    } catch (e: Exception) {
        null
    }

    // ---- Launcher ingress lines (LauncherIngressProvider; pure) ---------------------

    /**
     * Kinds the launcher ingress writes (fact sheet §3 C2, A2, D1 audit). Every
     * submission outcome is a line: accepted (approved at once), pending,
     * denied (any reason, with a short code: a VERIFY_FAILED line carries which
     * check failed, the caller never learns it), and the later approval
     * outcomes. `launcher_feed_read` is the light read line for get_stream_feed.
     */
    val LAUNCHER_KINDS: Set<String> = setOf(
        "launcher_submit_accepted", "launcher_submit_pending", "launcher_submit_denied",
        "launcher_submit_approved", "launcher_submit_user_denied", "launcher_submit_expired",
        "launcher_feed_read",
    )
    const val LAUNCHER_EVENT_SUBMIT = "launcher_submit_instruction"
    const val LAUNCHER_EVENT_FEED = "launcher_get_stream_feed"
    private val LAUNCHER_PRINCIPAL_RE = Regex("^launcher:[0-9a-f]{32}$")
    private val SUBMISSION_ID_RE = Regex("^ls_[0-9a-f]{32}$")
    /** Fact sheet §8 R5: opaque, but no free text can ride on it. */
    val CORRELATION_REF_RE = Regex("^[A-Za-z0-9._:/-]{1,256}$")

    /**
     * One launcher line's fields. Fixed shapes only; the instruction text, the
     * feed body and anything the caller sent besides these are never written.
     */
    data class LauncherLine(
        val kind: String,
        val event: String,
        val code: String,
        val principal: String? = null,
        /** SHA-256 (lower hex) of the caller certificate that verified. */
        val certDigest: String? = null,
        val schemaVersion: Int? = null,
        val submissionId: String? = null,
        val correlationRef: String? = null,
        val tainted: Boolean? = null,
        val exemptApplied: Boolean? = null,
        val textSha256: String? = null,
        val textCodePoints: Int? = null,
        val duplicate: Boolean? = null,
        val feedSha256: String? = null,
        val feedBytes: Int? = null,
    )

    /** Null when any field is off. `origin` is `launcher` when the line has a (verified) principal, absent otherwise; the ts is this side's clock. */
    fun buildLauncherLine(ts: Long, l: LauncherLine): String? {
        if (l.kind !in LAUNCHER_KINDS) return null
        val feed = l.kind == "launcher_feed_read"
        if (l.event != (if (feed) LAUNCHER_EVENT_FEED else LAUNCHER_EVENT_SUBMIT)) return null
        if (!CODE_RE.matches(l.code)) return null
        if (l.principal != null && !LAUNCHER_PRINCIPAL_RE.matches(l.principal)) return null
        if (l.certDigest != null && !SHA256_RE.matches(l.certDigest)) return null
        if (l.schemaVersion != null && l.schemaVersion !in 1..99) return null
        if (l.submissionId != null && !SUBMISSION_ID_RE.matches(l.submissionId)) return null
        if (l.correlationRef != null && !CORRELATION_REF_RE.matches(l.correlationRef)) return null
        if (l.textSha256 != null && !SHA256_RE.matches(l.textSha256)) return null
        if (l.textCodePoints != null && l.textCodePoints !in 0..LauncherIngressLimits.MAX_TEXT_CODE_POINTS) return null
        if (l.feedSha256 != null && !SHA256_RE.matches(l.feedSha256)) return null
        if (l.feedBytes != null && l.feedBytes !in 0..LauncherIngressLimits.MAX_FEED_BYTES) return null
        if (feed && (l.submissionId != null || l.textSha256 != null || l.textCodePoints != null || l.exemptApplied != null)) return null
        if (!feed && (l.feedSha256 != null || l.feedBytes != null)) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", l.kind).put("event", l.event)
            // Fact sheet §2: origin `launcher` belongs only to a verified caller (one
            // that has a principal); a caller that failed verification gets none.
            if (l.principal != null) out.put("origin", IngressOrigin.LAUNCHER)
            out.put("code", l.code)
            if (l.principal != null) out.put("principal", l.principal)
            if (l.certDigest != null) out.put("certDigest", l.certDigest)
            if (!feed) out.put("op", IngressDecision.OP_SUBMIT_INSTRUCTION)
            if (l.schemaVersion != null) out.put("schemaVersion", l.schemaVersion)
            // The join keys use the contract's names (fact sheet §1.2 / C2), the same as the Binder answer.
            if (l.submissionId != null) out.put("submission_id", l.submissionId)
            if (l.correlationRef != null) out.put("correlation_ref", l.correlationRef)
            if (l.tainted != null) out.put("tainted", l.tainted)
            if (l.exemptApplied != null) out.put("exemptApplied", l.exemptApplied)
            if (l.textSha256 != null) out.put("textSha256", l.textSha256)
            if (l.textCodePoints != null) out.put("textCodePoints", l.textCodePoints)
            if (l.duplicate != null) out.put("duplicate", l.duplicate)
            if (l.feedSha256 != null) out.put("feedSha256", l.feedSha256)
            if (l.feedBytes != null) out.put("feedBytes", l.feedBytes)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildLauncherLine] line to `audits/mcp-ingress-audit.jsonl`. False when invalid or not written. */
    fun appendLauncherLine(context: Context, l: LauncherLine): Boolean {
        val line = buildLauncherLine(System.currentTimeMillis(), l) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    // ---- Launcher submission reader lines (phase 2 D2: McpTypedOpConsumer; pure) ----

    /**
     * Kinds the D2 reader writes, one per op (kind == event): a read of one
     * submission, a list, a consume. Each carries only the MCP principal that
     * asked, the submission id (absent for a list or unchecked arguments), a
     * short code and, for a list, the count returned. Never the text.
     */
    val SUBMISSION_READER_KINDS: Set<String> = setOf(
        "launcher_submission_get", "launcher_submission_list", "launcher_submission_consume",
    )

    /** One reader line from fixed fields only; null when any is off. `origin` is `mcp` (the reader is an MCP principal). */
    fun buildSubmissionReaderLine(ts: Long, kind: String, principal: String?, submissionId: String?, code: String, count: Int?): String? {
        if (kind !in SUBMISSION_READER_KINDS) return null
        if (principal != null && !PRINCIPAL_RE.matches(principal)) return null
        if (submissionId != null && !SUBMISSION_ID_RE.matches(submissionId)) return null
        if (!CODE_RE.matches(code)) return null
        if (count != null && (kind != "launcher_submission_list" || count !in 0..LauncherIngressLimits.READER_LIST_MAX)) return null
        if (kind == "launcher_submission_list" && submissionId != null) return null
        return try {
            val out = JSONObject().put("ts", isoUtc(ts)).put("kind", kind).put("event", kind)
            if (principal != null) out.put("origin", IngressOrigin.MCP).put("principal", principal)
            if (submissionId != null) out.put("submission_id", submissionId)
            out.put("code", code)
            if (count != null) out.put("count", count)
            out.toString()
        } catch (e: Exception) {
            null
        }
    }

    /** Appends a [buildSubmissionReaderLine] line to `audits/mcp-ingress-audit.jsonl`. False when invalid or not written. */
    fun appendSubmissionReaderLine(context: Context, kind: String, principal: String?, submissionId: String?, code: String, count: Int?): Boolean {
        val line = buildSubmissionReaderLine(System.currentTimeMillis(), kind, principal, submissionId, code, count) ?: return false
        return append(context, null, MCP_AGENTLESS_FILE, line)
    }

    // ---- Writer --------------------------------------------------------------------

    /**
     * Appends [line] (one JSON object, no newline) as described in the class doc.
     * [agentlessFileName] names the `audits/` file used when [agentId] is null.
     */
    fun append(context: Context, agentId: String?, agentlessFileName: String, line: String): Boolean {
        try {
            if (agentId != null && !AGENT_ID_RE.matches(agentId)) return false
            if (!FILE_NAME_RE.matches(agentlessFileName)) return false
            if (line.contains('\n') || line.contains('\r')) return false
            val home = File(context.filesDir, "home").canonicalFile
            val agentsDir = File(home, ".shelly/agents")
            if (!agentsDir.isDirectory) return false
            val liveDir = agentId?.let { File(agentsDir, "logs/$it") }
            val target = if (liveDir != null && liveDir.isDirectory) {
                File(liveDir, "agent-driver-audit.jsonl")
            } else {
                val audits = File(agentsDir, "audits")
                if (!audits.isDirectory && !audits.mkdirs()) return false
                File(audits, if (agentId != null) "$agentId-agent-driver-audit.jsonl" else agentlessFileName)
            }
            val parent = target.parentFile ?: return false
            if (parent.canonicalFile.path != parent.absoluteFile.path) {
                Log.w(TAG, "audit directory is a link - skipped")
                return false
            }
            // O_NONBLOCK: a FIFO planted at the audit path must not park the caller
            // (the exported launcher Provider reaches this on a Binder thread); with
            // no reader the open fails (ENXIO). It changes nothing for a regular file,
            // and anything that is not a regular file is refused below.
            val flags = OsConstants.O_WRONLY or OsConstants.O_APPEND or OsConstants.O_CREAT or
                OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC or OsConstants.O_NONBLOCK
            val fd = Os.open(target.path, flags, 384 /* 0600 */)
            try {
                if (!OsConstants.S_ISREG(Os.fstat(fd).st_mode)) {
                    Log.w(TAG, "audit target is not a regular file - skipped")
                    return false
                }
                // A stream over a FileDescriptor does not own it on Android, so
                // closing the stream leaves the fd open: close it here. (The
                // exported launcher Provider can reach this on every denied call.)
                FileOutputStream(fd).use { out ->
                    out.write((line + "\n").toByteArray(Charsets.UTF_8))
                }
            } finally {
                runCatching { Os.close(fd) }
            }
            return true
        } catch (e: Exception) {
            Log.w(TAG, "audit line not written type=${e.javaClass.simpleName}")
            return false
        }
    }

    /** RN's appendMcpIngressAudit: validates and rebuilds the line, then appends it. */
    fun appendMcpLine(context: Context, agentId: String?, json: String): Boolean {
        val now = System.currentTimeMillis()
        val line = (if (agentId == null && json.contains("\"$SERVICE_CONTROL_KIND\"")) buildServiceControlLineFromJson(now, json) else null)
            ?: (if (agentId == null && json.contains("\"$PIPELINE_REFIRE_KIND\"")) buildPipelineRefireLineFromJson(now, json) else null)
            ?: (if (agentId == null && json.contains("\"$STREAM_FEED_KIND\"")) buildStreamFeedLineFromJson(now, json) else null)
            ?: (if (agentId == null && json.contains("\"$ENV_SECRET_KIND\"")) buildEnvSecretLineFromJson(now, json) else null)
            ?: (if (agentId == null && json.contains("\"$PUT_FILE_KIND\"")) buildPutFileLineFromJson(now, json) else null)
            ?: (if (agentId == null && json.contains("\"mcp_raw_tool_")) buildRnRawToolLine(now, json) else null)
            // Last of the kind branches: it only rebuilds kind == event == mcp_write_provenance,
            // which none of the branches above or buildMcpLine accepts, so their lines are unchanged.
            ?: (if (agentId == null && json.contains("\"$WRITE_PROVENANCE_KIND\"")) buildWriteProvenanceLineFromJson(now, json) else null)
            ?: buildMcpLine(now, agentId, json) ?: return false
        return append(context, agentId, MCP_AGENTLESS_FILE, line)
    }
}
