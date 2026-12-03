package expo.modules.terminalemulator

import android.content.Context
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.security.SecureRandom

/**
 * The Codex check that follows a placed staged secret (owner requirement:
 * placement is complete only when, right after it, Codex in app context
 * makes the real tool call). Same way the executor gives a key to its
 * children: a node helper (asset `shelly-env-secret-verify.js`) reads the one
 * allow-listed name from `~/.shelly/agents/.env` and passes it in the
 * environment of `sh ~/bin/codex exec --json …`; nothing reads the value
 * back out. The helper prints one marker line with counts and up to three
 * result titles; StagedEnvSecretCore.parseVerification rebuilds it with
 * fixed fields.
 *
 * The helper is copied from the APK assets for every run into
 * `noBackupFilesDir/env-secret-verify/` (outside `$HOME`, 0700/0600) and
 * removed afterwards. No value is in its command line. STOP-ALL: the helper
 * polls `.halted` and kills Codex's process group; it is also checked here
 * before the launch. Blocking: call off the main thread.
 */
object StagedEnvSecretVerifier {
    private const val TAG = "StagedEnvSecretVerifier"
    const val ASSET = "shelly-env-secret-verify.js"
    /** The helper gives Codex 170 s; this is the outer bound around node. */
    private const val EXEC_TIMEOUT_MS = 200_000
    private val random = SecureRandom()

    fun run(context: Context, name: String, value: ByteArray?): StagedEnvSecretCore.Verification {
        val app = context.applicationContext
        if (StagedEnvSecretCore.VERIFY_SPECS[name] == null) return StagedEnvSecretCore.notRun()
        if (StreamFeedStore.haltedStrict(app)) {
            return StagedEnvSecretCore.Verification("halted", 0, 0, 0, null, emptyList(), null)
        }
        val home = HomeInitializer.getHomeDir(app)
        val libDir = try {
            LibExtractor.ensureExtracted(app).first
        } catch (e: Exception) {
            Log.w(TAG, "runtime extraction failed type=${e.javaClass.simpleName}")
            return StagedEnvSecretCore.Verification("codex_failed", 0, 0, 0, null, emptyList(), null, reason = "native_extract_failed")
        }
        val libPath = libDir.absolutePath
        val bashPath = LibExtractor.getBashPath(app)
        NativeExecEnvironment.seedTls(app, home.absolutePath)
        val helper = writeHelper(app) ?: return StagedEnvSecretCore.Verification("codex_failed", 0, 0, 0, null, emptyList(), null, reason = "native_helper_write_failed")
        try {
            val command = NativeExecEnvironment.wrap(
                libPath,
                home.absolutePath,
                "export SHELLY_LIB_DIR=${q(libPath)} && unset LD_PRELOAD && /system/bin/linker64 ${q("$libPath/node")} ${q(helper.absolutePath)} ${q(name)}",
            )
            val result = ShellyJNI.execSubprocess("/system/bin/linker64", bashPath, libPath, home.absolutePath, command, EXEC_TIMEOUT_MS)
            val exit = result.getOrNull(0)?.toIntOrNull() ?: -1
            val v = StagedEnvSecretCore.parseVerification(result.getOrNull(1), value)
            val stderrLen = result.getOrNull(2)?.length ?: 0
            Log.i(TAG, "$name check exit=$exit status=${v.status} reason=${v.reason} stderrLen=$stderrLen calls=${v.toolCalls}/${v.completedCalls} resultChars=${v.resultChars}")
            return v
        } catch (e: Exception) {
            Log.w(TAG, "check failed type=${e.javaClass.simpleName}")
            return StagedEnvSecretCore.Verification("codex_failed", 0, 0, 0, null, emptyList(), null, reason = "native_exec_failed")
        } finally {
            runCatching { Os.remove(helper.path) }
        }
    }

    private fun q(s: String): String = "'" + s.replace("'", "'\\''") + "'"

    /** A fresh copy of the asset, O_EXCL 0600 in a 0700 dir outside $HOME. */
    private fun writeHelper(app: Context): File? = try {
        val dir = File(app.noBackupFilesDir, "env-secret-verify")
        dir.mkdirs()
        val st = Os.lstat(dir.path)
        if (!OsConstants.S_ISDIR(st.st_mode)) throw IllegalStateException("not a directory")
        Os.chmod(dir.path, 448 /* 0700 */)
        // Leftovers of a run that died before its cleanup.
        dir.listFiles()?.forEach { f -> if (f.name.startsWith("verify-")) runCatching { Os.remove(f.path) } }
        val bytes = app.assets.open(ASSET).use { it.readBytes() }
        val suffix = ByteArray(8).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val f = File(dir, "verify-$suffix.js")
        val fd: FileDescriptor = Os.open(
            f.path,
            OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC,
            384, /* 0600 */
        )
        try {
            FileOutputStream(fd).use { out -> out.write(bytes); out.flush(); Os.fsync(fd) }
        } finally {
            runCatching { Os.close(fd) }
        }
        f
    } catch (e: Exception) {
        Log.w(TAG, "helper not written type=${e.javaClass.simpleName}")
        null
    }
}
