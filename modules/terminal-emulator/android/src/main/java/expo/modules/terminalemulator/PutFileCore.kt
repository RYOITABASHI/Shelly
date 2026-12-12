package expo.modules.terminalemulator

import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

/**
 * The pure half of the MCP typed op `put_file` (RS-2; fact sheet
 * rs2-fact-sheet.md): a client writes one file inside the home dir or a
 * Shelly-registered repo, given `{path, contentBase64, requestId?}`. No
 * Android dependency, so the JVM test PutFileCoreTest covers it; the shared
 * fixture __tests__/fixtures/mcp-put-file-cases.json pins what must equal the
 * TS mirror (lib/mcp-typed-ops.ts validatePutFileArgs, lib/mcp-put-file.ts).
 * The file system half (real-path resolution, temp file, provenance record,
 * rename) is PutFileStore.
 *
 * Decision (IngressDecision.STAGES[put_file], the existing order): setting →
 * arguments → epoch → STOP-ALL → policy deny (STEP7: the real path is outside
 * the allowed roots, in a control area, a symlink / hard-linked leaf, or its
 * parent is missing) → idempotency (a repeated principal + requestId returns
 * the earlier result) → always-allow rule `filedir:<real parent dir>` → hand
 * off to RN for the tap (attended) or `not_attended` (nobody to ask). No
 * APPROVE_ALL: the content is external input and never gets blanket approval.
 */
object PutFileCore {
    const val OP = IngressDecision.OP_PUT_FILE
    /** Decoded content cap (fact sheet §1). Over it: invalid_params. */
    const val MAX_BYTES = 262_144
    /** 4 * ceil(MAX_BYTES / 3): the longest canonical base64 of MAX_BYTES bytes. */
    const val MAX_BASE64_CHARS = 349_528
    const val MAX_PATH_CHARS = 1024
    /** Cap on the directory in a `filedir:` rule target (fact sheet §4). */
    const val MAX_DIR_CHARS = 512
    const val TARGET_PREFIX = "filedir:"
    /**
     * The signed request file cap for THIS op (the base64 content is inline);
     * every other typed op keeps McpTypedOpConsumer.MAX_REQUEST_BYTES (64 KiB).
     * Same value as PUT_FILE_REQUEST_MAX_BYTES in scripts/shelly-mcp-server.js.
     */
    const val MAX_REQUEST_BYTES = 384 * 1024
    /** A repeated requestId inside this window returns the earlier result (run_agent's window). */
    const val REQUEST_ID_WINDOW_MS = 10 * 60_000L
    /** Remembered results (oldest dropped first). */
    const val MAX_REMEMBERED = 64

    private val REQUEST_ID_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val PRINCIPAL_RE = Regex("^[0-9a-f]{32}$")
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    private val ARG_KEYS = setOf("path", "contentBase64", "requestId")

    /** C0, DEL, C1 and the two Unicode line separators: never in a path or a target. */
    private val BAD_PATH_CHAR = Regex("[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]")

    /**
     * `filedir:<canonical absolute dir>`, the dir at most 512 characters.
     * KEEP IN SYNC: PUT_FILE_TARGET_RE in lib/mcp-put-file.ts and
     * McpAlwaysAllowStore TARGET_RES (same source text).
     */
    const val TARGET_RE_SRC = "^filedir:(?=/.{0,511}\$)(?:/(?!\\.\\.?(?:/|\$))[^/\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]+)+\$"
    val TARGET_RE = Regex(TARGET_RE_SRC)

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    // ── Arguments ─────────────────────────────────────────────────────────

    class Args(val path: String, val content: ByteArray, val sha256: String, val requestId: String?) {
        val bytes: Int get() = content.size
    }

    const val PATH_MESSAGE = "path must be a canonical absolute file path (no empty, . or .. segments, no trailing slash, no control characters, at most $MAX_PATH_CHARS characters)"
    const val BASE64_MESSAGE = "contentBase64 must be standard base64 with padding (canonical)"
    const val TOO_LARGE_MESSAGE = "the content is larger than $MAX_BYTES bytes once decoded"
    const val REQUEST_ID_MESSAGE = "requestId must match ^[A-Za-z0-9_-]{8,64}$"

