package expo.modules.terminalemulator

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** StagedEnvSecretCore: apply_staged_env_secret validation, stage check, .env scan, decision, results. Fake values only. */
class StagedEnvSecretCoreTest {
    private val principal = "0123456789abcdef0123456789abcdef"
    private val value = "test-value-0123456789"
    private val name = "AIDB_API_KEY"

    private fun bytes(s: String) = s.toByteArray(Charsets.UTF_8)
    private fun args(stage: ByteArray, n: Int? = null, sha: String? = null, nm: String = name): JSONObject =
        JSONObject().put("name", nm).put("expectedSha256", sha ?: StagedEnvSecretCore.sha256Hex(stage)).put("expectedBytes", n ?: stage.size)

    private fun code(r: Any): String = (r as McpTypedOpDecision.Refusal).code
    private fun parsed(stage: ByteArray) = StagedEnvSecretCore.validate(args(stage)) as StagedEnvSecretCore.Args

    // ── validate ──────────────────────────────────────────────────────────

    @Test
    fun validateAcceptsTheThreeArgs() {
        val st = bytes("$value\n")
        val a = StagedEnvSecretCore.validate(args(st))
        assertTrue(a is StagedEnvSecretCore.Args)
        a as StagedEnvSecretCore.Args
        assertEquals(name, a.name)
        assertEquals(st.size, a.expectedBytes)
    }

