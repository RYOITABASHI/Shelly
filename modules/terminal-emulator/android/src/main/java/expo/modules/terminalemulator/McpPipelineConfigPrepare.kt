package expo.modules.terminalemulator

import java.text.Normalizer
import java.util.ArrayDeque
import java.util.regex.Pattern
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/** Validation and snapshot construction for update_pipeline_config. */
internal object McpPipelineConfigPrepare {
    data class Expected(val bytes: Int, val sha256: String)

    data class Read(val sha256: String? = null, val text: String? = null, val error: String? = null)

    private const val MAX_FILE_BYTES = 262144
    private const val MAX_REBUILD_PAIRS = 33
    private val stagedPathPattern = Regex("/sdcard/Download/[A-Za-z0-9][A-Za-z0-9._-]*\\.json")
    private val digestPattern = Regex("[0-9a-f]{64}")
    private val agentIdPattern = Regex("[A-Za-z0-9_-]{1,128}")
    private val storageAlias = Regex("^/storage/(?:emulated/0|self/primary)(?=/|$)")
    private val readerErrors = mapOf(
        "staged_missing" to "staged config is missing or is not a regular, non-symlink file",
        "size_mismatch" to "staged config size does not match expectedBytes",
        "digest_mismatch" to "staged config digest does not match expectedSha256",
        "invalid_config" to "staged config is invalid",
        "invalid_current" to "current config could not be read or parsed",
        "current_changed" to "current config changed while waiting for approval",
        "node_unavailable" to "Node.js is unavailable",
        "verify_failed" to "could not verify the config paths or temporary copy",
        "syntax_error" to "temporary config failed the JSON syntax check",
        "backup_failed" to "could not back up the previous config",
        "timeout" to "timed out: the result window expired before the update could be applied",
    )
    private val researchFields = listOf("fetchSources", "engines", "materials", "prompt")

