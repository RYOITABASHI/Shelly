package expo.modules.terminalemulator

import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ExecutorExternalSpecTest {
    @get:Rule val temp = TemporaryFolder()

    private val service = ExternalSpec.Service.EXECUTOR
    private val home = "/shelly/home"
    private val token = "COUNCIL_EXECUTOR_TOKEN"

    private fun env() = JSONObject().put(token, JSONObject().put("fromFile", true))

    private fun spec(env: JSONObject = env()) = JSONObject()
        .put("v", 1).put("root", "council-clone").put("script", "dist/executor/server.js").put("env", env)

    private fun parse(spec: JSONObject) = ExternalSpec.parse(spec.toString(), home, service)

    @Test fun minimalSpecUsesFixedLaunchAndHealth() {
        val parsed = parse(spec())
        assertEquals("ok", parsed.reason)
        assertEquals(
            ManagedServices.Launch(
                script = "council-clone/dist/executor/server.js",
                args = emptyList(),
                env = ManagedServices.DEFAULT_ENV,
                workDir = "council-clone",
                extraEnv = listOf(
                    ManagedServices.EnvVar.Literal("COUNCIL_EXECUTOR_PORT", "8791"),
                    ManagedServices.EnvVar.Literal("COUNCIL_CODEX_COMMAND", "codex_exec"),
                    ManagedServices.EnvVar.Literal("COUNCIL_CODEX_ARGS", "--skip-git-repo-check -"),
                    ManagedServices.EnvVar.Literal("COUNCIL_CLAUDE_COMMAND", "claude_exec"),
                    ManagedServices.EnvVar.FromFile(token, "$home/.shelly/services/council-executor/.executor-token"),
                ),
                execWrapper = true,
            ),
            parsed.launch,
        )
        assertEquals(ManagedServices.HealthCheck(8791, 1500, 60000), parsed.health)
    }

    @Test fun fileResolutionUsesServiceDirectoryAndReadsEveryTime() {
        val home = temp.root
        val file = File(home, ".shelly/services/council-executor/launch-spec.json")
        file.parentFile.mkdirs()
        fun resolve() = ExternalSpec.read(service, home) { path, maxBytes ->
            assertEquals(ExternalSpec.MAX_BYTES, maxBytes)
            path.takeIf { it.isFile }?.readText()
        }
        assertEquals("missing", resolve().second.reason)
        val env = env().put("COUNCIL_EXECUTOR_PORT", "9001")
            .put("COUNCIL_EXECUTOR_PAIRING_ARM", "1").put("COUNCIL_HOME", "operator")
            .put("COUNCIL_EXECUTION_TIMEOUT_MS", "600000")
            .put("COUNCIL_EXECUTION_OUTPUT_LIMIT_BYTES", "4194304")
        file.writeText(spec(env).toString())
        val parsed = resolve().second
        assertEquals(9001, parsed.health!!.port)
        assertTrue(parsed.launch!!.extraEnv.containsAll(listOf(
            ManagedServices.EnvVar.Literal("COUNCIL_EXECUTOR_PORT", "9001"),
            ManagedServices.EnvVar.Literal("COUNCIL_EXECUTOR_PAIRING_ARM", "1"),
            ManagedServices.EnvVar.Literal("COUNCIL_HOME", "${home.absolutePath}/operator"),
            ManagedServices.EnvVar.Literal("COUNCIL_EXECUTION_TIMEOUT_MS", "600000"),
            ManagedServices.EnvVar.Literal("COUNCIL_EXECUTION_OUTPUT_LIMIT_BYTES", "4194304"),
        )))
        file.writeText("{}")
        assertEquals("bad_version", resolve().second.reason)
    }

    @Test fun refusesInvalidEnvelopeAndSecrets() {
        val cases = listOf(
            spec().put("extra", true) to "unknown_key",
            spec().put("v", "1") to "bad_version",
            spec().put("root", "../clone") to "bad_root",
            spec().put("script", "dist/http/server.js") to "bad_script",
            spec().put("env", "invalid") to "bad_env",
            spec(JSONObject()) to "missing_env_key",
            spec(env().put(token, "literal")) to "secret_not_reference",
            spec(env().put(token, JSONObject().put("fromFile", true).put("path", "override"))) to "secret_not_reference",
        )
        for ((input, reason) in cases) assertRefused(input, reason)
    }

    @Test fun refusesUnknownEnvironmentAndCommandOverrides() {
        for (key in listOf("PATH", "COUNCIL_HTTP_PORT", "COUNCIL_CODEX_COMMAND", "COUNCIL_CODEX_ARGS",
            "COUNCIL_CLAUDE_COMMAND", "COUNCIL_CLAUDE_ARGS")) {
            assertRefused(spec(env().put(key, "override")), "unknown_env_key")
        }
    }

    @Test fun refusesInvalidOptionalEnvironmentValues() {
        val cases = mapOf(
            "COUNCIL_EXECUTOR_PORT" to listOf(8791, "0", "08791", "65536", "+8791"),
            "COUNCIL_EXECUTOR_PAIRING_ARM" to listOf(1, "0", "true"),
            "COUNCIL_HOME" to listOf("", "..", "a/b", "/absolute"),
            "COUNCIL_EXECUTION_TIMEOUT_MS" to listOf(600000, "0", "-1", "1e3", "3600001"),
            "COUNCIL_EXECUTION_OUTPUT_LIMIT_BYTES" to listOf("0", " 42", "16777217", "99999999999999"),
        )
        for ((key, values) in cases) {
            for (value in values) assertRefused(spec(env().put(key, value)), "bad_env_value")
        }
    }

    @Test fun resolvedExecutorUsesExistingReconcilePolicy() {
        val base = ManagedServices.spec(service.id)!!
        assertTrue(base.autostart)
        assertNull(base.launch)
        assertNull(base.heartbeat)
        assertNull(base.health)
        val parsed = parse(spec())
        val resolved = base.copy(launch = parsed.launch, health = parsed.health)
        val record = ManagedServices.Record(123, "42", 1000)
        val dead = ManagedServices.decide(resolved, null, record, null, 2000)
        assertEquals(ManagedServices.ReconcileAction.START, ManagedServices.reconcileAction(resolved, record, dead, false))
        val survivor = ManagedServices.Live(record.pid, record.startedAt, supervised = false)
        val live = ManagedServices.decide(resolved, survivor, record, ManagedServices.Beat(0, 2000), 2000)
        assertEquals(ManagedServices.State.RUNNING, live.state)
        assertEquals(ManagedServices.ReconcileAction.ADOPT, ManagedServices.reconcileAction(resolved, record, live, false))
        assertEquals(ManagedServices.ReconcileAction.HALTED_STOP, ManagedServices.reconcileAction(resolved, record, live, true))
    }

    @Test fun persistedIdentityRoundTripsAndIsServiceSpecific() {
        val script = parse(spec()).launch!!.script
        val record = ManagedServices.Record(123, "42", 1000, script = script)
        assertEquals(record, ManagedServices.parseRecord(ManagedServices.encodeRecord(record)))
        assertTrue(service.matchesScript(script))
        assertFalse(ExternalSpec.Service.FACADE.matchesScript(script))
        assertFalse(service.matchesScript("../$script"))
    }

    private fun assertRefused(input: JSONObject, reason: String) {
        assertEquals(ExternalSpec.Result(null, null, reason), parse(input))
    }
}