    private fun bad(m: String) = McpTypedOpDecision.Refusal("invalid_params", m)

    /**
     * An absolute path in canonical form: starts with `/`, is not `/`, no empty
     * / `.` / `..` segment (so no trailing slash and no `//`), no character of
     * [BAD_PATH_CHAR], at most [max] UTF-16 units. Lexical only.
     */
    fun isCanonicalAbsolute(p: String, max: Int): Boolean {
        if (p.isEmpty() || p.length > max || !p.startsWith("/") || p == "/") return false
        if (BAD_PATH_CHAR.containsMatchIn(p)) return false
        return p.substring(1).split("/").none { it.isEmpty() || it == "." || it == ".." }
    }

    /**
     * KEEP IN SYNC: validatePutFileArgs in lib/mcp-typed-ops.ts (same order,
     * same messages). Unknown key → path → contentBase64 (length cap, canonical
     * base64, decoded cap) → requestId. Returns [Args] or a Refusal. Never throws.
     */
    fun validate(args: JSONObject): Any /* Args | McpTypedOpDecision.Refusal */ {
        try {
            val it = args.keys()
            while (it.hasNext()) {
                val k = it.next()
                if (k !in ARG_KEYS) return bad("unknown argument: ${k.take(40)}")
            }
            val path = args.opt("path") as? String ?: return bad(PATH_MESSAGE)
            if (!isCanonicalAbsolute(path, MAX_PATH_CHARS)) return bad(PATH_MESSAGE)
            val b64 = args.opt("contentBase64") as? String ?: return bad(BASE64_MESSAGE)
            if (b64.length > MAX_BASE64_CHARS) return bad(TOO_LARGE_MESSAGE)
            val content = decodeBase64Strict(b64) ?: return bad(BASE64_MESSAGE)
            if (content.size > MAX_BYTES) return bad(TOO_LARGE_MESSAGE)
            val rawReq = if (args.has("requestId")) args.opt("requestId") else null
            var requestId: String? = null
            if (rawReq != null) {
                val r = rawReq as? String
                if (r == null || !REQUEST_ID_RE.matches(r)) return bad(REQUEST_ID_MESSAGE)
                requestId = r
            }
            return Args(path, content, sha256Hex(content), requestId)
        } catch (e: Exception) {
            return bad("invalid arguments")
        }
    }

    private fun b64Value(c: Char): Int = when (c) {
        in 'A'..'Z' -> c - 'A'
        in 'a'..'z' -> c - 'a' + 26
        in '0'..'9' -> c - '0' + 52
        '+' -> 62
        '/' -> 63
        else -> -1
    }

    /**
     * RFC 4648 §4 base64, strictly: length a multiple of 4, `=` only as the
     * last one or two characters, no whitespace, and the unused bits of the
     * last group zero (so each byte string has exactly one accepted spelling).
     * Null otherwise. KEEP IN SYNC: decodeBase64Strict in lib/mcp-typed-ops.ts.
     */
    fun decodeBase64Strict(s: String): ByteArray? {
        if (s.length % 4 != 0) return null
        if (s.isEmpty()) return ByteArray(0)
        val pad = when {
            s.endsWith("==") -> 2
            s.endsWith("=") -> 1
            else -> 0
        }
        val out = ByteArray(s.length / 4 * 3 - pad)
        var o = 0
        var i = 0
        val v = IntArray(4)
        while (i < s.length) {
            val last = i + 4 == s.length
            for (k in 0 until 4) {
                val ch = s[i + k]
                if (ch == '=') {
                    if (!last || k < 4 - pad) return null
                    v[k] = 0
                } else {
                    if (last && k >= 4 - pad) return null
                    val x = b64Value(ch)
                    if (x < 0) return null
                    v[k] = x
                }
            }
            if (last && pad == 2 && (v[1] and 0x0f) != 0) return null
            if (last && pad == 1 && (v[2] and 0x03) != 0) return null
            val n = (v[0] shl 18) or (v[1] shl 12) or (v[2] shl 6) or v[3]
            out[o++] = (n shr 16).toByte()
            if (!(last && pad == 2)) out[o++] = (n shr 8).toByte()
            if (!(last && pad >= 1)) out[o++] = n.toByte()
            i += 4
        }
        return out
    }

