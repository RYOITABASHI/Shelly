package expo.modules.terminalemulator

import android.content.Context
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.SecureRandom

/**
 * The I/O half of `apply_staged_env_secret` (StagedEnvSecretCore has the
 * rules). Writers: McpTypedOpConsumer (an always-allow rule matched) and
 * TerminalEmulatorModule.applyStagedEnvSecret (the RN MCP bridge after a tap
 * or a rule match). Both go through [applyAndVerify].
 *
 * Order (owner-confirmed): checks → audit `applying` (not written = nothing
 * written) → temp file O_EXCL 0600 in the agents dir → write → fsync →
 * read back and compare → rename(2) over `.env` → delete the staged file →
 * audit outcome → Codex check (StagedEnvSecretVerifier). `.env` is never
 * overwritten for a name that is already there with another value; any
 * failure before the rename keeps the previous `.env` (and the staged file).
 *
 * The value lives only in a ByteArray that is zeroed once the check is done.
 * It is never logged, audited, returned or put in a command line.
 */
object StagedEnvSecretStore {
    private const val TAG = "StagedEnvSecretStore"
    private val random = SecureRandom()

    sealed class ApplyResult {
        /** [status] `applied` or `already_present`. [value] is the caller's to zero. */
        class Done(
            val status: String,
            val envBytesBefore: Int,
            val envBytesAfter: Int,
            val stageDeleted: Boolean,
            val value: ByteArray,
        ) : ApplyResult()
        class Refused(val refusal: McpTypedOpDecision.Refusal) : ApplyResult()
    }

    /**
     * Applies, then (only when the name is placed) runs the Codex check, and
     * returns the final tool result JSON. [beforeWrite] runs right before the
     * rename (the consumer re-checks its epoch, setting, deadline and rule
     * there); a non-null refusal stops the write. Never throws.
     */
    fun applyAndVerify(
        context: Context,
        args: StagedEnvSecretCore.Args,
        principal: String?,
        deadlineMs: Long,
        beforeWrite: () -> McpTypedOpDecision.Refusal? = { null },
    ): String {
        val app = context.applicationContext
        val result = try {
            apply(app, args, principal, deadlineMs, beforeWrite)
        } catch (e: Exception) {
            Log.w(TAG, "apply failed type=${e.javaClass.simpleName}")
            ApplyResult.Refused(StagedEnvSecretCore.WRITE_FAILED)
        }
        return when (result) {
            is ApplyResult.Refused -> StagedEnvSecretCore.errorResult(result.refusal)
            is ApplyResult.Done -> {
                val verification = try {
                    StagedEnvSecretVerifier.run(app, args.name, result.value)
                } catch (e: Exception) {
                    Log.w(TAG, "verification failed to run type=${e.javaClass.simpleName}")
                    StagedEnvSecretCore.Verification("codex_failed", 0, 0, 0, null, emptyList(), null, reason = "native_exception")
                } finally {
                    result.value.fill(0)
                }
                audit(app, principal, "verified", args.name, result.envBytesBefore, result.envBytesAfter, result.stageDeleted, verification.status, verification.reason)
                Log.i(TAG, "${args.name} ${result.status} envBytes=${result.envBytesBefore}->${result.envBytesAfter} stageDeleted=${result.stageDeleted} verify=${verification.status} calls=${verification.completedCalls}")
                StagedEnvSecretCore.appliedResult(
                    result.status, args.name, result.envBytesBefore, result.envBytesAfter, result.stageDeleted, verification,
                )
            }
        }
    }

    @Synchronized
    fun apply(
        app: Context,
        args: StagedEnvSecretCore.Args,
        principal: String?,
        deadlineMs: Long,
        beforeWrite: () -> McpTypedOpDecision.Refusal? = { null },
    ): ApplyResult {
        fun refuse(r: McpTypedOpDecision.Refusal): ApplyResult {
            audit(app, principal, r.code, args.name)
            return ApplyResult.Refused(r)
        }
        gate(app, deadlineMs)?.let { return refuse(it) }
        val agentsDir = File(HomeInitializer.getHomeDir(app), ".shelly/agents")
        if (!isRealDir(agentsDir.parentFile!!) || !isRealDir(agentsDir)) {
            return refuse(StagedEnvSecretCore.ENV_UNREADABLE)
        }
        // Both key types rewrite the whole file. Serialize with Settings and
        // startup migration from the origin snapshot through the final rename.
        val lock = AgentEnvWriteLock.tryAcquire(agentsDir) ?: return refuse(StagedEnvSecretCore.ENV_CHANGED)
        return lock.use {
            applyInDir(app, args, principal, deadlineMs, beforeWrite, agentsDir)
        }
    }

