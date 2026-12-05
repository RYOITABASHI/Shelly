package expo.modules.terminalemulator

import java.net.IDN
import java.net.InetAddress
import java.net.URI
import java.security.MessageDigest
import java.text.Normalizer
import org.json.JSONArray
import org.json.JSONObject

/**
 * The pure half of `apply_staged_env_secret` (docs/superpowers/aidb-place-route-proposal.md,
 * option E): an MCP typed op that appends ONE new `NAME=value` line to
 * `~/.shelly/agents/.env` from a value-free request. The value is never in the
 * request: it is read by native code from a fixed staged file in the app's
 * external files dir that belongs to [NAME], bound by the size and sha256 the
 * caller declares. No Android dependency (JVM test StagedEnvSecretCoreTest).
 * I/O is StagedEnvSecretStore; the Codex check is StagedEnvSecretVerifier.
 *
 * Why this is not a gate change: `policy-write` keeps refusing every shell /
 * CLI write to the agents dir. This op is not a command; it is a closed,
 * typed capability (three arguments, one allow-listed name, never an
 * overwrite) that only an MCP principal holding an always-allow rule for
 * `env-secret:<NAME>` (or a tap on the RN dialog) can use.
 *
 * Invariant: the value never leaves memory. It is not in any argument,
 * result, log line, audit line, file name or exception message.
 */
object StagedEnvSecretCore {
    const val OP = IngressDecision.OP_APPLY_STAGED_ENV_SECRET
    const val TARGET_PREFIX = "env-secret:"

    /** Allow-listed names and the staged file each reads (in getExternalFilesDir(null)). */
    val STAGE_FILES: Map<String, String> = mapOf(
        "AIDB_API_KEY" to "aidb-key.stage",
        "LOCAL_LLM_API_KEY" to "local-llm-key.stage",
    )

    /** The Codex check each name gets right after it is placed (StagedEnvSecretVerifier). A name without an entry (LOCAL_LLM_API_KEY) is not checked: verification is `not_run`. */
    data class VerifySpec(val server: String, val tool: String, val query: String)

    val VERIFY_SPECS: Map<String, VerifySpec> = mapOf(
        "AIDB_API_KEY" to VerifySpec(server = "aidb", tool = "search_articles", query = "RAG"),
    )

    /** One value line at most this long (bytes of the staged file, newline included). */
    const val MAX_STAGE_BYTES = 513
    const val MIN_VALUE_CHARS = 8
    /** .env read cap. */
    const val MAX_ENV_BYTES = 256 * 1024

    /**
     * Characters a value may use. Safe when `.env` is sourced by a shell
     * (no quotes, `$`, backtick, backslash, whitespace, `#`, `;`, `&`, `|`,
     * `<`, `>`, `(`, `)`, `~`) and when parsed by the executor's parseConfigEnv
     * (`=` after the first one stays in the value).
     */
    private val VALUE_RE = Regex("^[A-Za-z0-9._+/=:@%,-]+$")
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    private val ARG_KEYS = setOf("name", "expectedSha256", "expectedBytes")

    fun target(name: String): String = TARGET_PREFIX + name

    fun isAllowedName(name: String?): Boolean = name != null && STAGE_FILES.containsKey(name)

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    class Args(val name: String, val expectedSha256: String, val expectedBytes: Int)

    // ── Refusals (codes are short and fixed; messages never carry a value) ──

    private fun bad(m: String) = McpTypedOpDecision.Refusal("invalid_params", m)