    // ── Rule target (filedir:, non-recursive) ─────────────────────────────

    fun parentOf(p: String): String {
        val i = p.lastIndexOf('/')
        return if (i <= 0) "/" else p.substring(0, i)
    }

    /** `filedir:<dir>` for a canonical [dir] of at most [MAX_DIR_CHARS]; null otherwise (no rule can name it). */
    fun filedirTarget(dir: String): String? {
        if (!isCanonicalAbsolute(dir, MAX_DIR_CHARS)) return null
        val t = TARGET_PREFIX + dir
        return if (TARGET_RE.matches(t)) t else null
    }

    /**
     * The one rule target a write to [realPath] (already resolved: symlinks
     * followed) can match: its REAL parent directory. A rule therefore covers
     * the files directly in that directory and nothing below it.
     */
    fun ruleTargetForRealPath(realPath: String): String? =
        if (!isCanonicalAbsolute(realPath, Int.MAX_VALUE)) null else filedirTarget(parentOf(realPath))

    // ── Control areas (always refused, rule or not) ───────────────────────

    /** The stand-in for the home dir (lib/mcp-ingress-gate.ts GATE_HOME). */
    const val GATE_HOME = "/home/user"

    fun within(root: String, target: String): Boolean {
        if (root.isEmpty()) return false
        val r = if (root == "/") "" else root.trimEnd('/')
        return target == r || target.startsWith("$r/")
    }

    /** [h] and its /data/user/0 ↔ /data/data alias (lib/mcp-ingress-gate.ts homeAliases), longest first. */
    fun homeAliases(h0: String?): List<String> {
        val h = h0?.trimEnd('/') ?: return emptyList()
        if (!h.startsWith("/")) return emptyList()
        val out = linkedSetOf(h)
        Regex("^/data/user/0/(.+)$").find(h)?.let { out.add("/data/data/${it.groupValues[1]}") }
        Regex("^/data/data/(.+)$").find(h)?.let { out.add("/data/user/0/${it.groupValues[1]}") }
        return out.sortedByDescending { it.length }
    }

    /** The app's private data dir for a home of the form `<data dir>/files/home`, else null. */
    fun appDataDirOf(home: String): String? =
        if (home.endsWith("/files/home") && home.length > "/files/home".length + 1) home.removeSuffix("/files/home") else null

    /**
     * The reason [paths] (the path as sent and its real path) touch a Shelly
     * control area, or null. Checked whatever rule exists. Structural:
     * `<home>/.shelly/agents/…`, `<home>/.shelly-mcp-queue/…`, and the app's
     * private data dir outside the home (shared_prefs, no_backup, databases,
     * …). Lexical, on the path with the home shown as [GATE_HOME] (the gate's
     * view; the real home has `.shelly` in the package name): any mention of
     * the MCP queue, `shared_prefs`, the agent policy prefs, `.shelly` together
     * with `agents`, or a `policy.json` / `roles.json` leaf next to `.shelly` /
     * `agents`. Deliberately wider than the write_file gate's word-boundary
     * regexes (plain substrings, so TS and Kotlin agree without \b), never
     * narrower. KEEP IN SYNC: putFileControlAreaReason in lib/mcp-put-file.ts.
     */
    fun controlAreaReason(paths: List<String>, home: String, homeReal: String?): String? {
        val homes = (homeAliases(home) + homeAliases(homeReal)).distinct().sortedByDescending { it.length }
        for (p in paths) {
            for (h in homes) {
                if (within("$h/.shelly/agents", p)) return "agents_dir"
                if (within("$h/.shelly-mcp-queue", p)) return "mcp_queue"
                val app = appDataDirOf(h)
                if (app != null && within(app, p) && !within(h, p)) return "app_private"
            }
            var mapped = p
            for (h in homes) {
                if (mapped == h || mapped.startsWith("$h/")) {
                    mapped = GATE_HOME + mapped.substring(h.length)
                    break
                }
            }
            if (mapped.contains(".shelly-mcp-queue")) return "mcp_queue"
            if (mapped.contains("shared_prefs") || mapped.contains("shelly_agent_policy")) return "app_prefs"
            if (mapped.contains(".shelly") && mapped.contains("agents")) return "agents_dir"
            val leaf = mapped.substring(mapped.lastIndexOf('/') + 1)
            if ((leaf.startsWith("policy.json") || leaf.startsWith("roles.json")) &&
                (mapped.contains(".shelly") || mapped.contains("agents"))
            ) return "policy_file"
        }
        return null
    }