    fun prepare(
        args: JSONObject,
        home: String,
        resultDeadlineMs: Long,
        readConfig: (path: String, parentCheck: String, staged: Expected?) -> Read,
        getSettings: () -> JSONObject,
        isRevoked: () -> Boolean = { false },
        isExpired: () -> Boolean = { false },
    ): JSONObject {
        val stagedPath = args.opt("stagedPath") as? String
        if (stagedPath == null || !stagedPathPattern.matches(stagedPath) || ".." in stagedPath) {
            return refusal("invalid_path", "stagedPath must name a .json file directly under /sdcard/Download")
        }
        val expectedSha256 = args.opt("expectedSha256") as? String
        if (expectedSha256 == null || !digestPattern.matches(expectedSha256)) {
            return refusal("invalid_digest", "expectedSha256 must be 64 lowercase hex digits")
        }
        val size = (args.opt("expectedBytes") as? Number)?.toDouble()
        if (size == null || size !in 1.0..MAX_FILE_BYTES.toDouble() || size % 1.0 != 0.0) {
            return refusal("invalid_size", "expectedBytes must be an integer from 1 to $MAX_FILE_BYTES")
        }
        val expectedBytes = size.toInt()
        val rebuild = args.optJSONArray("rebuild")
            ?: return refusal("invalid_rebuild", "rebuild must be an array of agentId and pipelineId pairs")
        if (rebuild.length() > MAX_REBUILD_PAIRS) {
            return refusal("invalid_rebuild", "rebuild must contain at most $MAX_REBUILD_PAIRS pairs")
        }

        if (isExpired()) return interruption("timeout")
        val staged = readConfig(stagedPath, "[ -L /sdcard/Download ]", Expected(expectedBytes, expectedSha256))
        if (isRevoked()) return interruption("revoked")
        if (isExpired()) return interruption("timeout")
        staged.error?.let { return readerRefusal(it) }
        if (staged.sha256 != expectedSha256) return nativeError()
        val next = parseConfig(staged.text) ?: return readerRefusal("invalid_config")
        val settings = getSettings()
        val vault = outputRoot(settings, "agentVaultPath", "/sdcard/Documents/ObsidianVault", home)
        val custom = outputRoot(settings, "agentCustomPath", "$home/agent-output", home)
        val rebuildPairs = JSONArray()
        val rebuilds = JSONArray()
        for (i in 0 until rebuild.length()) {
            val pair = rebuild.optJSONObject(i)
            val agentId = pair?.opt("agentId") as? String
            val pipelineId = pair?.opt("pipelineId") as? String
            val config = pipelineId?.let(next::get)
            if (agentId == null || !agentIdPattern.matches(agentId) || pipelineId == null || config == null) {
                return refusal("invalid_rebuild", "each rebuild must pair a valid agent id with a pipeline or digest in the new config")
            }
            val folder = canonicalFolder(config.getString("outputFolder"))
            val digest = pipelineId == "digest"
            val vaultOnly = digest || config.opt("queue") == true
            if (!inside(folder, vault) && (vaultOnly || !inside(folder, custom))) {
                return refusal("invalid_rebuild", "the requested pipeline output folder is outside the configured roots")
            }
            val preset = if (digest) McpPipelineConfigPresets.digest(config) else McpPipelineConfigPresets.pipeline(config)
            rebuildPairs.put(JSONObject().put("agentId", agentId).put("pipelineId", pipelineId))
            rebuilds.put(JSONObject().put("agentId", agentId).put("preset", preset))
        }

        val shelly = "$home/.shelly"
        val agents = "$shelly/agents"
        val target = "$agents/article-pipelines.json"
        val targetCheck = listOf(shelly, agents, target, "$target.new", "$target.bak").joinToString(" || ") {
            "[ -L ${McpRawToolDecision.shellQuote(it)} ]"
        }
        val old = readConfig(target, targetCheck, null)
        if (isRevoked()) return interruption("revoked")
        if (isExpired()) return interruption("timeout")
        old.error?.let { return readerRefusal(it) }
        val previous = if (old.text == null) emptyMap() else {
            parseConfig(old.text) ?: return readerRefusal("invalid_current")
        }

        val changedIds = (next.keys + previous.keys).filter { !sameJson(next[it], previous[it]) }
        val webSearchChangedIds = next.keys.filter { id ->
            if (id == "digest") return@filter false
            val entry = next.getValue(id)
            val research = entry.getJSONObject("instructions").opt("research")
            val prior = previous[id] ?: return@filter (research != null)
            id in changedIds && (
                !sameJson(research, prior.getJSONObject("instructions").opt("research")) ||
                    researchFields.any { !sameJson(entry.opt(it), prior.opt(it)) }
                )
        }

        val snapshot = JSONObject()
            .put("stagedPath", stagedPath)
            .put("expectedSha256", expectedSha256)
            .put("expectedBytes", expectedBytes)
            .put("target", target)
            .put("targetCheck", targetCheck)
            .put("previousSha256", old.sha256 ?: JSONObject.NULL)
            .put("changedPipelineIds", JSONArray(changedIds))
            .put("webSearchChangedPipelineIds", JSONArray(webSearchChangedIds))
            .put("rebuildPairs", rebuildPairs)
            .put("rebuilds", rebuilds)
            .put("resultDeadlineMs", resultDeadlineMs)
        return JSONObject().put("ok", true).put("snapshot", snapshot)
    }

    private fun refusal(code: String, message: String) =
        JSONObject().put("ok", false).put("code", code).put("error", message)

    private fun nativeError() = refusal("native_error", "could not update the article pipeline config")

    private fun readerRefusal(code: String) = readerErrors[code]?.let { refusal(code, it) } ?: nativeError()

    private fun interruption(reason: String) = JSONObject().put("ok", false).put("interruption", reason)

    private fun outputRoot(settings: JSONObject, key: String, fallback: String, home: String): String {
        val path = (settings.opt(key) as? String ?: "").trim(::isJsWhitespace).ifEmpty { fallback }
        val expanded = if (path == "~" || path.startsWith("~/")) home + path.substring(1) else path
        return canonicalFolder(expanded)
    }

    private fun canonicalFolder(path: String) = storageAlias.replaceFirst(path, "/sdcard").trimEnd('/')

    private fun inside(folder: String, root: String) =
        root.isNotEmpty() && (folder == root || folder.startsWith("$root/"))

    private fun isJsWhitespace(c: Char): Boolean = c in '\u0009'..'\u000D' ||
        c == ' ' || c == '\u00A0' || c == '\u1680' || c in '\u2000'..'\u200A' ||
        c == '\u2028' || c == '\u2029' || c == '\u202F' || c == '\u205F' || c == '\u3000' || c == '\uFEFF'

    private fun parseConfig(text: String?): Map<String, JSONObject>? {
        val file = text?.let { ConfigJson(it).parse() } ?: return null
        if (!validateFile(file)) return null
        val pipelines = file.getJSONArray("pipelines")
        val configs = linkedMapOf<String, JSONObject>()
        for (i in 0 until pipelines.length()) {
            val pipeline = pipelines.getJSONObject(i)
            configs[pipeline.getString("id")] = pipeline
        }
        file.optJSONObject("digest")?.let { configs["digest"] = it }
        return configs
    }