    @Test
    fun validateIsStrict() {
        val st = bytes(value)
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("extra", 1))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("value", value))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st, nm = "OTHER_KEY"))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st, nm = "aidb_api_key"))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(JSONObject().put("expectedSha256", "0".repeat(64)).put("expectedBytes", 5))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("name", 5))))
        for (sha in listOf("", "ABC", "A".repeat(64), "g".repeat(64), "0".repeat(63), "0".repeat(65))) {
            assertEquals(sha, "invalid_params", code(StagedEnvSecretCore.validate(args(st, sha = sha))))
        }
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("expectedSha256", 5))))
    }

    @Test
    fun validateBytesBounds() {
        val st = bytes(value)
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st, n = 0))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st, n = -1))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st, n = StagedEnvSecretCore.MAX_STAGE_BYTES + 1))))
        assertTrue(StagedEnvSecretCore.validate(args(st, n = 1)) is StagedEnvSecretCore.Args)
        assertTrue(StagedEnvSecretCore.validate(args(st, n = StagedEnvSecretCore.MAX_STAGE_BYTES)) is StagedEnvSecretCore.Args)
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("expectedBytes", "22"))))
        assertEquals("invalid_params", code(StagedEnvSecretCore.validate(args(st).put("expectedBytes", 22.5))))
    }

    @Test
    fun validateAcceptsAWholeDouble() {
        val st = bytes(value)
        val r = StagedEnvSecretCore.validate(args(st).put("expectedBytes", st.size.toDouble()))
        assertTrue(r is StagedEnvSecretCore.Args)
        assertEquals(st.size, (r as StagedEnvSecretCore.Args).expectedBytes)
    }

    // ── checkStage / valueOf ──────────────────────────────────────────────

    // Cross-language vectors from scripts/local-llm-stage-proof.py at drop time.
    @Test
    fun localStageChecksTheIntendedOriginAndExactRawFile() {
        val st = bytes("$value\n")
        val a = StagedEnvSecretCore.Args("LOCAL_LLM_API_KEY", "c40eda7438b35965e6d174ac9900e02ac0e5ca86928e6c3995be52f355b85e80", st.size)
        val correct = bytes("LOCAL_LLM_URL='http://192.168.1.10:8080/v1'\n")
        assertArrayEquals(bytes(value), StagedEnvSecretCore.checkStage(st, a, correct) as ByteArray)
        assertTrue(StagedEnvSecretCore.matchesRequest(bytes(value), a, correct))
        for (url in listOf("http://192.168.1.11:8080", "https://192.168.1.10:8080", "http://192.168.1.10:8081")) {
            val env = bytes("LOCAL_LLM_URL=$url\n")
            assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(st, a, env)))
            assertFalse(StagedEnvSecretCore.matchesRequest(bytes(value), a, env))
        }
        val unbound = StagedEnvSecretCore.Args(a.name, StagedEnvSecretCore.sha256Hex(st), st.size)
        assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(st, unbound, correct)))
        assertFalse(StagedEnvSecretCore.matchesRequest(bytes(value), unbound, correct))
        assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(bytes("other-value-012345678\n"), a, correct)))
    }

    @Test
    fun localStageNormalizesDnsDefaultPortsPathsAndIpv6Literals() {
        val plain = bytes(value)
        val a = StagedEnvSecretCore.Args("LOCAL_LLM_API_KEY", "827f26f41c52fb42feedd154f96ec99e9911f085f38b3fb3d2f04dee8079db00", plain.size)
        val dns = bytes("LOCAL_LLM_URL=\"HTTPS://Inference.Example.Test:443/another/path?q=1\"\r\n")
        assertArrayEquals(plain, StagedEnvSecretCore.checkStage(plain, a, dns) as ByteArray)
        assertTrue(StagedEnvSecretCore.matchesRequest(plain, a, dns))
        val nl = bytes("$value\n")
        val v6 = StagedEnvSecretCore.Args(a.name, "50f29fd8fc688cc519efa5cb05f5a8ef4be82360445f4662476a5b5719643990", nl.size)
        for (host in listOf("[fd00::a]", "[fd00:0000:0:0:0:0:0:000A]")) {
            assertArrayEquals(plain, StagedEnvSecretCore.checkStage(nl, v6, bytes("LOCAL_LLM_URL=https://$host\n")) as ByteArray)
        }
    }

    @Test
    fun localStageRefusesNoncanonicalNumericIpv4Declarations() {
        val plain = bytes(value)
        for (host in listOf("0300.0250.01.012", "192.168.266", "0xc0a8010a", "3232235786", "192.168.1.10.")) {
            val origin = "http://$host:8080"
            val digest = StagedEnvSecretCore.sha256Hex(bytes("shelly-local-llm-stage-v1\u0000$origin\u0000$value"))
            val args = StagedEnvSecretCore.Args("LOCAL_LLM_API_KEY", digest, plain.size)
            assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(plain, args, bytes("LOCAL_LLM_URL=$origin"))))
        }
    }

    @Test
    fun localStageBindsUnicodeDnsAndItsAsciiFormToTheSameOrigin() {
        val plain = bytes(value)
        val a = StagedEnvSecretCore.Args("LOCAL_LLM_API_KEY", "ede9a719530e6036a0fd6ed350044de3c0d91f6feb662109add730a7088f334e", plain.size)
        for (host in listOf("bücher.example.test", "BU\u0308CHER.example.test", "xn--bcher-kva.example.test")) {
            assertArrayEquals(plain, StagedEnvSecretCore.checkStage(plain, a, bytes("LOCAL_LLM_URL=https://$host/v1")) as ByteArray)
        }
        // Transitional IDNA maps ß to ss. They are distinct origins to the
        // broker's WHATWG parser; require the ASCII spelling for this label.
        val ss = StagedEnvSecretCore.sha256Hex(bytes("shelly-local-llm-stage-v1\u0000https://fass.example.test\u0000$value"))
        val wrong = StagedEnvSecretCore.Args(a.name, ss, plain.size)
        assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(plain, wrong, bytes("LOCAL_LLM_URL=https://faß.example.test"))))
    }

    @Test
    fun localStageFailsClosedOnMissingMalformedOrAmbiguousConfiguration() {
        val plain = bytes(value)
        val a = StagedEnvSecretCore.Args("LOCAL_LLM_API_KEY", "827f26f41c52fb42feedd154f96ec99e9911f085f38b3fb3d2f04dee8079db00", plain.size)
        val url = "https://inference.example.test"
        for (config in listOf("", " export LOCAL_LLM_URL=$url", "OTHER=x\rLOCAL_LLM_URL=$url",
            "LOCAL_LLM_URL=$url\nLOCAL_LLM_URL=$url", "LOCAL_LLM_URL=https://operator@inference.example.test",
            "LOCAL_LLM_URL=https://", "LOCAL_LLM_URL=ftp://inference.example.test")) {
            assertEquals("origin_digest_mismatch", code(StagedEnvSecretCore.checkStage(plain, a, bytes(config))))
        }
    }

    @Test
    fun checkStageSizeThenDigest() {
        val st = bytes(value)
        assertEquals("size_mismatch", code(StagedEnvSecretCore.checkStage(st, StagedEnvSecretCore.Args(name, StagedEnvSecretCore.sha256Hex(st), st.size + 1))))
        assertEquals("digest_mismatch", code(StagedEnvSecretCore.checkStage(st, StagedEnvSecretCore.Args(name, "0".repeat(64), st.size))))
        // A wrong size is reported before a wrong digest.
        assertEquals("size_mismatch", code(StagedEnvSecretCore.checkStage(st, StagedEnvSecretCore.Args(name, "0".repeat(64), st.size + 1))))
    }

    @Test
    fun checkStageReturnsTheValueWithAndWithoutFinalNewline() {
        for (text in listOf(value, "$value\n")) {
            val st = bytes(text)
            val v = StagedEnvSecretCore.checkStage(st, parsed(st))
            assertTrue(v is ByteArray)
            assertArrayEquals(bytes(value), v as ByteArray)
        }
    }

    @Test
    fun checkStageRefusesBadValues() {
        val bad = listOf(
            "short12", // 7 chars
            "short1\n",
            "has space 12345",
            "quo\"te-12345678",
            "quo'te-12345678",
            "dol\$lar-123456",
            "back`tick-12345",
            "tilde~12345678",
            "hash#12345678",
            "semi;12345678",
            "back\\slash-1234",
            "cr-12345678\r\n",
            "cr-12345678\r",
            "あいうえおかきくけこ",
            "café-12345678",
            "line-one-12345\nline-two-12345\n",
            "line-one-12345\n\n",
            "\n$value",
            "",
        )
        for (text in bad) {
            val st = bytes(text)
            if (st.isEmpty()) {
                assertNull(StagedEnvSecretCore.valueOf(st))
                continue
            }
            val r = StagedEnvSecretCore.checkStage(st, StagedEnvSecretCore.Args(name, StagedEnvSecretCore.sha256Hex(st), st.size))
            assertEquals(text, "invalid_value", code(r))
        }
    }

    @Test
    fun valueOfAcceptsTheAllowedCharsAndTheMinimumLength() {
        assertNotNull(StagedEnvSecretCore.valueOf(bytes("Az09._+/=:@%,-")))
        assertNotNull(StagedEnvSecretCore.valueOf(bytes("12345678")))
        assertNull(StagedEnvSecretCore.valueOf(bytes("1234567")))
        assertNull(StagedEnvSecretCore.valueOf(bytes("1234567\n")))
    }

    // ── existing / appended ───────────────────────────────────────────────

    private fun existing(env: String) = StagedEnvSecretCore.existing(bytes(env), name, bytes(value))

    @Test
    fun existingAbsentSameDifferent() {
        assertTrue(existing("") is StagedEnvSecretCore.Existing.Absent)
        assertTrue(existing("OTHER=1\nFOO=bar\n") is StagedEnvSecretCore.Existing.Absent)
        assertTrue(existing("AIDB_API_KEY_OLD=x\n") is StagedEnvSecretCore.Existing.Absent)
        assertTrue(existing("$name=$value\n") is StagedEnvSecretCore.Existing.Same)
        assertTrue(existing("$name=other-value-12345\n") is StagedEnvSecretCore.Existing.Different)
        assertTrue(existing("$name=\n") is StagedEnvSecretCore.Existing.Different)
    }

    @Test
    fun existingParsesExportQuotesAndComments() {
        assertTrue(existing("export $name=$value\n") is StagedEnvSecretCore.Existing.Same)
        assertTrue(existing("  export   $name = $value  \n") is StagedEnvSecretCore.Existing.Same)
        assertTrue(existing("$name=\"$value\"\n") is StagedEnvSecretCore.Existing.Same)
        assertTrue(existing("$name='$value'\n") is StagedEnvSecretCore.Existing.Same)
        assertTrue(existing("$name=\"different-value-1\"\n") is StagedEnvSecretCore.Existing.Different)
        assertTrue(existing("# $name=$value\nOTHER=1\n") is StagedEnvSecretCore.Existing.Absent)
        assertTrue(existing("  # $name=other\n$name=$value") is StagedEnvSecretCore.Existing.Same)
        // Two lines, one differs: never an overwrite.
        assertTrue(existing("$name=$value\n$name=different-value-1\n") is StagedEnvSecretCore.Existing.Different)
        assertTrue(existing("$name=different-value-1\n$name=$value\n") is StagedEnvSecretCore.Existing.Different)
        assertTrue(existing("$name=$value\r\n") is StagedEnvSecretCore.Existing.Same)
    }

    @Test
    fun appendedAddsASeparatorOnlyWhenNeeded() {
        val v = bytes(value)
        assertEquals("$name=$value\n", String(StagedEnvSecretCore.appended(ByteArray(0), name, v), Charsets.UTF_8))
        assertEquals("A=1\n$name=$value\n", String(StagedEnvSecretCore.appended(bytes("A=1\n"), name, v), Charsets.UTF_8))
        assertEquals("A=1\n$name=$value\n", String(StagedEnvSecretCore.appended(bytes("A=1"), name, v), Charsets.UTF_8))
        assertEquals("A=1\n\n$name=$value\n", String(StagedEnvSecretCore.appended(bytes("A=1\n\n"), name, v), Charsets.UTF_8))
        // The original bytes are a strict prefix of the result.
        val env = bytes("# keep\nA=1")
        val out = StagedEnvSecretCore.appended(env, name, v)
        assertArrayEquals(env, out.copyOf(env.size))
    }

    // ── decide ────────────────────────────────────────────────────────────

    private class FakeSteps(
        var on: Boolean = true,
        var epoch: Boolean = true,
        var halted: Boolean = false,
        var rule: String? = null,
        var live: Boolean = true,
    ) : StagedEnvSecretCore.Steps {
        val asked = ArrayList<String>()
        var askedName: String? = null
        override fun typedOpsOn(): Boolean { asked.add("setting"); return on }
        override fun epochCurrent(): Boolean { asked.add("epoch"); return epoch }
        override fun halted(): Boolean { asked.add("halted"); return halted }
        override fun matchRule(principal: String, name: String): String? { asked.add("rule"); askedName = name; return rule }
        override fun rnLive(): Boolean { asked.add("live"); return live }
    }

    private fun req(a: JSONObject? = null, tool: String = StagedEnvSecretCore.OP, at: Long = 1_000L): McpTypedOpDecision.Request {
        val st = bytes("$value\n")
        return McpTypedOpDecision.Request("c1", tool, a ?: args(st), principal, at)
    }

    private fun refuse(o: StagedEnvSecretCore.Outcome) = o as StagedEnvSecretCore.Outcome.Refuse

    @Test
    fun disabledComesFirstAndAsksNothingElse() {
        val s = FakeSteps(on = false, epoch = false, halted = true)
        val o = refuse(StagedEnvSecretCore.decide(req(JSONObject().put("bogus", 1)), s, 1_000L))
        assertEquals("disabled", o.refusal.code)
        assertEquals(listOf("setting"), s.asked)
    }

    @Test
    fun invalidArgsBeforeEpochAndHalt() {
        val s = FakeSteps(epoch = false, halted = true)
        assertEquals("invalid_params", refuse(StagedEnvSecretCore.decide(req(JSONObject().put("bogus", 1)), s, 1_000L)).refusal.code)
        assertEquals("invalid_params", refuse(StagedEnvSecretCore.decide(req(tool = "run_agent"), s, 1_000L)).refusal.code)
        assertEquals(listOf("setting", "setting"), s.asked)
    }

    @Test
    fun epochThenHaltedThenRule() {
        val r = "r_0123456789abcdef"
        val revoked = refuse(StagedEnvSecretCore.decide(req(), FakeSteps(epoch = false, halted = true, rule = r), 1_000L))
        assertEquals("revoked", revoked.refusal.code)
        assertEquals(name, revoked.name)
        val halted = refuse(StagedEnvSecretCore.decide(req(), FakeSteps(halted = true, rule = r), 1_000L))
        assertEquals("halted", halted.refusal.code)
        assertEquals(name, halted.name)
    }

    @Test
    fun ruleExecutesWithoutAskingTheUi() {
        val s = FakeSteps(rule = "r_0123456789abcdef", live = false)
        val o = StagedEnvSecretCore.decide(req(), s, 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS * 10)
        assertTrue(o is StagedEnvSecretCore.Outcome.Execute)
        o as StagedEnvSecretCore.Outcome.Execute
        assertEquals("r_0123456789abcdef", o.ruleId)
        assertEquals(name, o.args.name)
        assertEquals(name, s.askedName)
        assertEquals(listOf("setting", "epoch", "halted", "rule"), s.asked)
    }

    @Test
    fun noRuleHandsOffWhenFreshAndLiveElseNotAttended() {
        val h = StagedEnvSecretCore.decide(req(), FakeSteps(), 1_000L)
        assertTrue(h is StagedEnvSecretCore.Outcome.Handoff)
        assertEquals(name, (h as StagedEnvSecretCore.Outcome.Handoff).name)
        assertEquals("not_attended", refuse(StagedEnvSecretCore.decide(req(), FakeSteps(live = false), 1_000L)).refusal.code)
        assertEquals(
            "not_attended",
            refuse(StagedEnvSecretCore.decide(req(), FakeSteps(), 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS + 1)).refusal.code,
        )
        assertTrue(StagedEnvSecretCore.decide(req(), FakeSteps(), 1_000L + McpTypedOpDecision.HANDOFF_MAX_AGE_MS) is StagedEnvSecretCore.Outcome.Handoff)
    }

    @Test
    fun stagesHaveNoTaintOrApproveAll() {
        val stages = IngressDecision.STAGES.getValue(IngressDecision.OP_APPLY_STAGED_ENV_SECRET)
        assertEquals(
            setOf(IngressDecision.Stage.SETTING, IngressDecision.Stage.ARGS, IngressDecision.Stage.EPOCH, IngressDecision.Stage.STOP_ALL, IngressDecision.Stage.ALWAYS_ALLOW),
            stages,
        )
        assertTrue(StagedEnvSecretCore.isAllowedName(name))
        assertTrue(StagedEnvSecretCore.isAllowedName("LOCAL_LLM_API_KEY"))
        assertEquals("local-llm-key.stage", StagedEnvSecretCore.STAGE_FILES["LOCAL_LLM_API_KEY"])
        assertNull(StagedEnvSecretCore.VERIFY_SPECS["LOCAL_LLM_API_KEY"])
        assertNotNull(StagedEnvSecretCore.VERIFY_SPECS["AIDB_API_KEY"])
        assertFalse(StagedEnvSecretCore.isAllowedName("OTHER"))
        assertFalse(StagedEnvSecretCore.isAllowedName(null))
        assertEquals("env-secret:$name", StagedEnvSecretCore.target(name))
    }

    // ── parseVerification ─────────────────────────────────────────────────

    private fun marker(o: JSONObject) = StagedEnvSecretCore.VERIFY_MARKER + o.toString()

    @Test
    fun noMarkerOrBadJsonIsUnreadable() {
        for (out in listOf(null, "", "hello\nworld", "SHELLY_ENV_SECRET_VERIFY not-json", "xSHELLY_ENV_SECRET_VERIFY {}")) {
            assertEquals(out, "unreadable", StagedEnvSecretCore.parseVerification(out, bytes(value)).status)
        }
    }

    @Test
    fun unknownStatusIsUnreadable() {
        val v = StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", "pwned")), null)
        assertEquals("unreadable", v.status)
        assertEquals("unreadable", StagedEnvSecretCore.parseVerification(marker(JSONObject()), null).status)
        assertEquals("unreadable", StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", 5)), null).status)
    }

    @Test
    fun readsFixedFieldsFromTheLastMarkerLine() {
        val first = marker(JSONObject().put("status", "tool_failed"))
        val last = marker(
            JSONObject().put("status", "ok").put("toolCalls", 1).put("completedCalls", 1).put("resultChars", 120)
                .put("items", 4).put("codexExit", 0).put("titles", org.json.JSONArray(listOf("First", "Second"))),
        )
        val v = StagedEnvSecretCore.parseVerification("noise\n$first\nmore\n$last\n", null)
        assertEquals("ok", v.status)
        assertEquals(1, v.toolCalls)
        assertEquals(1, v.completedCalls)
        assertEquals(120, v.resultChars)
        assertEquals(4, v.items)
        assertEquals(0, v.codexExit)
        assertEquals(listOf("First", "Second"), v.titles)
    }

    @Test
    fun titlesAreCappedCleanedAndSecretFree() {
        val titles = org.json.JSONArray(listOf("one", "two", "three", "four", "five"))
        assertEquals(listOf("one", "two", "three"), StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", "ok").put("titles", titles)), null).titles)

        val long = "x".repeat(500)
        val t1 = StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", "ok").put("titles", org.json.JSONArray(listOf(long)))), null).titles
        assertEquals(160, t1.single().length)

        val ctl = "a\u0000b\u001bc‮d​e\u0085f"
        val t2 = StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", "ok").put("titles", org.json.JSONArray(listOf(ctl)))), null).titles.single()
        assertTrue(t2.none { it.code < 0x20 || it.code in 0x7f..0x9f || it.code in 0x200b..0x200f || it.code in 0x2028..0x202e })
        assertTrue(t2.startsWith("a") && t2.endsWith("f"))

        val leak = org.json.JSONArray(listOf("safe title", "has $value inside", "  ", 7))
        val t3 = StagedEnvSecretCore.parseVerification(marker(JSONObject().put("status", "ok").put("titles", leak)), bytes(value)).titles
        assertEquals(listOf("safe title"), t3)
        assertFalse(t3.any { it.contains(value) })
    }

    @Test
    fun countsAreClamped() {
        val v = StagedEnvSecretCore.parseVerification(
            marker(JSONObject().put("status", "ok").put("toolCalls", -5).put("completedCalls", 99999999).put("resultChars", "x").put("items", -1)),
            null,
        )
        assertEquals(0, v.toolCalls)
        assertEquals(1_000_000, v.completedCalls)
        assertEquals(0, v.resultChars)
        assertEquals(0, v.items)
    }

    // ── results ───────────────────────────────────────────────────────────

    @Test
    fun appliedResultShapeCarriesNoValue() {
        val ver = StagedEnvSecretCore.Verification("ok", 1, 1, 50, 3, listOf("t"), 0)
        val s = StagedEnvSecretCore.appliedResult("applied", name, 10, 52, true, ver)
        assertFalse(s.contains(value))
        val o = JSONObject(s)
        assertTrue(o.getBoolean("ok"))
        val d = o.getJSONObject("data")
        assertEquals("applied", d.getString("status"))
        assertEquals(name, d.getString("name"))
        assertEquals(10, d.getInt("envBytesBefore"))
        assertEquals(52, d.getInt("envBytesAfter"))
        assertTrue(d.getBoolean("stageDeleted"))
        assertTrue(d.getBoolean("untrusted"))
        assertEquals("ok", d.getJSONObject("verification").getString("status"))
        assertEquals(setOf("status", "name", "envBytesBefore", "envBytesAfter", "stageDeleted", "verification", "untrusted"), d.keys().asSequence().toSet())
    }

    @Test
    fun notRunVerificationOmitsOptionalFields() {
        val j = StagedEnvSecretCore.notRun().toJson()
        assertEquals("not_run", j.getString("status"))
        assertFalse(j.has("items"))
        assertFalse(j.has("codexExit"))
    }

    @Test
    fun errorResultShapeAndEveryRefusalIsValueFree() {
        val all = listOf(
            StagedEnvSecretCore.DISABLED, StagedEnvSecretCore.REVOKED, StagedEnvSecretCore.HALTED, StagedEnvSecretCore.NOT_ATTENDED,
            StagedEnvSecretCore.EXPIRED, StagedEnvSecretCore.TARGET_CHANGED, StagedEnvSecretCore.AUDIT_FAILED, StagedEnvSecretCore.STAGE_MISSING,
            StagedEnvSecretCore.SIZE_MISMATCH, StagedEnvSecretCore.DIGEST_MISMATCH, StagedEnvSecretCore.INVALID_VALUE, StagedEnvSecretCore.ENV_UNREADABLE,
            StagedEnvSecretCore.ALREADY_PRESENT_DIFFERENT, StagedEnvSecretCore.WRITE_FAILED,
        )
        for (r in all) {
            val o = JSONObject(StagedEnvSecretCore.errorResult(r))
            assertFalse(o.getBoolean("ok"))
            assertEquals(r.code, o.getString("code"))
            assertEquals(r.message, o.getString("error"))
            assertTrue(Regex("^[a-z_]{1,32}$").matches(r.code))
            assertEquals(setOf("ok", "error", "code"), o.keys().asSequence().toSet())
        }
    }

    // ── reasons, presentValue, matchesRequest ─────────────────────────────

    private fun parseWith(o: JSONObject) = StagedEnvSecretCore.parseVerification(marker(o.put("status", "tool_failed")), null)

    @Test
    fun reasonParsing() {
        assertEquals("shim_missing", parseWith(JSONObject().put("reason", "shim_missing")).reason)
        assertEquals("unknown", parseWith(JSONObject().put("reason", "made-up")).reason)
        assertEquals("unknown", parseWith(JSONObject().put("reason", "unknown")).reason)
        assertNull(parseWith(JSONObject()).reason)
        assertNull(parseWith(JSONObject().put("reason", 5)).reason)
    }

    @Test
    fun exitCodeAndElapsedAreClamped() {
        val v = parseWith(JSONObject().put("exitCode", 255).put("elapsedMs", 600000))
        assertEquals(255, v.exitCode)
        assertEquals(600000, v.elapsedMs)
        assertEquals(-1, parseWith(JSONObject().put("exitCode", -1)).exitCode)
        assertNull(parseWith(JSONObject().put("exitCode", 256)).exitCode)
        assertNull(parseWith(JSONObject().put("exitCode", -2)).exitCode)
        assertNull(parseWith(JSONObject().put("elapsedMs", 600001)).elapsedMs)
        assertNull(parseWith(JSONObject().put("elapsedMs", -1)).elapsedMs)
        assertNull(parseWith(JSONObject()).exitCode)
    }

    @Test
    fun noMarkerHasNativeReasonAndJsonEmitsFieldsOnlyWhenSet() {
        val v = StagedEnvSecretCore.parseVerification("nothing", null)
        assertEquals("unreadable", v.status)
        assertEquals("native_no_marker", v.reason)
        assertEquals("native_no_marker", v.toJson().getString("reason"))
        val j = StagedEnvSecretCore.notRun().toJson()
        assertFalse(j.has("reason"))
        assertFalse(j.has("exitCode"))
        assertFalse(j.has("elapsedMs"))
    }

    @Test
    fun presentValueCases() {
        val v = value
        fun pv(env: String) = StagedEnvSecretCore.presentValue(bytes(env), name)?.let { String(it, Charsets.US_ASCII) }
        assertEquals(v, pv("$name=$v\n"))
        assertEquals(v, pv("# c\nOTHER=x\nexport $name=\"$v\"\n$name=$v\n"))
        assertNull(pv(""))
        assertNull(pv("OTHER=$v\n"))
        assertNull(pv("$name=$v\n$name=other-value-123\n"))
        assertNull(pv("$name=short\n"))
        assertNull(pv("$name=bad value here\n"))
        assertNull(pv("$name=\n"))
    }

    @Test
    fun matchesRequestBindsWithAndWithoutNewline() {
        val plain = bytes(value)
        val nl = bytes("$value\n")
        val plainArgs = parsed(plain)
        val nlArgs = parsed(nl)
        assertTrue(StagedEnvSecretCore.matchesRequest(plain, plainArgs))
        assertTrue(StagedEnvSecretCore.matchesRequest(plain, nlArgs))
        assertTrue(StagedEnvSecretCore.matchesRequest(plain, plainArgs))
        assertFalse(StagedEnvSecretCore.matchesRequest(bytes("test-value-0123456780"), plainArgs))
        assertFalse(StagedEnvSecretCore.matchesRequest(bytes("test-value-0123456780"), nlArgs))
        assertFalse(StagedEnvSecretCore.matchesRequest(bytes("$value-x"), nlArgs))
    }
}