    val DISABLED = McpTypedOpDecision.Refusal("disabled", McpTypedOpDecision.TYPED_OPS_DISABLED_MESSAGE)
    val REVOKED = McpTypedOpDecision.Refusal("revoked", "cancelled: the MCP token is no longer valid")
    val HALTED = McpTypedOpDecision.Refusal("halted", "all agents are stopped (STOP-ALL is on); nothing was written")
    val NOT_ATTENDED = McpTypedOpDecision.Refusal(
        "not_attended",
        "Shelly is not in the foreground on the phone and no always-allow rule matches apply_staged_env_secret; nobody can approve this now",
    )
    val EXPIRED = McpTypedOpDecision.Refusal("approval_timeout", "the request expired before the value could be placed")
    val TARGET_CHANGED = McpTypedOpDecision.Refusal("target_changed", "the always-allow rule no longer applies; call apply_staged_env_secret again")
    val AUDIT_FAILED = McpTypedOpDecision.Refusal("audit_failed", "nothing was written: the audit line could not be written")
    val STAGE_MISSING = McpTypedOpDecision.Refusal("stage_missing", "the staged file is missing, or is not a regular single-link file")
    val SIZE_MISMATCH = McpTypedOpDecision.Refusal("size_mismatch", "the staged file is not expectedBytes long")
    val DIGEST_MISMATCH = McpTypedOpDecision.Refusal("digest_mismatch", "the sha256 of the staged file is not expectedSha256")
    val ORIGIN_DIGEST_MISMATCH = McpTypedOpDecision.Refusal(
        "origin_digest_mismatch", "the staged file and configured LOCAL_LLM_URL origin do not match the staging declaration",
    )
    val INVALID_VALUE = McpTypedOpDecision.Refusal(
        "invalid_value",
        "the staged file is not one line of [A-Za-z0-9._+/=:@%,-] ($MIN_VALUE_CHARS or more characters, optional final newline)",
    )
    val ENV_UNREADABLE = McpTypedOpDecision.Refusal("env_unreadable", "~/.shelly/agents/.env (or its directory) is not a regular, non-symlink file, or is too large")
    val ALREADY_PRESENT_DIFFERENT = McpTypedOpDecision.Refusal(
        "already_present_different",
        "the name already has a different value in .env; it is never overwritten (change it in Settings). The staged file is kept",
    )
    val ENV_CHANGED = McpTypedOpDecision.Refusal("env_changed", ".env changed while the value was being placed; nothing was written, call again")
    val VERIFY_COOLDOWN = McpTypedOpDecision.Refusal("verify_cooldown", "the Codex check for this name ran less than 60 seconds ago; try again later")
    val WRITE_FAILED = McpTypedOpDecision.Refusal("write_failed", ".env could not be written; the previous file is kept")

    /** The three arguments, strictly. [Args] or a Refusal. Never throws. */
    fun validate(args: JSONObject): Any {
        try {
            val it = args.keys()
            while (it.hasNext()) {
                val k = it.next()
                if (k !in ARG_KEYS) return bad("unknown argument: ${k.take(40)}")
            }
            val name = args.opt("name") as? String ?: return bad("name must be one of ${STAGE_FILES.keys.joinToString()}")
            if (!isAllowedName(name)) return bad("name must be one of ${STAGE_FILES.keys.joinToString()}")
            val sha = args.opt("expectedSha256") as? String ?: return bad("expectedSha256 must match ^[0-9a-f]{64}\$")
            if (!SHA256_RE.matches(sha)) return bad("expectedSha256 must match ^[0-9a-f]{64}\$")
            val bytes = wholeNumber(args.opt("expectedBytes")) ?: return bad("expectedBytes must be an integer 1..$MAX_STAGE_BYTES")
            if (bytes < 1L || bytes > MAX_STAGE_BYTES) return bad("expectedBytes must be an integer 1..$MAX_STAGE_BYTES")
            return Args(name, sha, bytes.toInt())
        } catch (e: Exception) {
            return bad("invalid arguments")
        }
    }

    private fun wholeNumber(v: Any?): Long? = when (v) {
        is Int -> v.toLong()
        is Long -> v
        is Double -> if (v == Math.floor(v) && !v.isInfinite() && Math.abs(v) < 1e9) v.toLong() else null
        else -> null
    }

