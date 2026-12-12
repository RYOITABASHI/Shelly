package expo.modules.terminalemulator

import android.content.Context
import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.SecureRandom

/**
 * The file system half of `put_file` (RS-2; PutFileCore is the pure half).
 *
 * [resolve]: where a write would land, by the write_file gate's own real-path
 * check (McpRawToolDecision.resolveWriteTarget, the headless copy of
 * lib/mcp-ingress-gate.ts resolveWriteTarget: absolute, under the home dir or a
 * registered repo AFTER following symlinks, the leaf not a symlink, an
 * existing leaf a regular file with one hard link, no dangling link on the
 * way), then: the parent must already exist (this op never creates a
 * directory) and the sent / real path must not be in a control area
 * (PutFileCore.controlAreaReason). The rule target is the REAL parent dir.
 *
 * [write]: the fixed record-or-refuse order (fact sheet §5):
 *  (1) a temp file is created (O_EXCL, 0600) in the target directory through
 *      a directory fd whose /proc/self/fd path is exactly the checked real
 *      parent, written and fsync'd — never under the final name;
 *  (2) the RS-1 provenance line (op put_file, targetKind file, pathSha256 =
 *      sha256 of the real path, sha256 / bytes of the content, principal,
 *      callId) is appended; when it is not written the temp file is removed
 *      and the call is refused (`audit_failed`): nothing becomes visible;
 *  (3) after a last re-check (STOP-ALL, deadline, the caller's re-check, the
 *      same real path, the same directory, the leaf still absent or a regular
 *      file with one link) the idempotency record for a requestId call is
 *      saved (see below); when it cannot be saved the temp file is removed
 *      and the call is refused — a write never reports success with its
 *      idempotency silently weakened;
 *  (4) the temp file is renamed over the final name. A failed rename answers
 *      `store_failed`; both records stay (the retry finds the idempotency
 *      entry, sees the write never landed, and writes again). After a
 *      successful rename the entry is marked landed (best-effort): only a
 *      landed entry whose recorded bytes are still on disk answers a retry.
 * The path and the content are never logged or audited (only hashes / sizes).
 *
 * Idempotency: a write with a requestId is recorded (principal, requestId,
 * pathSha256, sha256, bytes; no path, no content) for 10 minutes in
 * `noBackupFilesDir/put-file/requests.json` (outside $HOME), BEFORE the
 * rename. A retry answers from the record only when the recorded write is
 * still on disk with the recorded hash (PutFileCore.landedOnDisk). A record
 * store that exists but cannot be read or decoded refuses requestId calls
 * outright — lost records are never treated as no records.
 */
object PutFileStore {
    private const val TAG = "PutFileStore"
    private const val DIR = "put-file"
    private const val FILE = "requests.json"
    private const val MAX_FILE_BYTES = 64 * 1024
    private const val MAX_SNAPSHOT_BYTES = 1024 * 1024
    private const val LEAF_CHANGED = "refused: the target exists and is not a regular file with one link"
    private val random = SecureRandom()

    sealed class WriteResult {
        data class Written(val pathSha256: String, val sha256: String, val bytes: Int) : WriteResult()
        data class Existing(val remembered: PutFileCore.Remembered) : WriteResult()
        data class Refused(val refusal: McpTypedOpDecision.Refusal) : WriteResult()
    }

    private fun lstatOrNull(path: String): android.system.StructStat? = try { Os.lstat(path) } catch (e: Exception) { null }

    /** $HOME plus the Sidebar repos from the token-verified snapshot (home only when it does not verify). */
    fun allowedRoots(app: Context, token: String?): List<String> {
        val home = HomeInitializer.getHomeDir(app).absolutePath
        if (token == null) return listOf(home)
        val snapshot = File(McpTypedOpConsumer.queueDir(app), "snapshot.json")
        val text = try { readRegular(snapshot, MAX_SNAPSHOT_BYTES)?.let { String(it, Charsets.UTF_8) } } catch (e: Exception) { null }
        return listOf(home) + (McpRawToolDecision.repoPathsFromSnapshot(text, token) ?: emptyList())
    }

