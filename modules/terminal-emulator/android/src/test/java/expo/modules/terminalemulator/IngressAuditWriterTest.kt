package expo.modules.terminalemulator

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The pure half of IngressAuditWriter: the MCP typed-op audit line is rebuilt
 * from a closed set of short fields, never copied. The file append needs a
 * device. Like McpRunTicketsTest, not compiled on the VM this was written on.
 */
class IngressAuditWriterTest {
    private val p = "0123456789abcdef0123456789abcdef"
    private val committedSha256 = "a".repeat(64)
    private val previousSha256 = "b".repeat(64)
    private val ts = 1_731_650_000_000L

    private fun json(vararg kv: Pair<String, Any>): String {
        val o = JSONObject()
        for ((k, v) in kv) o.put(k, v)
        return o.toString()
    }

    @Test
    fun buildsTheFixedLine() {
        val line = IngressAuditWriter.buildMcpLine(
            ts, "daily",
            json("kind" to "ingress_tainted_refused", "event" to "mcp_run_agent", "agentId" to "daily", "principal" to p, "code" to "tainted"),
        )
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("ingress_tainted_refused", o.getString("kind"))
        assertEquals("mcp_run_agent", o.getString("event"))
        assertEquals("daily", o.getString("agentId"))
        assertEquals(p, o.getString("principal"))
        assertEquals("tainted", o.getString("code"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
        assertFalse(line.contains("\n"))
    }

    @Test
    fun nativeRunBackoffUsesTheExistingRefusalFields() {
        val line = IngressAuditWriter.buildNativeMcpLine(
            ts, "mcp_typed_op_refused", "mcp_run_agent", "daily", p, McpTypedOpDecision.BACKOFF_ACTIVE.code,
        )
        val record = JSONObject(requireNotNull(line))
        assertEquals(setOf("ts", "kind", "event", "agentId", "principal", "code"), record.keys().asSequence().toSet())
        assertEquals("mcp_typed_op_refused", record.getString("kind"))
        assertEquals("mcp_run_agent", record.getString("event"))
        assertEquals("backoff_active", record.getString("code"))
        assertEquals("daily", record.getString("agentId"))
        assertEquals(p, record.getString("principal"))
    }

    @Test
    fun preservesValidMcpCallId() {
        val callId = "31dc0c9c-0fa2-41ba-af38-5f50cee6b420"
        val kind = "mcp_update_delivery_script"
        val line = IngressAuditWriter.buildMcpLine(
            ts, null, json("kind" to kind, "event" to kind, "code" to "updated", "callId" to callId),
        )
        assertNotNull(line)
        assertEquals(callId, JSONObject(line!!).getString("callId"))
    }

    @Test
    fun dropsMcpLineWithInvalidCallId() {
        val kind = "mcp_update_delivery_script"
        for (callId in listOf("", "../call-1", "call_1", "call\n1", "a".repeat(65), 1, JSONObject.NULL)) {
            assertNull(IngressAuditWriter.buildMcpLine(
                ts, null, json("kind" to kind, "event" to kind, "code" to "updated", "callId" to callId),
            ))
        }
    }

    @Test
    fun acceptsAgentDefinitionOutcomeLines() {
        val withAgent = IngressAuditWriter.buildMcpLine(
            ts, "daily",
            json("kind" to "mcp_agent_definition", "event" to "mcp_put_agent_definition", "agentId" to "daily", "principal" to p, "code" to "created"),
        )
        assertNotNull(withAgent)
        assertEquals("mcp_agent_definition", JSONObject(withAgent!!).getString("kind"))
        val agentless = IngressAuditWriter.buildMcpLine(
            ts, null,
            json("kind" to "mcp_agent_definition", "event" to "mcp_put_agent_definition", "principal" to p, "code" to "approval_requested"),
        )
        assertNotNull(agentless)
        assertFalse(JSONObject(agentless!!).has("agentId"))
    }

    @Test
    fun agentDefinitionKindNeedsItsOwnEvent() {
        assertNull(IngressAuditWriter.buildMcpLine(
            ts, null,
            json("kind" to "mcp_agent_definition", "event" to "mcp_run_agent", "principal" to p, "code" to "created"),
        ))
        assertNull(IngressAuditWriter.buildNativeMcpLine(ts, "mcp_agent_definition", "mcp_run_agent", null, p, "created"))
    }

    @Test
    fun nativeHandedOffLineForAgentDefinitionIsAccepted() {
        val line = IngressAuditWriter.buildNativeMcpLine(ts, "mcp_typed_op_handed_off", "mcp_put_agent_definition", "daily", p, null)
        assertNotNull(line)
        assertEquals("mcp_put_agent_definition", JSONObject(line!!).getString("event"))
    }

    @Test
    fun agentlessLineHasNoAgentId() {
        val line = IngressAuditWriter.buildMcpLine(ts, null, json("kind" to "mcp_typed_op_refused", "event" to "mcp_run_agent", "code" to "not_attended"))
        assertNotNull(line)
        assertFalse(JSONObject(line!!).has("agentId"))
    }

    @Test
    fun buildsTheAgentlessDeliveryScriptLine() {
        val line = IngressAuditWriter.buildMcpLine(
            ts, null,
            json("kind" to "mcp_update_delivery_script", "event" to "mcp_update_delivery_script", "principal" to p, "code" to "updated"),
        )
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("mcp_update_delivery_script", o.getString("kind"))
        assertEquals("mcp_update_delivery_script", o.getString("event"))
        assertEquals(p, o.getString("principal"))
        assertEquals("updated", o.getString("code"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
        assertFalse(o.has("agentId"))
        assertFalse(line.contains("\n"))
    }

    @Test
    fun buildsTheAgentlessPipelineConfigLine() {
        val line = IngressAuditWriter.buildMcpLine(
            ts, null,
            json("kind" to "mcp_update_pipeline_config", "event" to "mcp_update_pipeline_config", "principal" to p, "code" to "updated"),
        )
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("mcp_update_pipeline_config", o.getString("kind"))
        assertEquals("mcp_update_pipeline_config", o.getString("event"))
        assertEquals(p, o.getString("principal"))
        assertEquals("updated", o.getString("code"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
        assertFalse(o.has("agentId"))
        assertFalse(line.contains("\n"))
    }

    @Test
    fun pipelineConfigAuditAcceptsOnlyFixedCountsAndPipelineIds() {
        val kind = "mcp_update_pipeline_config"
        val valid = json(
            "kind" to kind, "event" to kind, "principal" to p, "code" to "updated", "swapStatus" to "updated",
            "changedPipelineIds" to org.json.JSONArray(listOf("example-a", "digest")),
            "webSearchRebound" to org.json.JSONArray(listOf("example-a")),
            "webSearchRebindFailed" to org.json.JSONArray(),
            "rebuiltCount" to 1, "rebuildFailedCount" to 0,
            "sha256" to committedSha256, "bytes" to 1,
            "backupCreated" to true, "previousSha256" to previousSha256,
        )
        val line = IngressAuditWriter.buildMcpLine(ts, null, valid)
        assertNotNull(line)
        val output = JSONObject(line!!)
        assertEquals("example-a", output.getJSONArray("changedPipelineIds").getString(0))
        assertEquals("example-a", output.getJSONArray("webSearchRebound").getString(0))
        assertEquals(0, output.getJSONArray("webSearchRebindFailed").length())
        for (invalid in listOf("example-a", "not-changed")) {
            val overlap = JSONObject(valid).put("webSearchRebindFailed", org.json.JSONArray(listOf(invalid)))
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, overlap.toString()))
        }
        assertEquals(1, output.getInt("rebuiltCount"))
        assertEquals(0, output.getInt("rebuildFailedCount"))
        assertEquals(committedSha256, output.getString("sha256"))
        assertEquals(1, output.getInt("bytes"))
        assertEquals(true, output.getBoolean("backupCreated"))
        assertEquals(previousSha256, output.getString("previousSha256"))
        for ((key, invalid) in listOf(
            "sha256" to "A".repeat(64),
            "bytes" to 0, "bytes" to 262145, "bytes" to 1.5,
            "backupCreated" to "true",
            "previousSha256" to "b".repeat(63), "previousSha256" to JSONObject.NULL,
        )) {
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(valid).put(key, invalid).toString()))
        }
        for (key in listOf("sha256", "bytes", "backupCreated", "previousSha256")) {
            val missing = JSONObject(valid).apply { remove(key) }
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, missing.toString()))
        }
        val created = JSONObject(valid).put("code", "created").put("swapStatus", "created")
            .put("backupCreated", false)
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, created.toString()))
        created.remove("previousSha256")
        val createdLine = IngressAuditWriter.buildMcpLine(ts, null, created.toString())
        assertNotNull(createdLine)
        val createdOutput = JSONObject(createdLine!!)
        assertEquals(committedSha256, createdOutput.getString("sha256"))
        assertEquals(1, createdOutput.getInt("bytes"))
        assertFalse(createdOutput.getBoolean("backupCreated"))
        assertFalse(createdOutput.has("previousSha256"))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, valid.replace("example-a", "/sdcard/path")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(valid).put("content", "secret").toString()))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(valid).put("rebuiltCount", -1).toString()))
        assertNull(IngressAuditWriter.buildMcpLine(ts, "agent-a", valid))
    }

    @Test
    fun pipelineConfigRevocationCanRecordCommittedWork() {
        val kind = "mcp_update_pipeline_config"
        val revoked = JSONObject(json("kind" to kind, "event" to kind, "principal" to p, "code" to "revoked"))
        assertNotNull(IngressAuditWriter.buildMcpLine(ts, null, revoked.toString()))
        revoked.put("changedPipelineIds", org.json.JSONArray(listOf("example-a")))
            .put("rebuiltCount", 1).put("rebuildFailedCount", 2)
            .put("sha256", committedSha256).put("bytes", 1)
            .put("backupCreated", true).put("previousSha256", previousSha256).put("swapStatus", "updated")
        val line = IngressAuditWriter.buildMcpLine(ts, null, revoked.toString())
        assertNotNull(line)
        val output = JSONObject(line!!)
        assertEquals("revoked", output.getString("code"))
        assertEquals(committedSha256, output.getString("sha256"))
        assertEquals(1, output.getInt("bytes"))
        assertEquals(true, output.getBoolean("backupCreated"))
        assertEquals(previousSha256, output.getString("previousSha256"))
        assertEquals("example-a", output.getJSONArray("changedPipelineIds").getString(0))
        assertEquals(1, output.getInt("rebuiltCount"))
        assertEquals(2, output.getInt("rebuildFailedCount"))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, revoked.toString().replace("example-a", "/sdcard/path")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(revoked.toString()).put("rebuildFailedCount", -1).toString()))
        revoked.remove("rebuiltCount")
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, revoked.toString()))
    }

    @Test
    fun pipelineConfigTimeoutCanRecordCommittedWork() {
        val kind = "mcp_update_pipeline_config"
        val input = json(
            "kind" to kind, "event" to kind, "code" to "timeout",
            "changedPipelineIds" to org.json.JSONArray(listOf("example-a")),
            "rebuiltCount" to 1, "rebuildFailedCount" to 2,
            "sha256" to committedSha256, "bytes" to 262144,
            "backupCreated" to true, "previousSha256" to previousSha256,
            "rebuiltAgentIds" to org.json.JSONArray(listOf("agent-1")),
            "failedAgentIds" to org.json.JSONArray(listOf("agent-2", "agent_3")),
            "swapStatus" to "updated",
            "failedReasonCodes" to org.json.JSONArray(listOf("timeout", "revoked")),
        )
        val line = IngressAuditWriter.buildMcpLine(ts, null, input)
        assertNotNull(line)
        val output = JSONObject(line!!)
        assertEquals("timeout", output.getString("code"))
        assertEquals(committedSha256, output.getString("sha256"))
        assertEquals(262144, output.getInt("bytes"))
        assertEquals(true, output.getBoolean("backupCreated"))
        assertEquals(previousSha256, output.getString("previousSha256"))
        assertEquals("example-a", output.getJSONArray("changedPipelineIds").getString(0))
        assertEquals(1, output.getInt("rebuiltCount"))
        assertEquals(2, output.getInt("rebuildFailedCount"))
        assertEquals(org.json.JSONArray(listOf("agent-1")).toString(), output.getJSONArray("rebuiltAgentIds").toString())
        assertEquals(org.json.JSONArray(listOf("agent-2", "agent_3")).toString(), output.getJSONArray("failedAgentIds").toString())

        assertEquals("updated", output.getString("swapStatus"))
        assertEquals(org.json.JSONArray(listOf("timeout", "revoked")).toString(), output.getJSONArray("failedReasonCodes").toString())

        for (invalid in listOf("timeout", 1)) {
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(input).put("swapStatus", invalid).toString()))
        }
        for (invalid in listOf("timeout", org.json.JSONArray(listOf("timeout")),
            org.json.JSONArray(listOf("timeout", "unexpected")), org.json.JSONArray(listOf("timeout", 1)))) {
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(input).put("failedReasonCodes", invalid).toString()))
        }
        val missingFailedIds = JSONObject(input).apply { remove("failedAgentIds") }
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, missingFailedIds.toString()))

        for (key in listOf("rebuiltAgentIds", "failedAgentIds")) {
            for (invalid in listOf("agent-1", org.json.JSONArray(listOf("../agent")), org.json.JSONArray(listOf(1)),
                org.json.JSONArray(List(34) { "agent-$it" }))) {
                assertNull(IngressAuditWriter.buildMcpLine(ts, null, JSONObject(input).put(key, invalid).toString()))
            }
        }
    }

    @Test
    fun pipelineConfigAuditFitsMaximumBridgeCounts() {
        val kind = "mcp_update_pipeline_config"
        val input = json(
            "kind" to kind, "event" to kind, "principal" to p, "code" to "revoked",
            "changedPipelineIds" to org.json.JSONArray(List(32) { "p".repeat(30) + it.toString().padStart(2, '0') } + "digest"),
            "rebuiltCount" to 0, "rebuildFailedCount" to 33,
            "rebuiltAgentIds" to org.json.JSONArray(),
            "failedAgentIds" to org.json.JSONArray(List(33) { "a".repeat(126) + it.toString().padStart(2, '0') }),
            "failedReasonCodes" to org.json.JSONArray(List(33) { "agent_not_found" }),
            "swapStatus" to "updated", "sha256" to committedSha256, "bytes" to 262144,
            "backupCreated" to true, "previousSha256" to previousSha256,
        )
        assertNotNull(IngressAuditWriter.buildMcpLine(ts, null, input))
    }

    @Test
    fun onlyPipelineConfigNativeErrorsCanRecordAValidObservedHash() {
        val kind = "mcp_update_pipeline_config"
        val hash = "abcdef0123456789".repeat(4)
        val input = JSONObject(json("kind" to kind, "event" to kind, "code" to "native_error", "observedSha256" to hash))
        val line = IngressAuditWriter.buildMcpLine(ts, null, input.toString())
        assertNotNull(line)
        assertEquals(hash, JSONObject(line!!).getString("observedSha256"))

        for (code in listOf("created", "updated", "revoked", "timeout", "verify_failed")) {
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, input.put("code", code).toString()))
        }
        input.put("code", "native_error")
        for (invalid in listOf(hash.uppercase(), hash.dropLast(1), "g".repeat(64))) {
            assertNull(IngressAuditWriter.buildMcpLine(ts, null, input.put("observedSha256", invalid).toString()))
        }
        input.put("observedSha256", hash)
            .put("kind", "mcp_update_delivery_script").put("event", "mcp_update_delivery_script")
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, input.toString()))
    }

    @Test
    fun refusesAnythingOutsideTheClosedSet() {
        val base = arrayOf("kind" to "mcp_typed_op_refused", "event" to "mcp_run_agent")
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json(*base, "message" to "free text")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json("kind" to "other", "event" to "mcp_run_agent")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json("kind" to "other", "event" to "other")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json("kind" to "mcp_typed_op_refused", "event" to "run_command")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json(*base, "principal" to "not-hex")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json(*base, "code" to "Bad Code")))
        // agentId must equal the argument.
        assertNull(IngressAuditWriter.buildMcpLine(ts, "a", json(*base, "agentId" to "b")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, "a", json(*base)))
        assertNull(IngressAuditWriter.buildMcpLine(ts, "../x", json(*base, "agentId" to "../x")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json(*base, "ts" to "1999")))
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, "not json"))
    }

    @Test
    fun pipelineRefireLineKeepsClosedFieldsOnly() {
        val rq = "rq-1795555200867-0a1b2c3d"
        val line = IngressAuditWriter.buildPipelineRefireLine(ts, p, "devja", "accepted", rq)
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("mcp_pipeline_refire", o.getString("kind"))
        assertEquals("mcp_pipeline_refire", o.getString("event"))
        assertEquals("devja", o.getString("pipelineId"))
        assertEquals(rq, o.getString("requestId"))
        assertNull(IngressAuditWriter.buildPipelineRefireLine(ts, p, "Dev JA", "accepted", null))
        assertNull(IngressAuditWriter.buildPipelineRefireLine(ts, p, null, "accepted", null))
        assertNotNull(IngressAuditWriter.buildPipelineRefireLine(ts, p, null, "invalid_params", null))
        assertNull(IngressAuditWriter.buildPipelineRefireLine(ts, p, "devja", "accepted", "free text"))
        assertNull(IngressAuditWriter.buildPipelineRefireLine(ts, "X", "devja", "accepted", null))
        val base = arrayOf("kind" to "mcp_pipeline_refire", "event" to "mcp_pipeline_refire", "principal" to p, "pipelineId" to "devja", "code" to "denied")
        assertNotNull(IngressAuditWriter.buildPipelineRefireLineFromJson(ts, json(*base)))
        assertNull(IngressAuditWriter.buildPipelineRefireLineFromJson(ts, json(*base, "prompt" to "x")))
        assertNull(IngressAuditWriter.buildPipelineRefireLineFromJson(ts, json(*base, "event" to "mcp_service_control")))
    }

    // ── MCP write provenance lines (RS-1, record-only) ─────────────────────

    private val wpId = "wp_" + "d".repeat(32)
    private val pathHash = "e".repeat(64)

    private fun provenance(
        principal: String? = p,
        callId: String? = "call-1",
        op: String? = "put_file",
        instanceId: String? = wpId,
        state: String? = "unverifiable",
        targetKind: String? = "file",
        pathSha256: String? = pathHash,
        agentId: String? = null,
        artifactId: String? = null,
        sha256: String? = committedSha256,
        bytes: Int? = 42,
    ) = IngressAuditWriter.buildWriteProvenanceLine(
        ts, principal, callId, op, instanceId, state, targetKind, pathSha256, agentId, artifactId, sha256, bytes,
    )

    @Test
    fun writeProvenanceLineKeepsClosedFieldsOnly() {
        val line = provenance()
        assertNotNull(line)
        val o = JSONObject(line!!)
        assertEquals("mcp_write_provenance", o.getString("kind"))
        assertEquals("mcp_write_provenance", o.getString("event"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
        assertEquals(p, o.getString("principal"))
        assertEquals("call-1", o.getString("callId"))
        assertEquals("put_file", o.getString("op"))
        assertEquals(wpId, o.getString("instanceId"))
        assertEquals("unverifiable", o.getString("state"))
        assertEquals("file", o.getString("targetKind"))
        assertEquals(pathHash, o.getString("pathSha256"))
        assertEquals(committedSha256, o.getString("sha256"))
        assertEquals(42, o.getInt("bytes"))
        assertEquals(
            setOf("ts", "kind", "event", "principal", "callId", "op", "instanceId", "state", "targetKind", "pathSha256", "sha256", "bytes"),
            o.keys().asSequence().toSet(),
        )
        assertFalse(line.contains("\n"))
        // The other two targets, each with only its own id.
        assertNotNull(provenance(op = "put_agent_definition", targetKind = "agent", pathSha256 = null, agentId = "daily", callId = null))
        assertNotNull(provenance(op = "artifact_save", targetKind = "artifact", pathSha256 = null, artifactId = "a_1-B"))
        assertNotNull(provenance(op = "artifact_save", targetKind = "artifact", pathSha256 = null))
        assertNotNull(provenance(bytes = 0))
        assertNotNull(provenance(bytes = IngressAuditWriter.WRITE_PROVENANCE_MAX_BYTES))
    }

    @Test
    fun writeProvenanceLineRefusesAnythingOff() {
        // state: unverifiable only (no clean line can be built).
        assertNull(provenance(state = "clean"))
        assertNull(provenance(state = "verified"))
        assertNull(provenance(state = null))
        // op outside the closed set, or not its own targetKind.
        assertNull(provenance(op = "put_secret"))
        assertNull(provenance(op = null))
        assertNull(provenance(op = "put_agent_definition"))
        assertNull(provenance(targetKind = "dir"))
        // pathSha256 required for a file, agentId for an agent; no cross-target ids.
        assertNull(provenance(pathSha256 = null))
        assertNull(provenance(pathSha256 = "/sdcard/a.txt"))
        assertNull(provenance(op = "put_agent_definition", targetKind = "agent", pathSha256 = null, agentId = null))
        assertNull(provenance(op = "put_agent_definition", targetKind = "agent", pathSha256 = null, agentId = "../x"))
        assertNull(provenance(op = "put_agent_definition", targetKind = "agent", agentId = "daily"))
        assertNull(provenance(agentId = "daily"))
        assertNull(provenance(op = "artifact_save", targetKind = "artifact", pathSha256 = null, artifactId = "a b"))
        // sha256 form, bytes range.
        assertNull(provenance(sha256 = "A".repeat(64)))
        assertNull(provenance(sha256 = "a".repeat(63)))
        assertNull(provenance(sha256 = null))
        assertNull(provenance(bytes = -1))
        assertNull(provenance(bytes = IngressAuditWriter.WRITE_PROVENANCE_MAX_BYTES + 1))
        assertNull(provenance(bytes = null))
        // principal, callId, instanceId.
        assertNull(provenance(principal = null))
        assertNull(provenance(principal = "X"))
        assertNull(provenance(callId = "free text"))
        assertNull(provenance(instanceId = "wp_" + "D".repeat(32)))
        assertNull(provenance(instanceId = "ls_" + "d".repeat(32)))
    }

    @Test
    fun writeProvenanceFromJsonRebuildsOrRefuses() {
        val base = arrayOf<Pair<String, Any>>(
            "kind" to "mcp_write_provenance", "event" to "mcp_write_provenance", "principal" to p, "callId" to "call-1",
            "op" to "put_file", "instanceId" to wpId, "state" to "unverifiable", "targetKind" to "file",
            "pathSha256" to pathHash, "sha256" to committedSha256, "bytes" to 42,
        )
        val line = IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base))
        assertNotNull(line)
        assertEquals(provenance(), line)
        // Unknown key, caller's timestamp, a raw path: refused.
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "path" to "/sdcard/a.txt")))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "ts" to "1999")))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "code" to "ok")))
        // Type mismatch (including explicit JSON null).
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "bytes" to "42")))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "bytes" to 4.5)))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "bytes" to JSONObject.NULL)))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "callId" to JSONObject.NULL)))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "state" to true)))
        // State other than unverifiable, kind != event.
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "state" to "clean")))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, json(*base, "event" to "mcp_run_agent")))
        assertNull(IngressAuditWriter.buildWriteProvenanceLineFromJson(ts, "not json"))
        // The generic MCP builder never accepts this kind (appendMcpLine's fallback stays closed).
        assertNull(IngressAuditWriter.buildMcpLine(ts, null, json(*base)))
        // And this branch never rebuilds another kind's line.
        assertNull(
            IngressAuditWriter.buildWriteProvenanceLineFromJson(
                ts, json("kind" to "mcp_stream_feed", "event" to "mcp_stream_feed", "principal" to p, "code" to "stored"),
            ),
        )
    }

    // ── Launcher ingress lines (C2, A2, D1 audit) ──────────────────────────

    private val lp = "launcher:$p"
    private val sid = "ls_" + "c".repeat(32)
    private fun launcher(kind: String = "launcher_submit_pending", code: String = "pending") = IngressAuditWriter.LauncherLine(
        kind = kind, event = IngressAuditWriter.LAUNCHER_EVENT_SUBMIT, code = code, principal = lp,
        certDigest = committedSha256, schemaVersion = 1, submissionId = sid, correlationRef = "task:42/a.b-c",
        tainted = true, exemptApplied = false, textSha256 = previousSha256, textCodePoints = 12,
    )

    @Test
    fun buildsTheFixedLauncherLineWithoutText() {
        val o = JSONObject(IngressAuditWriter.buildLauncherLine(ts, launcher())!!)
        assertEquals("launcher_submit_pending", o.getString("kind"))
        assertEquals("launcher_submit_instruction", o.getString("event"))
        assertEquals("launcher", o.getString("origin"))
        assertEquals("submit_instruction", o.getString("op"))
        assertEquals(lp, o.getString("principal"))
        assertEquals(committedSha256, o.getString("certDigest"))
        assertEquals(1, o.getInt("schemaVersion"))
        assertEquals(sid, o.getString("submission_id"))
        assertEquals("task:42/a.b-c", o.getString("correlation_ref"))
        assertEquals(true, o.getBoolean("tainted"))
        assertEquals(false, o.getBoolean("exemptApplied"))
        assertEquals(previousSha256, o.getString("textSha256"))
        assertEquals(12, o.getInt("textCodePoints"))
        assertEquals("2024-11-15T05:53:20.000Z", o.getString("ts"))
        val keys = HashSet<String>()
        o.keys().forEach { keys.add(it) }
        assertEquals(
            setOf("ts", "kind", "event", "origin", "code", "principal", "certDigest", "op", "schemaVersion", "submission_id",
                "correlation_ref", "tainted", "exemptApplied", "textSha256", "textCodePoints"),
            keys,
        )
    }

    @Test
    fun everyLauncherSubmitKindIsWritable() {
        for (k in IngressAuditWriter.LAUNCHER_KINDS - "launcher_feed_read") assertNotNull(k, IngressAuditWriter.buildLauncherLine(ts, launcher(kind = k)))
        // A denied verification line: only the check that failed, no principal.
        val denied = IngressAuditWriter.LauncherLine(kind = "launcher_submit_denied", event = IngressAuditWriter.LAUNCHER_EVENT_SUBMIT, code = "verify_signature")
        val d = JSONObject(IngressAuditWriter.buildLauncherLine(ts, denied)!!)
        assertEquals("verify_signature", d.getString("code"))
        // Fact sheet §2: no origin is issued to a caller that failed verification.
        assertFalse(d.has("origin"))
        assertFalse(d.has("principal"))
    }

    @Test
    fun appRawToolLinesCarryFixedFieldsOnly() {
        val base = JSONObject().put("kind", "mcp_raw_tool_refused").put("event", "mcp_run_command")
            .put("principal", "a".repeat(32)).put("callId", "call-1").put("code", "gate")
        val o = JSONObject(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("signals", org.json.JSONArray(listOf("secret-read"))).toString())!!)
        assertEquals("gate", o.getString("code"))
        assertEquals("secret-read", o.getJSONArray("signals").getString(0))
        assertNotNull(IngressAuditWriter.buildRnRawToolLine(ts, base.toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("command", "ls").toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("signals", org.json.JSONArray(listOf("rm -rf"))).toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("kind", "mcp_raw_tool_handed_off").toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("event", "mcp_run_agent").toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, JSONObject(base.toString()).put("principal", "x").toString()))
        assertNull(IngressAuditWriter.buildRnRawToolLine(ts, "{}"))
    }

    @Test
    fun continuousLinesAreAClosedSet() {
        val o = JSONObject(IngressAuditWriter.buildContinuousLine(ts, "daily", "stop", "max_iterations", 50)!!)
        assertEquals("continuous_loop", o.getString("kind"))
        assertEquals("stop", o.getString("event"))
        assertEquals("max_iterations", o.getString("code"))
        assertEquals("daily", o.getString("agentId"))
        assertEquals(50, o.getInt("iteration"))
        assertFalse(JSONObject(IngressAuditWriter.buildContinuousLine(ts, "daily", "start", null, 1)!!).has("code"))
        assertNotNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "pass", "failed", 3))
        for (r in ContinuousStopReason.values()) assertNotNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "stop", r.code, 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "start", "ok", 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "pass", "free text", 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "stop", null, 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "other", null, 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "../x", "start", null, 1))
        assertNull(IngressAuditWriter.buildContinuousLine(ts, "daily", "start", null, -1))
    }

    @Test
    fun stopAllLinesAreAClosedSet() {
        val on = JSONObject(IngressAuditWriter.buildStopAllLine(ts, "on", 0)!!)
        assertEquals("stop_all", on.getString("kind"))
        assertEquals("on", on.getString("code"))
        assertFalse(on.has("failures"))
        assertEquals(2, JSONObject(IngressAuditWriter.buildStopAllLine(ts, "on_incomplete", 2)!!).getInt("failures"))
        assertNotNull(IngressAuditWriter.buildStopAllLine(ts, "off", 0))
        assertNull(IngressAuditWriter.buildStopAllLine(ts, "paused", 0))
        assertNull(IngressAuditWriter.buildStopAllLine(ts, "on", -1))
        assertEquals("on", IngressHaltCoordinator.haltAuditCode(emptyList()))
        assertEquals("on_failed", IngressHaltCoordinator.haltAuditCode(listOf("halt sentinel", "typed requests")))
        assertEquals("on_incomplete", IngressHaltCoordinator.haltAuditCode(listOf("typed requests")))
    }

    @Test
    fun refusesOffShapeLauncherFields() {
        val bad = listOf(
            launcher(kind = "launcher_submit_whatever"),
            launcher(code = "Has Spaces"),
            launcher().copy(event = "mcp_run_agent"),
            launcher().copy(principal = p), // an MCP principal is not a launcher principal
            launcher().copy(submissionId = "mr_" + "c".repeat(32)),
            launcher().copy(correlationRef = "free text with spaces"),
            launcher().copy(correlationRef = "x".repeat(257)),
            launcher().copy(textSha256 = "nothex"),
            launcher().copy(textCodePoints = LauncherIngressLimits.MAX_TEXT_CODE_POINTS + 1),
            launcher().copy(feedBytes = 10),
            IngressAuditWriter.LauncherLine(kind = "launcher_feed_read", event = IngressAuditWriter.LAUNCHER_EVENT_SUBMIT, code = "ok"),
            IngressAuditWriter.LauncherLine(kind = "launcher_feed_read", event = IngressAuditWriter.LAUNCHER_EVENT_FEED, code = "ok", submissionId = sid),
        )
        for (l in bad) assertNull(l.toString(), IngressAuditWriter.buildLauncherLine(ts, l))
        val feed = IngressAuditWriter.LauncherLine(
            kind = "launcher_feed_read", event = IngressAuditWriter.LAUNCHER_EVENT_FEED, code = "ok", principal = lp,
            certDigest = committedSha256, feedSha256 = previousSha256, feedBytes = 20_000,
        )
        val o = JSONObject(IngressAuditWriter.buildLauncherLine(ts, feed)!!)
        assertFalse(o.has("op"))
        assertEquals(20_000, o.getInt("feedBytes"))
    }
}