    // canonicalJson compares object keys without regard to order, arrays in order,
    // and numbers as JS doubles. It serializes both absent values and null as null.
    private fun sameJson(left: Any?, right: Any?): Boolean {
        val pending = ArrayDeque<Pair<Any?, Any?>>()
        pending.add(left to right)
        while (pending.isNotEmpty()) {
            val (a, b) = pending.removeLast()
            when {
                a === b -> Unit
                a == null || a === JSONObject.NULL -> if (b != null && b !== JSONObject.NULL) return false
                a is Number -> if (b !is Number || a.toDouble() != b.toDouble()) return false
                a is JSONObject -> {
                    if (b !is JSONObject || a.length() != b.length()) return false
                    for (key in a.keys()) {
                        if (!b.has(key)) return false
                        pending.add(a.opt(key) to b.opt(key))
                    }
                }
                a is JSONArray -> {
                    if (b !is JSONArray || a.length() != b.length()) return false
                    for (i in 0 until a.length()) pending.add(a.opt(i) to b.opt(i))
                }
                a != b -> return false
            }
        }
        return true
    }

    // org.json accepts non-JSON syntax on Android and rejects duplicate keys on
    // the JVM. Use the same grammar and last-key-wins rule as JSON.parse.
    private class ConfigJson(text: String) {
        private class Frame(val container: Any, var first: Boolean = true)

        private val tokens = jsonToken.matcher(text)
        private val pending = ArrayDeque<Frame>()
        private var cursor = 0
        private var token: String? = null

        private fun advance() {
            if (cursor == tokens.regionEnd()) {
                token = null
                return
            }
            tokens.region(cursor, tokens.regionEnd())
            if (!tokens.lookingAt()) throw InvalidJson()
            token = tokens.group(1)
            cursor = tokens.end()
            if (token == null && cursor != tokens.regionEnd()) throw InvalidJson()
        }

        private fun readString(): String {
            val value = token?.takeIf { it.startsWith('"') } ?: throw InvalidJson()
            advance()
            return JSONTokener(value).nextValue() as String
        }

        private fun readValue(): Any {
            val value = token ?: throw InvalidJson()
            return when (value) {
                "{" -> JSONObject().also { pending.add(Frame(it)); advance() }
                "[" -> JSONArray().also { pending.add(Frame(it)); advance() }
                "true" -> true.also { advance() }
                "false" -> false.also { advance() }
                "null" -> JSONObject.NULL.also { advance() }
                else -> {
                    if (value.startsWith('"')) return readString()
                    val number = value.toDoubleOrNull() ?: throw InvalidJson()
                    advance()
                    // Non-finite JS numbers have the JSON representation null.
                    if (number.isFinite()) number else JSONObject.NULL
                }
            }
        }

        fun parse(): JSONObject? = try {
            advance()
            val root = readValue() as? JSONObject ?: throw InvalidJson()
            while (pending.isNotEmpty()) {
                val frame = pending.last
                val obj = frame.container as? JSONObject
                val closing = if (obj == null) "]" else "}"
                if (token == closing) {
                    pending.removeLast()
                    advance()
                    continue
                }
                if (!frame.first) {
                    if (token != ",") throw InvalidJson()
                    advance()
                }
                frame.first = false
                if (obj == null) {
                    (frame.container as JSONArray).put(readValue())
                } else {
                    val key = readString()
                    if (token != ":") throw InvalidJson()
                    advance()
                    obj.put(key, readValue())
                }
            }
            if (token == null) root else null
        } catch (_: InvalidJson) {
            null
        }

        private class InvalidJson : RuntimeException()
    }

    private val jsonToken = Pattern.compile(
        """[ \t\r\n]*+("(?:[^"\\\x00-\x1F]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\],:])?""",
    )