    private fun applyInDir(
        app: Context,
        args: StagedEnvSecretCore.Args,
        principal: String?,
        deadlineMs: Long,
        beforeWrite: () -> McpTypedOpDecision.Refusal?,
        agentsDir: File,
    ): ApplyResult {
        val name = args.name
        fun refuse(r: McpTypedOpDecision.Refusal): ApplyResult {
            audit(app, principal, r.code, name)
            return ApplyResult.Refused(r)
        }
        // 1. The staged file: a regular, single-link, non-symlink file of the declared size and digest.
        val stageFile = stageFile(app, name) ?: return refuse(StagedEnvSecretCore.STAGE_MISSING)
        // Staged file gone (ENOENT only): maybe the owner wants just the Codex check re-run.
        if (try { lstatOrNull(stageFile) == null } catch (e: Exception) { false }) {
            return verifyOnly(app, args, principal, deadlineMs, beforeWrite)
        }
        val envFile = File(agentsDir, ".env")
        val envStat = lstatOrNull(envFile)
        val env: ByteArray = when {
            envStat == null -> ByteArray(0)
            !OsConstants.S_ISREG(envStat.st_mode) -> return refuse(StagedEnvSecretCore.ENV_UNREADABLE)
            else -> readRegularFile(envFile, StagedEnvSecretCore.MAX_ENV_BYTES, requireSingleLink = false)
                ?: return refuse(StagedEnvSecretCore.ENV_UNREADABLE)
        }
        val stage = readRegularFile(stageFile, StagedEnvSecretCore.MAX_STAGE_BYTES, requireSingleLink = true)
        val checked = if (stage == null) StagedEnvSecretCore.STAGE_MISSING else try {
            StagedEnvSecretCore.checkStage(stage, args, env)
        } finally {
            stage.fill(0)
        }
        if (checked !is ByteArray) {
            env.fill(0)
            return refuse(checked as? McpTypedOpDecision.Refusal ?: StagedEnvSecretCore.INVALID_VALUE)
        }
        val value = checked
        var handedOver = false
        try {
            val before = env.size
            val envStatAtRead = envStat

            // 3. Never overwrite.
            when (StagedEnvSecretCore.existing(env, name, value)) {
                StagedEnvSecretCore.Existing.Different -> return refuse(StagedEnvSecretCore.ALREADY_PRESENT_DIFFERENT)
                StagedEnvSecretCore.Existing.Same -> {
                    beforeWrite()?.let { return refuse(it) }
                    gate(app, deadlineMs)?.let { return refuse(it) }
                    val deleted = deleteStage(stageFile)
                    audit(app, principal, "already_present", name, before, before, deleted)
                    handedOver = true
                    return ApplyResult.Done("already_present", before, before, deleted, value)
                }
                StagedEnvSecretCore.Existing.Absent -> Unit
            }

            // 4. The audit line before anything is written.
            if (!audit(app, principal, "applying", name, before)) return ApplyResult.Refused(StagedEnvSecretCore.AUDIT_FAILED)

            val content = StagedEnvSecretCore.appended(env, name, value)
            env.fill(0)
            try {
                val replaced = replace(agentsDir, envFile, content, envStatAtRead) {
                    beforeWrite() ?: gate(app, deadlineMs)
                }
                if (replaced != null) return refuse(replaced)
            } finally {
                content.fill(0)
            }
            val after = content.size

            // 5. The staged file goes once .env holds the value.
            val deleted = deleteStage(stageFile)
            audit(app, principal, "applied", name, before, after, deleted)
            handedOver = true
            return ApplyResult.Done("applied", before, after, deleted, value)
        } finally {
            env.fill(0)
            if (!handedOver) value.fill(0)
        }
    }

