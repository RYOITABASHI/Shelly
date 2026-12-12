package expo.modules.terminalemulator

/**
 * The decision order every typed ingress op is judged by, whatever its
 * origin (fact sheet §3 C1). McpTypedOpDecision.decide (run_agent over MCP)
 * and LauncherIngressCore.decide (submit_instruction from a verified
 * launcher) both run through [evaluate]: one ORDER, and per op the explicit
 * set of stages that apply. A stage that does not apply to an op (run_agent's
 * target / action consent / step 7 for submit_instruction) is skipped because
 * the table says so, never by a branch inside an op's code; the JVM test
 * IngressDecisionTest and __tests__/ingress-decision-order.test.ts pin it.
 *
 * Pure. No Android dependency.
 */
object IngressDecision {
    /** Who sent a request: a verified origin (IngressOrigin) and the id inside it. */
    data class Principal(val origin: String, val id: String) {
        /**
         * The string stored in rules, tickets and audit lines. MCP keeps its bare
         * 32-hex form (unchanged on disk); every other origin is prefixed, so an
         * MCP rule and a launcher rule can never collide (fact sheet §3.1).
         */
        val wire: String get() = if (origin == IngressOrigin.MCP) id else "$origin:$id"

        val isValid: Boolean get() = IngressOrigin.isKnown(origin) && ID_RE.matches(id)

        companion object {
            private val ID_RE = Regex("^[0-9a-f]{32}$")

            fun mcp(id: String) = Principal(IngressOrigin.MCP, id)

            /** Parses [wire]; null when it is not a known origin's form. */
            fun parse(wire: String?): Principal? {
                if (wire == null) return null
                val colon = wire.indexOf(':')
                val p = if (colon < 0) Principal(IngressOrigin.MCP, wire) else Principal(wire.substring(0, colon), wire.substring(colon + 1))
                if (colon >= 0 && p.origin == IngressOrigin.MCP) return null
                return if (p.isValid) p else null
            }
        }
    }

    enum class Stage { SETTING, ARGS, EPOCH, TARGET, STOP_ALL, TAINT, ACTION_CONSENT, STEP7, IDEMPOTENT, ALWAYS_ALLOW, APPROVE_ALL }

    /** THE order. */
    val ORDER: List<Stage> = listOf(
        Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.TARGET, Stage.STOP_ALL, Stage.TAINT,
        Stage.ACTION_CONSENT, Stage.STEP7, Stage.IDEMPOTENT, Stage.ALWAYS_ALLOW, Stage.APPROVE_ALL,
    )

    const val OP_RUN_AGENT = "run_agent"
    const val OP_SUBMIT_INSTRUCTION = "submit_instruction"
    const val OP_PUT_STREAM_FEED = "put_stream_feed"
    // A value-free staged secret appended to ~/.shelly/agents/.env (StagedEnvSecretCore).
    const val OP_APPLY_STAGED_ENV_SECRET = "apply_staged_env_secret"
    // Create / update an agent definition (AgentDefinitionCore). Executed by RN.
    const val OP_PUT_AGENT_DEFINITION = "put_agent_definition"
    // Phase 2 D2: the reader of launcher submissions (LauncherSubmissionCore).
    const val OP_GET_LAUNCHER_SUBMISSION = "get_launcher_submission"
    const val OP_LIST_LAUNCHER_SUBMISSIONS = "list_launcher_submissions"
    const val OP_MARK_LAUNCHER_SUBMISSION_CONSUMED = "mark_launcher_submission_consumed"
    // RS-2: one file written inside the home dir / a registered repo (PutFileCore).
    const val OP_PUT_FILE = "put_file"