    // ── Refusals ──────────────────────────────────────────────────────────

    val DISABLED = McpTypedOpDecision.Refusal("disabled", McpTypedOpDecision.TYPED_OPS_DISABLED_MESSAGE)
    val REVOKED = McpTypedOpDecision.Refusal("revoked", "cancelled: the MCP token is no longer valid")
    val HALTED = McpTypedOpDecision.Refusal("halted", "all agents are stopped (STOP-ALL is on); nothing was written")
    val CONTROL_AREA = McpTypedOpDecision.Refusal("policy_denied", "refused: the target is in a Shelly control area (agents config, MCP queue or app settings)")
    val PARENT_MISSING = McpTypedOpDecision.Refusal("invalid_params", "the parent directory does not exist; put_file does not create directories")
    val REQUEST_ID_REUSED = McpTypedOpDecision.Refusal("invalid_params", "requestId was already used for another write")
    val NOT_ATTENDED = McpTypedOpDecision.Refusal(
        "not_attended",
        "Shelly is not in the foreground on the phone and no always-allow rule matches put_file for this directory; nobody can approve this now",
    )
    val EXPIRED = McpTypedOpDecision.Refusal("approval_timeout", "the request expired before the file could be written")
    val TARGET_CHANGED = McpTypedOpDecision.Refusal("target_changed", "the target or the always-allow rule changed before the write; call put_file again")
    /** The temp file could not be written: no record, nothing visible. */
    val WRITE_FAILED = McpTypedOpDecision.Refusal("write_failed", "the file could not be written; nothing changed")
    /** The provenance record could not be written: the temp file was removed, nothing visible. */
    val AUDIT_FAILED = McpTypedOpDecision.Refusal("audit_failed", "the file was not written: its provenance record could not be written")
    /** The record was written but the final rename failed: nothing visible, the record stays (record-only). */
    val STORE_FAILED = McpTypedOpDecision.Refusal("store_failed", "the file could not be made visible (rename failed); its provenance record remains")
    /** The idempotency record could not be saved before the write became visible: nothing was written, so a retry is safe. A write is never reported successful with its requestId idempotency silently weakened. */
    val REMEMBER_FAILED = McpTypedOpDecision.Refusal("store_failed", "the request result could not be recorded, so nothing was written; a retry with the same requestId is safe")
    /** The idempotency record store exists but cannot be read or decoded: a requestId call refuses rather than treat lost records as no records. */
    val STORE_UNREADABLE = McpTypedOpDecision.Refusal("store_failed", "the request record store is unreadable; put_file with a requestId is refused")

    fun policyDenied(message: String) = McpTypedOpDecision.Refusal("policy_denied", message)

    // ── Decision ──────────────────────────────────────────────────────────

    /** Where the write would land: the real path, its hash and its rule target (null: no rule can name the dir). */
    data class Resolved(val realPath: String, val pathSha256: String, val target: String?)

    /**
     * Where a write to [path] would land, against an [McpRawToolDecision.Fs]
     * port (PutFileStore.resolve passes the device's; PutFileCoreTest a fake).
     * The write_file gate's real-path check (McpRawToolDecision.resolveWriteTarget:
     * roots after symlinks, symlink leaf, hard-linked leaf, dangling links),
     * then the parent must exist (no mkdir), then the control areas on the
     * path as sent and the real path. [Resolved] or a Refusal.
     */
    fun resolveWith(home: String, path: String, roots: List<String>, fs: McpRawToolDecision.Fs): Any {
        if (!isCanonicalAbsolute(path, MAX_PATH_CHARS)) return bad(PATH_MESSAGE)
        // Before touching the file system: a control-area path is refused as sent.
        if (controlAreaReason(listOf(path), home, null) != null) return CONTROL_AREA
        val t = McpRawToolDecision.resolveWriteTarget(path, roots, fs)
        if (t is McpRawToolDecision.Target.Err) return policyDenied(t.error)
        val realPath = (t as McpRawToolDecision.Target.Ok).realPath
        val parent = parentOf(path)
        if (fs.lstat(parent) == null || !fs.isDirFollow(parent)) return PARENT_MISSING
        val realParent = fs.realPath(parent) ?: return policyDenied("could not resolve the path")
        if (parentOf(realPath) != realParent) return policyDenied("could not resolve the path")
        if (controlAreaReason(listOf(path, realPath), home, fs.realPath(home)) != null) return CONTROL_AREA
        return Resolved(realPath, sha256Hex(realPath.toByteArray(Charsets.UTF_8)), ruleTargetForRealPath(realPath))
    }

