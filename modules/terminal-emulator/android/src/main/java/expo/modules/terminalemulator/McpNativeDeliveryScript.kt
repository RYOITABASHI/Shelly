package expo.modules.terminalemulator

import android.content.Context
import org.json.JSONObject

/** Delivery replacement on the existing gated JNI exec path. */
internal object McpNativeDeliveryScript {
    private const val TIMEOUT_MS = 60_000
    private const val FILE = ".env.article-delivery.js"

    private val replacementLock = Any()

    private val failures = mapOf(
        "STAGED_MISSING" to McpInstallOpDecision.Refusal("staged_missing", "staged script is missing or is not a regular file"),
        "SIZE_MISMATCH" to McpInstallOpDecision.Refusal("size_mismatch", "staged script size does not match expectedBytes"),
        "DIGEST_MISMATCH" to McpInstallOpDecision.Refusal("digest_mismatch", "staged script digest does not match expectedSha256"),
        "NODE_UNAVAILABLE" to McpInstallOpDecision.Refusal("node_unavailable", "Node.js is unavailable"),
        "VERIFY_FAILED" to McpInstallOpDecision.Refusal("verify_failed", "could not copy and verify the temporary delivery script"),
        "SYNTAX_ERROR" to McpInstallOpDecision.Refusal("syntax_error", "delivery script failed the Node.js syntax check"),
        "BACKUP_FAILED" to McpInstallOpDecision.Refusal("backup_failed", "could not back up the previous delivery script"),
    )

    fun replace(
        context: Context, stagedPath: String, expectedSha256: String, expectedBytes: Long,
        beforeStart: () -> String?,
    ): JSONObject = synchronized(replacementLock) {
        val home = HomeInitializer.getHomeDir(context).absolutePath
        val lib = LibExtractor.ensureExtracted(context).first.absolutePath
        val shelly = "$home/.shelly"
        val agents = "$shelly/agents"
        val target = "$agents/$FILE"
        val assignments = mapOf(
            "f" to stagedPath,
            "expected" to expectedSha256,
            "bytes" to expectedBytes.toString(),
            "shelly" to shelly,
            "agents" to agents,
            "target" to target,
            "tmp" to "$target.new",
            "backup" to "$target.bak",
        ).entries.joinToString("\n") { (key, value) -> "$key=${McpRawToolDecision.shellQuote(value)}" }
        val command = NativeExecEnvironment.wrap(lib, home, "$assignments\n$replacement")
        val result = try {
            ShellyJNI.execSubprocessGated(
                "/system/bin/linker64", LibExtractor.getBashPath(context), lib, home, command,
                TIMEOUT_MS, IngressHaltCoordinator.lock,
            ) {
                beforeStart()?.let { throw IngressHaltCoordinator.StartRefused(it) }
            }
        } catch (refused: IngressHaltCoordinator.StartRefused) {
            return@synchronized refusal(refused.code, "approval is no longer active")
        }
        val json = result[1].lineSequence().toList().asReversed()
            .firstNotNullOfOrNull { runCatching { JSONObject(it) }.getOrNull() }
        json?.optString("error")?.let(failures::get)?.let { return@synchronized refusal(it.code, it.message) }
        if (result[0] != "0" || json == null || json.optString("sha256") != expectedSha256 ||
            json.optLong("bytes") != expectedBytes) return@synchronized refusal("native_error", "could not update the delivery script")
        val previous = json.opt("previousSha256")
        val backup = json.optBoolean("backup")
        val status = json.optString("status")
        val valid = when (status) {
            "updated" -> backup && previous is String && Regex("[0-9a-f]{64}").matches(previous)
            "created" -> !backup && previous == JSONObject.NULL
            else -> false
        }
        if (!valid) return@synchronized refusal("native_error", "could not update the delivery script")
        json.remove("backup")
        json.put("backupCreated", backup)
    }

    private fun refusal(code: String, message: String) = JSONObject().put("code", code).put("error", message)

    // Keep in sync with updateDeliveryScriptTool in lib/mcp-server-bridge.ts.
    private val replacement = """
            error() {
              printf '{"error":"%s"}\n' "${'$'}1"
              exit 1
            }
            fail() {
              rm -f "${'$'}tmp" 2>/dev/null
              error "${'$'}1"
            }
            sha256() {
              { sha256sum "${'$'}1" 2>/dev/null || toybox sha256sum "${'$'}1" 2>/dev/null; } | cut -c1-64
            }
            if [ -L "${'$'}shelly" ] || [ -L "${'$'}agents" ]; then error VERIFY_FAILED; fi
            [ -f "${'$'}f" ] && [ ! -L "${'$'}f" ] || fail STAGED_MISSING
            [ "${'$'}(stat -c %s "${'$'}f" 2>/dev/null)" = "${'$'}bytes" ] || fail SIZE_MISMATCH
            [ "${'$'}(sha256 "${'$'}f")" = "${'$'}expected" ] || fail DIGEST_MISMATCH
            command -v node >/dev/null 2>&1 || fail NODE_UNAVAILABLE
            rm -f "${'$'}tmp" 2>/dev/null && cp "${'$'}f" "${'$'}tmp" 2>/dev/null || fail VERIFY_FAILED
            measured_bytes=${'$'}(stat -c %s "${'$'}tmp" 2>/dev/null)
            [ "${'$'}measured_bytes" = "${'$'}bytes" ] || fail SIZE_MISMATCH
            [ "${'$'}(sha256 "${'$'}tmp")" = "${'$'}expected" ] || fail VERIFY_FAILED
            if ! diagnostic=${'$'}(set -o pipefail; NODE_OPTIONS= node --check < "${'$'}tmp" 2>&1 | head -c 2048); then
              printf '%s\n' "${'$'}diagnostic" >&2
              fail SYNTAX_ERROR
            fi
            status=created
            backed_up=false
            previous=null
            if [ -e "${'$'}target" ] || [ -L "${'$'}target" ]; then
              [ -f "${'$'}target" ] && [ ! -L "${'$'}target" ] || fail BACKUP_FAILED
              old=${'$'}(sha256 "${'$'}target")
              [[ "${'$'}old" =~ ^[0-9a-f]{64}${'$'} ]] || fail BACKUP_FAILED
              rm -f "${'$'}backup" 2>/dev/null && cp "${'$'}target" "${'$'}backup" 2>/dev/null || fail BACKUP_FAILED
              status=updated
              backed_up=true
              previous='"'"${'$'}old"'"'
            fi
            mv -f "${'$'}tmp" "${'$'}target" 2>/dev/null || fail NATIVE_ERROR
            printf '{"status":"%s","sha256":"%s","bytes":%s,"backup":%s,"previousSha256":%s}\n' \
              "${'$'}status" "${'$'}expected" "${'$'}measured_bytes" "${'$'}backed_up" "${'$'}previous"
    """.trimIndent()
}