    /**
     * The staged bytes checked against the declaration, then the value inside
     * (one line, the allowed characters, an optional final "\n"). Returns the
     * value bytes or a Refusal.
     */
    fun checkStage(stage: ByteArray, args: Args, env: ByteArray = byteArrayOf()): Any {
        if (stage.size != args.expectedBytes) return SIZE_MISMATCH
        if (!digestMatches(stage, args, env)) {
            return if (args.name == "LOCAL_LLM_API_KEY") ORIGIN_DIGEST_MISMATCH else DIGEST_MISMATCH
        }
        return valueOf(stage) ?: INVALID_VALUE
    }

    // The external stager hashes this prefix and the exact bytes before the drop.
    // The phone derives it independently from the .env snapshot it commits.
    private fun digestMatches(stage: ByteArray, args: Args, env: ByteArray): Boolean {
        if (args.name != "LOCAL_LLM_API_KEY") return sha256Hex(stage) == args.expectedSha256
        val origin = configuredOrigin(env) ?: return false
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update("shelly-local-llm-stage-v1\u0000$origin\u0000".toByteArray(Charsets.US_ASCII))
        return hash.digest(stage).joinToString("") { "%02x".format(it) } == args.expectedSha256
    }

    private fun configuredOrigin(env: ByteArray): String? {
        // Match the broker's exact KEY= grammar. Refuse ambiguous duplicate
        // canonical lines, which Settings also treats as a changed endpoint.
        val line = String(env, Charsets.UTF_8).split('\n').singleOrNull { it.startsWith("LOCAL_LLM_URL=") }
            ?: return null
        val raw = line.substringAfter('=').trim()
        val url = when {
            raw.startsWith("'") -> raw.removeSurrounding("'").replace("'\\''", "'")
            raw.startsWith("\"") -> raw.removeSurrounding("\"").replace(Regex("""\\(["\\])"""), "$1")
            else -> raw
        }
        return try {
            val endpoint = URI(url)
            val authority = endpoint.rawAuthority ?: return null
            if ('@' in authority || '%' in authority) return null
            // URI.host only accepts ASCII. To avoid a transitional IDNA
            // mapping silently selecting another server, accept Unicode
            // labels only when their A-label decodes to the same label.
            val uri = if (authority.any { it.code > 127 }) {
                val rawHost = authority.substringBefore(':')
                val asciiHost = rawHost.split('.').joinToString(".") { label ->
                    val normalized = Normalizer.normalize(label.lowercase(), Normalizer.Form.NFC)
                    val ascii = IDN.toASCII(normalized, IDN.USE_STD3_ASCII_RULES)
                    require(normalized.all { it.code < 128 } || IDN.toUnicode(ascii) == normalized)
                    ascii
                }
                URI("${endpoint.scheme}://$asciiHost${authority.removePrefix(rawHost)}")
            } else endpoint
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            if (scheme !in setOf("http", "https") || uri.rawUserInfo != null || uri.port > 65535) return null
            val normalizedHost = if (host.startsWith("[")) {
                val literal = host.removeSurrounding("[", "]")
                if ('%' in literal || ':' !in literal) return null
                // IPv6 literals only; no DNS. Java returns IPv4 bytes for a
                // mapped literal. Keep its origin distinct from native IPv4.
                val bytes = InetAddress.getByName(literal).address
                val v6 = if (bytes.size == 4) ByteArray(10) + byteArrayOf(-1, -1) + bytes else bytes
                "[" + v6.joinToString("") { "%02x".format(it) }.chunked(4).joinToString(":") + "]"
            } else {
                // WHATWG interprets an ending number as IPv4 (including
                // shortened, octal and hexadecimal forms). Accept only the
                // four decimal octets the broker would put in its origin.
                val last = host.removeSuffix(".").substringAfterLast('.')
                if (Regex("[0-9]+|0x[0-9a-f]*").matches(last)) {
                    val octets = host.split('.')
                    if (octets.size != 4) return null
                    for (octet in octets) {
                        val number = octet.toIntOrNull() ?: return null
                        if (number !in 0..255 || number.toString() != octet) return null
                    }
                }
                host
            }
            val defaultPort = if (scheme == "https") 443 else 80
            val port = if (uri.port == -1 || uri.port == defaultPort) "" else ":${uri.port}"
            "$scheme://$normalizedHost$port"
        } catch (_: Exception) {
            null
        }
    }