    /** [PutFileCore.Resolved] or a Refusal. Never throws. */
    fun resolve(app: Context, path: String, roots: List<String>, fs: McpRawToolDecision.Fs = McpRawToolConsumer.deviceFs): Any = try {
        PutFileCore.resolveWith(HomeInitializer.getHomeDir(app).absolutePath, path, roots, fs)
    } catch (e: Exception) {
        PutFileCore.policyDenied("could not resolve the path")
    }

    /** The remembered result for (principal, requestId) inside the window, or null. Never throws.
     *  A corrupt store also reads as null here (this lookup only short-circuits the decision);
     *  the authoritative write path refuses a requestId call on a corrupt store before writing. */
    @Synchronized
    fun existing(app: Context, principal: String, requestId: String): PutFileCore.Remembered? = try {
        val state = readRememberedState(app)
        val entries = (state as? RememberedState.Ok)?.entries ?: emptyList()
        PutFileCore.find(entries, principal, requestId, System.currentTimeMillis())
    } catch (e: Exception) {
        null
    }

    /** STOP-ALL (strict) and the deadline. */
    private fun gate(app: Context, deadlineMs: Long): McpTypedOpDecision.Refusal? = when {
        StreamFeedStore.haltedStrict(app) -> PutFileCore.HALTED
        System.currentTimeMillis() >= deadlineMs -> PutFileCore.EXPIRED
        else -> null
    }

    /**
     * Writes [args] to [expectedRealPath] (what the decision / the approval
     * dialog resolved). The caller authorized it (a rule or a tap); [recheck]
     * is the caller's own last check (epoch, setting, the rule still
     * matching), run right before the record and again before the rename.
     * Every outcome is audited (`mcp_put_file`, hashes and sizes only). Never throws.
     */
    @Synchronized
    fun write(
        app: Context,
        args: PutFileCore.Args,
        expectedRealPath: String,
        roots: List<String>,
        principal: String,
        callId: String?,
        deadlineMs: Long,
        recheck: () -> McpTypedOpDecision.Refusal? = { null },
    ): WriteResult {
        val result = try {
            writeLocked(app, args, expectedRealPath, roots, principal, callId, deadlineMs, recheck)
        } catch (e: Exception) {
            Log.w(TAG, "put_file failed type=${e.javaClass.simpleName}")
            WriteResult.Refused(PutFileCore.WRITE_FAILED)
        }
        when (result) {
            is WriteResult.Written -> audit(app, principal, "written", result.pathSha256, result.sha256, result.bytes)
            is WriteResult.Existing -> audit(app, principal, "existing", result.remembered.pathSha256, result.remembered.sha256, result.remembered.bytes)
            is WriteResult.Refused -> audit(app, principal, result.refusal.code, null, null, null)
        }
        return result
    }

    private fun writeLocked(
        app: Context,
        args: PutFileCore.Args,
        expectedRealPath: String,
        roots: List<String>,
        principal: String,
        callId: String?,
        deadlineMs: Long,
        recheck: () -> McpTypedOpDecision.Refusal?,
    ): WriteResult {
        gate(app, deadlineMs)?.let { return WriteResult.Refused(it) }
        recheck()?.let { return WriteResult.Refused(it) }
        val resolved = when (val r = resolve(app, args.path, roots)) {
            is PutFileCore.Resolved -> r
            is McpTypedOpDecision.Refusal -> return WriteResult.Refused(r)
            else -> return WriteResult.Refused(PutFileCore.policyDenied("could not resolve the path"))
        }
        if (resolved.realPath != expectedRealPath) return WriteResult.Refused(PutFileCore.TARGET_CHANGED)
        var rememberEntry: PutFileCore.Remembered? = null
        if (args.requestId != null) {
            val state = readRememberedState(app)
            if (state is RememberedState.Corrupt) return WriteResult.Refused(PutFileCore.STORE_UNREADABLE)
            val entries = (state as? RememberedState.Ok)?.entries ?: emptyList()
            val prior = PutFileCore.find(entries, principal, args.requestId, System.currentTimeMillis())
            if (prior != null) {
                when (val o = PutFileCore.idempotent(prior, args, resolved)) {
                    is PutFileCore.Outcome.Existing -> {
                        // Answer from the record only when its rename is known to have
                        // succeeded AND the recorded bytes are still on disk; anything
                        // else falls through and writes again.
                        if (PutFileCore.retryAction(prior, onDiskSha256(resolved.realPath)) == PutFileCore.RetryAction.ANSWER_EXISTING) {
                            return WriteResult.Existing(o.remembered)
                        }
                    }
                    is PutFileCore.Outcome.Refuse -> return WriteResult.Refused(o.refusal)
                    else -> return WriteResult.Refused(PutFileCore.REQUEST_ID_REUSED)
                }
            }
            rememberEntry = PutFileCore.Remembered(principal, args.requestId, resolved.pathSha256, args.sha256, args.bytes, System.currentTimeMillis())
        }
        val stillSame: () -> McpTypedOpDecision.Refusal? = {
            gate(app, deadlineMs) ?: recheck() ?: run {
                val again = resolve(app, args.path, roots)
                if (again is PutFileCore.Resolved && again.realPath == expectedRealPath) null else PutFileCore.TARGET_CHANGED
            }
        }
        val refusal = replaceVerified(app, resolved, args, principal, callId, recheckAll = stillSame, rememberEntry = rememberEntry)
        if (refusal != null) return WriteResult.Refused(refusal)
        return WriteResult.Written(resolved.pathSha256, args.sha256, args.bytes)
    }