    // Mirrors parseArticlePipelineFile and its local assemble/list-drafts bounds.
    private fun validateFile(file: JSONObject): Boolean {
        if (!file.only("version", "pipelines", "digest") || !whole(file.opt("version"), 1, 1)) return false
        val pipelines = file.optJSONArray("pipelines") ?: return false
        val ids = mutableSetOf("digest")
        val folders = mutableSetOf<String>()
        if (pipelines.length() > 16) return false
        for (i in 0 until pipelines.length()) {
            val pipeline = pipelines.optJSONObject(i) ?: return false
            if (!validPipeline(pipeline) || !ids.add(pipeline.getString("id"))) return false
            folders.add(folderName(pipeline))
        }
        if (!file.has("digest")) return true
        val d = file.optJSONObject("digest") ?: return false
        if (!d.only("name", "prompt", "lang", "schedule", "scheduleLabel", "outputFolder", "footer", "engine", "streams") ||
            !validCommon(d) || !validEngine(d.opt("engine"))) return false
        val streams = d.optJSONArray("streams") ?: return false
        val streamFolders = mutableSetOf<String>()
        for (i in 0 until streams.length()) {
            val s = streams.optJSONObject(i) ?: return false
            val folder = s.opt("folder") as? String ?: return false
            val label = s.opt("label") as? String ?: return false
            if (!folder.matches(Regex("[A-Za-z0-9_-]{1,32}")) || !localText(label, 64) || '\n' in label) return false
            streamFolders.add(folder)
        }
        return streams.length() in 1..16 && folderName(d) !in streamFolders && streamFolders == folders
    }

    private fun folderName(config: JSONObject) = config.getString("outputFolder").trimEnd('/').substringAfterLast('/')

    private fun JSONObject.only(vararg allowed: String) = keys().asSequence().all { it in allowed }

    private fun JSONObject.optional(key: String, valid: (Any?) -> Boolean) = !has(key) || valid(opt(key))

    private fun JSONArray.every(size: IntRange, valid: (Any?) -> Boolean) =
        length() in size && (0 until length()).all { valid(opt(it)) }

    private fun whole(value: Any?, low: Int, high: Int): Boolean {
        val n = (value as? Number)?.toDouble() ?: return false
        return n >= low && n <= high && n % 1.0 == 0.0
    }

    private fun control(c: Char) = (c < ' ' && c != '\n') || c in '\u007f'..'\u009f'

    private fun articleText(v: Any?, max: Int, multiline: Boolean = false): Boolean =
        v is String && v.isNotEmpty() && !isJsWhitespace(v.first()) && !isJsWhitespace(v.last()) &&
            v.codePointCount(0, v.length) <= max && v.none(::control) && (multiline || '\n' !in v)

    private fun localText(v: Any?, max: Int): Boolean =
        v is String && v.length <= max && v.any { !isJsWhitespace(it) } && v.none(::control)

    private val articleFolder = Regex("(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+/?")
    private val articleCron = Regex("(?:[0-9]|[1-5][0-9]) (?:[0-9]|1[0-9]|2[0-3])(?:,(?:[0-9]|1[0-9]|2[0-3]))* [0-9*,/-]+ [0-9*,/-]+ [0-9*,/-]+")

    private fun validCommon(c: JSONObject): Boolean {
        val folder = c.opt("outputFolder") as? String ?: return false
        val cron = c.opt("schedule") as? String ?: return false
        val footer = c.opt("footer") as? String ?: return false
        return (c.opt("lang") == "ja" || c.opt("lang") == "en") &&
            folder.length <= 200 && articleFolder.matches(folder) && articleCron.matches(cron) &&
            articleText(c.opt("name"), 64) && articleText(c.opt("prompt"), 2000, true) &&
            c.optional("scheduleLabel") { articleText(it, 64) } && (footer.isEmpty() || localText(footer, 600))
    }

    private enum class EngineRole { HTTP, TEXT_STEP, RESEARCH, EDITOR }

    private fun validEngine(value: Any?, role: EngineRole = EngineRole.HTTP): Boolean {
        val e = value as? JSONObject ?: return false
        if (!e.optional("model") { it is String && it.matches(Regex("[A-Za-z0-9._:/-]{1,64}")) }) return false
        val editorFields = if (role == EngineRole.EDITOR) arrayOf("rubric", "minScore") else emptyArray<String>()
        if (e.opt("type") == "cli") {
            if (e.opt("textOnly") != true) return false
            if (role == EngineRole.RESEARCH) {
                return e.only("type", "cli", "textOnly", "webSearch", "model") &&
                    e.opt("cli") == "codex" && e.opt("webSearch") == true
            }
            return role != EngineRole.HTTP && e.only("type", "cli", "textOnly", "model", *editorFields) &&
                (e.opt("cli") == "claude" || e.opt("cli") == "codex")
        }
        val type = e.opt("type") as? String ?: return false
        if (type == "external") return role == EngineRole.RESEARCH && e.only("type")
        if (type !in setOf("gemini-api", "cerebras", "groq", "perplexity")) return false
        return if (role == EngineRole.RESEARCH) {
            e.only("type", "model", "searchMode") && e.optional("searchMode") { type == "perplexity" && it == "academic" }
        } else e.only("type", "model", *editorFields)
    }