    /** The value inside a staged file, or null when it is not exactly one allowed line. */
    fun valueOf(stage: ByteArray): ByteArray? {
        var end = stage.size
        if (end > 0 && stage[end - 1] == '\n'.code.toByte()) end--
        if (end < MIN_VALUE_CHARS) return null
        for (i in 0 until end) {
            val c = stage[i].toInt() and 0xff
            if (c >= 0x80) return null
        }
        val text = String(stage, 0, end, Charsets.US_ASCII)
        return if (VALUE_RE.matches(text)) stage.copyOf(end) else null
    }

    /**
     * The value already in .env for [name] when every line for it agrees and
     * it passes the same value checks as a staged file; else null. Used by
     * the verify-only path (the staged file is gone). Caller zeroes it.
     */
    fun presentValue(env: ByteArray, name: String): ByteArray? {
        var found: String? = null
        for (raw in String(env, Charsets.UTF_8).split('\n')) {
            val line = raw.trim()
            if (line.isEmpty() || line[0] == '#') continue
            val eq = line.indexOf('=')
            if (eq <= 0) continue
            val key = line.substring(0, eq).trim().removePrefix("export ").trim()
            if (key != name) continue
            var v = line.substring(eq + 1).trim()
            if (v.length >= 2 && ((v[0] == '\'' && v.last() == '\'') || (v[0] == '"' && v.last() == '"'))) {
                v = v.substring(1, v.length - 1)
            }
            if (found != null && found != v) return null
            found = v
        }
        val f = found ?: return null
        if (!f.all { it.code < 0x80 }) return null
        return valueOf(f.toByteArray(Charsets.US_ASCII))
    }

    /** True when [value] is what the request declared (size and sha256, with or without the final newline). */
    fun matchesRequest(value: ByteArray, args: Args, env: ByteArray = byteArrayOf()): Boolean {
        if (value.size == args.expectedBytes) return digestMatches(value, args, env)
        if (value.size + 1 != args.expectedBytes) return false
        val nl = value + byteArrayOf('\n'.code.toByte())
        return try { digestMatches(nl, args, env) } finally { nl.fill(0) }
    }

    /** What .env already says about [name]. */
    sealed class Existing {
        object Absent : Existing()
        object Same : Existing()
        object Different : Existing()
    }

    /**
     * Scans .env the way the executor's parseConfigEnv reads it (trimmed
     * lines, `#` comments, optional `export `, optional '…' / "…" quotes).
     * Any line for [name] whose value is not byte-equal to [value] is
     * [Existing.Different]; never an overwrite.
     */
    fun existing(env: ByteArray, name: String, value: ByteArray): Existing {
        val want = String(value, Charsets.US_ASCII)
        var found: Existing = Existing.Absent
        for (raw in String(env, Charsets.UTF_8).split('\n')) {
            val line = raw.trim()
            if (line.isEmpty() || line[0] == '#') continue
            val eq = line.indexOf('=')
            if (eq <= 0) continue
            val key = line.substring(0, eq).trim().removePrefix("export ").trim()
            if (key != name) continue
            var v = line.substring(eq + 1).trim()
            if (v.length >= 2 && ((v[0] == '\'' && v.last() == '\'') || (v[0] == '"' && v.last() == '"'))) {
                v = v.substring(1, v.length - 1)
            }
            if (v != want) return Existing.Different
            found = Existing.Same
        }
        return found
    }

    /** [env] with `NAME=value\n` appended (a newline first when [env] does not end with one). */
    fun appended(env: ByteArray, name: String, value: ByteArray): ByteArray {
        val sep = if (env.isNotEmpty() && env.last() != '\n'.code.toByte()) byteArrayOf('\n'.code.toByte()) else ByteArray(0)
        return env + sep + "$name=".toByteArray(Charsets.US_ASCII) + value + byteArrayOf('\n'.code.toByte())
    }