    /** One remembered result (principal + requestId → what was written). No path, no content.
     *  [landed] is true only after the rename that made the write visible succeeded: an entry
     *  is saved BEFORE the rename (so a retry can always be answered or refused), and an
     *  unlanded entry never answers a retry — the write is done again instead. */
    data class Remembered(val principal: String, val requestId: String, val pathSha256: String, val sha256: String, val bytes: Int, val at: Long, val landed: Boolean = false)

    /** The facts, read lazily and in order. Implementations must not throw (fail closed inside). */
    interface Steps {
        fun typedOpsOn(): Boolean
        fun epochCurrent(): Boolean
        fun halted(): Boolean
        /** PutFileStore.resolve: [Resolved] or a Refusal (policy_denied / invalid_params). */
        fun resolve(path: String): Any
        fun existing(principal: String, requestId: String): Remembered?
        /** True only when the remembered write is known to have landed (its rename succeeded) and its recorded bytes are still on disk at [realPath]. An entry that fails this check never answers a retry; the request falls through and writes again. */
        fun landed(r: Remembered, realPath: String): Boolean
        /** The id of the rule matching (principal, put_file, [target], no bind), or null. */
        fun matchRule(principal: String, target: String): String?
        fun rnLive(): Boolean
    }

    sealed class Outcome {
        data class Refuse(val refusal: McpTypedOpDecision.Refusal) : Outcome()
        /** A repeated requestId for the same write: answer with the earlier result, write nothing. */
        data class Existing(val remembered: Remembered) : Outcome()
        /** A rule matched a fully checked request: write (re-checked by the consumer and the store). */
        class Execute(val args: Args, val resolved: Resolved, val ruleId: String) : Outcome()
        /** No rule, RN live: move the original file into requests/ for the approval tap. */
        object Handoff : Outcome()
    }

    /** The earlier result for [args] / [resolved], or the reuse refusal when it named another write. */
    fun idempotent(r: Remembered, args: Args, resolved: Resolved): Outcome =
        if (r.pathSha256 == resolved.pathSha256 && r.sha256 == args.sha256 && r.bytes == args.bytes) {
            Outcome.Existing(r)
        } else {
            Outcome.Refuse(REQUEST_ID_REUSED)
        }

    /**
     * Store-side landing check for a remembered entry: it answers a retry
     * only when the write it names is still on disk with the recorded hash.
     * [onDiskSha256] is the hash of the file at the remembered path, or null
     * when no readable file is there (never landed, deleted, or replaced by
     * something unreadable) — the store then writes again instead of
     * answering for bytes that are not there.
     */
    fun landedOnDisk(r: Remembered, onDiskSha256: String?): Boolean =
        onDiskSha256 != null && onDiskSha256 == r.sha256

    /** What a retry with a remembered entry does: answer the earlier result, or write again. */
    enum class RetryAction { ANSWER_EXISTING, WRITE_AGAIN }

    /**
     * The retry decision for an entry whose request identity already matched
     * ([idempotent] returned Existing): answer only when the entry's rename
     * is known to have succeeded ([Remembered.landed]) AND the recorded
     * bytes are still on disk. An unlanded entry never answers — not even
     * when a file with identical bytes happens to sit at the path, because
     * those bytes are not the recorded write.
     */
    fun retryAction(r: Remembered, onDiskSha256: String?): RetryAction =
        if (r.landed && landedOnDisk(r, onDiskSha256)) RetryAction.ANSWER_EXISTING else RetryAction.WRITE_AGAIN