    private fun validPipeline(p: JSONObject): Boolean {
        if (!p.only("id", "name", "prompt", "lang", "schedule", "scheduleLabel", "outputFolder", "footer",
                "queue", "instructions", "engines", "lintTerms", "nameLint", "lintSources", "quality",
                "voice", "editor", "materials", "fetchSources", "reviewRounds", "fingerprint", "pool", "structure", "typeRepeat")
        ) return false
        val id = p.opt("id") as? String ?: return false
        if (!id.matches(Regex("[a-z0-9-]{1,32}")) || !validCommon(p)) return false
        if (!listOf("pool", "queue", "lintSources").all { key -> p.optional(key) { it is Boolean } }) return false
        val queued = p.opt("queue") == true
        val pool = p.opt("pool") == true
        if (pool && (!p.has("fingerprint") || queued)) return false
        if (!p.optional("reviewRounds") { whole(it, 2, 3) } || !p.optional("voice", ::validVoice) ||
            !p.optional("editor", ::validEditor) || !p.optional("fetchSources", ::validFetch) ||
            !p.optional("fingerprint", ::validFingerprint) ||
            !p.optional("structure") { validStructure(it, p.optJSONObject("fingerprint")) } ||
            !p.optional("typeRepeat") { pool && validTypeRepeat(it) } ||
            !p.optional("materials") { queued && validMaterials(it) }) return false

        val ins = p.optJSONObject("instructions") ?: return false
        val reviewLimit = 500 - McpPipelineConfigPresets.REVIEW_OUTPUT_CONTRACT.length - 2
        if (!ins.only("research", "write", "review", "revise", "topics") ||
            !listOf("research", "revise").all { articleText(ins.opt(it), 500, true) } ||
            !articleText(ins.opt("write"), 900, true) ||
            !articleText(ins.opt("review"), reviewLimit, true) ||
            !ins.optional("topics") { queued && articleText(it, 500, true) }) return false
        val e = p.optJSONObject("engines") ?: return false
        if (!e.only("research", "write", "review", "agent") ||
            !validEngine(e.opt("research"), EngineRole.RESEARCH) ||
            !validEngine(e.opt("write"), EngineRole.TEXT_STEP) || !validEngine(e.opt("review"), EngineRole.TEXT_STEP) ||
            !e.optional("agent") { validEngine(it) } ||
            (e.getJSONObject("research").opt("type") in setOf("cli", "external") && !e.has("agent"))) return false
        if (e.getJSONObject("research").opt("type") == "external" &&
            (listOf("write", "review", "agent").mapNotNull { e.optJSONObject(it) } +
                listOfNotNull(p.optJSONObject("editor"), p.optJSONObject("voice")?.optJSONObject("review")))
                .any { it.opt("type") == "perplexity" }) return false
        val rounds = (p.opt("reviewRounds") as? Number)?.toInt() ?: 2
        val extraSteps = listOf(queued, ins.has("topics"), p.has("voice")).count { it }
        return 3 + 2 * rounds + extraSteps <= 10 && validLint(p)
    }

    private fun validLint(p: JSONObject): Boolean {
        fun validTerms(v: Any?) = v is JSONArray && v.every(0..64) { localText(it, 64) }
        if (!p.optional("lintTerms", ::validTerms)) return false
        if (!p.optional("nameLint") {
                val canonical = (it as? JSONObject)?.opt("canonical")
                it is JSONObject && canonical is String && canonical.length <= 64 &&
                    canonical.any { c -> !isJsWhitespace(c) } && validTerms(it.opt("forms"))
            }) return false
        val keys = arrayOf("minChars", "minWords", "minSources")
        return p.optional("quality") { q ->
            q is JSONObject && q.only(*keys) && keys.all { key -> q.optional(key) { whole(it, 1, 100000) } }
        }
    }

    private fun validFetch(v: Any?) = v is JSONObject && v.only("max", "maxCharsEach") &&
        v.optional("max") { whole(it, 1, 3) } && v.optional("maxCharsEach") { whole(it, 1000, 60000) }

    private fun validEditor(v: Any?) = v is JSONObject && validEngine(v, EngineRole.EDITOR) &&
        articleText(v.opt("rubric"), 500, true) && v.optional("minScore") {
            it is Number && it.toDouble() in 1.0..5.0 && (it.toDouble() * 2) % 1.0 == 0.0
        }