    // ── Decision (McpTypedOpConsumer) ─────────────────────────────────────

    /** The facts, read lazily and in order. Implementations must not throw (fail closed inside). */
    interface Steps {
        fun typedOpsOn(): Boolean
        fun epochCurrent(): Boolean
        fun halted(): Boolean
        /** The id of the always-allow rule matching (principal, [OP], `env-secret:<name>`, no bind), or null. */
        fun matchRule(principal: String, name: String): String?
        fun rnLive(): Boolean
    }

    sealed class Outcome {
        data class Refuse(val refusal: McpTypedOpDecision.Refusal, val name: String?) : Outcome()
        /** A rule matched a fully checked request: apply it (re-checked under the consumer's commit lock). */
        data class Execute(val args: Args, val ruleId: String) : Outcome()
        /** No rule, RN live: move the original file into requests/ for the approval tap. */
        data class Handoff(val name: String) : Outcome()
    }

    /**
     * Through the shared stage order (IngressDecision.evaluate). No
     * APPROVE_ALL: the "Skip all approvals" switch never writes a secret; only
     * a per-name always-allow rule (made by a tap on "always allow") or a tap
     * does.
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
            IngressDecision.Stage.EPOCH to { if (!s.epochCurrent()) Outcome.Refuse(REVOKED, args?.name) else null },
            IngressDecision.Stage.STOP_ALL to { if (s.halted()) Outcome.Refuse(HALTED, args?.name) else null },
            IngressDecision.Stage.ALWAYS_ALLOW to {
                val a = args!!
                val ruleId = s.matchRule(req.principal, a.name)
                when {
                    ruleId != null -> Outcome.Execute(a, ruleId)
                    nowMs - req.receivedAtMs <= McpTypedOpDecision.HANDOFF_MAX_AGE_MS && s.rnLive() -> Outcome.Handoff(a.name)
                    else -> Outcome.Refuse(NOT_ATTENDED, a.name)
                }
            },
        )
        return IngressDecision.evaluate(OP, hooks) ?: Outcome.Refuse(NOT_ATTENDED, args?.name)
    }

    // ── Results (the RN bridge's JSON.stringify(ToolResult) shape) ─────────

    fun errorResult(r: McpTypedOpDecision.Refusal): String =
        JSONObject().put("ok", false).put("error", r.message).put("code", r.code).toString()

    /** Verification statuses the helper may report (anything else reads as `unreadable`). */
    val VERIFY_STATUSES: Set<String> = setOf(
        "ok", "tool_failed", "no_tool_call", "empty_result", "timeout", "halted", "codex_failed",
        "codex_missing", "env_missing", "invalid_name", "unreadable", "not_run",
    )

    /**
     * Why a check did not reach `ok` (helper reasons + native ones). A closed
     * list: anything else reads as `unknown`. Keep in step with lib/mcp-env-secret.ts.
     */
    val VERIFY_REASONS: Set<String> = setOf(
        "shim_missing", "config_missing", "server_table_missing", "server_table_unsupported", "server_disabled",
        "server_shape_invalid", "server_url_rejected", "server_auth_unsupported", "model_missing", "run_dir_failed",
        "home_write_failed", "auth_link_failed", "preflight_features_spawn", "preflight_features_exit",
        "preflight_features_timeout", "preflight_features_mismatch", "preflight_mcp_exit", "preflight_mcp_not_json",
        "preflight_mcp_mismatch", "preflight_mcp_timeout", "budget_exhausted", "codex_spawn_failed",
        "codex_exit_nonzero", "halted_file_unreadable", "internal_error",
        "native_extract_failed", "native_helper_write_failed", "native_exec_failed", "native_no_marker", "native_exception",
        "unknown",
    )