    /**
     * The write steps of the class doc (orchestrated by PutFileCore.runWrite).
     * Null on success. The directory is used
     * through its fd (`/proc/self/fd/<dirfd>/…`, as McpRawToolConsumer's
     * write_file): a directory swapped after the check is never written into.
     */
    private fun replaceVerified(
        app: Context,
        resolved: PutFileCore.Resolved,
        args: PutFileCore.Args,
        principal: String,
        callId: String?,
        recheckAll: () -> McpTypedOpDecision.Refusal?,
        rememberEntry: PutFileCore.Remembered?,
    ): McpTypedOpDecision.Refusal? {
        val realPath = resolved.realPath
        val parent = PutFileCore.parentOf(realPath)
        val leaf = realPath.substring(realPath.lastIndexOf('/') + 1)
        if (leaf.isEmpty()) return PutFileCore.policyDenied("could not resolve the path")
        val dirFd = try {
            Os.open(parent, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
        } catch (e: Exception) {
            return PutFileCore.WRITE_FAILED
        }
        val dirPfd = try {
            if (!OsConstants.S_ISDIR(Os.fstat(dirFd).st_mode)) {
                runCatching { Os.close(dirFd) }
                return PutFileCore.TARGET_CHANGED
            }
            ParcelFileDescriptor.dup(dirFd)
        } catch (e: Exception) {
            runCatching { Os.close(dirFd) }
            return PutFileCore.WRITE_FAILED
        }
        var tmpName: String? = null
        try {
            val dirLink = "/proc/self/fd/${dirPfd.fd}"
            fun dirIsChecked(): Boolean = runCatching { Os.readlink(dirLink) }.getOrNull() == parent &&
                OsConstants.S_ISDIR(Os.fstat(dirFd).st_mode)
            // (exists, mode bits) of the leaf; null = refuse (not a regular file with one link).
            fun leafState(): Pair<Boolean, Int>? {
                val st = try { Os.lstat("$dirLink/$leaf") } catch (e: android.system.ErrnoException) {
                    return if (e.errno == OsConstants.ENOENT) false to 384 /* 0600 */ else null
                }
                if (!OsConstants.S_ISREG(st.st_mode) || st.st_nlink != 1L) return null
                return true to (st.st_mode and 0x1ff)
            }
            if (!dirIsChecked()) return PutFileCore.TARGET_CHANGED
            val before = leafState() ?: return PutFileCore.policyDenied(LEAF_CHANGED)
            val name = ".shelly-put-file-" + ByteArray(8).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) } + ".tmp"

            // The fixed order lives in PutFileCore.runWrite (JVM-tested); these are its device steps.
            return PutFileCore.runWrite(object : PutFileCore.WriteSteps {
                // (1) temp file, never the final name.
                override fun writeTemp(): Boolean = try {
                    val fd = Os.open("$dirLink/$name", OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 384)
                    tmpName = name
                    try {
                        if (before.first) Os.fchmod(fd, before.second)
                        var off = 0
                        while (off < args.content.size) off += Os.write(fd, args.content, off, args.content.size - off)
                        Os.fsync(fd)
                    } finally {
                        runCatching { Os.close(fd) }
                    }
                    true
                } catch (e: Exception) {
                    Log.w(TAG, "put_file temp write failed type=${e.javaClass.simpleName}")
                    false
                }

                // Nothing changed since the decision: switches, caller, real path, the opened dir, the leaf.
                override fun stillSame(): McpTypedOpDecision.Refusal? = recheckAll() ?: when {
                    !dirIsChecked() -> PutFileCore.TARGET_CHANGED
                    leafState() == null -> PutFileCore.policyDenied(LEAF_CHANGED)
                    else -> null
                }

                // (2) the provenance record. Not written: the temp file is discarded, nothing becomes visible.
                override fun record(): Boolean {
                    val instanceId = "wp_" + ByteArray(16).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
                    val recorded = IngressAuditWriter.appendWriteProvenanceLine(
                        app, principal, callId, PutFileCore.OP, instanceId, IngressAuditWriter.WRITE_PROVENANCE_STATE, "file",
                        resolved.pathSha256, null, null, args.sha256, args.bytes,
                    )
                    if (!recorded) Log.w(TAG, "put_file provenance record not written; temp file removed")
                    return recorded
                }

                // (3) the idempotency record, durable before the rename (no record needed
                // without a requestId). Not saved: the temp file is discarded, nothing
                // becomes visible, and the call refuses instead of weakening the record.
                override fun remember(): Boolean = rememberEntry == null || remember(app, rememberEntry)

                // (4) visible: rename(2) over the final name through the opened dir.
                override fun publish(): Boolean = try {

                    Os.rename("$dirLink/$name", "$dirLink/$leaf")
                    tmpName = null
                    runCatching { Os.fsync(dirFd) }
                    true
                } catch (e: Exception) {
                    Log.w(TAG, "put_file rename failed type=${e.javaClass.simpleName}")
                    false
                }

                // (5) best-effort: the entry saved at step (3) is now known to have landed.
                override fun markLanded() {
                    if (rememberEntry != null) markLanded(app, rememberEntry)
                }

                override fun discardTemp() {
                    tmpName?.let { t -> runCatching { Os.remove("$dirLink/$t") } }
                    tmpName = null
                }
            })
        } catch (e: Exception) {
            Log.w(TAG, "put_file write failed type=${e.javaClass.simpleName}")
            return PutFileCore.WRITE_FAILED
        } finally {
            tmpName?.let { t -> runCatching { Os.remove("/proc/self/fd/${dirPfd.fd}/$t") } }
            runCatching { dirPfd.close() }
            runCatching { Os.close(dirFd) }
        }
    }

    // ── Audit (hashes and sizes only) ─────────────────────────────────────

    private fun audit(app: Context, principal: String?, code: String, pathSha256: String?, sha256: String?, bytes: Int?) {
        if (!IngressAuditWriter.appendPutFileLine(app, principal, code, pathSha256, sha256, bytes)) {
            Log.w(TAG, "audit line not written (${IngressAuditWriter.PUT_FILE_KIND} $code)")
        }
    }

    // ── Remembered results ────────────────────────────────────────────────

    private fun dir(app: Context): File = File(app.applicationContext.noBackupFilesDir, DIR)

    /** The idempotency record store, read honestly: a missing file is [RememberedState.Missing]
     *  (no records yet), a present-but-unreadable or undecodable file is [RememberedState.Corrupt]
     *  — never silently "no records", because a requestId retry answered from lost records
     *  could rewrite different bytes under a used requestId. */
    private sealed interface RememberedState {
        object Missing : RememberedState
        data class Ok(val entries: List<PutFileCore.Remembered>) : RememberedState
        object Corrupt : RememberedState
    }

    private fun readRememberedState(app: Context): RememberedState {
        val f = File(dir(app), FILE)
        if (lstatOrNull(f.path) == null) return RememberedState.Missing
        val bytes = readRegular(f, MAX_FILE_BYTES) ?: return RememberedState.Corrupt
        return PutFileCore.decodeRemembered(String(bytes, Charsets.UTF_8))
            ?.let { RememberedState.Ok(it) } ?: RememberedState.Corrupt
    }

    /** Whether a remembered entry may answer a retry (PutFileCore.retryAction against the
     *  file now at [realPath]). Never throws; any failure reads as "write again". */
    @Synchronized
    fun retryAnswers(app: Context, r: PutFileCore.Remembered, realPath: String): Boolean = try {
        PutFileCore.retryAction(r, onDiskSha256(realPath)) == PutFileCore.RetryAction.ANSWER_EXISTING
    } catch (e: Exception) {
        false
    }

    /** Hash of the file currently at [realPath], or null when no regular readable file is
     *  there. A present file larger than the put_file cap hashes as "" (never equal to a
     *  recorded hash), which the caller treats as "not the recorded write". */
    private fun onDiskSha256(realPath: String): String? {
        val f = File(realPath)
        if (lstatOrNull(f.path) == null) return null
        val bytes = readRegular(f, PutFileCore.MAX_BYTES) ?: return ""
        return PutFileCore.sha256Hex(bytes)
    }

    private fun remember(app: Context, entry: PutFileCore.Remembered): Boolean {
        // Never overwrite a corrupt store: its records are evidence that requestIds
        // were used, and losing them would reopen silent reuse.
        val state = readRememberedState(app)
        if (state is RememberedState.Corrupt) return false
        val current = (state as? RememberedState.Ok)?.entries ?: emptyList()
        return saveRemembered(app, PutFileCore.prune(current + entry, System.currentTimeMillis()))
    }

    /** Best-effort: flip the saved entry for (principal, requestId, at) to landed after its
     *  rename succeeded. Fully isolated: no failure or exception escapes — an unlanded
     *  entry only costs a retry a re-write, never a wrong answer, and never turns this
     *  (already visible) write into a failure. */
    private fun markLanded(app: Context, entry: PutFileCore.Remembered) {
        try {
            val state = readRememberedState(app)
            val current = (state as? RememberedState.Ok)?.entries ?: return
            val next = current.map {
                if (it.principal == entry.principal && it.requestId == entry.requestId && it.at == entry.at && it.sha256 == entry.sha256) {
                    it.copy(landed = true)
                } else {
                    it
                }
            }
            if (next == current) return
            saveRemembered(app, next)
        } catch (e: Exception) {
            Log.w(TAG, "put_file landed mark not saved type=${e.javaClass.simpleName}")
        }
    }

    /** Atomically replace the record store with [entries] (temp file + fsync + rename). */
    private fun saveRemembered(app: Context, entries: List<PutFileCore.Remembered>): Boolean {
        val d = dir(app)
        var tmp: File? = null
        try {
            d.mkdirs()
            if (!OsConstants.S_ISDIR(Os.lstat(d.path).st_mode)) return false
            Os.chmod(d.path, 448 /* 0700 */)
            val next = entries
            val t = File(d, ".$FILE." + ByteArray(8).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) } + ".tmp")
            tmp = t
            val fd = Os.open(t.path, OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 384)
            try {
                FileOutputStream(fd).use { out ->
                    out.write(PutFileCore.encodeRemembered(next).toByteArray(Charsets.UTF_8))
                    out.flush()
                    Os.fsync(fd)
                }
            } finally {
                runCatching { Os.close(fd) }
            }
            Os.rename(t.path, File(d, FILE).path)
            tmp = null
            return true
        } catch (e: Exception) {
            Log.w(TAG, "put_file result not remembered type=${e.javaClass.simpleName}")
            return false
        } finally {
            tmp?.let { runCatching { Os.remove(it.path) } }
        }
    }

    /** At most [max] bytes of a regular, not symlinked file; null when missing / not regular / larger. */
    private fun readRegular(f: File, max: Int): ByteArray? {
        val st = lstatOrNull(f.path) ?: return null
        if (!OsConstants.S_ISREG(st.st_mode) || st.st_size > max) return null
        val fd = Os.open(f.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
        try {
            FileInputStream(fd).use { input ->
                val buf = ByteArray(max + 1)
                var n = 0
                while (n < buf.size) {
                    val r = input.read(buf, n, buf.size - n)
                    if (r < 0) break
                    n += r
                }
                return if (n > max) null else buf.copyOf(n)
            }
        } finally {
            runCatching { Os.close(fd) } // the stream does not own the fd
        }
    }
}
