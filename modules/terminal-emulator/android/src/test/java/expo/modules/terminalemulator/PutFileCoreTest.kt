package expo.modules.terminalemulator

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PutFileCore (RS-2 `put_file`): argument validation, the `filedir:` rule
 * target, the control areas, real-path resolution against a fake file
 * system, the decision order, the record-or-refuse write order, and the
 * remembered results. The shared fixture mcp-put-file-cases.json is also
 * checked against the TS code by __tests__/mcp-put-file.test.ts. Dummy values only.
 */
class PutFileCoreTest {
    private val fixture = McpFixtures.load("mcp-put-file-cases.json")
    private val principal = "0123456789abcdef0123456789abcdef"

    private fun refusal(r: Any): McpTypedOpDecision.Refusal = r as McpTypedOpDecision.Refusal

    // ── Arguments (TS parity) ─────────────────────────────────────────────

    @Test
    fun argumentsMatchTheSharedFixture() {
        val cases = fixture.getJSONArray("args")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val name = c.getString("name")
            val r = PutFileCore.validate(c.getJSONObject("args"))
            if (c.isNull("code")) {
                assertTrue(name, r is PutFileCore.Args)
                val a = r as PutFileCore.Args
                assertEquals(name, c.getInt("bytes"), a.bytes)
                assertEquals(name, c.getString("sha256"), a.sha256)
            } else {
                assertEquals(name, c.getString("code"), refusal(r).code)
                assertEquals(name, c.getString("message"), refusal(r).message)
            }
        }
    }

    @Test
    fun theDecodedCapIsInvalidParamsAndNeverTruncated() {
        val b64 = java.util.Base64.getEncoder()
        val path = "/data/user/0/app/files/home/a"
        val at = PutFileCore.validate(JSONObject().put("path", path).put("contentBase64", b64.encodeToString(ByteArray(PutFileCore.MAX_BYTES) { 7 })))
        assertEquals(PutFileCore.MAX_BYTES, (at as PutFileCore.Args).bytes)
        val over = PutFileCore.validate(JSONObject().put("path", path).put("contentBase64", b64.encodeToString(ByteArray(PutFileCore.MAX_BYTES + 1) { 7 })))
        assertEquals("invalid_params", refusal(over).code)
        assertEquals(PutFileCore.TOO_LARGE_MESSAGE, refusal(over).message)
        val long = PutFileCore.validate(JSONObject().put("path", path).put("contentBase64", "A".repeat(PutFileCore.MAX_BASE64_CHARS + 4)))
        assertEquals(PutFileCore.TOO_LARGE_MESSAGE, refusal(long).message)
        assertEquals(4 * ((PutFileCore.MAX_BYTES + 2) / 3), PutFileCore.MAX_BASE64_CHARS)
    }

    @Test
    fun strictBase64AgreesWithTheJdkAndRefusesOtherSpellings() {
        val rnd = java.util.Random(7)
        for (n in 0 until 40) {
            val b = ByteArray(n).also { rnd.nextBytes(it) }
            val s = java.util.Base64.getEncoder().encodeToString(b)
            assertTrue(b.contentEquals(PutFileCore.decodeBase64Strict(s)!!))
        }
        for (s in listOf("aGk", "aGk==", "aGl=", "aR==", "a===", "====", "aGk=\n", "aGVsbG8-", "aGVs\tbG8=")) {
            assertNull(s, PutFileCore.decodeBase64Strict(s))
        }
    }

    // ── filedir target ────────────────────────────────────────────────────

    @Test
    fun targetsMatchTheSharedFixture() {
        val t = fixture.getJSONArray("targets")
        for (i in 0 until t.length()) {
            val c = t.getJSONObject(i)
            assertEquals(c.getString("dir"), if (c.isNull("target")) null else c.getString("target"), PutFileCore.filedirTarget(c.getString("dir")))
        }
        val r = fixture.getJSONArray("ruleTargets")
        for (i in 0 until r.length()) {
            val c = r.getJSONObject(i)
            assertEquals(if (c.isNull("target")) null else c.getString("target"), PutFileCore.ruleTargetForRealPath(c.getString("realPath")))
        }
        val re = fixture.getJSONArray("targetRe")
        for (i in 0 until re.length()) {
            val c = re.getJSONObject(i)
            assertEquals(c.getString("target"), c.getBoolean("valid"), PutFileCore.TARGET_RE.matches(c.getString("target")))
            assertEquals(c.getString("target"), c.getBoolean("valid"), McpAlwaysAllowStore.isValidTarget(PutFileCore.OP, c.getString("target")))
        }
    }

    @Test
    fun aRuleIsMcpOnlyAndNonRecursive() {
        val home = "/data/user/0/app/files/home"
        assertTrue(McpAlwaysAllowStore.isTypedOp(PutFileCore.OP))
        assertTrue(McpAlwaysAllowStore.isValidPrincipalFor(PutFileCore.OP, principal))
        assertFalse(McpAlwaysAllowStore.isValidPrincipalFor(PutFileCore.OP, "launcher:$principal"))
        val rule = McpAlwaysAllowStore.Rule("r_00000000000000a1", principal, PutFileCore.OP, "filedir:$home/notes", null, "notes", 1L)
        fun m(realPath: String) = PutFileCore.ruleTargetForRealPath(realPath)?.let { McpAlwaysAllowStore.findMatch(listOf(rule), principal, PutFileCore.OP, it, null) }
        assertNotNull(m("$home/notes/a.md"))
        assertNull(m("$home/notes/sub/a.md"))
        assertNull(m("$home/notes2/a.md"))
        assertNull(m("$home/a.md"))
    }

    // ── Control areas ─────────────────────────────────────────────────────

    @Test
    fun controlAreasMatchTheSharedFixture() {
        val cases = fixture.getJSONArray("controlArea")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val paths = c.getJSONArray("paths").let { a -> (0 until a.length()).map { a.getString(it) } }
            val homeReal = if (c.isNull("homeReal")) null else c.getString("homeReal")
            val want = if (c.isNull("reason")) null else c.getString("reason")
            assertEquals(c.getString("name"), want, PutFileCore.controlAreaReason(paths, c.getString("home"), homeReal))
        }
    }

    // ── Resolution (the write_file real-path check, then parent + control areas) ─

    private class FakeFs(
        private val entries: Map<String, McpRawToolDecision.Stat>,
        private val dirs: Set<String>,
        private val real: Map<String, String>,
    ) : McpRawToolDecision.Fs {
        override fun lstat(path: String) = entries[path]
        override fun isDirFollow(path: String) = path in dirs
        override fun realPath(path: String) = real[path]
    }

    private val dir = McpRawToolDecision.Stat(McpRawToolDecision.Kind.DIR, 2)
    private val file1 = McpRawToolDecision.Stat(McpRawToolDecision.Kind.FILE, 1)
    private val home = "/data/user/0/app/files/home"
    private val homeReal = "/data/data/app/files/home"

    private fun fs(extra: Map<String, McpRawToolDecision.Stat> = emptyMap(), extraDirs: Set<String> = emptySet(), extraReal: Map<String, String> = emptyMap()) = FakeFs(
        mapOf("/" to dir, home to dir, "$home/notes" to dir, "$home/.shelly" to dir, "$home/.shelly/agents" to dir) + extra,
        setOf("/", home, "$home/notes", "$home/.shelly", "$home/.shelly/agents") + extraDirs,
        mapOf(home to homeReal, "$home/notes" to "$homeReal/notes", "$home/.shelly/agents" to "$homeReal/.shelly/agents", "/" to "/") + extraReal,
    )

    @Test
    fun resolvesToTheRealPathWithTheRealParentAsTarget() {
        val r = PutFileCore.resolveWith(home, "$home/notes/a.md", listOf(home), fs()) as PutFileCore.Resolved
        assertEquals("$homeReal/notes/a.md", r.realPath)
        assertEquals("filedir:$homeReal/notes", r.target)
        assertEquals(PutFileCore.sha256Hex("$homeReal/notes/a.md".toByteArray(Charsets.UTF_8)), r.pathSha256)
    }

    @Test
    fun aSymlinkedDirIsJudgedWhereItPoints() {
        val f = fs(mapOf("$home/link" to McpRawToolDecision.Stat(McpRawToolDecision.Kind.LINK, 1)), setOf("$home/link"), mapOf("$home/link" to "$homeReal/notes"))
        val r = PutFileCore.resolveWith(home, "$home/link/a.md", listOf(home), f) as PutFileCore.Resolved
        assertEquals("filedir:$homeReal/notes", r.target)
        // A link into the agents dir is refused, whatever the path as sent says.
        val bad = fs(mapOf("$home/l2" to McpRawToolDecision.Stat(McpRawToolDecision.Kind.LINK, 1)), setOf("$home/l2"), mapOf("$home/l2" to "$homeReal/.shelly/agents"))
        assertEquals(PutFileCore.CONTROL_AREA, PutFileCore.resolveWith(home, "$home/l2/x.json", listOf(home), bad))
    }

    @Test
    fun controlAreasAndLinksAreRefusedAsPolicyDenied() {
        assertEquals(PutFileCore.CONTROL_AREA, PutFileCore.resolveWith(home, "$home/.shelly/agents/a.json", listOf(home), fs()))
        val link = PutFileCore.resolveWith(home, "$home/notes/a.md", listOf(home), fs(mapOf("$home/notes/a.md" to McpRawToolDecision.Stat(McpRawToolDecision.Kind.LINK, 1))))
        assertEquals("policy_denied", refusal(link).code)
        val hard = PutFileCore.resolveWith(home, "$home/notes/a.md", listOf(home), fs(mapOf("$home/notes/a.md" to McpRawToolDecision.Stat(McpRawToolDecision.Kind.FILE, 2))))
        assertEquals("policy_denied", refusal(hard).code)
        val outside = PutFileCore.resolveWith(home, "/sdcard/x/a.md", listOf(home), fs())
        assertEquals("policy_denied", refusal(outside).code)
        assertTrue(PutFileCore.resolveWith(home, "$home/notes/a.md", listOf(home), fs(mapOf("$home/notes/a.md" to file1))) is PutFileCore.Resolved)
    }

    @Test
    fun aMissingParentIsRefusedNeverCreated() {
        assertEquals(PutFileCore.PARENT_MISSING, PutFileCore.resolveWith(home, "$home/new/a.md", listOf(home), fs()))
    }

    // ── Decision order ────────────────────────────────────────────────────

    private class Steps(
        var on: Boolean = true,
        var current: Boolean = true,
        var halted: Boolean = false,
        var resolved: Any = PutFileCore.Resolved("/h/notes/a.md", "a".repeat(64), "filedir:/h/notes"),
        var prior: PutFileCore.Remembered? = null,
        var rule: String? = null,
        var live: Boolean = false,
        var landedResult: Boolean = true,
    ) : PutFileCore.Steps {
        val calls = ArrayList<String>()
        override fun typedOpsOn(): Boolean { calls.add("setting"); return on }
        override fun epochCurrent(): Boolean { calls.add("epoch"); return current }
        override fun halted(): Boolean { calls.add("halted"); return halted }
        override fun resolve(path: String): Any { calls.add("resolve"); return resolved }
        override fun existing(principal: String, requestId: String): PutFileCore.Remembered? { calls.add("existing"); return prior }
        override fun landed(r: PutFileCore.Remembered, realPath: String): Boolean { calls.add("landed"); return landedResult }
        override fun matchRule(principal: String, target: String): String? { calls.add("rule:$target"); return rule }
        override fun rnLive(): Boolean { calls.add("live"); return live }
    }

    private val content = "hello\n".toByteArray(Charsets.UTF_8)
    private fun req(args: JSONObject = JSONObject().put("path", "/h/notes/a.md").put("contentBase64", "aGVsbG8K").put("requestId", "req_12345"), tool: String = PutFileCore.OP, at: Long = 1_000L) =
        McpTypedOpDecision.Request("c1", tool, args, principal, at)

    @Test
    fun stagesRunInTheSharedOrder() {
        assertEquals(
            setOf(IngressDecision.Stage.SETTING, IngressDecision.Stage.ARGS, IngressDecision.Stage.EPOCH, IngressDecision.Stage.STOP_ALL,
                IngressDecision.Stage.STEP7, IngressDecision.Stage.IDEMPOTENT, IngressDecision.Stage.ALWAYS_ALLOW),
            IngressDecision.STAGES.getValue(IngressDecision.OP_PUT_FILE),
        )
        val s = Steps(rule = "r_00000000000000a1")
        val out = PutFileCore.decide(req(), s, 1_000L)
        assertTrue(out is PutFileCore.Outcome.Execute)
        assertEquals(listOf("setting", "epoch", "halted", "resolve", "existing", "rule:filedir:/h/notes"), s.calls)
        val x = out as PutFileCore.Outcome.Execute
        assertTrue(content.contentEquals(x.args.content))
        assertEquals("/h/notes/a.md", x.resolved.realPath)
    }

    @Test
    fun earlierStagesWinAndNoRuleRescuesThem() {
        assertEquals("disabled", (PutFileCore.decide(req(), Steps(on = false, rule = "r_1"), 1_000L) as PutFileCore.Outcome.Refuse).refusal.code)
        assertEquals("invalid_params", (PutFileCore.decide(req(JSONObject().put("path", "rel")), Steps(rule = "r_1"), 1_000L) as PutFileCore.Outcome.Refuse).refusal.code)
        assertEquals("invalid_params", (PutFileCore.decide(req(tool = "run_agent"), Steps(rule = "r_1"), 1_000L) as PutFileCore.Outcome.Refuse).refusal.code)
        assertEquals("revoked", (PutFileCore.decide(req(), Steps(current = false, rule = "r_1"), 1_000L) as PutFileCore.Outcome.Refuse).refusal.code)
        val halted = Steps(halted = true, rule = "r_1")
        assertEquals("halted", (PutFileCore.decide(req(), halted, 1_000L) as PutFileCore.Outcome.Refuse).refusal.code)
        assertFalse(halted.calls.contains("resolve"))
        val denied = Steps(resolved = PutFileCore.CONTROL_AREA, rule = "r_1")
        assertEquals(PutFileCore.CONTROL_AREA, (PutFileCore.decide(req(), denied, 1_000L) as PutFileCore.Outcome.Refuse).refusal)
        assertTrue(denied.calls.none { it.startsWith("rule:") })
    }

    @Test
    fun aRepeatedRequestIdReturnsTheEarlierResultBeforeTheRule() {
        val r = PutFileCore.Resolved("/h/notes/a.md", "a".repeat(64), "filedir:/h/notes")
        val prior = PutFileCore.Remembered(principal, "req_12345", r.pathSha256, PutFileCore.sha256Hex(content), content.size, 1L)
        val s = Steps(resolved = r, prior = prior, rule = "r_1")
        assertEquals(PutFileCore.Outcome.Existing(prior), PutFileCore.decide(req(), s, 1_000L))
        assertTrue(s.calls.none { it.startsWith("rule:") })
        // The same entry does NOT answer when its write is not known landed with its
        // bytes still on disk: the request falls through to the rule and writes again.
        val unlanded = Steps(resolved = r, prior = prior, rule = "r_1", landedResult = false)
        assertTrue(PutFileCore.decide(req(), unlanded, 1_000L) is PutFileCore.Outcome.Execute)
        assertTrue(unlanded.calls.any { it.startsWith("rule:") })
        val other = Steps(resolved = r, prior = prior.copy(sha256 = "f".repeat(64)))
        assertEquals(PutFileCore.REQUEST_ID_REUSED, (PutFileCore.decide(req(), other, 1_000L) as PutFileCore.Outcome.Refuse).refusal)
        // Without a requestId nothing is looked up.
        val none = Steps(rule = "r_1")
        PutFileCore.decide(req(JSONObject().put("path", "/h/notes/a.md").put("contentBase64", "aGVsbG8K")), none, 1_000L)
        assertFalse(none.calls.contains("existing"))
    }

    @Test
    fun noRuleHandsOffOnlyWhenFreshAndRnIsLive() {
        assertEquals(PutFileCore.Outcome.Handoff, PutFileCore.decide(req(), Steps(live = true), 1_000L))
        assertEquals(PutFileCore.NOT_ATTENDED, (PutFileCore.decide(req(), Steps(live = false), 1_000L) as PutFileCore.Outcome.Refuse).refusal)
        assertEquals(PutFileCore.NOT_ATTENDED, (PutFileCore.decide(req(), Steps(live = true), 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS + 1) as PutFileCore.Outcome.Refuse).refusal)
        // A dir no rule can name is never looked up.
        val noTarget = Steps(resolved = PutFileCore.Resolved("/h/a", "a".repeat(64), null), rule = "r_1")
        assertEquals(PutFileCore.NOT_ATTENDED, (PutFileCore.decide(req(), noTarget, 1_000L) as PutFileCore.Outcome.Refuse).refusal)
        assertTrue(noTarget.calls.none { it.startsWith("rule:") })
    }

    // ── Write order: record-or-refuse ─────────────────────────────────────

    private class Writes(
        val temp: Boolean = true,
        val firstCheck: McpTypedOpDecision.Refusal? = null,
        val secondCheck: McpTypedOpDecision.Refusal? = null,
        val recorded: Boolean = true,
        val remembered: Boolean = true,
        val renamed: Boolean = true,
        val landedThrows: Boolean = false,
    ) : PutFileCore.WriteSteps {
        val calls = ArrayList<String>()
        var tempExists = false
        var visible = false
        private var checks = 0
        override fun writeTemp(): Boolean { calls.add("temp"); tempExists = temp; return temp }
        override fun stillSame(): McpTypedOpDecision.Refusal? { calls.add("check"); checks++; return if (checks == 1) firstCheck else secondCheck }
        override fun record(): Boolean { calls.add("record"); return recorded }
        override fun remember(): Boolean { calls.add("remember"); return remembered }
        override fun publish(): Boolean { calls.add("publish"); if (renamed) { visible = true; tempExists = false }; return renamed }
        override fun markLanded() { calls.add("landed"); if (landedThrows) throw RuntimeException("landed store unavailable") }
        override fun discardTemp() { calls.add("discard"); tempExists = false }
    }

    @Test
    fun writtenInTheFixedOrder() {
        val w = Writes()
        assertNull(PutFileCore.runWrite(w))
        assertEquals(listOf("temp", "check", "record", "check", "remember", "publish", "landed"), w.calls)
        assertTrue(w.visible)
        assertFalse(w.tempExists)
    }

    @Test
    fun aLandedMarkThatThrowsNeverFailsAVisibleWrite() {
        val w = Writes(landedThrows = true)
        assertNull(PutFileCore.runWrite(w))
        assertTrue(w.visible)
        assertFalse(w.tempExists)
    }

    @Test
    fun anIdempotencyRecordThatIsNotSavedNeverBecomesVisible() {
        val w = Writes(remembered = false)
        assertEquals(PutFileCore.REMEMBER_FAILED, PutFileCore.runWrite(w))
        assertEquals(listOf("temp", "check", "record", "check", "remember", "discard"), w.calls)
        assertFalse(w.visible)
        assertFalse(w.tempExists)
    }

    @Test
    fun aRememberedEntryAnswersOnlyWhenTheWriteIsStillOnDisk() {
        val r = PutFileCore.Remembered(principal, "req_12345", "a".repeat(64), "b".repeat(64), 3, 1_000L)
        assertTrue(PutFileCore.landedOnDisk(r, "b".repeat(64)))
        assertFalse(PutFileCore.landedOnDisk(r, "c".repeat(64)))
        assertFalse(PutFileCore.landedOnDisk(r, null))
        assertFalse(PutFileCore.landedOnDisk(r, ""))
    }

    @Test
    fun aRetryAnswersOnlyForALandedEntryWhoseBytesAreStillOnDisk() {
        val landed = PutFileCore.Remembered(principal, "req_12345", "a".repeat(64), "b".repeat(64), 3, 1_000L, landed = true)
        val unlanded = landed.copy(landed = false)
        assertEquals(PutFileCore.RetryAction.ANSWER_EXISTING, PutFileCore.retryAction(landed, "b".repeat(64)))
        assertEquals(PutFileCore.RetryAction.WRITE_AGAIN, PutFileCore.retryAction(landed, null))
        assertEquals(PutFileCore.RetryAction.WRITE_AGAIN, PutFileCore.retryAction(landed, "c".repeat(64)))
        // The rename-failed case: identical bytes happen to sit at the path, but they are
        // not the recorded write, so an unlanded entry never answers for them.
        assertEquals(PutFileCore.RetryAction.WRITE_AGAIN, PutFileCore.retryAction(unlanded, "b".repeat(64)))
        assertEquals(PutFileCore.RetryAction.WRITE_AGAIN, PutFileCore.retryAction(unlanded, null))
    }

    @Test
    fun rememberedEntriesRoundTripTheLandedFlag() {
        val entries = listOf(
            PutFileCore.Remembered(principal, "req_12345", "a".repeat(64), "b".repeat(64), 3, 1_000L, landed = true),
            PutFileCore.Remembered(principal, "req_67890", "a".repeat(64), "b".repeat(64), 3, 1_001L),
        )
        val decoded = PutFileCore.decodeRemembered(PutFileCore.encodeRemembered(entries))
        assertEquals(entries, decoded)
    }

    @Test
    fun aRecordThatIsNotWrittenNeverBecomesVisible() {
        val w = Writes(recorded = false)
        assertEquals(PutFileCore.AUDIT_FAILED, PutFileCore.runWrite(w))
        assertEquals(listOf("temp", "check", "record", "discard"), w.calls)
        assertFalse(w.visible)
        assertFalse(w.tempExists)
    }

    @Test
    fun aFailedRenameIsStoreFailedAndTheRecordStays() {
        val w = Writes(renamed = false)
        assertEquals(PutFileCore.STORE_FAILED, PutFileCore.runWrite(w))
        assertEquals(listOf("temp", "check", "record", "check", "remember", "publish", "discard"), w.calls)
        assertFalse(w.visible)
        assertFalse(w.tempExists)
        assertFalse(PutFileCore.STORE_FAILED.code == PutFileCore.AUDIT_FAILED.code)
    }

    @Test
    fun aFailedTempFileOrAChangeStopsBeforeTheRecordOrTheRename() {
        val t = Writes(temp = false)
        assertEquals(PutFileCore.WRITE_FAILED, PutFileCore.runWrite(t))
        assertFalse(t.calls.contains("record"))
        val before = Writes(firstCheck = PutFileCore.HALTED)
        assertEquals(PutFileCore.HALTED, PutFileCore.runWrite(before))
        assertFalse(before.calls.contains("record"))
        assertFalse(before.tempExists)
        val after = Writes(secondCheck = PutFileCore.TARGET_CHANGED)
        assertEquals(PutFileCore.TARGET_CHANGED, PutFileCore.runWrite(after))
        assertFalse(after.calls.contains("publish"))
        assertFalse(after.visible)
        assertFalse(after.tempExists)
    }

    // ── Results and remembered entries ────────────────────────────────────

    @Test
    fun resultsCarryHashesNeverThePath() {
        val ok = JSONObject(PutFileCore.writtenResult("a".repeat(64), "b".repeat(64), 6, "req_12345", existing = false))
        assertTrue(ok.getBoolean("ok"))
        assertEquals(setOf("pathSha256", "sha256", "bytes", "requestId"), ok.getJSONObject("data").keys().asSequence().toSet())
        val err = JSONObject(PutFileCore.errorResult(PutFileCore.AUDIT_FAILED))
        assertEquals("audit_failed", err.getString("code"))
    }

    @Test
    fun rememberedEntriesRoundTripPruneAndFind() {
        val e = PutFileCore.Remembered(principal, "req_12345", "a".repeat(64), "b".repeat(64), 6, 1_000L)
        val decoded = PutFileCore.decodeRemembered(PutFileCore.encodeRemembered(listOf(e)))
        assertEquals(listOf(e), decoded)
        assertEquals(e, PutFileCore.find(listOf(e), principal, "req_12345", 1_000L + PutFileCore.REQUEST_ID_WINDOW_MS))
        assertNull(PutFileCore.find(listOf(e), principal, "req_12345", 1_001L + PutFileCore.REQUEST_ID_WINDOW_MS))
        assertNull(PutFileCore.find(listOf(e), "f".repeat(32), "req_12345", 1_000L))
        val many = (1..100).map { e.copy(requestId = "req_${it.toString().padStart(6, '0')}", at = 1_000L + it) }
        assertEquals(PutFileCore.MAX_REMEMBERED, PutFileCore.prune(many, 2_000L).size)
        assertNull(PutFileCore.decodeRemembered("""{"v":1,"entries":[{"p":"x"}]}"""))
        assertNull(PutFileCore.decodeRemembered("{"))
    }

    @Test
    fun auditLinesCarryNoPathAndRnCannotForgeAWrite() {
        val line = IngressAuditWriter.buildPutFileLine(5L, principal, "written", "a".repeat(64), "b".repeat(64), 6)!!
        assertEquals(setOf("ts", "kind", "event", "principal", "code", "pathSha256", "sha256", "bytes"), JSONObject(line).keys().asSequence().toSet())
        assertNull(IngressAuditWriter.buildPutFileLine(5L, principal, "written", "a".repeat(64), null, 6))
        val rn = """{"kind":"mcp_put_file","event":"mcp_put_file","principal":"$principal","code":"approval_requested"}"""
        assertNotNull(IngressAuditWriter.buildPutFileLineFromJson(5L, rn))
        assertNull(IngressAuditWriter.buildPutFileLineFromJson(5L, rn.replace("approval_requested", "written")))
        assertNull(IngressAuditWriter.buildPutFileLineFromJson(5L, rn.replace("\"code\"", "\"path\":\"/x\",\"code\"")))
    }
}