    /** What the Codex check saw: counts and up to three short titles, never the value. */
    data class Verification(
        val status: String,
        val toolCalls: Int,
        val completedCalls: Int,
        val resultChars: Int,
        val items: Int?,
        val titles: List<String>,
        val codexExit: Int?,
        val reason: String? = null,
        val exitCode: Int? = null,
        val elapsedMs: Int? = null,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("status", status)
            .put("toolCalls", toolCalls)
            .put("completedCalls", completedCalls)
            .put("resultChars", resultChars)
            .apply { if (items != null) put("items", items) }
            .put("titles", JSONArray(titles))
            .apply { if (codexExit != null) put("codexExit", codexExit) }
            .apply { if (reason != null) put("reason", reason) }
            .apply { if (exitCode != null) put("exitCode", exitCode) }
            .apply { if (elapsedMs != null) put("elapsedMs", elapsedMs) }
    }

    fun notRun(): Verification = Verification("not_run", 0, 0, 0, null, emptyList(), null)

    const val VERIFY_MARKER = "SHELLY_ENV_SECRET_VERIFY "
    private const val MAX_TITLES = 3
    private const val MAX_TITLE_CHARS = 160
    private val UNSAFE_CHARS = Regex("[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u2069\\uFEFF]")

    /**
     * The helper's one marker line rebuilt with fixed fields only. Titles are
     * external data: control characters dropped, capped, and any title that
     * contains [value] (when known) is dropped as well.
     */
    fun parseVerification(stdout: String?, value: ByteArray?): Verification {
        val line = stdout?.split('\n')?.lastOrNull { it.startsWith(VERIFY_MARKER) }
            ?: return Verification("unreadable", 0, 0, 0, null, emptyList(), null, reason = "native_no_marker")
        return try {
            val o = JSONObject(line.substring(VERIFY_MARKER.length))
            val status = (o.opt("status") as? String)?.takeIf { it in VERIFY_STATUSES } ?: "unreadable"
            fun count(k: String): Int = (o.opt(k) as? Number)?.toInt()?.coerceIn(0, 1_000_000) ?: 0
            val items = (o.opt("items") as? Number)?.toInt()?.coerceIn(0, 1_000_000)
            val exit = (o.opt("codexExit") as? Number)?.toInt()
            val reason = (o.opt("reason") as? String)?.let { if (it in VERIFY_REASONS) it else "unknown" }
            val exitCode = (o.opt("exitCode") as? Number)?.toInt()?.takeIf { it in -1..255 }
            val elapsedMs = (o.opt("elapsedMs") as? Number)?.toInt()?.takeIf { it in 0..600_000 }
            val secret = value?.let { String(it, Charsets.US_ASCII) }
            val titles = mutableListOf<String>()
            val arr = o.optJSONArray("titles")
            if (arr != null) {
                for (i in 0 until minOf(arr.length(), MAX_TITLES)) {
                    val t = (arr.opt(i) as? String)?.replace(UNSAFE_CHARS, " ")?.trim()?.take(MAX_TITLE_CHARS) ?: continue
                    if (t.isEmpty() || (secret != null && secret.isNotEmpty() && t.contains(secret))) continue
                    titles.add(t)
                }
            }
            Verification(status, count("toolCalls"), count("completedCalls"), count("resultChars"), items, titles, exit, reason, exitCode, elapsedMs)
        } catch (e: Exception) {
            Verification("unreadable", 0, 0, 0, null, emptyList(), null)
        }
    }

    /** status: `applied`, `already_present` or `verify_only`. */
    fun appliedResult(
        status: String,
        name: String,
        envBytesBefore: Int,
        envBytesAfter: Int,
        stageDeleted: Boolean,
        verification: Verification,
    ): String {
        val data = JSONObject()
            .put("status", status)
            .put("name", name)
            .put("envBytesBefore", envBytesBefore)
            .put("envBytesAfter", envBytesAfter)
            .put("stageDeleted", stageDeleted)
            .put("verification", verification.toJson())
            .put("untrusted", true)
        return JSONObject().put("ok", true).put("data", data).toString()
    }
}