    /** put_file through the shared stage order (IngressDecision.evaluate). */
    fun decide(req: McpTypedOpDecision.Request, s: Steps, nowMs: Long): Outcome {
        var args: Args? = null
        var resolved: Resolved? = null
        val hooks: Map<IngressDecision.Stage, () -> Outcome?> = mapOf(
            IngressDecision.Stage.SETTING to { if (!s.typedOpsOn()) Outcome.Refuse(DISABLED) else null },
            IngressDecision.Stage.ARGS to {
                if (req.tool != OP) {
                    Outcome.Refuse(bad("unknown tool: ${req.tool.take(40)}"))
                } else {
                    when (val v = validate(req.args)) {
                        is Args -> { args = v; null }
                        is McpTypedOpDecision.Refusal -> Outcome.Refuse(v)
                        else -> Outcome.Refuse(bad("invalid arguments"))
                    }
                }
            },
            IngressDecision.Stage.EPOCH to { if (!s.epochCurrent()) Outcome.Refuse(REVOKED) else null },
            IngressDecision.Stage.STOP_ALL to { if (s.halted()) Outcome.Refuse(HALTED) else null },
            // The policy deny stage: roots, control areas, symlink / hard-linked leaf, missing parent.
            IngressDecision.Stage.STEP7 to {
                when (val r = s.resolve(args!!.path)) {
                    is Resolved -> { resolved = r; null }
                    is McpTypedOpDecision.Refusal -> Outcome.Refuse(r)
                    else -> Outcome.Refuse(policyDenied("could not resolve the path"))
                }
            },
            IngressDecision.Stage.IDEMPOTENT to {
                val requestId = args!!.requestId
                val prior = if (requestId != null) s.existing(req.principal, requestId) else null
                if (prior != null) {
                    when (val o = idempotent(prior, args!!, resolved!!)) {
                        // Content identity alone never answers: the entry must also be
                        // known landed with its bytes still on disk (retryAction's rule,
                        // read through the steps). Otherwise fall through and write again.
                        is Outcome.Existing -> if (s.landed(prior, resolved!!.realPath)) o else null
                        else -> o
                    }
                } else {
                    null
                }
            },
            IngressDecision.Stage.ALWAYS_ALLOW to {
                val target = resolved!!.target
                val ruleId = if (target != null) s.matchRule(req.principal, target) else null
                when {
                    ruleId != null -> Outcome.Execute(args!!, resolved!!, ruleId)
                    nowMs - req.receivedAtMs <= McpTypedOpDecision.HANDOFF_MAX_AGE_MS && s.rnLive() -> Outcome.Handoff
                    else -> Outcome.Refuse(NOT_ATTENDED)
                }
            },
        )
        return IngressDecision.evaluate(OP, hooks) ?: Outcome.Refuse(NOT_ATTENDED)
    }

    // ── The write order (record-or-refuse; fact sheet §5) ─────────────────

    /** The file-system steps of one write (PutFileStore implements them on the device). */
    interface WriteSteps {
        /** (1) Create, write and fsync the temp file in the target directory (never the final name). */
        fun writeTemp(): Boolean
        /** Everything the write relies on, re-checked (STOP-ALL, deadline, caller, same real path / dir / leaf); null = unchanged. */
        fun stillSame(): McpTypedOpDecision.Refusal?
        /** (2) The RS-1 provenance line; true only when it was written. */
        fun record(): Boolean
        /** (3) The durable idempotency record for a requestId call, saved BEFORE the write becomes visible; true when no record is needed or it was saved. */
        fun remember(): Boolean
        /** (4) Rename the temp file over the final name (the only step that makes the write visible). */
        fun publish(): Boolean
        /** (5) Best-effort: mark the idempotency entry as landed after a successful rename. A failure here never fails the call — an unlanded entry only ever costs a retry a re-write, never a wrong answer. */
        fun markLanded()
        /** Remove the temp file (no-op when there is none). */
        fun discardTemp()
    }