    private fun validMaterials(v: Any?): Boolean {
        if (v !is JSONObject || !v.only("root", "maxFiles", "maxBytes")) return false
        val root = v.opt("root") as? String ?: return false
        val storageRoots = setOf("/sdcard", "/storage/emulated", "/storage/emulated/0", "/storage/self", "/storage/self/primary",
            "/mnt/sdcard", "/mnt/user", "/mnt/user/0", "/mnt/runtime")
        return root.length <= 200 && root.matches(Regex("(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*){2,}")) &&
            root !in storageRoots && root.substringAfter('/').substringBefore('/') !in setOf("proc", "sys", "dev", "data") &&
            v.optional("maxFiles") { whole(it, 1, 5) } && v.optional("maxBytes") { whole(it, 1, 40000) }
    }

    private fun validVoice(v: Any?): Boolean {
        if (v !is JSONObject || !v.only("profile", "profileSha256", "author", "engine", "review", "optional")) return false
        val profile = v.opt("profile") as? String ?: return false
        val sha = v.opt("profileSha256") as? String ?: return false
        return profile.length <= 240 && profile.matches(Regex("""[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*\.md""")) &&
            sha.matches(Regex("[a-f0-9]{64}")) && articleText(v.opt("author"), 64) &&
            v.optional("optional") { it is Boolean } && v.optional("engine") {
                it is JSONObject && it.opt("type") == "cli" && validEngine(it, EngineRole.TEXT_STEP)
            } && validEngine(v.opt("review"))
    }

    private fun validTypeRepeat(v: Any?) = v is JSONObject && v.only("windowDays", "minAxes") &&
        whole(v.opt("windowDays"), 1, 60) && whole(v.opt("minAxes"), 2, 4)

    private fun structureText(v: Any?, max: Int) = v is String && articleText(v, max) &&
        v.none { it == '\u2028' || it == '\u2029' || it in "<>`|" }

    private fun validFingerprint(v: Any?): Boolean {
        val fields = arrayOf("population", "intervention", "outcome", "direction", "question")
        if (v !is JSONObject || !v.only(*fields)) return false
        return fields.all { field ->
            val seen = mutableSetOf<String>()
            v.optJSONArray(field)?.every(1..16) {
                it is String && structureText(it, 40) &&
                    seen.add(Normalizer.normalize(it, Normalizer.Form.NFKC))
            } == true
        }
    }

    private fun validStructure(v: Any?, fingerprint: JSONObject?): Boolean {
        if (v !is JSONObject || !v.only("frames", "fallback", "openings", "closings")) return false
        var foundFallback = false
        for (kind in listOf("frames", "openings", "closings")) {
            val items = v.optJSONArray(kind) ?: return false
            if (items.length() !in 2..8) return false
            val ids = mutableSetOf<String>()
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: return false
                if (!item.only("id", "label", "instruction", "requires")) return false
                val id = item.opt("id") as? String ?: return false
                if (!id.matches(Regex("[a-z0-9][a-z0-9-]{0,23}")) || !ids.add(id) ||
                    !structureText(item.opt("label"), 40) || !structureText(item.opt("instruction"), 300)) return false
                if (item.has("requires") && (kind != "frames" || !validRequires(item.opt("requires"), fingerprint))) return false
                if (kind == "frames" && id == v.opt("fallback")) {
                    foundFallback = !item.has("requires") || item.getJSONObject("requires").length() == 0
                }
            }
        }
        return foundFallback
    }

    private fun validRequires(v: Any?, fingerprint: JSONObject?): Boolean {
        if (v !is JSONObject || !v.only("mainStudies", "direction", "facts") ||
            !v.optional("mainStudies") { whole(it, 1, 3) }) return false
        val facts = setOf("effect-size", "confidence-interval", "sample-size", "percentage", "result",
            "implementation-detail", "reliability")
        fun subset(raw: Any?, allowed: Set<String>): Boolean {
            val seen = mutableSetOf<String>()
            return raw is JSONArray && raw.every(1..allowed.size) { it is String && it in allowed && seen.add(it) }
        }
        if (!v.optional("facts") { subset(it, facts) }) return false
        return v.optional("direction") { raw ->
            val allowed = fingerprint?.optJSONArray("direction")
            allowed != null && subset(raw, (0 until allowed.length()).map { allowed.getString(it) }.toSet())
        }
    }
}
