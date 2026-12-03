package expo.modules.terminalemulator

import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Replays the same prepare cases as the TypeScript driver. */
class McpPipelineConfigPrepareTest {
    private val fixture = McpFixtures.load("mcp-pipeline-config-prepare-cases.json")
    private val texts = fixture.getJSONObject("texts")

    private fun readText(key: String): String = when (val value = texts.get(key)) {
        is String -> value
        is JSONObject -> {
            val text = value.getString("text")
            text + " ".repeat(value.getInt("padToBytes") - text.toByteArray(Charsets.UTF_8).size)
        }
        else -> throw AssertionError("Invalid fixture text: $key")
    }

    private fun readConfig(
        key: String?,
        expected: McpPipelineConfigPrepare.Expected?,
    ): McpPipelineConfigPrepare.Read {
        if (key == null) return McpPipelineConfigPrepare.Read()
        val text = readText(key)
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (expected != null && expected.bytes != bytes.size) {
            return McpPipelineConfigPrepare.Read(error = "size_mismatch")
        }
        val sha256 = MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        if (expected != null && expected.sha256 != sha256) {
            return McpPipelineConfigPrepare.Read(error = "digest_mismatch")
        }
        return McpPipelineConfigPrepare.Read(sha256 = sha256, text = text)
    }

    /** Compare complete JSON values without imposing an object key order. */
    private fun jsonValue(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { jsonValue(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { jsonValue(value.get(it)) }
        is Number -> value.toDouble()
        JSONObject.NULL -> null
        else -> value
    }

    @Test
    fun everyCaseGivesTheFixtureOutcome() {
        val cases = fixture.getJSONArray("cases")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val name = case.getString("name")
            val args = case.getJSONObject("args")
            val expected = case.getJSONObject("expect")
            val result = McpPipelineConfigPrepare.prepare(
                args = args,
                home = fixture.getString("home"),
                resultDeadlineMs = fixture.getLong("resultDeadlineMs"),
                readConfig = { path, parentCheck, staged ->
                    if (staged != null) {
                        assertEquals(name, args.getString("stagedPath"), path)
                        assertEquals(name, "[ -L /sdcard/Download ]", parentCheck)
                        readConfig(case.getString("staged"), staged)
                    } else {
                        val key = if (case.isNull("current")) null else case.getString("current")
                        readConfig(key, null)
                    }
                },
                getSettings = { fixture.getJSONObject("settings") },
            )
            if (expected.has("code")) {
                assertEquals(name, false, result.getBoolean("ok"))
                assertEquals(name, expected.getString("code"), result.getString("code"))
            } else {
                val envelope = JSONObject().put("ok", true).put("snapshot", expected.getJSONObject("snapshot"))
                assertEquals(name, jsonValue(envelope), jsonValue(result))
            }
        }
    }
}