    /**
     * The fixed order: temp file → re-check → provenance record → re-check →
     * idempotency record → rename. A provenance record that is not written
     * discards the temp file and refuses (`audit_failed`): [WriteSteps.publish]
     * is never reached, so nothing becomes visible without a record. The
     * idempotency record is durable BEFORE the rename, so a requestId retry
     * can always be answered or refused from the record; if it cannot be
     * saved, the temp file is discarded and the call refuses
     * ([REMEMBER_FAILED]) — a write is never reported successful with its
     * idempotency silently weakened. A failed rename is `store_failed` (both
     * records stay; the retry finds the entry, sees the write never landed,
     * and writes again). Null = written and visible.
     */
    fun runWrite(s: WriteSteps): McpTypedOpDecision.Refusal? {
        if (!s.writeTemp()) {
            s.discardTemp()
            return WRITE_FAILED
        }
        s.stillSame()?.let { s.discardTemp(); return it }
        if (!s.record()) {
            s.discardTemp()
            return AUDIT_FAILED
        }
        s.stillSame()?.let { s.discardTemp(); return it }
        if (!s.remember()) {
            s.discardTemp()
            return REMEMBER_FAILED
        }
        if (!s.publish()) {
            s.discardTemp()
            return STORE_FAILED
        }
        // Best-effort by contract: a failure (or an exception) here never turns a
        // visible, recorded write into a failure answer.
        runCatching { s.markLanded() }
        return null
    }

    // ── Results (the RN bridge's JSON.stringify(ToolResult) shape) ─────────

    fun errorResult(r: McpTypedOpDecision.Refusal): String = JSONObject().put("ok", false).put("error", r.message).put("code", r.code).toString()

    /** Success: no path (only its hash), no content. */
    fun writtenResult(pathSha256: String, sha256: String, bytes: Int, requestId: String?, existing: Boolean): String {
        val data = JSONObject().put("pathSha256", pathSha256).put("sha256", sha256).put("bytes", bytes)
        if (requestId != null) data.put("requestId", requestId)
        if (existing) data.put("existing", true)
        return JSONObject().put("ok", true).put("data", data).toString()
    }

    // ── Remembered results (PutFileStore's idempotency file) ──────────────

    /** Entries still inside the window, newest last, at most [MAX_REMEMBERED]. */
    fun prune(entries: List<Remembered>, nowMs: Long): List<Remembered> =
        entries.filter { nowMs - it.at in 0..REQUEST_ID_WINDOW_MS }.sortedBy { it.at }.takeLast(MAX_REMEMBERED)

    fun find(entries: List<Remembered>, principal: String, requestId: String, nowMs: Long): Remembered? =
        prune(entries, nowMs).lastOrNull { it.principal == principal && it.requestId == requestId }

    fun encodeRemembered(entries: List<Remembered>): String {
        val arr = JSONArray()
        for (e in entries) {
            arr.put(JSONObject().put("p", e.principal).put("r", e.requestId).put("ps", e.pathSha256)
                .put("s", e.sha256).put("b", e.bytes).put("at", e.at).put("l", if (e.landed) 1 else 0))
        }
        return JSONObject().put("v", 1).put("entries", arr).toString()
    }

    /** Strict; null when anything is off (the caller then treats it as empty). */
    fun decodeRemembered(text: String): List<Remembered>? {
        try {
            val o = JSONObject(text)
            val arr = o.opt("entries") as? JSONArray ?: return null
            if (o.opt("v") != 1 || arr.length() > MAX_REMEMBERED) return null
            val out = ArrayList<Remembered>()
            for (i in 0 until arr.length()) {
                val e = arr.get(i) as? JSONObject ?: return null
                val p = e.opt("p") as? String ?: return null
                val r = e.opt("r") as? String ?: return null
                val ps = e.opt("ps") as? String ?: return null
                val s = e.opt("s") as? String ?: return null
                val b = (e.opt("b") as? Number)?.toLong() ?: return null
                val at = (e.opt("at") as? Number)?.toLong() ?: return null
                if (!PRINCIPAL_RE.matches(p) || !REQUEST_ID_RE.matches(r) || !SHA256_RE.matches(ps) || !SHA256_RE.matches(s)) return null
                if (b !in 0L..MAX_BYTES.toLong() || at <= 0L) return null
                // A missing "l" reads as not landed (the conservative direction: a retry rewrites).
                val landed = (e.opt("l") as? Number)?.toInt() == 1
                out.add(Remembered(p, r, ps, s, b.toInt(), at, landed))
            }
            return out
        } catch (e: Exception) {
            return null
        }
    }
}