    /**
     * The stages each op runs, in [ORDER]. run_agent's APPROVE_ALL is RN's
     * step 8b "Skip all approvals" switch, evaluated natively too, after the
     * always-allow rule as RN does. Only a request that passed every deny
     * class reaches it, native step 7 included (which clears only an agent
     * that declares no action), so the switch never widens what native may
     * judge; it only stands in for the tap. submit_instruction has no epoch (no MCP token), no target to resolve
     * (`hayato` is fixed), no action consent / step 7 (it starts nothing: no
     * command, file write or agent run), and no bind.
     */
    val STAGES: Map<String, Set<Stage>> = mapOf(
        OP_RUN_AGENT to setOf(
            Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.TARGET, Stage.STOP_ALL, Stage.TAINT,
            Stage.ACTION_CONSENT, Stage.STEP7, Stage.IDEMPOTENT, Stage.ALWAYS_ALLOW, Stage.APPROVE_ALL,
        ),
        OP_SUBMIT_INSTRUCTION to setOf(
            Stage.SETTING, Stage.ARGS, Stage.STOP_ALL, Stage.TAINT, Stage.IDEMPOTENT, Stage.ALWAYS_ALLOW, Stage.APPROVE_ALL,
        ),
        // The stream feed (StreamFeedCore, fact sheet §6.2). Its content is
        // ALWAYS tainted (IngressOrigin.taintFor(mcp)), so there is no TAINT
        // stage to pass and no APPROVE_ALL: the blanket switch never covers
        // tainted content. What lets it run unattended is only a per-op
        // always-allow rule (D9): the op stores one opaque file that the
        // launcher reads and nothing in Shelly executes. No TARGET (the sink is
        // fixed), no action consent / step 7 / idempotency (it starts nothing).
        OP_PUT_STREAM_FEED to setOf(
            Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL, Stage.ALWAYS_ALLOW,
        ),
        // A staged secret placed into .env (StagedEnvSecretCore). The value
        // never travels in the request (it is read from a fixed staged file),
        // so there is no content to taint-check. No APPROVE_ALL: the blanket
        // "Skip all approvals" switch never writes a secret; only a per-name
        // always-allow rule (made by an "always allow" tap) or a tap does. No
        // TARGET to resolve (the name is allow-listed), no action consent /
        // step 7 / idempotency (it starts no run; a repeat is already_present).
        OP_APPLY_STAGED_ENV_SECRET to setOf(
            Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL, Stage.ALWAYS_ALLOW,
        ),
        // put_agent_definition (AgentDefinitionCore). Execution is RN's
        // (createAgent / updateAgent are RN logic); natively the ALWAYS_ALLOW
        // stage is only the handoff point: native never matches a rule or
        // executes for this op. RN re-runs every check, then rule -> dialog ->
        // not_attended. No TARGET / TAINT / STEP7 / IDEMPOTENT / APPROVE_ALL
        // natively (RN checks the target agent and requestId; "Skip all
        // approvals" never applies to this op).
        OP_PUT_AGENT_DEFINITION to setOf(
            Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL, Stage.ALWAYS_ALLOW,
        ),
        // The launcher submission reader (phase 2 fact sheet §4, D2). No
        // always-allow and no approval: the owner already decided on what an
        // approved submission says, and its text goes only to its intended
        // recipient. STOP-ALL refuses reads and consumption alike. No TAINT
        // (they start nothing), no TARGET / action consent / step 7.
        OP_GET_LAUNCHER_SUBMISSION to setOf(Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL),
        OP_LIST_LAUNCHER_SUBMISSIONS to setOf(Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL),
        OP_MARK_LAUNCHER_SUBMISSION_CONSUMED to setOf(Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL),
        // put_file (PutFileCore, RS-2). The content is external input: no TAINT
        // stage to pass and no APPROVE_ALL (the blanket switch never covers it).
        // STEP7 is its policy deny stage (outside the roots after symlinks, a
        // control area, a symlink / hard-linked leaf, a missing parent): final,
        // and before any rule. IDEMPOTENT: a repeated principal + requestId
        // returns the earlier result. ALWAYS_ALLOW: `filedir:<real parent>`.
        // No TARGET stage: the path is resolved by STEP7 (after STOP-ALL).
        OP_PUT_FILE to setOf(
            Stage.SETTING, Stage.ARGS, Stage.EPOCH, Stage.STOP_ALL, Stage.STEP7, Stage.IDEMPOTENT, Stage.ALWAYS_ALLOW,
        ),
    )

    /**
     * Runs [hooks] in [ORDER] for the stages of [op]; the first non-null
     * result ends the decision. Null when every stage passed. [hooks] must
     * name exactly the op's stages (a programming error otherwise).
     */
    fun <T : Any> evaluate(op: String, hooks: Map<Stage, () -> T?>): T? {
        val applicable = STAGES[op] ?: throw IllegalArgumentException("unknown op")
        if (hooks.keys != applicable) throw IllegalStateException("hooks do not match the stages of the op")
        for (stage in ORDER) {
            if (stage !in applicable) continue
            val out = hooks.getValue(stage).invoke()
            if (out != null) return out
        }
        return null
    }
}