    /** In-memory last verify-only run per name (ms); a 60 s cooldown. */
    private val lastVerifyOnlyMs = HashMap<String, Long>()
    private const val VERIFY_ONLY_COOLDOWN_MS = 60_000L

    /**
     * The staged file is gone. When .env already holds the name with a value
     * that matches the request's size and sha256, no write happens at all:
     * the normal Codex check runs. Any mismatch is the plain STAGE_MISSING
     * (no oracle about what .env holds). Called inside the synchronized [apply].
     */
    private fun verifyOnly(
        app: Context,
        args: StagedEnvSecretCore.Args,
        principal: String?,
        deadlineMs: Long,
        beforeWrite: () -> McpTypedOpDecision.Refusal?,
    ): ApplyResult {
        val name = args.name
        fun refuse(r: McpTypedOpDecision.Refusal): ApplyResult {
            audit(app, principal, r.code, name)
            return ApplyResult.Refused(r)
        }
        fun missing(): ApplyResult = refuse(StagedEnvSecretCore.STAGE_MISSING)
        val home = HomeInitializer.getHomeDir(app)
        val agentsDir = File(File(home, ".shelly"), "agents")
        if (!isRealDir(File(home, ".shelly")) || !isRealDir(agentsDir)) return missing()
        val envFile = File(agentsDir, ".env")
        val envStat = try { lstatOrNull(envFile) } catch (e: Exception) { null }
        if (envStat == null || !OsConstants.S_ISREG(envStat.st_mode)) return missing()
        val env = readRegularFile(envFile, StagedEnvSecretCore.MAX_ENV_BYTES, requireSingleLink = false) ?: return missing()
        var value: ByteArray? = null
        var handedOver = false
        try {
            value = StagedEnvSecretCore.presentValue(env, name)
            if (value == null || !StagedEnvSecretCore.matchesRequest(value, args, env)) return missing()
            beforeWrite()?.let { return refuse(it) }
            gate(app, deadlineMs)?.let { return refuse(it) }
            val now = System.currentTimeMillis()
            val last = lastVerifyOnlyMs[name]
            if (last != null && now - last in 0 until VERIFY_ONLY_COOLDOWN_MS) return refuse(StagedEnvSecretCore.VERIFY_COOLDOWN)
            lastVerifyOnlyMs[name] = now
            audit(app, principal, "verify_only", name, env.size, env.size, true)
            handedOver = true
            return ApplyResult.Done("verify_only", env.size, env.size, true, value)
        } finally {
            env.fill(0)
            if (!handedOver) value?.fill(0)
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    /** `<getExternalFilesDir(null)>/<STAGE_FILES[name]>`, or null when the dir is unavailable. */
    fun stageFile(app: Context, name: String): File? {
        val fileName = StagedEnvSecretCore.STAGE_FILES[name] ?: return null
        val dir = try { app.getExternalFilesDir(null) } catch (e: Exception) { null } ?: return null
        return File(dir, fileName)
    }

    private fun gate(app: Context, deadlineMs: Long): McpTypedOpDecision.Refusal? = when {
        StreamFeedStore.haltedStrict(app) -> StagedEnvSecretCore.HALTED
        System.currentTimeMillis() >= deadlineMs -> StagedEnvSecretCore.EXPIRED
        else -> null
    }

    private fun audit(
        app: Context,
        principal: String?,
        code: String,
        name: String?,
        before: Int? = null,
        after: Int? = null,
        stageDeleted: Boolean? = null,
        verify: String? = null,
        verifyReason: String? = null,
    ): Boolean {
        val ok = IngressAuditWriter.appendEnvSecretLine(app, principal, code, name, before, after, stageDeleted, verify, verifyReason)
        if (!ok) Log.w(TAG, "audit line not written ($code)")
        return ok
    }

    private fun lstatOrNull(f: File): android.system.StructStat? = try {
        Os.lstat(f.path)
    } catch (e: ErrnoException) {
        if (e.errno == OsConstants.ENOENT) null else throw e
    }

    private fun isRealDir(f: File): Boolean = try {
        OsConstants.S_ISDIR(Os.lstat(f.path).st_mode)
    } catch (e: Exception) {
        false
    }

    /**
     * At most [max] bytes of [f]: lstat says regular (and, with
     * [requireSingleLink], one link), opened O_NOFOLLOW, fstat is the same
     * inode. Null otherwise.
     */
    private fun readRegularFile(f: File, max: Int, requireSingleLink: Boolean): ByteArray? {
        val st = try { Os.lstat(f.path) } catch (e: Exception) { return null }
        if (!OsConstants.S_ISREG(st.st_mode) || st.st_size > max) return null
        if (requireSingleLink && st.st_nlink != 1L) return null
        val fd = try {
            Os.open(f.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
        } catch (e: Exception) {
            return null
        }
        try {
            val fst = Os.fstat(fd)
            if (fst.st_ino != st.st_ino || fst.st_dev != st.st_dev || !OsConstants.S_ISREG(fst.st_mode)) return null
            FileInputStream(fd).use { input ->
                val buf = ByteArray(max + 1)
                var n = 0
                while (n < buf.size) {
                    val r = input.read(buf, n, buf.size - n)
                    if (r < 0) break
                    n += r
                }
                if (n > max) { buf.fill(0); return null }
                val out = buf.copyOf(n)
                buf.fill(0)
                return out
            }
        } catch (e: Exception) {
            return null
        } finally {
            runCatching { Os.close(fd) }
        }
    }

    /**
     * Writes [content] to a new temp file in [dir], fsyncs, reads it back,
     * runs [beforeRename] and renames it over [target]. Null on success, a
     * refusal otherwise (the temp file is removed; [target] is untouched).
     */
    private fun replace(dir: File, target: File, content: ByteArray, statAtRead: android.system.StructStat?, beforeRename: () -> McpTypedOpDecision.Refusal?): McpTypedOpDecision.Refusal? {
        var tmp: File? = null
        try {
            val suffix = ByteArray(8).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
            val t = File(dir, ".env.$suffix.tmp")
            tmp = t
            val fd: FileDescriptor = Os.open(
                t.path,
                OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC,
                384, /* 0600 */
            )
            try {
                // A stream over a FileDescriptor does not own it on Android: Os.close below.
                FileOutputStream(fd).use { out ->
                    out.write(content)
                    out.flush()
                    Os.fsync(fd)
                }
            } finally {
                runCatching { Os.close(fd) }
            }
            val back = readRegularFile(t, content.size, requireSingleLink = true)
            val same = back != null && back.contentEquals(content)
            back?.fill(0)
            if (!same) return StagedEnvSecretCore.WRITE_FAILED
            beforeRename()?.let { return it }
            // .env must be exactly what was read (same inode, size, mtime; or still absent).
            val now = try { lstatOrNull(target) } catch (e: Exception) { return StagedEnvSecretCore.ENV_CHANGED }
            val unchanged = if (statAtRead == null) now == null else
                now != null && now.st_ino == statAtRead.st_ino && now.st_dev == statAtRead.st_dev &&
                    now.st_size == statAtRead.st_size && now.st_mtime == statAtRead.st_mtime
            if (!unchanged) return StagedEnvSecretCore.ENV_CHANGED
            // rename(2): atomic; until it succeeds readers see the previous .env.
            Os.rename(t.path, target.path)
            tmp = null
            runCatching { Os.chmod(target.path, 384) }
            syncDir(dir)
            return null
        } catch (e: Exception) {
            Log.w(TAG, ".env replace failed (previous file kept) type=${e.javaClass.simpleName}")
            return StagedEnvSecretCore.WRITE_FAILED
        } finally {
            tmp?.let { runCatching { Os.remove(it.path) } }
        }
    }

    private fun syncDir(dir: File) {
        try {
            val fd = Os.open(dir.path, OsConstants.O_RDONLY or OsConstants.O_CLOEXEC, 0)
            try { Os.fsync(fd) } finally { runCatching { Os.close(fd) } }
        } catch (e: Exception) {
            // Best effort (some file systems refuse fsync on a directory).
        }
    }

    /** True when the staged file is gone afterwards (removed now, or already absent). */
    private fun deleteStage(f: File): Boolean = try {
        Os.remove(f.path)
        lstatOrNull(f) == null
    } catch (e: ErrnoException) {
        e.errno == OsConstants.ENOENT
    } catch (e: Exception) {
        false
    }
}
