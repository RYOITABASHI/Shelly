package expo.modules.terminalemulator

import android.app.Activity
import android.app.AlarmManager
import android.app.DownloadManager
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.terminalemulator.scouter.AgentActionApprovalBridge
import expo.modules.terminalemulator.scouter.AgentEscalationBridge
import expo.modules.terminalemulator.scouter.NotificationDispatcher
import expo.modules.terminalemulator.scouter.ScouterLifecycleService
import expo.modules.terminalemulator.scouter.ScouterStateStore
import expo.modules.terminalemulator.scouter.ScouterWidgetProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.lang.ref.WeakReference
import java.util.zip.ZipInputStream

/**
 * Where execCommand runs. The ~100 callers grew up with one command at a time, in
 * call order, and some rely on it (fire-and-forget `.then` chains, read-after-
 * write on the same file), so ordinary commands stay strictly one at a time.
 * Semaphore waiters are FIFO, and the permit is taken on Expo's queue, so order
 * holds. Only a caller that names the "long" lane leaves that line, and only the
 * Claude Code / Antigravity installer does (lib/managed-cli-update.ts, a test
 * holds it there): it would otherwise stop FileTree and every poller for 45
 * minutes, and it touches only ~/.shelly-runtime. The timeout must not decide
 * this: backup restore has a long timeout too, and overwriting $HOME beside the
 * pollers is exactly what the serial lane prevents.
 *
 * Process-wide, not per-module: a reload makes a new module while the old
 * command may still be running.
 */
private object ExecLanes {
    private val serial = Semaphore(1)
    private val long = Semaphore(2)

    fun named(lane: String?): Semaphore = if (lane == "long") long else serial
}

class TerminalEmulatorModule : Module() {

    private data class ScouterPetImportCandidate(
        val id: String,
        val manifest: File,
        val spritesheet: File,
        val spritesheetName: String,
    )

    companion object {
        /** Completes runLocalPlanAgent confirmation with the SHA accepted by the native gate. */
        internal fun recordAcceptedLocalPlanLaunch(homeDir: File, agentId: String, sha: String) {
            synchronized(IngressHaltCoordinator.lock) {
                AgentRuntime.writeLocalPlanPin(homeDir, agentId, sha)
            }
        }

        /**
         * Session registry — authoritative storage lives on
         * [TerminalSessionService.sessionRegistry] so sessions can outlive
         * Module re-instantiation. This accessor is kept as a backward-compat
         * alias for [expo.modules.terminalview.TerminalViewModule], which reads
         * the registry to attach native views.
         */
        val sessionRegistry get() = TerminalSessionService.sessionRegistry

        // intent/launch target disambiguation: a bare package name (no scheme,
        // dotted segments) is resolved via getLaunchIntentForPackage; anything
        // else (a URI with a scheme) falls through to ACTION_VIEW.
        private val PACKAGE_NAME_RE = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")

        // ClosePaw hand-off (intent mode "closepaw"): constants, sanitizer and
        // the background-safe launcher live in ClosePawHandoff.kt (shared with
        // the native `shelly closepaw` queue owner).
        internal fun sanitizeClosePawGoal(raw: String?): String = ClosePawHandoff.sanitizeGoal(raw)

        // REMOTE-INPUT-001: RemoteTextInputReceiver is a manifest-registered
        // BroadcastReceiver, not itself a live Module instance — it has no
        // access to sendEvent(). This WeakReference is set in OnCreate below
        // (rewired on every Module re-instantiation, same as the session
        // emitEvent rewiring a few lines down) so the receiver can forward
        // adb-injected text into JS. WeakReference (not a hard reference) so
        // this never keeps a dead Module instance alive after an RN reload.
        @Volatile
        private var activeInstanceRef: WeakReference<TerminalEmulatorModule>? = null

        internal fun stageInstallActivity(): Activity? {
            val activity = activeInstanceRef?.get()?.appContext?.currentActivity ?: return null
            // Only surface the OS confirmation while the activity is resumed.
            // Fail closed (hold the intent) when the lifecycle is not visible.
            val state = (activity as? LifecycleOwner)?.lifecycle?.currentState ?: return null
            return activity.takeIf { state.isAtLeast(Lifecycle.State.RESUMED) }
        }

        /**
         * Called from [RemoteTextInputReceiver.onReceive]. Returns false (and
         * drops the text) if no Module instance is currently bound to a live
         * React context — this feature targets whatever's currently focused
         * on-screen, which requires the app to already be running/foregrounded,
         * so silently dropping when it isn't is the correct behavior rather
         * than queuing for later delivery.
         */
        fun emitRemoteTextInput(text: String): Boolean {
            val instance = activeInstanceRef?.get() ?: return false
            instance.emitEvent("onRemoteTextInput", mapOf("text" to text))
            return true
        }
    }

    private val sessions get() = TerminalSessionService.sessionRegistry

    private var wakeLock: PowerManager.WakeLock? = null
    private val wakeLockLock = Any()

    private fun acquireWakeLock() {
        synchronized(wakeLockLock) {
            if (wakeLock != null) return
            val context = appContext.reactContext ?: return
            val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "shelly:terminal").also {
                it.acquire()
            }
            Log.i("TerminalEmulator", "WakeLock acquired")
        }
    }

    private fun releaseWakeLock() {
        synchronized(wakeLockLock) {
            wakeLock?.let {
                if (it.isHeld) it.release()
                Log.i("TerminalEmulator", "WakeLock released")
            }
            wakeLock = null
        }
    }

    private fun emitEvent(name: String, body: Map<String, Any?>) {
        sendEvent(name, body)
    }

    private val keepAliveLock = Any()
    private var keepAliveThread: Thread? = null

    private fun startKeepAliveTicker(timeoutMs: Long) {
        synchronized(keepAliveLock) {
            keepAliveThread?.interrupt()
            val deadline = System.currentTimeMillis() + timeoutMs
            keepAliveThread = Thread {
                try {
                    while (!Thread.currentThread().isInterrupted && System.currentTimeMillis() < deadline) {
                        emitEvent("onAgentKeepAliveTick", emptyMap())
                        Thread.sleep(1_000L)
                    }
                } catch (_: InterruptedException) {
                    // stopped
                }
            }.apply {
                name = "ShellyAgentKeepAlive"
                isDaemon = true
                start()
            }
        }
    }

    private fun stopKeepAliveTicker() {
        synchronized(keepAliveLock) {
            keepAliveThread?.interrupt()
            keepAliveThread = null
        }
    }

    private fun requireReactContext(): Context =
        appContext.reactContext ?: throw IllegalStateException("React context unavailable")

    // intent/launch: prefer resolving a bare package name via
    // getLaunchIntentForPackage (opens the app's own launcher activity); fall
    // back to ACTION_VIEW for anything with a URI scheme (geo:, https:,
    // market:, custom schemes). Pre-flight-checked with resolveActivity so a
    // dead target fails with a clear thrown error instead of a silent no-op or
    // a raw ActivityNotFoundException from startActivity with no context.
    private fun buildLaunchIntent(context: Context, target: String): Intent? {
        val looksLikePackage = !target.contains("://") && PACKAGE_NAME_RE.matches(target)
        if (looksLikePackage) {
            context.packageManager.getLaunchIntentForPackage(target)?.let {
                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                return it
            }
        }
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return if (context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null) intent else null
    }

    private fun startTerminalSessionService(context: Context, info: String? = null, serviceAction: String? = null) {
        val intent = Intent(context, TerminalSessionService::class.java).apply {
            action = serviceAction
            if (info != null) {
                action = TerminalSessionService.ACTION_UPDATE_NOTIFICATION
                putExtra("session_info", info)
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
        }
    }

    private fun validateDownloadPath(context: Context, downloadSubdir: String, fileName: String): java.io.File {
        val subdirRe = Regex("^[A-Za-z0-9._-]+$")
        val apkNameRe = Regex("^[A-Za-z0-9._-]+\\.apk$", RegexOption.IGNORE_CASE)
        require(subdirRe.matches(downloadSubdir)) { "Invalid download directory: $downloadSubdir" }
        require(apkNameRe.matches(fileName)) { "Invalid APK file name: $fileName" }

        // App-specific external files dir — DownloadManager can always write here
        // with NO storage permission. The public Downloads dir throws
        // SecurityException on targetSdk>=29 (legacy WRITE_EXTERNAL_STORAGE is
        // ineffective and DownloadManager does NOT honor MANAGE_EXTERNAL_STORAGE),
        // so enqueue() created zero download rows and the updater hung. Must stay
        // resolved by JS via getApkDownloadDir() (BuildsModal.releaseApkDir()).
        val downloadsRoot = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: throw IllegalStateException("External files dir unavailable")
        val target = java.io.File(downloadsRoot, fileName).canonicalFile
        val root = downloadsRoot.canonicalFile
        require(target.path == root.path || target.path.startsWith(root.path + java.io.File.separator)) {
            "Download path escapes app download directory"
        }
        return target
    }

    // Must mirror lib/release-apk-cleanup.ts RELEASE_APK_NAME_RE / LEGACY_UPDATE_DIR_RE.
    private val RELEASE_APK_NAME_RE = Regex("^Shelly-android-[A-Za-z0-9._-]+\\.apk$")
    private val LEGACY_UPDATE_DIR_RE = Regex("^shelly-update-(?:[A-Za-z0-9._-]+-)?\\d+$")
    private val LEGACY_APK_CHILD_RE = Regex("^[A-Za-z0-9._-]+\\.apk$", RegexOption.IGNORE_CASE)

    private fun releaseApkRoot(context: Context): java.io.File? =
        context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.takeIf { it.isDirectory }

    @Suppress("DEPRECATION")
    private fun legacyUpdateRoot(): java.io.File? =
        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)?.takeIf { it.isDirectory }

    private fun isSymlink(file: java.io.File): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            java.nio.file.Files.isSymbolicLink(file.toPath())
        } else {
            file.canonicalFile.name != file.name
        }

    private fun isPlainFile(file: java.io.File): Boolean =
        try { file.isFile && !isSymlink(file) } catch (e: Exception) { false }

    /** A direct child of [root] named [name], or null if it is not exactly that (no traversal, no symlink). */
    private fun directChild(root: java.io.File, name: String): java.io.File? {
        if (name.isEmpty() || name.contains('/') || name.contains('\\') || name == "." || name == "..") return null
        return try {
            val canonicalRoot = root.canonicalFile
            val child = java.io.File(root, name)
            if (isSymlink(child)) return null
            val canonical = child.canonicalFile
            if (canonical.parentFile?.path != canonicalRoot.path || canonical.name != name) null else child
        } catch (e: Exception) {
            null
        }
    }

    private fun releaseApkChild(root: java.io.File, name: String): java.io.File? {
        if (!RELEASE_APK_NAME_RE.matches(name)) return null
        return directChild(root, name)?.takeIf { isPlainFile(it) }
    }

    private fun legacyUpdateChildDir(root: java.io.File, name: String): java.io.File? {
        if (!LEGACY_UPDATE_DIR_RE.matches(name)) return null
        return directChild(root, name)?.takeIf { it.isDirectory }
    }

    /**
     * Sibling of validateDownloadPath for optional-pack archives (Fable5
     * roadmap item #6). Same app-private-external-files-dir rationale (no
     * storage permission needed, unlike the public Downloads dir which
     * throws SecurityException on targetSdk>=29), but archives live under a
     * `packs/` subdirectory so they never collide with APK update downloads,
     * and the extension check is `.tar.gz` instead of `.apk`.
     */
    private fun validatePackDownloadPath(context: Context, packId: String, fileName: String): java.io.File {
        val packIdRe = Regex("^[a-z0-9][a-z0-9-]{0,63}$")
        val archiveNameRe = Regex("^[A-Za-z0-9._-]+\\.tar\\.gz$", RegexOption.IGNORE_CASE)
        require(packIdRe.matches(packId)) { "Invalid pack id: $packId" }
        require(archiveNameRe.matches(fileName)) { "Invalid pack archive file name: $fileName" }

        val downloadsRoot = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: throw IllegalStateException("External files dir unavailable")
        val packsDir = java.io.File(downloadsRoot, "packs")
        val target = java.io.File(packsDir, fileName).canonicalFile
        val root = packsDir.canonicalFile
        require(target.path == root.path || target.path.startsWith(root.path + java.io.File.separator)) {
            "Download path escapes app pack-download directory"
        }
        return target
    }

    private fun isSafePetSegment(value: String): Boolean =
        Regex("^[A-Za-z0-9_-]{1,80}$").matches(value)

    private fun isSafePetFileName(value: String): Boolean =
        Regex("^[A-Za-z0-9._-]{1,120}$").matches(value)

    private fun openScouterPetZipInput(context: Context, uriString: String): InputStream {
        val uri = runCatching { Uri.parse(uriString) }.getOrNull()
        val scheme = uri?.scheme?.lowercase()
        return when {
            scheme == "content" || scheme == "android.resource" ->
                context.contentResolver.openInputStream(uri)
                    ?: throw IllegalArgumentException("Could not open pet ZIP: $uriString")
            scheme == "file" -> FileInputStream(File(uri.path ?: throw IllegalArgumentException("Invalid file URI")))
            scheme.isNullOrBlank() -> FileInputStream(File(uriString))
            else -> context.contentResolver.openInputStream(uri)
                ?: FileInputStream(File(uriString))
        }
    }

    private fun safeZipRelativePath(name: String): String? {
        val normalized = name.replace('\\', '/')
        require(!normalized.startsWith("/") && !Regex("^[A-Za-z]:").containsMatchIn(normalized)) {
            "Pet ZIP contains an absolute path"
        }
        val parts = normalized.split('/').filter { it.isNotBlank() }
        if (parts.isEmpty()) return null
        require(parts.none { it == "." || it == ".." }) {
            "Pet ZIP contains a path traversal entry"
        }
        require(parts.all { it.length <= 160 }) {
            "Pet ZIP entry name is too long"
        }
        return parts.joinToString(File.separator)
    }

    private fun extractScouterPetZip(context: Context, uriString: String, targetDir: File) {
        val root = targetDir.canonicalFile
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        var entryCount = 0
        var totalBytes = 0L
        val maxEntryCount = 256
        val maxTotalBytes = 96L * 1024L * 1024L

        openScouterPetZipInput(context, uriString).use { raw ->
            ZipInputStream(raw.buffered()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    try {
                        entryCount += 1
                        require(entryCount <= maxEntryCount) { "Pet ZIP has too many entries" }
                        val relativePath = safeZipRelativePath(entry.name) ?: continue
                        if (entry.isDirectory) continue
                        val outFile = File(root, relativePath).canonicalFile
                        require(outFile.path == root.path || outFile.path.startsWith(root.path + File.separator)) {
                            "Pet ZIP entry escapes import directory"
                        }
                        outFile.parentFile?.mkdirs()
                        outFile.outputStream().use { output ->
                            while (true) {
                                val read = zip.read(buffer)
                                if (read < 0) break
                                totalBytes += read.toLong()
                                require(totalBytes <= maxTotalBytes) { "Pet ZIP is too large" }
                                output.write(buffer, 0, read)
                            }
                        }
                    } finally {
                        zip.closeEntry()
                    }
                }
            }
        }
    }

    private fun findScouterPetDirectories(root: File): List<File> {
        val found = mutableListOf<File>()

        fun walk(dir: File, depth: Int) {
            if (File(dir, "pet.json").isFile) {
                found.add(dir)
                return
            }
            if (depth >= 3) return
            dir.listFiles()
                ?.filter { it.isDirectory }
                ?.forEach { child -> walk(child, depth + 1) }
        }

        walk(root, 0)
        return found.distinctBy { it.canonicalPath }
    }

    private fun privateScouterPetRoot(context: Context): File {
        val filesRoot = context.filesDir.canonicalFile
        val expectedHome = File(filesRoot, "home").absoluteFile
        val home = HomeInitializer.getHomeDir(context).canonicalFile
        require(home.path == expectedHome.path && home.path.startsWith(filesRoot.path + File.separator)) {
            "Shelly private home must stay inside app files"
        }
        val root = File(home, ".codex/pets").absoluteFile
        val canonicalRoot = root.canonicalFile
        require(canonicalRoot.path == root.path && canonicalRoot.path.startsWith(home.path + File.separator)) {
            "Pet import directory must stay inside Shelly private home"
        }
        return root
    }

    private fun validateScouterPetDirectory(dir: File): ScouterPetImportCandidate {
        val manifest = File(dir, "pet.json").canonicalFile
        require(manifest.isFile && manifest.length() in 1..32768) {
            "Invalid pet manifest in ${dir.name}"
        }

        val json = JSONObject(manifest.readText(Charsets.UTF_8))
        val id = json.optString("id").trim()
        require(isSafePetSegment(id)) {
            "Invalid pet id: $id"
        }

        val spritesheetName = json.optString("spritesheetPath", "spritesheet.webp").trim()
            .ifBlank { "spritesheet.webp" }
        val lowerSpriteName = spritesheetName.lowercase()
        require(isSafePetFileName(spritesheetName) && (lowerSpriteName.endsWith(".webp") || lowerSpriteName.endsWith(".png"))) {
            "Invalid spritesheet path for $id"
        }

        val spritesheet = File(dir, spritesheetName).canonicalFile
        val petRoot = dir.canonicalFile
        require(spritesheet.path == petRoot.path || spritesheet.path.startsWith(petRoot.path + File.separator)) {
            "Spritesheet escapes pet directory for $id"
        }
        require(spritesheet.isFile && spritesheet.length() > 0) {
            "Missing spritesheet for $id"
        }

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(spritesheet.absolutePath, bounds)
        require(bounds.outWidth >= 1536 && bounds.outHeight >= 1872) {
            "Spritesheet for $id is too small: ${bounds.outWidth}x${bounds.outHeight}"
        }

        return ScouterPetImportCandidate(
            id = id,
            manifest = manifest,
            spritesheet = spritesheet,
            spritesheetName = spritesheetName,
        )
    }

    private fun installScouterCodexPetZipFromUri(context: Context, uriString: String): Map<String, Any> {
        val importDir = File(context.cacheDir, "scouter-pet-import-${System.nanoTime()}").canonicalFile
        val targetRoot = privateScouterPetRoot(context)
        val installedIds = mutableListOf<String>()

        try {
            importDir.mkdirs()
            extractScouterPetZip(context, uriString, importDir)

            val candidates = findScouterPetDirectories(importDir)
                .map(::validateScouterPetDirectory)
            require(candidates.isNotEmpty()) {
                "No valid Codex pet found in ZIP"
            }
            val duplicateIds = candidates.groupBy { it.id }.filterValues { it.size > 1 }.keys
            require(duplicateIds.isEmpty()) {
                "Duplicate pet id in ZIP: ${duplicateIds.joinToString(", ")}"
            }

            require(targetRoot.isDirectory || targetRoot.mkdirs()) {
                "Could not create pet import directory"
            }
            val canonicalRoot = targetRoot.canonicalFile
            val expectedHome = File(context.filesDir.canonicalFile, "home").absoluteFile
            require(
                canonicalRoot.path == targetRoot.absolutePath &&
                    canonicalRoot.path.startsWith(expectedHome.path + File.separator)
            ) {
                "Pet import directory must stay inside Shelly private home"
            }
            for (candidate in candidates) {
                val staging = File(canonicalRoot, ".${candidate.id}.import-${System.nanoTime()}").canonicalFile
                require(staging.path.startsWith(canonicalRoot.path + File.separator)) {
                    "Import staging path escaped pet directory"
                }
                if (staging.exists()) staging.deleteRecursively()
                require(staging.mkdirs()) {
                    "Could not create pet import staging directory"
                }

                candidate.manifest.copyTo(File(staging, "pet.json"), overwrite = true)
                candidate.spritesheet.copyTo(File(staging, candidate.spritesheetName), overwrite = true)

                val target = File(canonicalRoot, candidate.id).absoluteFile
                val canonicalTarget = target.canonicalFile
                require(canonicalTarget.path == target.path && canonicalTarget.path.startsWith(canonicalRoot.path + File.separator)) {
                    "Pet target escaped pet directory"
                }
                val backup = File(canonicalRoot, ".${candidate.id}.backup-${System.nanoTime()}").canonicalFile
                require(backup.path.startsWith(canonicalRoot.path + File.separator)) {
                    "Pet backup path escaped pet directory"
                }
                var backupCreated = false
                try {
                    if (target.exists()) {
                        if (!target.renameTo(backup)) {
                            throw IllegalStateException("Could not move existing pet aside: ${candidate.id}")
                        }
                        backupCreated = true
                    }
                    if (!staging.renameTo(target)) {
                        val copied = staging.copyRecursively(target, overwrite = true)
                        staging.deleteRecursively()
                        if (!copied) {
                            throw IllegalStateException("Could not install pet: ${candidate.id}")
                        }
                    }
                    if (backupCreated) backup.deleteRecursively()
                } catch (error: Throwable) {
                    if (target.exists()) target.deleteRecursively()
                    if (backupCreated && backup.exists()) {
                        if (!backup.renameTo(target)) {
                            val restored = backup.copyRecursively(target, overwrite = true)
                            if (restored) {
                                backup.deleteRecursively()
                            } else {
                                Log.w("TerminalEmulator", "Could not restore previous pet after failed import: ${candidate.id}")
                            }
                        }
                    }
                    staging.deleteRecursively()
                    throw error
                }
                installedIds.add(candidate.id)
            }

            runCatching { ScouterLifecycleService.get(context).refreshJson() }
                .onFailure { Log.w("TerminalEmulator", "Scouter refresh after pet import failed", it) }
            ScouterWidgetProvider.updateAll(context, force = true)

            return mapOf(
                "installedCount" to installedIds.size,
                "installedIds" to installedIds,
                "targetRoot" to canonicalRoot.absolutePath,
            )
        } finally {
            importDir.deleteRecursively()
        }
    }

    private fun downloadStatusName(status: Int): String =
        when (status) {
            DownloadManager.STATUS_PENDING -> "pending"
            DownloadManager.STATUS_RUNNING -> "running"
            DownloadManager.STATUS_PAUSED -> "paused"
            DownloadManager.STATUS_SUCCESSFUL -> "successful"
            DownloadManager.STATUS_FAILED -> "failed"
            else -> "unknown"
        }

    private fun cursorLong(cursor: Cursor, column: String, fallback: Long = 0L): Long {
        val index = cursor.getColumnIndex(column)
        if (index < 0 || cursor.isNull(index)) return fallback
        return cursor.getLong(index)
    }

    private fun cursorString(cursor: Cursor, column: String): String? {
        val index = cursor.getColumnIndex(column)
        if (index < 0 || cursor.isNull(index)) return null
        return cursor.getString(index)
    }

    private fun sha256Hex(file: java.io.File): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    // Agent alarm scheduling/cancellation moved to AgentAlarmScheduler (single source
    // of truth) — see scheduleAgent / cancelAgent AsyncFunctions below.

    override fun definition() = ModuleDefinition {
        Name("TerminalEmulator")

        Events(
            "onSessionOutput", "onSessionExit", "onTitleChanged", "onBell", "onResize", "onScouterEvent", "onRemoteTextInput",
            // VoiceBridge — full-duplex Gemini Live voice session, see VoiceBridge.kt.
            "onVoiceReady", "onVoiceTurnComplete", "onVoiceInterrupted",
            "onVoiceInputTranscript", "onVoiceOutputTranscript", "onVoiceError", "onVoiceExit",
            // SpeechRecognizerBridge — keyless on-device STT, see SpeechRecognizerBridge.kt.
            "onSttPartial", "onSttFinal", "onSttError",
            // ImeInsetsWatcher — real IME window inset (px), see ImeInsetsWatcher.kt.
            "onImeInsets",
            // Attended-run keep-alive tick (startAgentKeepAlive).
            "onAgentKeepAliveTick",
        )

        // Module (re-)instantiation: rewire emitEvent on any sessions that
        // outlived the previous Module instance. Without this, live sessions
        // from before an RN reload would keep calling a stale sendEvent that
        // no longer reaches JS, and the UI would appear to freeze.
        OnCreate {
            // REMOTE-INPUT-001: rebind the WeakReference every time a Module
            // instance is (re-)created, same rationale as the session rewiring
            // right below — an RN reload creates a new Module instance and the
            // old one's sendEvent no longer reaches JS.
            activeInstanceRef = WeakReference(this@TerminalEmulatorModule)
            // STOP-ALL that survived a restart keeps both approval switches off.
            appContext.reactContext?.let { runCatching { IngressHaltCoordinator.reconcile(it) } }
            for (session in sessions.values) {
                session.emitEvent = ::emitEvent
            }
            appContext.reactContext?.let { context ->
                val scouter = ScouterLifecycleService.get(context)
                scouter.setEventSink { event, snapshot ->
                    emitEvent(
                        "onScouterEvent",
                        mapOf(
                            "eventJson" to event.toJson().toString(),
                            "snapshotJson" to snapshot.toJson().toString(),
                            "emittedAt" to System.currentTimeMillis(),
                        ),
                    )
                }
                runCatching { scouter.ensureStartedIfEnabled() }
                    .onFailure { Log.w("TerminalEmulator", "Scouter autostart skipped after startup failure", it) }
            }
            // fix/closepaw-background: the native owner of `shelly closepaw`
            // queue lines (also started by TerminalSessionService.onCreate).
            appContext.reactContext?.let { context ->
                runCatching { ClosePawHandoff.ensureWatching(context) }
                    .onFailure { Log.w("TerminalEmulator", "ClosePaw queue watcher failed to start", it) }
                // `shelly agent add`: background notification half (the
                // request text itself is only consumed by RN; see
                // lib/agent-add-queue.ts).
                runCatching { AgentAddHandoff.ensureWatching(context) }
                    .onFailure { Log.w("TerminalEmulator", "agent-add queue watcher failed to start", it) }
                // `shelly device <command>` (DeviceApi.kt).
                runCatching { DeviceApi.ensureWatching(context) }
                    .onFailure { Log.w("TerminalEmulator", "device-api request watcher failed to start", it) }
                // Wi-Fi connectivity guardian: re-register its Wi-Fi callbacks
                // while the process lives (no-op while the toggle is OFF).
                runCatching { ConnectivityGuardian.onAppStart(context) }
                    .onFailure { Log.w("TerminalEmulator", "connectivity guardian re-register failed", it) }
                // "Keep ChatGPT connected": app start brings the Codex
                // remote-control host back (CodexRemoteHost.kt).
                Thread {
                    runCatching { CodexRemoteHost.onUserAppLaunch(context) }
                        .onFailure { Log.w("TerminalEmulator", "Codex remote autostart failed", it) }
                }.start()
            }
            // MONITOR widget: a new Module instance means a new JS runtime, so
            // any attended-chain mark from the previous one is orphaned (its
            // chain died with it). Drop those marks and refresh once, which
            // also corrects a widget left "recording" by a dead process.
            appContext.reactContext?.let { context ->
                runCatching { expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.onAppModuleStart(context) }
                    .onFailure { Log.w("TerminalEmulator", "MONITOR widget start refresh failed", it) }
            }
            Log.i("TerminalEmulator", "OnCreate: rewired ${sessions.size} surviving session(s)")
        }

        // VoiceBridge — full-duplex realtime voice via the Gemini Live API.
        // See VoiceBridge.kt's own doc comment for why this needs a
        // live-piped ProcessBuilder session instead of the batch
        // ShellyJNI.execSubprocess path every other agent/command run uses.
        AsyncFunction("startVoiceSession") { apiKey: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            VoiceBridge.start(context, apiKey) { name, body -> emitEvent(name, body) }
        }

        // ImeInsetsWatcher: installs a zero-size probe view that forwards every
        // ime WindowInsets change as onImeInsets {available, visible,
        // imeBottomPx, navBottomPx, density}; resolves with the current snapshot.
        AsyncFunction("watchImeInsets") { promise: Promise ->
            val activity = appContext.currentActivity
            if (activity == null) {
                promise.resolve(mapOf("available" to false))
                return@AsyncFunction
            }
            activity.runOnUiThread {
                try {
                    promise.resolve(ImeInsetsWatcher.install(activity) { emitEvent("onImeInsets", it) })
                } catch (e: Exception) {
                    Log.w("TerminalEmulator", "watchImeInsets failed", e)
                    promise.resolve(mapOf("available" to false))
                }
            }
        }

        // FLAG_SECURE toggle for screens that show secrets (backup passphrase):
        // blocks screenshots, screen recording and the recents thumbnail.
        AsyncFunction("setWindowSecure") { secure: Boolean, promise: Promise ->
            val activity = appContext.currentActivity
            if (activity == null) {
                promise.resolve(false)
                return@AsyncFunction
            }
            activity.runOnUiThread {
                try {
                    if (secure) {
                        activity.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                    } else {
                        activity.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                    }
                    promise.resolve(true)
                } catch (e: Exception) {
                    Log.w("TerminalEmulator", "setWindowSecure failed", e)
                    promise.resolve(false)
                }
            }
        }

        AsyncFunction("getImeInsets") { promise: Promise ->
            val activity = appContext.currentActivity
            if (activity == null) {
                promise.resolve(mapOf("available" to false))
                return@AsyncFunction
            }
            activity.runOnUiThread {
                try {
                    promise.resolve(ImeInsetsWatcher.snapshot(activity))
                } catch (e: Exception) {
                    promise.resolve(mapOf("available" to false))
                }
            }
        }

        AsyncFunction("stopVoiceSession") {
            VoiceBridge.stop()
        }

        AsyncFunction("isVoiceSessionActive") {
            VoiceBridge.isRunning()
        }

        // SpeechRecognizerBridge — keyless, free, on-device speech-to-text
        // (SpeechRecognizer.createOnDeviceSpeechRecognizer, API 31+ behind
        // runtime SDK guards). Events: onSttPartial / onSttFinal / onSttError,
        // each tagged with the JS-supplied sessionId.
        AsyncFunction("getOnDeviceSttStatus") { language: String, promise: Promise ->
            val context = appContext.reactContext
            if (context == null) {
                promise.resolve(mapOf("available" to false, "reason" to "no_context", "languageStatus" to "unknown"))
                return@AsyncFunction
            }
            SpeechRecognizerBridge.getStatus(context, language) { promise.resolve(it) }
        }

        AsyncFunction("triggerOnDeviceSttModelDownload") { language: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            SpeechRecognizerBridge.triggerModelDownload(context, language)
        }

        AsyncFunction("startOnDeviceStt") { sessionId: String, language: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            SpeechRecognizerBridge.start(context, sessionId, language) { name, body -> emitEvent(name, body) }
        }

        AsyncFunction("stopOnDeviceStt") { sessionId: String ->
            SpeechRecognizerBridge.stop(sessionId)
        }

        AsyncFunction("cancelOnDeviceStt") { sessionId: String? ->
            SpeechRecognizerBridge.cancel(sessionId)
        }

        // MCP (Model Context Protocol) server — see MCPBridge.kt and
        // McpServerSupervisor.kt (which owns the process lifecycle and the
        // McpServerService foreground service).
        // exec / readTerminal / diagnostics / typedOps: settings.mcpExecEnabled /
        // mcpReadTerminalEnabled / mcpDiagnosticsEnabled / mcpTypedOpsEnabled at start time (the
        // script hides those tools when off). bridgeKey: RN's per-start key
        // that signs queue requests (never logged). A server started headless
        // (boot / update) has a native key and is restarted here with RN's
        // key ("adoption" = clean restart).
        AsyncFunction("startMCPServer") { token: String, exec: Boolean, readTerminal: Boolean, diagnostics: Boolean, typedOps: Boolean, bridgeKey: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            McpServerSupervisor.startFromApp(context, token, exec, readTerminal, diagnostics, typedOps, bridgeKey)
        }

        // Device status for the MCP device_status tool (snapshot section,
        // lib/mcp-server-bridge.ts) — see DeviceStatusBridge.mcpDeviceStatus.
        AsyncFunction("getDeviceStatus") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            DeviceStatusBridge.mcpDeviceStatus(context)
        }

        // Also invalidates the auto-start mirror: an app stop (setting change,
        // token regeneration) means nothing may be auto-started until RN
        // writes the mirror again for the new state, so a process death right
        // after a stop can never bring back the stopped server's token or
        // switches. Cleared before stopping, like OFF.
        AsyncFunction("stopMCPServer") {
            val context = appContext.reactContext
            if (context != null) {
                val cleared = McpAutostartStore.clear(context, "app stop")
                val stopped = McpServerSupervisor.stop(context, "app stop")
                cleared && stopped
            } else {
                appContext.currentActivity?.applicationContext?.let { MCPBridge.stop(it) }
                false
            }
        }

        // Used only to reconcile the two credential copies before RN adopts either.
        AsyncFunction("getMCPAutostartToken") {
            when (val tokenRead = McpAutostartStore.readToken(requireReactContext())) {
                is McpAutostartStore.TokenRead.Present -> tokenRead.token
                McpAutostartStore.TokenRead.Absent -> null
                McpAutostartStore.TokenRead.Failed -> throw Exception("Could not read the MCP auto-start token mirror")
            }
        }

        // Independent of the auto-start mirror, which OFF and settings restore clear.
        AsyncFunction("getMCPTokenFingerprint") {
            McpTokenFingerprintStore.get(requireReactContext())
        }

        AsyncFunction("revokeMCPTokenFingerprint") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            McpTokenFingerprintStore.revoke(context)
        }

        AsyncFunction("setMCPTokenFingerprint") { fingerprint: String ->
            McpTokenFingerprintStore.set(requireReactContext(), fingerprint)
        }

        // Native-readable mirror of the MCP settings + token for boot /
        // app-update auto-start (McpAutostartStore.kt: Keystore AES-GCM,
        // re-keyed per write). enabled=false clears it AND stops the server
        // and its service (OFF wins). Returns true when the requested write
        // or clear is confirmed. A failed legacy fingerprint backfill leaves
        // the old mirror intact. The token is never logged.
        AsyncFunction("setMCPAutostartMirror") { enabled: Boolean, exec: Boolean, readTerminal: Boolean, diagnostics: Boolean, typedOps: Boolean, token: String? ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            if (!enabled) {
                // Stop even when the clear is not confirmed (OFF wins); the
                // result tells RN whether the mirror is verifiably gone.
                val cleared = McpAutostartStore.clear(context, "settings off")
                val stopped = McpServerSupervisor.stop(context, "settings off")
                cleared && stopped
            } else if (token == null) {
                McpAutostartStore.clear(context, "no token")
                false
            } else {
                McpAutostartStore.writeOn(context, exec, readTerminal, diagnostics, typedOps, token)
            }
        }

        // "Wi-Fi連動オートパイロット" toggle mirror (ConnectivityGuardianStore.kt:
        // Keystore AES-GCM, re-keyed per write, unreadable = OFF). RN writes
        // it at app start and on every change (lib/connectivity-guardian-mirror.ts).
        // false clears it, cancels the debounce and unregisters the Wi-Fi
        // callbacks. Resolves whether the mirror now matches the request.
        AsyncFunction("setConnectivityGuardianMirror") { enabled: Boolean ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("no react context")
            ConnectivityGuardian.setFromRn(context, enabled)
        }

        // Running, or wanted and about to be restarted by the native
        // watchdog: token regeneration must stop and restart both.
        AsyncFunction("isMCPServerRunning") {
            McpServerSupervisor.isRunningOrWanted()
        }

        AsyncFunction("createSession") { config: Map<String, Any?> ->
            val sessionId = config["sessionId"] as? String
                ?: throw IllegalArgumentException("sessionId is required")
            val rows = (config["rows"] as? Number)?.toInt() ?: 24
            val cols = (config["cols"] as? Number)?.toInt() ?: 80
            val context = appContext.reactContext ?: throw IllegalStateException("No React context")

            // Case B reattach: live session already exists in the Service
            // registry. Rewire its emitEvent to this Module instance (harmless
            // no-op if already wired) and tell JS it was resumed so TerminalPane
            // can skip the Case C transcript replay.
            val existing = sessions[sessionId]
            if (existing != null) {
                existing.emitEvent = ::emitEvent
                if (existing.isAlive()) {
                    acquireWakeLock()
                    startTerminalSessionService(context)
                    return@AsyncFunction mapOf(
                        "sessionId" to sessionId,
                        "resumed" to true
                    )
                } else {
                    // Stale entry — clean up and fall through to fresh fork.
                    Log.w("TerminalEmulator", "Session $sessionId in registry but dead — recreating")
                    try { existing.destroy() } catch (e: Exception) {}
                    sessions.remove(sessionId)
                }
            }

            // Extract bundled libs from APK & initialize home directory
            val libDir = LibExtractor.extractAll(context)
            val homeDir = HomeInitializer.initialize(context)

            // bug #121: inject the real app home into TerminalEmulator so
            // its force-TUI paste marker lookup doesn't have to fall back
            // to a hardcoded /data/user/0/... path (wrong under work
            // profile / multi-user / a renamed fork). This is the same
            // homeDir handed to the PTY child below as its $HOME.
            com.termux.terminal.TerminalEmulator.setShellyHome(homeDir)

            // Front agent: JS (lib/front-agent.ts) sends it only for the
            // primary session once per app start. It only reaches a FRESH
            // fork; a resumed live session returned above and never
            // re-launches it. Allowlisted here, anything else is dropped. The
            // child just gets an env var that makes .bashrc start the
            // interactive TUI the user types into. ToS: Shelly never runs
            // `agy -p` / `agy --print`.
            val frontAgent = (config["frontAgent"] as? String)?.takeIf { it == "agy" || it == "claude" }
            if (frontAgent != null) {
                Log.i("TerminalEmulator", "createSession $sessionId: front agent=$frontAgent")
            }

            // Create PTY via JNI forkpty + linker64
            val resultArray = IntArray(2)
            ShellyJNI.createSubprocess(
                "/system/bin/linker64",
                LibExtractor.getBashPath(context),
                libDir.absolutePath,
                homeDir.absolutePath,
                frontAgent,
                rows, cols,
                resultArray
            )
            val masterFd = resultArray[0]
            val childPid = resultArray[1]

            if (masterFd < 0) {
                throw RuntimeException("Failed to create PTY subprocess")
            }

            val session = ShellyTerminalSession(
                sessionId = sessionId,
                emitEvent = ::emitEvent,
                masterFd = masterFd,
                childPid = childPid,
                rows = rows,
                cols = cols,
                appContext = context
            )

            sessions[sessionId] = session
            startTerminalSessionService(context)
            acquireWakeLock()
            mapOf(
                "sessionId" to sessionId,
                "resumed" to false
            )
        }

        AsyncFunction("destroySession") { sessionId: String ->
            val session = sessions.remove(sessionId)
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.destroy()
            if (sessions.isEmpty()) {
                releaseWakeLock()
                // Stop foreground service when no sessions remain
                val context = appContext.reactContext
                // "Keep ChatGPT connected": the service also hosts the Codex
                // remote-control host; keep it while that is wanted.
                if (context != null && !CodexRemoteHost.keepsServiceAlive(context)) {
                    context.stopService(Intent(context, TerminalSessionService::class.java))
                }
            }
        }

        AsyncFunction("writeToSession") { sessionId: String, data: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.write(data)
        }

        AsyncFunction("interruptSession") { sessionId: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.interrupt()
        }

        // bug #81: Paste path. Routes through TerminalEmulator.paste() so
        // the text is normalized and bracketed-paste wrapped, avoiding the
        // first-byte clip observed when CommandKeyBar was calling write()
        // directly with a multi-line clipboard payload.
        AsyncFunction("pasteToSession") { sessionId: String, text: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.paste(text)
        }

        AsyncFunction("pasteClipboardToSession") { sessionId: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: throw IllegalStateException("Clipboard service unavailable")
            val text = clipboard.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
            Log.d("ShellyPaste", "pasteClipboardToSession session=$sessionId len=${text.length}")
            if (text.isNotEmpty()) {
                session.paste(text)
            }
        }

        AsyncFunction("sendKeyEvent") { sessionId: String, keyCode: Int, modifiers: Int ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            if (keyCode in 32..126) session.write(keyCode.toChar().toString())
        }

        AsyncFunction("resizeSession") { sessionId: String, rows: Int, cols: Int ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.resize(rows, cols)
        }

        AsyncFunction("isSessionAlive") { sessionId: String ->
            val session = sessions[sessionId] ?: return@AsyncFunction false
            session.isAlive()
        }

        AsyncFunction("hasEmulator") { sessionId: String ->
            val session = sessions[sessionId] ?: return@AsyncFunction false
            session.hasEmulator()
        }

        AsyncFunction("getTranscriptText") { sessionId: String, maxLines: Int ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.getTranscriptText(maxLines)
        }

        AsyncFunction("getScreenText") { sessionId: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.getScreenText()
        }

        AsyncFunction("writeToEmulator") { sessionId: String, text: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.writeToEmulator(text)
        }

        AsyncFunction("getSessionTitle") { sessionId: String ->
            val session = sessions[sessionId]
                ?: throw IllegalArgumentException("Session $sessionId not found")
            session.getTitle()
        }

        // bug recovery (2026-04-27): user-triggered force recovery from
        // frozen state. The corrupted on-disk staging tree (chmod a-w
        // residue, partial cp clones, stale lockfile) survives Android
        // task-kill, so even closing+reopening Shelly doesn't help —
        // bashrc kicks the bg updater on every launch and immediately
        // re-hangs. This entry point cleans the persistent state so the
        // next launch can start fresh.
        //
        // Returns a map describing what was cleaned, suitable for
        // surfacing in the ConfigTUI "Recover" button's success Alert.
        AsyncFunction("forceRecoverFromFrozenState") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("react context unavailable")
            val home = java.io.File(context.filesDir, "home")
            val cleaned = mutableListOf<String>()
            val errors = mutableListOf<String>()

            // Recursively chmod u+w then delete. The original chmod a-w
            // (now removed in v62+) left some files unwritable; even
            // after that fix, a partial cp -al from an older build
            // could have left hardlinks to the read-only originals.
            fun chmodWritableThenDelete(path: java.io.File) {
                if (!path.exists()) return
                try {
                    if (path.isDirectory) {
                        path.walkBottomUp().forEach { f ->
                            try { f.setWritable(true, false) } catch (_: Throwable) {}
                        }
                    } else {
                        try { path.setWritable(true, false) } catch (_: Throwable) {}
                    }
                    if (path.deleteRecursively()) {
                        cleaned.add(path.absolutePath)
                    } else {
                        errors.add("could not fully delete ${path.absolutePath}")
                    }
                } catch (e: Throwable) {
                    errors.add("${path.absolutePath}: ${e.message}")
                }
            }

            // Targets: corrupted staging trees, stale lockfile, partially
            // applied promote markers. The live tree (~/.shelly-cli) is
            // intentionally NOT touched — that's the user's working
            // install. The next launch's quick-check will refresh it
            // against upstream automatically.
            chmodWritableThenDelete(java.io.File(home, ".shelly-cli.staging"))
            chmodWritableThenDelete(java.io.File(home, ".shelly-cli/.update.lock"))
            chmodWritableThenDelete(java.io.File(home, ".shelly-runtime/.tmp"))
            // Clear .failed-versions so the post-recovery quick-check
            // can immediately retry the latest upstream versions instead
            // of waiting out the 1h cooldown that the failed install
            // run that froze us already poisoned.
            chmodWritableThenDelete(java.io.File(home, ".shelly-cli/.failed-versions"))
            chmodWritableThenDelete(java.io.File(home, ".shelly-runtime/.failed-versions"))

            // Reset update markers so the next launch tries fresh
            // instead of waiting for the cooldown to expire.
            for (marker in listOf(
                ".shelly_last_update",
                ".shelly-cli/.last_quick_check",
                ".shelly-runtime/.last_update",
                ".shelly-runtime/.last_quick_check",
            )) {
                val f = java.io.File(home, marker)
                if (f.exists()) {
                    try {
                        f.delete()
                        cleaned.add(f.absolutePath)
                    } catch (e: Throwable) {
                        errors.add("${f.absolutePath}: ${e.message}")
                    }
                }
            }

            Log.i("TerminalEmulator", "forceRecoverFromFrozenState: cleaned=${cleaned.size} errors=${errors.size}")
            mapOf(
                "ok" to errors.isEmpty(),
                "cleaned" to cleaned,
                "errors" to errors,
            )
        }

        AsyncFunction("startSessionService") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            startTerminalSessionService(context)
            null
        }

        AsyncFunction("stopSessionService") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            context.stopService(Intent(context, TerminalSessionService::class.java))
            null
        }

        AsyncFunction("updateSessionNotification") { info: String ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            startTerminalSessionService(context, info)
            null
        }

        AsyncFunction("runAgent") { agentId: String ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            val intent = Intent(context, TerminalSessionService::class.java).apply {
                action = TerminalSessionService.ACTION_RUN_AGENT
                putExtra(TerminalSessionService.EXTRA_AGENT_ID, agentId)
                // POLICY-001: the only producer of origin "user" (in-app Run now /
                // @agent chat runs). See TerminalSessionService's origin mapping.
                putExtra(TerminalSessionService.EXTRA_RUN_ORIGIN, "user")
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
            null
        }

        AsyncFunction("runLocalPlanAgent") { agentId: String, planText: String ->
            val context = requireReactContext()
            val sha = java.security.MessageDigest.getInstance("SHA-256")
                .digest(planText.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
            val intent = Intent(context, TerminalSessionService::class.java).apply {
                action = TerminalSessionService.ACTION_RUN_AGENT
                putExtra(TerminalSessionService.EXTRA_AGENT_ID, agentId)
                putExtra(TerminalSessionService.EXTRA_RUN_ORIGIN, "user")
                putExtra(TerminalSessionService.EXTRA_LOCAL_PLAN_SHA256, sha)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent) else context.startService(intent)
            null
        }

        // MCP typed ops (McpRunTickets.kt): an agent run started through MCP
        // `run_agent`. NOT runAgent above: that is the only producer of origin
        // "user", which an MCP run must never get. Writes the `accepted` ticket
        // BEFORE the intent (a lost intent then shows up as `lost`), then sends
        // RUN_AGENT with the MCP extras and NO EXTRA_RUN_ORIGIN / EXTRA_TAINTED,
        // so the service maps it to origin "event" and taints it with reason
        // "mcp". Resolves true when the intent was sent or returns the native
        // backoff message when that check refused it. [deadlineMs] (epoch ms,
        // the signed receivedAt + 100 s; null = refused), [approvedBind] (the
        // binding the tap / rule approved) and [ruleId] (the always-allow rule
        // of a run without a tap; null = a tap) form the launch grant: checked
        // under the ticket lock right before the ticket is written and again
        // when the service actually starts the run (McpRunLauncher), so a call
        // that waited past the client's timeout, an agent disabled or edited,
        // or a rule removed in between never starts a run. [policyPin] (the
        // policy.json hash RN evaluated, "absent" when missing, null = unknown)
        // must still match the file for an agent that declares actions.
        AsyncFunction("runAgentForMcp") { agentId: String, runHandle: String, principal: String, requestId: String?, deadlineMs: Double?, approvedBind: String?, ruleId: String?, authorization: Map<String, String?> ->
            // Shared with the headless McpTypedOpConsumer (McpRunLauncher): the
            // accepted ticket before the intent, no origin / tainted extras, and
            // one requestId create-if-absent across both paths. RN already
            // checked idempotency and the busy limit under its own lock; a
            // duplicate or busy seen here (a concurrent headless launch) is a
            // refusal (false = launch_failed), never a second run.
            if (deadlineMs == null || deadlineMs.isNaN() || deadlineMs <= 0.0 || deadlineMs > Long.MAX_VALUE.toDouble() || approvedBind == null) {
                false
            } else {
                val grant = McpRunAuthorization.Grant(
                    agentId = agentId,
                    principal = principal,
                    deadlineMs = deadlineMs.toLong(),
                    bind = approvedBind,
                    ruleId = ruleId,
                    target = if (ruleId != null) "agent:$agentId" else null,
                    policyPin = authorization["policyPin"],
                )
                val context = requireReactContext()
                val callId = authorization["callId"] ?: return@AsyncFunction false
                synchronized(IngressHaltCoordinator.lock) {
                    if (!IngressHaltCoordinator.begin(context, callId, IngressHaltCoordinator.State.TICKETED, "run_agent", runHandle)) {
                        false
                    } else {
                        val launch = McpRunLauncher.launch(context, agentId, runHandle, principal, requestId, grant) {
                            System.currentTimeMillis().toDouble() <= deadlineMs
                        }
                        when (launch) {
                            McpRunLauncher.Result.Started -> true
                            McpRunLauncher.Result.BackoffRefused -> {
                                val refusal = McpTypedOpDecision.BACKOFF_ACTIVE
                                if (!IngressAuditWriter.appendNativeMcpLine(context, "mcp_typed_op_refused", agentId, principal, refusal.code)) {
                                    Log.w("TerminalEmulator", "run_agent backoff refusal audit line not written")
                                }
                                refusal.message
                            }
                            else -> false
                        }
                    }
                }
            }
        }

        // Ticket JSON for a run_agent handle (stale rule applied), or null. The
        // caller checks the ticket's principal; the content is untrusted data.
        AsyncFunction("readMcpRunTicket") { runHandle: String ->
            McpRunTickets.readTicketJson(requireReactContext(), runHandle)
        }

        // The run's output snapshot cut to maxBytes (at most 64 KiB) on a UTF-8
        // boundary, or null. Untrusted data; the caller redacts it.
        AsyncFunction("readMcpRunOutput") { runHandle: String, maxBytes: Double ->
            val cap = if (maxBytes.isNaN()) 0 else maxBytes.coerceIn(0.0, McpRunTickets.MAX_OUTPUT_BYTES.toDouble()).toInt()
            McpRunTickets.readOutput(requireReactContext(), runHandle, cap)
        }

        // Every run_agent ticket of one principal (stale rule applied) as a JSON
        // array, or null. The bridge's requestId lookup and busy count. Untrusted data.
        AsyncFunction("listMcpRunTickets") { principal: String ->
            McpRunTickets.listForPrincipalJson(requireReactContext(), principal)
        }

        // Token revoke: live tickets of `principal` (null = all) become
        // cancelled/revoked. The count, or -1 when not confirmed.
        AsyncFunction("cancelMcpRunTickets") { principal: String? ->
            McpRunTickets.cancelLive(requireReactContext(), principal)
        }

        // MCP typed-op refusal audit line (IngressAuditWriter.kt). The line is
        // rebuilt natively from a closed set of short fields (kind, event,
        // agentId, principal, code) and timestamped here. Per-agent lines go to
        // logs/<id>/agent-driver-audit.jsonl (or the audits/ mirror), agent-less
        // ones to audits/mcp-ingress-audit.jsonl. True when written.
        AsyncFunction("appendMcpIngressAudit") { agentId: String?, json: String ->
            IngressAuditWriter.appendMcpLine(requireReactContext(), agentId, json)
        }

        // Attended-run keep-alive (lib/agent-keepalive.ts): while the app is
        // backgrounded RN's JS timers stop — they run on Choreographer frame
        // callbacks, and Samsung stops those for background apps
        // ("SYSPERF_ACTIVE_APP_BBA_ENABLE : stop animation in background
        // states"), even with a headless JS task active. The JS thread itself
        // keeps running, so a native thread emits a tick every second and JS
        // runs the escalation drain ("run without approval" answers and
        // approval notifications) from it (2026-11-03, builds 2812/2814).
        AsyncFunction("startAgentKeepAlive") { timeoutMs: Double ->
            startKeepAliveTicker(timeoutMs.toLong().coerceIn(60_000L, 3 * 60 * 60_000L))
            null
        }

        AsyncFunction("stopAgentKeepAlive") {
            stopKeepAliveTicker()
            null
        }

        AsyncFunction("isIgnoringBatteryOptimizations") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.isIgnoringBatteryOptimizations(context.packageName)
        }

        AsyncFunction("requestBatteryOptimizationExemption") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(context.packageName)) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:${context.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
            }
            null
        }

        // P1-B (2026-07-15 scheduling-reliability audit): Android 12+ (API 31)
        // gates setExactAndAllowWhileIdle behind the revocable SCHEDULE_EXACT_ALARM
        // special app access. AgentAlarmScheduler already falls back to inexact
        // setAndAllowWhileIdle when this is missing, SILENTLY (no user-visible
        // signal) -- these two mirror the isIgnoringBatteryOptimizations /
        // requestBatteryOptimizationExemption pair above so the RN layer can
        // surface the grant state proactively (schedule-registration readiness
        // checklist, agent detail popup) instead of only discovering the
        // degrade after a schedule silently drifts late.
        AsyncFunction("canScheduleExactAlarms") {
            val context = appContext.reactContext ?: return@AsyncFunction true
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                // Below API 31 SCHEDULE_EXACT_ALARM special access doesn't exist —
                // setExactAndAllowWhileIdle is always available.
                return@AsyncFunction true
            }
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.canScheduleExactAlarms()
        }

        AsyncFunction("requestScheduleExactAlarm") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                return@AsyncFunction null
            }
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            if (!am.canScheduleExactAlarms()) {
                try {
                    val intent = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                        data = Uri.parse("package:${context.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(intent)
                } catch (e: Exception) {
                    Log.w("TerminalEmulator", "Cannot open schedule-exact-alarm settings", e)
                }
            }
            null
        }

        // bug #92: MANAGE_EXTERNAL_STORAGE permission check + Settings launcher.
        // Android 11+ (API 30) gates /sdcard read/write behind Scoped Storage;
        // the only way for a terminal app to keep the "adb push a script to
        // /sdcard/Download, source it from the shell" workflow working is to
        // request the all-files-access special permission. Shelly is shipped
        // via GitHub Releases / F-Droid so the Play Store audit does not apply.
        AsyncFunction("hasAllFilesAccess") {
            val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Environment.isExternalStorageManager()
            } else {
                // On Android 10 and below legacy READ/WRITE_EXTERNAL_STORAGE
                // covers /sdcard read, so no special request is needed.
                true
            }
            Log.i(
                "TerminalEmulator",
                "hasAllFilesAccess: sdk=${Build.VERSION.SDK_INT} granted=$granted"
            )
            granted
        }

        AsyncFunction("requestAllFilesAccess") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                Log.i("TerminalEmulator", "requestAllFilesAccess skipped: sdk < 30")
                return@AsyncFunction null
            }
            if (Environment.isExternalStorageManager()) {
                Log.i("TerminalEmulator", "requestAllFilesAccess skipped: already granted")
                return@AsyncFunction null
            }
            try {
                Log.i("TerminalEmulator", "requestAllFilesAccess: firing per-package settings intent")
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                    data = Uri.parse("package:${context.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
            } catch (e: Exception) {
                // Fallback to the generic all-apps screen if the per-package
                // deep link isn't available on this OEM build.
                Log.w("TerminalEmulator", "per-package intent failed, trying generic", e)
                try {
                    val fallback = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(fallback)
                } catch (fallbackErr: Exception) {
                    Log.w("TerminalEmulator", "Cannot open all-files-access settings", fallbackErr)
                }
            }
            null
        }

        // NOTIFY-001 Increment 0 (dormant, plumbing-only): permission-check +
        // deep-link helpers for the notification-listener Special Access grant.
        // This is a runtime OS-level listener-enable list
        // (Settings.Secure.ENABLED_NOTIFICATION_LISTENERS), not a manifest
        // permission — mirrors the hasAllFilesAccess/requestAllFilesAccess and
        // isIgnoringBatteryOptimizations/requestBatteryOptimizationExemption
        // pairs above.
        AsyncFunction("hasNotificationListenerAccess") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            val granted = NotificationManagerCompat.getEnabledListenerPackages(context)
                .contains(context.packageName)
            Log.i("TerminalEmulator", "hasNotificationListenerAccess: granted=$granted")
            granted
        }

        AsyncFunction("requestNotificationListenerAccess") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            try {
                val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
            } catch (e: Exception) {
                Log.w("TerminalEmulator", "Cannot open notification-listener-access settings", e)
            }
            null
        }

        // NOTIFY-001 Increment 2: read/write the app's own internal dormant
        // flag that gates the notification-trigger feature. This is separate
        // from hasNotificationListenerAccess/requestNotificationListenerAccess
        // above, which deal with the Android OS "Notification access" special
        // permission — this flag is Shelly's own SharedPreferences-backed
        // kill switch (default false) checked at the top of
        // ShellyNotificationListener.onNotificationPosted.
        AsyncFunction("getNotificationTriggerEnabled") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            val enabled = ShellyNotificationListener.notificationListenerEnabled(context)
            Log.i("TerminalEmulator", "getNotificationTriggerEnabled: enabled=$enabled")
            enabled
        }

        AsyncFunction("setNotificationTriggerEnabled") { enabled: Boolean ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            context.getSharedPreferences(ShellyNotificationListener.PREFS, Context.MODE_PRIVATE)
                .edit().putBoolean(ShellyNotificationListener.ENABLED_KEY, enabled)
                .apply()
            Log.i("TerminalEmulator", "setNotificationTriggerEnabled: enabled=$enabled")
            null
        }

        // MCP service_control (ManagedServiceSupervisor.kt): start / stop /
        // status of a service in the closed ManagedServices registry. Only the
        // action and the id cross this boundary; what runs is fixed natively.
        // The MCP bridge calls this only after the owner's approval tap.
        AsyncFunction("serviceControl") Coroutine { action: String, serviceId: String, principal: String?, callId: String? ->
            withContext(Dispatchers.IO) {
                val context = requireReactContext()
                if (callId != null && !IngressHaltCoordinator.begin(context, callId, IngressHaltCoordinator.State.STARTED, "service_control")) {
                    return@withContext mapOf("code" to "halted")
                }
                ManagedServiceSupervisor.control(context, action, serviceId, principal)
            }
        }

        // Search parity item 4: MCP request_pipeline_refire, after the RN
        // bridge's approval ladder. STOP-ALL first, then the pipeline's
        // web-search opt-in (read only, the Settings check), then the
        // recovery script decides on today's run and records the request
        // (RunRecovery.requestRefire, via McpPipelineRefire — the headless
        // typed-op drain runs the same body). Returns {code, requestId?}.
        AsyncFunction("requestPipelineRefire") Coroutine { pipelineId: String, principal: String?, callId: String? ->
            withContext(Dispatchers.IO) {
                val context = requireReactContext()
                if (callId != null && !IngressHaltCoordinator.begin(context, callId, IngressHaltCoordinator.State.STARTED, "request_pipeline_refire")) {
                    return@withContext mapOf("code" to "halted")
                }
                McpPipelineRefire.request(context, pipelineId, principal).toMap()
            }
        }

        // "Keep ChatGPT connected" (CodexRemoteHost.kt). The source of truth
        // is the Keystore-HMAC'd native switch (CodexRemoteAutostart.kt);
        // settings-store only mirrors it. The shell can only turn it off.
        AsyncFunction("getCodexRemoteAutostart") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            CodexRemoteHost.status(context)
        }

        AsyncFunction("setCodexRemoteAutostart") { enabled: Boolean ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            // The ONLY path that can turn it on (Keystore-HMAC'd native
            // state, see CodexRemoteAutostart.kt); RN asks for an in-app
            // confirmation first.
            val status = CodexRemoteHost.setAutostartFromApp(context, enabled)
            Log.i("TerminalEmulator", "setCodexRemoteAutostart: enabled=$enabled -> $status")
            status
        }

        // "MCP: Run without approval" (McpSkipApprovalStore.kt, Keystore-HMAC'd).
        // settings.mcpSkipApproval only mirrors it (lib/mcp-skip-approval.ts).
        AsyncFunction("getMcpSkipApproval") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            McpSkipApprovalStore.isOn(context)
        }

        // ON only from the Settings toggle (lib/mcp-skip-approval.ts
        // setMcpSkipApprovalFromToggle); OFF from anywhere. Returns the
        // verified state afterwards. Exported to any RN JS on purpose: RN JS is
        // the trusted base (it holds the signing APIs that answer approvals),
        // so a native confirmation would add a prompt without adding a
        // boundary (owner rule: no extra approval prompts; see KeystoreSwitch).
        // What it stops is a same-uid file / prefs edit.
        AsyncFunction("setMcpSkipApproval") { enabled: Boolean, reason: String? ->
            val context = requireReactContext()
            // Through ApprovalSwitchCore's lock: never ON while STOP-ALL is
            // active (re-checked inside the lock), every write bumps the generation.
            if (enabled) {
                ApprovalSwitches.enableMcpSkip(context)
            } else {
                ApprovalSwitches.disableMcpSkip(context, (reason ?: "app").take(32).filter { it.isLetterOrDigit() || it == '-' || it == ' ' })
            }
        }

        // Headless MCP run_command windows / agent requests (McpNativeIngress.kt).
        AsyncFunction("getMcpNativeIngress") {
            val context = appContext.reactContext ?: return@AsyncFunction "{\"ok\":false}"
            McpNativeIngress.snapshotJson(context)
        }

        AsyncFunction("bringMcpApprovalToForeground") Coroutine { waitUntilMs: Double ->
            // The foreground helper waits for the overlay draw on the main thread.
            withContext(Dispatchers.IO) {
                val context = appContext.reactContext ?: return@withContext "failed"
                if (!waitUntilMs.isFinite() || waitUntilMs >= Long.MAX_VALUE.toDouble()) {
                    return@withContext "failed"
                }
                val deadline = waitUntilMs.toLong()
                if (deadline <= System.currentTimeMillis()) return@withContext "failed"

                when (McpApprovalForeground.blocker(context)) {
                    McpInstallOpDecision.FG_LOCKED -> "locked"
                    McpInstallOpDecision.FG_NO_OVERLAY -> "no_overlay"
                    null -> {
                        val handle = McpApprovalForeground.show(
                            context,
                            deadline,
                            McpApprovalForeground.Destination.Shelly,
                            canPresent = {
                                System.currentTimeMillis() < deadline &&
                                    McpApprovalForeground.blocker(context) == null
                            },
                        )
                        if (handle != null) "started" else "failed"
                    }
                    else -> "failed"
                }
            }
        }

        // Settings "Sign out of Codex": OFF + stop the tracked host + sweep
        // every same-uid `remote-control` process (the notification
        // Disconnect path), returning status + remainingRemoteControlProcesses.
        AsyncFunction("disconnectCodexRemoteForSignOut") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            val status = CodexRemoteHost.disconnectForSignOut(context)
            Log.i("TerminalEmulator", "disconnectCodexRemoteForSignOut -> $status")
            status
        }

        // STOP-ALL / resume from RN: re-run the supervisor now instead of on
        // its next 5s poll.
        AsyncFunction("wakeCodexRemoteHost") {
            CodexRemoteHost.wake()
            null
        }

        AsyncFunction("reconcileManagedServicesAfterResume") {
            val context = requireReactContext()
            startTerminalSessionService(context, serviceAction = TerminalSessionService.ACTION_MANAGED_SERVICE_RESUME)
            null
        }

        AsyncFunction("haltIngress") Coroutine { agentIds: List<String> ->
            withContext(Dispatchers.IO) { IngressHaltCoordinator.halt(requireReactContext(), agentIds) }
        }

        AsyncFunction("resumeIngress") {
            IngressHaltCoordinator.resume(requireReactContext())
        }

        AsyncFunction("ingressInstallGate") { callId: String ->
            IngressHaltCoordinator.installGate(requireReactContext(), callId, start = false)
        }

        // STOP-ALL as every MCP op sees it (unreadable state counts as stopped).
        AsyncFunction("ingressHalted") {
            IngressHaltCoordinator.halted(requireReactContext())
        }

        // An approved MCP run_command (lib/mcp-server-bridge.ts runMcpCommand):
        // execCommand's serial lane, refused at the fork while STOP-ALL is
        // on and killed when it is turned on.
        AsyncFunction("execMcpCommand") Coroutine { command: String, timeoutMs: Int ->
            // Before the wait for the lane: STOP-ALL then RESUME meanwhile still refuses it.
            val accepted = IngressHaltCoordinator.generation()
            val context = requireReactContext()
            val libPath = LibExtractor.ensureExtracted(context).first.absolutePath
            val bashPath = LibExtractor.getBashPath(context)
            val homePath = HomeInitializer.getHomeDir(context).absolutePath
            NativeExecEnvironment.seedTls(context, homePath)
            val wrapped = NativeExecEnvironment.wrap(libPath, homePath, command)
            val ran = ExecLanes.named(null).withPermit {
                withContext(Dispatchers.IO) {
                    IngressHaltCoordinator.execRaw(context, bashPath, libPath, homePath, wrapped, timeoutMs, accepted)
                }
            }
            mapOf("exitCode" to ran.output[0].toInt(), "stdout" to ran.output[1], "stderr" to ran.output[2], "started" to ran.started, "halted" to ran.halted)
        }

        AsyncFunction("ingressHandoffLive") { callId: String ->
            IngressHaltCoordinator.isLive(requireReactContext(), callId)
        }

        AsyncFunction("completeIngressHandoff") { callId: String, body: String ->
            IngressHaltCoordinator.complete(requireReactContext(), callId, body)
        }

        AsyncFunction("attachIngressPresentation") { callId: String, deadline: Double ->
            IngressHaltCoordinator.attachRn(requireReactContext(), callId, deadline.toLong())
        }

        View(IngressHaltCoordinator.TeardownView::class) {
            Prop("ownerId") { view: IngressHaltCoordinator.TeardownView, id: String -> view.ownerId = id }
        }

        // "Skip all approvals" master switch (ApproveAllStore, Keystore-HMAC'd).
        // settings.approveAllWithoutAsking only mirrors it; every decision reads
        // this (lib/approve-all-without-asking.ts isApproveAllWithoutAskingOn).
        AsyncFunction("getApproveAllWithoutAsking") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            ApproveAllStore.isOn(context)
        }

        // ON only from the Settings toggle (lib/approve-all-without-asking.ts
        // setApproveAllFromToggle); OFF from anywhere. Exported to any RN JS on
        // purpose (RN JS is the trusted base; see KeystoreSwitch). Refused
        // (stays OFF) while STOP-ALL is active.
        AsyncFunction("setApproveAllWithoutAsking") { enabled: Boolean, reason: String? ->
            val context = requireReactContext()
            // Through ApprovalSwitchCore's lock (see setMcpSkipApproval).
            if (enabled) {
                ApprovalSwitches.enableApproveAll(context)
            } else {
                ApprovalSwitches.disableApproveAll(context, (reason ?: "app").take(32).filter { it.isLetterOrDigit() || it == '-' || it == ' ' })
            }
        }

        // The master switch's decision token: a string (the generation), or
        // null when the switch is off or STOP-ALL is active. RN takes it when
        // it starts deciding and passes it to the two resolve entries below.
        AsyncFunction("getApproveAllToken") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            ApprovalSwitches.approveAllToken(context)?.toString()
        }

        // The ONLY way the master switch answers a CLI-step escalation: under
        // ApprovalSwitchCore's lock it re-checks the switch, `.halted` and the
        // token (no switch write since the decision began), then writes the
        // signed accept exactly as resolveAgentEscalationAutoApproval does.
        // False when refused (nothing written; the request stays for a human).
        AsyncFunction("resolveApproveAllEscalation") { runId: String, reqId: String, expectedRequestSha256: String, actionNonce: String, token: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            val gen = token.toLongOrNull() ?: return@AsyncFunction false
            val done = ApprovalSwitches.withApproveAllToken(context, gen) {
                AgentEscalationBridge.writeHumanReply(
                    context, runId, reqId, "accept", actionNonce, expectedRequestSha256,
                    mintPreapprovalGrant = false
                )
                AgentEscalationBridge.clearRequest(context, runId, reqId)
                true
            } ?: false
            if (done) {
                context.getSystemService(NotificationManager::class.java)?.cancel(AgentEscalationBridge.notificationId(runId, reqId))
            }
            done
        }

        // The ONLY way the master switch accepts a per-run action (foreground
        // and headless): the same re-check under the lock, then the signed
        // accept exactly as resolveAgentActionApproval writes it. Accept only.
        AsyncFunction("resolveApproveAllAction") { runId: String, expectedRequestSha256: String, actionNonce: String, token: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            val gen = token.toLongOrNull() ?: return@AsyncFunction false
            val done = ApprovalSwitches.withApproveAllToken(context, gen) {
                AgentActionApprovalBridge.writeHumanReply(context, runId, "accept", expectedRequestSha256, actionNonce)
                AgentActionApprovalBridge.clearRequest(context, runId)
                true
            } ?: false
            if (done) {
                context.getSystemService(NotificationManager::class.java)?.cancel(AgentActionApprovalBridge.notificationId(runId))
            }
            done
        }

        // Before a master-switch intent fires (RN fires it): true only while the
        // token is still current. The accept itself still goes through
        // resolveApproveAllAction.
        AsyncFunction("checkApproveAllToken") { token: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            val gen = token.toLongOrNull() ?: return@AsyncFunction false
            ApprovalSwitches.withApproveAllToken(context, gen) { true } ?: false
        }

        AsyncFunction("getNotificationReplyEnabled") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            ShellyNotificationListener.notificationReplyEnabled(context)
        }

        AsyncFunction("setNotificationReplyEnabled") { enabled: Boolean ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            context.getSharedPreferences(ShellyNotificationListener.PREFS, Context.MODE_PRIVATE)
                .edit().putBoolean(ShellyNotificationListener.REPLY_ENABLED_KEY, enabled).apply()
            Log.i("TerminalEmulator", "setNotificationReplyEnabled: enabled=$enabled")
            null
        }

        AsyncFunction("sendNotificationReply") { packageName: String, replyText: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            if (replyText.length > 4000 ||
                !ShellyNotificationListener.notificationListenerEnabled(context) ||
                !ShellyNotificationListener.notificationReplyEnabled(context)
            ) return@AsyncFunction false
            ShellyNotificationListener.attemptSendReply(context, packageName, replyText)
        }

        AsyncFunction("findDmPairingCandidates") { code: String ->
            ShellyNotificationListener.findNotificationMatchingCode(code).map { candidate ->
                mapOf(
                    "packageName" to candidate.packageName,
                    "notificationId" to candidate.notificationId,
                    "notificationTag" to candidate.notificationTag,
                    "shortcutId" to candidate.shortcutId,
                    "title" to candidate.title,
                    "textPreview" to candidate.textPreview,
                )
            }
        }

        AsyncFunction("sendPairedDmReply") { dmPairingId: String, replyText: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            if (replyText.length > 4000) return@AsyncFunction false
            // The listener re-checks both native flags and re-reads the pairing
            // mirror here at send time; authoring-time state is never trusted.
            ShellyNotificationListener.sendPairedDmReply(context, dmPairingId, replyText)
        }

        AsyncFunction("postDmReplyTestNotification") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            DmReplyTestNotifier.post(context)
        }

        AsyncFunction("getDmReplyTestResult") {
            val context = appContext.reactContext
                ?: return@AsyncFunction mapOf("receivedText" to null, "receivedAtMs" to null)
            val prefs = context.getSharedPreferences(ShellyNotificationListener.PREFS, Context.MODE_PRIVATE)
            mapOf(
                "receivedText" to prefs.getString(DmReplyTestNotifier.KEY_RECEIVED_TEXT, null),
                "receivedAtMs" to if (prefs.contains(DmReplyTestNotifier.KEY_RECEIVED_AT_MS))
                    prefs.getLong(DmReplyTestNotifier.KEY_RECEIVED_AT_MS, 0L) else null,
            )
        }

        AsyncFunction("clearDmReplyTestResult") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            context.getSharedPreferences(ShellyNotificationListener.PREFS, Context.MODE_PRIVATE).edit()
                .remove(DmReplyTestNotifier.KEY_RECEIVED_TEXT)
                .remove(DmReplyTestNotifier.KEY_RECEIVED_AT_MS)
                .apply()
            DmReplyTestNotifier.clear(context)
            null
        }

        // Testable native primitive for LockPromptActivity's lock-screen
        // bridge. Deliberately not wired into any RN UI/debug button in this
        // pass — this exists so the ensureUnlocked() blocking path can be
        // exercised on-device independent of any production call site.
        AsyncFunction("debugTestLockPrompt") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            val result = LockPromptActivity.ensureUnlocked(context)
            Log.i("TerminalEmulator", "debugTestLockPrompt: result=$result")
            result
        }

        OnActivityEntersForeground {
            appContext.currentActivity?.let { activity ->
                activity.runOnUiThread {
                    stageInstallActivity()?.let { StageInstall.showNextConfirmation(it) }
                }
            }
        }

        Function("stageInstallGeneration") { StageInstall.currentGeneration() }
        Function("invalidateStageInstalls") { clearLastResult: Boolean ->
            // Return the commit result so token rotation can require a durable clear.
            StageInstall.invalidate(requireReactContext(), clearLastResult)
        }

        AsyncFunction("resolveStageInstallPath") Coroutine { apkPath: String, deadlineMs: Double ->
            withContext(Dispatchers.IO) {
                StageInstall.resolvePath(requireReactContext(), apkPath, deadlineMs.toLong())
            }
        }

        AsyncFunction("stageInstallApk") Coroutine {
                apkPath: String, approvedSha256: String, expectedSha256: String?, deadlineMs: Double, generation: Double, callId: String? ->
            withContext(Dispatchers.IO) {
                StageInstall.install(requireReactContext(), apkPath, approvedSha256, expectedSha256, deadlineMs.toLong(), generation, callId)
            }
        }

        AsyncFunction("getStageInstallResult") Coroutine { sessionId: Int, waitMs: Int? ->
            delay((waitMs ?: 0).coerceIn(0, 500).toLong())
            withContext(Dispatchers.IO) { StageInstall.result(requireReactContext(), sessionId) }
        }

        AsyncFunction("getLastStageInstallResult") Coroutine { ->
            withContext(Dispatchers.IO) { StageInstall.lastResult(requireReactContext()) }
        }

        AsyncFunction("refreshStageInstallResultMirror") Coroutine { ->
            withContext(Dispatchers.IO) { StageInstall.refreshLastResultMirror(requireReactContext()) }
        }

        AsyncFunction("installApk") { apkPath: String ->
            val context = requireReactContext()
            try {
                val apk = java.io.File(apkPath).canonicalFile
                if (!apk.exists() || !apk.isFile) {
                    throw IllegalArgumentException("APK not found: $apkPath")
                }
                if (!apk.name.endsWith(".apk", ignoreCase = true)) {
                    throw IllegalArgumentException("Not an APK file: $apkPath")
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
                    val settingsIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                        data = Uri.parse("package:${context.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(settingsIntent)
                    throw IllegalStateException("Allow Shelly to install unknown apps, then tap Install APK again.")
                }
                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.shelly.fileprovider",
                    apk,
                )
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                context.startActivity(intent)
            } catch (e: Exception) {
                Log.e("TerminalEmulator", "installApk failed for $apkPath", e)
                throw e
            }
            null
        }

        // Signing-key migration (2026-10): compare the signer of a downloaded
        // update APK with the signer of the installed app so the updater can
        // explain a key change (Android refuses in-place updates across
        // signers) instead of failing with a generic installer error. Returns
        // lowercase hex SHA-256 digests of the DER-encoded certificates.
        // getPackageArchiveInfo(GET_SIGNING_CERTIFICATES) collects
        // certificates through ApkSignatureVerifier with verification ON
        // (ParsingPackageUtils.getSigningDetails(skipVerify=false) on
        // API 30+, PackageParser.collectCertificates on 28-29): an APK whose
        // v2/v3 signature or lineage does not verify yields no signingInfo,
        // which the JS side treats as 'unknown' (normal installer path, where
        // the package installer verifies again). The verdict is advisory
        // only — it never grants trust, it only decides which guidance to show.
        AsyncFunction("getApkSignerInfo") { apkPath: String ->
            val context = requireReactContext()
            val apk = java.io.File(apkPath).canonicalFile
            if (!apk.exists() || !apk.isFile || !apk.name.endsWith(".apk", ignoreCase = true)) {
                throw IllegalArgumentException("APK not found: $apkPath")
            }
            val pm = context.packageManager
            val archiveInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pm.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNING_CERTIFICATES)
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNATURES)
            }
            val installedInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
            }
            fun digest(sig: android.content.pm.Signature): String =
                java.security.MessageDigest.getInstance("SHA-256")
                    .digest(sig.toByteArray())
                    .joinToString("") { "%02x".format(it) }
            // Current signer(s). For a v3-rotated APK the signing-certificate
            // history is ordered oldest -> current, so the last entry is the
            // current signer.
            fun currentSigners(info: android.content.pm.PackageInfo?): List<String> {
                if (info == null) return emptyList()
                val sigs: Array<android.content.pm.Signature>? =
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        val signingInfo = info.signingInfo ?: return emptyList()
                        if (signingInfo.hasMultipleSigners()) signingInfo.apkContentsSigners
                        else signingInfo.signingCertificateHistory?.let { history ->
                            if (history.isEmpty()) null else arrayOf(history.last())
                        }
                    } else {
                        @Suppress("DEPRECATION")
                        info.signatures
                    }
                return sigs.orEmpty().map(::digest).distinct().sorted()
            }
            // Full proof-of-rotation lineage (oldest first), empty when the
            // package has multiple signers or the platform predates API 28.
            fun signerHistory(info: android.content.pm.PackageInfo?): List<String> {
                if (info == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return emptyList()
                val signingInfo = info.signingInfo ?: return emptyList()
                if (signingInfo.hasMultipleSigners()) return emptyList()
                return signingInfo.signingCertificateHistory.orEmpty().map(::digest)
            }
            mapOf(
                "apkPackageName" to (archiveInfo?.packageName ?: ""),
                "apkSigners" to currentSigners(archiveInfo),
                "apkSignerHistory" to signerHistory(archiveInfo),
                "installedSigners" to currentSigners(installedInfo),
                "installedSignerHistory" to signerHistory(installedInfo),
            )
        }

        // Agent action executor (Track D dependency): fires an Android Intent on
        // behalf of an approved agent action (see AgentAction.intentMode in
        // store/types.ts). Never called with an un-reviewed request — the
        // approval tier for "intent" is enforced upstream (never one-tap).
        AsyncFunction("fireAgentIntent") { mode: String, target: String, shareText: String? ->
            val context = requireReactContext()
            val normalizedMode = mode.trim()
            val trimmedTarget = target.trim()
            val trimmedShareText = shareText?.trim().orEmpty()
            when (normalizedMode) {
                "launch" -> if (trimmedTarget.isEmpty()) {
                    throw IllegalArgumentException("intent target is empty")
                }
                "share" -> if (trimmedShareText.isEmpty()) {
                    throw IllegalArgumentException("intent share text is empty")
                }
                "closepaw" -> if (sanitizeClosePawGoal(shareText).isEmpty()) {
                    throw IllegalArgumentException("closepaw goal is empty")
                }
                else -> throw IllegalArgumentException("unknown intent mode: $normalizedMode")
            }
            if (normalizedMode == "closepaw") {
                // ClosePaw hand-off (Phase 1 + fix/closepaw-background): one
                // native launcher for both the agent Review path and the
                // `shelly closepaw` queue. Starts ClosePaw directly only when
                // Shelly may start activities (visible window / overlay grant),
                // otherwise posts a tap-to-continue notification (Android 10+
                // background-activity-start limits). Resolves "launched" or
                // "notified" (or, for the trusted variant v0.1.0-4+ background
                // entry, "background" / "main-display"; CLOSEPAW_REFUSED:<reason>
                // for its refusal codes); throws CLOSEPAW_NOT_INSTALLED /
                // CLOSEPAW_BACKGROUND_BLOCKED. Never logs the goal.
                return@AsyncFunction try {
                    ClosePawHandoff.launch(context, shareText.orEmpty()).wire
                } catch (e: Exception) {
                    Log.e("TerminalEmulator", "fireAgentIntent failed mode=closepaw type=${e.javaClass.simpleName}")
                    throw e
                }
            }
            try {
                val intent = when (normalizedMode) {
                    "launch" -> buildLaunchIntent(context, trimmedTarget)
                        ?: throw ActivityNotFoundException("no app can handle target")
                    "share" -> Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(Intent.EXTRA_TEXT, shareText)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    else -> error("validated intent mode became unreachable")
                }
                context.startActivity(intent)
                // Never log target/shareText CONTENT (both are agent/user free text,
                // could contain anything) — mode + lengths only, matching this
                // codebase's existing "never log payload content" convention (see
                // sendNotificationReply's textLen-only logging above).
                Log.i("TerminalEmulator", "fireAgentIntent: mode=$normalizedMode targetLen=${trimmedTarget.length} shareTextLen=${shareText?.length ?: 0}")
            } catch (e: Exception) {
                // Log the exception TYPE only, not the exception object itself: a
                // genuine platform ActivityNotFoundException thrown by startActivity()
                // (as opposed to the one buildLaunchIntent throws deliberately) embeds
                // the full Intent.toString() in its message, which includes the dat=
                // URI field — i.e. intentTarget content — violating the "never log
                // target/shareText content" invariant above for this one error path.
                Log.e("TerminalEmulator", "fireAgentIntent failed mode=$normalizedMode type=${e.javaClass.simpleName}")
                throw e
            }
            null
        }

        // Legacy forwarder: a `closepaw:` line that still reaches RN's shared
        // .shelly-command-queue (shim v8 from before the BASHRC v254 rewrite)
        // is handed to the native owner instead of being fired by RN, so the
        // hand-off has exactly one owner (validation, rate limit, dedupe,
        // result file). Returns the result code, or null when unanswerable.
        AsyncFunction("handOffClosePawQueueLine") { line: String ->
            val context = requireReactContext()
            ClosePawHandoff.handleLine(context, line)?.code
        }

        // `shelly agent add` (lib/agent-add-flow.ts): post / cancel the parsed
        // agent-draft approval notification (AgentAddHandoff.postParsedNotification).
        AsyncFunction("postAgentAddApprovalNotification") { reqId: String, title: String, body: String, approvable: Boolean, approveNonce: String, rejectNonce: String ->
            val context = requireReactContext()
            AgentAddHandoff.postParsedNotification(context, reqId, title, body, approvable, approveNonce, rejectNonce)
        }

        AsyncFunction("postAgentAddAuditNotification") { agentId: String, title: String, body: String, disableNonce: String ->
            val context = requireReactContext()
            AgentAddHandoff.postAuditNotification(context, agentId, title, body, disableNonce)
        }

        // Automatic ClosePaw routing (lib/agent-closepaw-routing.ts) only
        // routes a UI step when ClosePaw is actually installed.
        AsyncFunction("isClosePawInstalled") {
            val context = requireReactContext()
            runCatching { ClosePawHandoff.buildIntent("probe").resolveActivity(context.packageManager) != null }.getOrDefault(false)
        }

        // Start time (ms) of the run AgentRuntime is executing for agentId in
        // this process, or null (NativeAgentRunRegistry — process memory only).
        AsyncFunction("getActiveAgentRunStartedAt") { agentId: String ->
            NativeAgentRunRegistry.activeRunStartedAt(agentId)?.toDouble()
        }

        // Once-per-run pre-approved ClosePaw hand-off, owned natively so a JS
        // reload cannot reset it (NativeAgentRunRegistry).
        AsyncFunction("isClosePawHandoffAvailable") { agentId: String ->
            NativeAgentRunRegistry.closePawHandoffAvailable(agentId)
        }

        AsyncFunction("claimClosePawHandoffForRun") { agentId: String ->
            NativeAgentRunRegistry.claimClosePawHandoff(agentId)
        }

        // `shelly closepaw` with the Shelly-trusted ClosePaw variant installed:
        // pending Shelly approvals (ClosePawShellApprovals, process memory).
        AsyncFunction("isClosePawTrustedVariantInstalled") {
            val context = requireReactContext()
            ClosePawHandoff.isTrustedVariantInstalled(context)
        }

        // Tap on a deferred ClosePaw hand-off notification (trusted variant):
        // shelly:///closepaw-launch?nonce=… → re-launch with a fresh cert check.
        AsyncFunction("launchDeferredClosePaw") { nonce: String ->
            val context = requireReactContext()
            ClosePawHandoff.launchDeferred(context, nonce)
        }

        AsyncFunction("listClosePawShellApprovals") {
            ClosePawShellApprovals.listJson()
        }

        AsyncFunction("resolveClosePawShellApproval") { reqId: String, decision: String, via: String, secret: String ->
            val context = requireReactContext()
            ClosePawShellApprovals.resolve(context, reqId, decision, via, secret).toJson()
        }

        // "Save drafts without approval" per destination (ClosePawDraftPreapproval.kt).
        // ON only from RN's handler for words the owner typed in the AI pane
        // composer (lib/closepaw-draft-preapproval.ts); nothing in the shell,
        // the queue or a file reaches this. OFF is safe from anywhere.
        AsyncFunction("setDraftPreapproval") { destinations: List<String>, dailyCap: Int ->
            val context = requireReactContext()
            ClosePawDraftPreapproval.enableFromChat(context, destinations, dailyCap)
        }

        AsyncFunction("disableDraftPreapproval") { destinations: List<String> ->
            val context = requireReactContext()
            // An empty list turns every destination off.
            ClosePawDraftPreapproval.disable(context, destinations.takeIf { it.isNotEmpty() })
            ClosePawDraftPreapproval.statusJson(context)
        }

        AsyncFunction("getDraftPreapproval") {
            val context = requireReactContext()
            ClosePawDraftPreapproval.statusJson(context)
        }

        // Settings is the only path that grants new notification web-search
        // consent. Native resolves the fingerprint using the executor's
        // read-only candidates op and checks the fingerprint shown in Settings.
        AsyncFunction("getWebSearchOptIns") Coroutine { ->
            withContext(Dispatchers.IO) {
                WebSearchOptInStore.listJson(requireReactContext()) { AgentRuntime.webSearchOptInCandidatesOutput(it) }
            }
        }

        AsyncFunction("setWebSearchOptIn") Coroutine { agentId: String, enabled: Boolean, expectedSha256: String? ->
            withContext(Dispatchers.IO) {
                WebSearchOptInStore.setFromSettings(requireReactContext(), agentId, enabled, expectedSha256) {
                    AgentRuntime.webSearchOptInCandidatesOutput(it)
                }
            }
        }

        // Called by the approved RN pipeline config commit after swap and rebuild.
        AsyncFunction("rebindWebSearchOptIns") Coroutine { pipelineIds: List<String> ->
            withContext(Dispatchers.IO) {
                val outcome = WebSearchOptInStore.rebindAfterConfigSwap(requireReactContext(), pipelineIds) {
                    AgentRuntime.webSearchOptInCandidatesOutput(it)
                }
                mapOf("rebound" to outcome.rebound, "failed" to outcome.failed)
            }
        }

        // "Run ClosePaw without Shelly's approval" (ClosePawShellPreapproval.kt).
        // ON only from RN's handler for words the owner typed in the AI pane
        // composer (lib/closepaw-shell-preapproval.ts); nothing in the shell,
        // the queue or a file reaches this. OFF is safe from anywhere.
        AsyncFunction("setClosePawShellPreapproval") { on: Boolean ->
            ClosePawShellPreapproval.setFromRn(requireReactContext(), on)
        }

        AsyncFunction("getClosePawShellPreapproval") {
            ClosePawShellPreapproval.statusJson(requireReactContext())
        }

        // MCP always-allow rules for typed operations (McpAlwaysAllowStore.kt).
        // Add: ONLY RN's MCP bridge after a human "always allow" tap won the
        // approval; nothing in the shell, the queue or a file reaches it.
        // List / match read; remove / purge only narrow and are safe from anywhere.
        AsyncFunction("mcpAlwaysAllowList") {
            McpAlwaysAllowStore.list(requireReactContext())
        }

        AsyncFunction("mcpAlwaysAllowMatch") { principal: String, op: String, target: String, bind: String? ->
            McpAlwaysAllowStore.match(requireReactContext(), principal, op, target, bind)
        }

        AsyncFunction("mcpAlwaysAllowAdd") { principal: String, op: String, target: String, bind: String?, label: String, actionPolicyPin: String?, callId: String? ->
            val context = requireReactContext()
            synchronized(IngressHaltCoordinator.lock) {
                if (callId != null && !IngressHaltCoordinator.isLive(context, callId, op, principal)) {
                    """{"ok":false,"code":"failed"}"""
                } else {
                    McpAlwaysAllowStore.add(context, principal, op, target, bind, label, actionPolicyPin = actionPolicyPin)
                }
            }
        }

        AsyncFunction("mcpAlwaysAllowRemove") { ids: List<String> ->
            McpAlwaysAllowStore.remove(requireReactContext(), ids)
        }

        // null removes every rule (MCP token revoked); a principal keeps only its rules.
        // Resolves true only when the purge is confirmed.
        AsyncFunction("mcpAlwaysAllowPurgeExcept") { principal: String? ->
            McpAlwaysAllowStore.purgeExcept(requireReactContext(), principal)
        }

        // Stream feed (StreamFeedStore.kt, C7): the RN MCP bridge stores a
        // put_stream_feed request it was handed after the approval tap or a rule
        // match. Native re-validates the bytes, re-checks STOP-ALL and writes the
        // audit line itself; the previous feed is kept on any failure. Returns
        // {"ok":true,"sha256","bytes","receivedAt"} or {"ok":false,"code"}.
        // No content is ever returned, logged or audited here.
        AsyncFunction("streamFeedPut") { feedJson: String, expectedSha256: String, expectedBytes: Double, principal: String, deadlineMs: Double, callId: String? ->
            val ctx = requireReactContext()
            if (callId != null && !IngressHaltCoordinator.begin(ctx, callId, IngressHaltCoordinator.State.STARTED, StreamFeedCore.OP)) {
                return@AsyncFunction """{"ok":false,"code":"halted"}"""
            }
            val p = if (McpAlwaysAllowStore.isValidPrincipal(principal)) principal else null
            // The same full validator as the headless path (StreamFeedCore.validate).
            val args = org.json.JSONObject().put("feedJson", feedJson).put("expectedSha256", expectedSha256).put("expectedBytes", expectedBytes)
            val deadline = if (deadlineMs.isFinite() && deadlineMs > 0) deadlineMs.toLong() else 0L
            when (val checked = StreamFeedCore.validate(args)) {
                is StreamFeedCore.Feed -> when (val r = StreamFeedStore.put(ctx, checked, p, deadline)) {
                    is StreamFeedStore.PutResult.Stored -> org.json.JSONObject().put("ok", true).put("sha256", r.sha256)
                        .put("bytes", r.bytes).put("receivedAt", r.receivedAt).toString()
                    is StreamFeedStore.PutResult.Refused -> org.json.JSONObject().put("ok", false).put("code", r.refusal.code).toString()
                }
                is McpTypedOpDecision.Refusal -> {
                    IngressAuditWriter.appendStreamFeedLine(ctx, p, checked.code, null, null, null)
                    org.json.JSONObject().put("ok", false).put("code", checked.code).toString()
                }
                else -> org.json.JSONObject().put("ok", false).put("code", "invalid_params").toString()
            }
        }

        // apply_staged_env_secret (StagedEnvSecretStore.kt): the RN MCP bridge
        // places a staged secret it was handed after the approval tap or a
        // rule match. Native re-validates the three arguments, reads the staged
        // file itself, re-checks STOP-ALL / the deadline, writes the audit lines
        // and runs the Codex check. Returns the final ToolResult JSON. The
        // value never crosses into JS: no argument or result carries it.
        // put_file (PutFileCore / PutFileStore, RS-2), for the RN MCP bridge only
        // (a request the native consumer handed off: no rule matched natively).
        // putFileResolve: the policy deny stage and the idempotency stage, before
        // the rule / dialog. Returns {ok:false, code, error} | {ok:true, existing:{…}}
        // | {ok:true, realPath, pathSha256, target}. The real path goes to RN only
        // (shown in the approval dialog); never to a log, an audit line or the client.
        AsyncFunction("putFileResolve") Coroutine { path: String, roots: List<String>, principal: String, requestId: String?, sha256: String, bytes: Double ->
            withContext(Dispatchers.IO) {
                val ctx = requireReactContext()
                fun err(r: McpTypedOpDecision.Refusal) = org.json.JSONObject().put("ok", false).put("code", r.code).put("error", r.message).toString()
                when (val r = PutFileStore.resolve(ctx, path, roots)) {
                    is PutFileCore.Resolved -> {
                        val prior = if (requestId != null && McpAlwaysAllowStore.isValidPrincipal(principal)) PutFileStore.existing(ctx, principal, requestId) else null
                        if (prior != null) {
                            if (prior.pathSha256 == r.pathSha256 && prior.sha256 == sha256 && bytes.isFinite() && prior.bytes.toDouble() == bytes) {
                                org.json.JSONObject().put("ok", true).put("existing", org.json.JSONObject()
                                    .put("pathSha256", prior.pathSha256).put("sha256", prior.sha256).put("bytes", prior.bytes)).toString()
                            } else {
                                err(PutFileCore.REQUEST_ID_REUSED)
                            }
                        } else {
                            org.json.JSONObject().put("ok", true).put("realPath", r.realPath).put("pathSha256", r.pathSha256)
                                .put("target", r.target ?: org.json.JSONObject.NULL).toString()
                        }
                    }
                    is McpTypedOpDecision.Refusal -> err(r)
                    else -> err(PutFileCore.policyDenied("could not resolve the path"))
                }
            }
        }

        // putFileWrite: after a tap (or an RN-side rule match). Native validates
        // again, re-resolves (must still be [expectedRealPath]) and writes in the
        // fixed order (temp file → provenance record → rename). Resolves the
        // ToolResult JSON: {ok:true, data:{pathSha256, sha256, bytes, requestId?, existing?}} | {ok:false, error, code}.
        // [argsJson]: the tool's arguments object exactly as the client sent it.
        AsyncFunction("putFileWrite") Coroutine { argsJson: String, principal: String, deadlineMs: Double, callId: String, roots: List<String>, expectedRealPath: String ->
            withContext(Dispatchers.IO) {
                val ctx = requireReactContext()
                val args = try { org.json.JSONObject(argsJson) } catch (e: Exception) { null }
                if (args == null || !deadlineMs.isFinite() || !McpAlwaysAllowStore.isValidPrincipal(principal)) {
                    PutFileCore.errorResult(McpTypedOpDecision.Refusal("invalid_params", "invalid arguments"))
                } else if (!IngressHaltCoordinator.begin(ctx, callId, IngressHaltCoordinator.State.STARTED, PutFileCore.OP)) {
                    PutFileCore.errorResult(PutFileCore.HALTED)
                } else {
                    val deadline = if (deadlineMs > 0) deadlineMs.toLong() else 0L
                    when (val checked = PutFileCore.validate(args)) {
                        is PutFileCore.Args -> when (val w = PutFileStore.write(ctx, checked, expectedRealPath, roots, principal, callId, deadline)) {
                            is PutFileStore.WriteResult.Written -> PutFileCore.writtenResult(w.pathSha256, w.sha256, w.bytes, checked.requestId, existing = false)
                            is PutFileStore.WriteResult.Existing -> PutFileCore.writtenResult(w.remembered.pathSha256, w.remembered.sha256, w.remembered.bytes, w.remembered.requestId, existing = true)
                            is PutFileStore.WriteResult.Refused -> PutFileCore.errorResult(w.refusal)
                        }
                        is McpTypedOpDecision.Refusal -> {
                            IngressAuditWriter.appendPutFileLine(ctx, principal, checked.code, null, null, null)
                            PutFileCore.errorResult(checked)
                        }
                        else -> PutFileCore.errorResult(McpTypedOpDecision.Refusal("invalid_params", "invalid arguments"))
                    }
                }
            }
        }

        AsyncFunction("applyStagedEnvSecret") Coroutine { name: String, expectedSha256: String, expectedBytes: Double, principal: String, deadlineMs: Double, callId: String ->
            withContext(Dispatchers.IO) {
                val ctx = requireReactContext()
                if (!expectedBytes.isFinite() || !deadlineMs.isFinite()) {
                    StagedEnvSecretCore.errorResult(McpTypedOpDecision.Refusal("invalid_params", "invalid arguments"))
                } else if (!IngressHaltCoordinator.begin(ctx, callId, IngressHaltCoordinator.State.STARTED, StagedEnvSecretCore.OP)) {
                    StagedEnvSecretCore.errorResult(StagedEnvSecretCore.HALTED)
                } else {
                    val p = if (McpAlwaysAllowStore.isValidPrincipal(principal)) principal else null
                    val args = org.json.JSONObject().put("name", name).put("expectedSha256", expectedSha256).put("expectedBytes", expectedBytes)
                    val deadline = if (deadlineMs > 0) deadlineMs.toLong() else 0L
                    when (val checked = StagedEnvSecretCore.validate(args)) {
                        is StagedEnvSecretCore.Args -> StagedEnvSecretStore.applyAndVerify(ctx, checked, p, deadline)
                        is McpTypedOpDecision.Refusal -> {
                            IngressAuditWriter.appendEnvSecretLine(ctx, p, checked.code, null)
                            StagedEnvSecretCore.errorResult(checked)
                        }
                        else -> StagedEnvSecretCore.errorResult(McpTypedOpDecision.Refusal("invalid_params", "invalid arguments"))
                    }
                }
            }
        }

        // Trusted callers of the launcher ingress (TrustedCallerStore; D6: the
        // package and certificate pins are entered on the device, never shipped).
        // Only Settings calls these; no file, queue or shell command reaches them.
        AsyncFunction("trustedCallerList") {
            TrustedCallerStore.list(requireReactContext())
        }

        AsyncFunction("trustedCallerSet") { origin: String, packageName: String, pins: List<String>, enabled: Boolean ->
            TrustedCallerStore.setCaller(requireReactContext(), origin, packageName, pins, enabled)
        }

        // D1: grant (with the digest the owner confirmed) or withdraw the taint exemption.
        AsyncFunction("trustedCallerSetExemption") { origin: String, op: String, grant: Boolean, expectedDigest: String? ->
            TrustedCallerStore.setExemption(requireReactContext(), origin, op, grant, expectedDigest)
        }

        AsyncFunction("trustedCallerRemove") { origin: String ->
            TrustedCallerStore.removeCaller(requireReactContext(), origin)
        }

        // Launcher ingress Phase 2 (C6, LauncherSubmissions.kt): the approval
        // inbox (no text), the prompt of one pending submission (its text, for
        // the on-device prompt only) and the owner's decision with the existing
        // kinds deny | once | always. Nothing here logs the text.
        AsyncFunction("launcherSubmissionInbox") {
            LauncherSubmissions.inboxJson(requireReactContext())
        }

        AsyncFunction("launcherSubmissionPending") {
            LauncherSubmissions.pendingJson(requireReactContext())
        }

        AsyncFunction("launcherSubmissionPrompt") { id: String ->
            LauncherSubmissions.promptJson(requireReactContext(), id)
        }

        AsyncFunction("launcherSubmissionDecide") { id: String, decision: String ->
            LauncherSubmissions.decide(requireReactContext(), id, decision)
        }

        // Per-agent MCP ingress taint (AgentIngressTaint.kt, DEFERRED.md P1 "MCP の入口").
        // mark: MCP ingress path only. clear/reset: owner only. remove: owner's explicit delete only.
        AsyncFunction("markAgentIngress") { agentId: String, source: String, principal: String ->
            val context = requireReactContext()
            AgentIngressTaint.mark(context, agentId, source, principal)
            AgentIngressTaint.statusJson(context, true)
        }

        AsyncFunction("isAgentIngressTainted") { agentId: String, mcpEverEnabled: Boolean ->
            val context = requireReactContext()
            !AgentIngressTaint.isValidAgentId(agentId) || AgentIngressTaint.isTainted(context, agentId, mcpEverEnabled)
        }

        AsyncFunction("clearAgentIngress") { agentId: String, mcpEverEnabled: Boolean ->
            val context = requireReactContext()
            AgentIngressTaint.clear(context, agentId, mcpEverEnabled)
            AgentIngressTaint.statusJson(context, mcpEverEnabled)
        }

        AsyncFunction("removeAgentIngress") { agentId: String, mcpEverEnabled: Boolean ->
            val context = requireReactContext()
            AgentIngressTaint.remove(context, agentId, mcpEverEnabled)
            AgentIngressTaint.statusJson(context, mcpEverEnabled)
        }

        AsyncFunction("resetAgentIngress") {
            val context = requireReactContext()
            AgentIngressTaint.reset(context)
            AgentIngressTaint.statusJson(context, true)
        }

        AsyncFunction("getAgentIngressStatus") { mcpEverEnabled: Boolean ->
            val context = requireReactContext()
            AgentIngressTaint.statusJson(context, mcpEverEnabled)
        }

        AsyncFunction("cancelAgentAddNotification") {
            val context = requireReactContext()
            AgentAddHandoff.cancelNotification(context)
        }

        // Authoritative APK download dir (== the DownloadManager destination).
        // JS must NOT hardcode /storage/emulated/0/...: under a Samsung Dual
        // Messenger / work-profile clone the app runs as a non-zero Android
        // user (e.g. 95) and this resolves to /storage/emulated/95/...
        AsyncFunction("getApkDownloadDir") {
            val context = requireReactContext()
            val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: throw IllegalStateException("External files dir unavailable")
            dir.mkdirs()
            dir.absolutePath
        }

        AsyncFunction("enqueueApkDownload") { url: String, downloadSubdir: String, fileName: String ->
            val context = requireReactContext()
            val target = validateDownloadPath(context, downloadSubdir, fileName)
            target.parentFile?.mkdirs()
            if (target.exists() && !target.delete()) {
                throw IllegalStateException("Could not replace existing APK: ${target.absolutePath}")
            }

            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(fileName)
                setDescription("Shelly Android update")
                setMimeType("application/vnd.android.package-archive")
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                setDestinationInExternalFilesDir(
                    context,
                    Environment.DIRECTORY_DOWNLOADS,
                    fileName,
                )
            }
            val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val downloadId = try {
                manager.enqueue(request)
            } catch (e: Exception) {
                // Surface a precise error instead of a silent no-op enqueue that
                // leaves the JS poll loop spinning with no DownloadManager row.
                Log.e("TerminalEmulator", "enqueueApkDownload: enqueue failed", e)
                throw IllegalStateException("DownloadManager.enqueue failed: ${e.message}", e)
            }
            Log.i("TerminalEmulator", "enqueueApkDownload: id=$downloadId target=${target.absolutePath}")
            mapOf(
                "downloadId" to downloadId,
                "path" to target.absolutePath,
            )
        }

        AsyncFunction("getApkDownloadStatus") { downloadId: Long ->
            val context = requireReactContext()
            val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val query = DownloadManager.Query().setFilterById(downloadId)
            manager.query(query).use { cursor ->
                if (!cursor.moveToFirst()) {
                    return@AsyncFunction mapOf(
                        "downloadId" to downloadId,
                        "status" to "missing",
                        "reason" to 0L,
                        "downloadedBytes" to 0L,
                        "totalBytes" to -1L,
                        "localUri" to null,
                    )
                }
                val status = cursorLong(cursor, DownloadManager.COLUMN_STATUS).toInt()
                mapOf(
                    "downloadId" to downloadId,
                    "status" to downloadStatusName(status),
                    "reason" to cursorLong(cursor, DownloadManager.COLUMN_REASON),
                    "downloadedBytes" to cursorLong(cursor, DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR),
                    "totalBytes" to cursorLong(cursor, DownloadManager.COLUMN_TOTAL_SIZE_BYTES, -1L),
                    "localUri" to cursorString(cursor, DownloadManager.COLUMN_LOCAL_URI),
                )
            }
        }

        AsyncFunction("verifyApkFile") { apkPath: String, expectedSha256: String, expectedSizeBytes: Long ->
            val apk = java.io.File(apkPath)
            if (!apk.exists() || !apk.isFile) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to 0L,
                    "error" to "APK not found: $apkPath",
                )
            }
            if (!apk.name.endsWith(".apk", ignoreCase = true)) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to apk.length(),
                    "error" to "Not an APK file: $apkPath",
                )
            }
            val bytes = apk.length()
            if (expectedSizeBytes > 0 && bytes != expectedSizeBytes) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to bytes,
                    "error" to "size mismatch: expected $expectedSizeBytes, got $bytes",
                )
            }
            val actualSha256 = sha256Hex(apk)
            mapOf(
                "ok" to actualSha256.equals(expectedSha256, ignoreCase = true),
                "actualSha256" to actualSha256,
                "bytes" to bytes,
                "error" to if (actualSha256.equals(expectedSha256, ignoreCase = true)) null else "sha256 mismatch",
            )
        }

        AsyncFunction("removeApkDownload") { downloadId: Long ->
            val context = requireReactContext()
            val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            manager.remove(downloadId)
            null
        }

        // ── Stale updater APK cleanup (lib/release-apk-cleanup.ts) ─────────
        // Done natively because expo-file-system/legacy deleteAsync() checks
        // WRITE on `<file>/..`, which for a path outside filesDir/cacheDir
        // falls back to File("<file>.apk/..").canWrite() -> access() fails
        // with ENOTDIR, so every delete under getExternalFilesDir() was
        // rejected ("isn't deletable") and the cleanup silently did nothing
        // (build 2789). These only ever touch direct, regular-file (non
        // symlink) children with fixed name patterns; JS decides WHICH.
        AsyncFunction("listReleaseApks") {
            val root = releaseApkRoot(requireReactContext()) ?: return@AsyncFunction emptyList<String>()
            (root.listFiles() ?: emptyArray())
                .filter { releaseApkChild(root, it.name) != null }
                .map { it.name }
                .sorted()
        }

        AsyncFunction("deleteReleaseApk") { name: String ->
            val root = releaseApkRoot(requireReactContext()) ?: return@AsyncFunction false
            val file = releaseApkChild(root, name) ?: return@AsyncFunction false
            val ok = file.delete()
            Log.i("TerminalEmulator", "deleteReleaseApk: $name ok=$ok")
            ok
        }

        AsyncFunction("listLegacyUpdateDirs") {
            val root = legacyUpdateRoot() ?: return@AsyncFunction emptyList<Map<String, Any>>()
            (root.listFiles() ?: emptyArray())
                .mapNotNull { dir -> legacyUpdateChildDir(root, dir.name) }
                .sortedBy { it.name }
                .map { dir ->
                    mapOf(
                        "name" to dir.name,
                        "entries" to (dir.listFiles() ?: emptyArray()).map { child ->
                            mapOf(
                                "name" to child.name,
                                // Anything that is not a plain regular file
                                // (dir, symlink, special) reports as a dir so
                                // the JS rule refuses the whole legacy dir.
                                "isDirectory" to !isPlainFile(child),
                            )
                        },
                    )
                }
        }

        AsyncFunction("deleteLegacyUpdateDir") { name: String ->
            val root = legacyUpdateRoot() ?: return@AsyncFunction false
            val dir = legacyUpdateChildDir(root, name) ?: return@AsyncFunction false
            val children = dir.listFiles() ?: return@AsyncFunction false
            // Re-check natively: only plain `.apk` files, nothing else.
            if (!children.all { isPlainFile(it) && LEGACY_APK_CHILD_RE.matches(it.name) }) {
                return@AsyncFunction false
            }
            for (child in children) {
                if (!child.delete()) return@AsyncFunction false
            }
            // Non-recursive: File.delete() on a dir only succeeds when empty.
            val ok = dir.delete()
            Log.i("TerminalEmulator", "deleteLegacyUpdateDir: $name ok=$ok")
            ok
        }

        // ── On-demand optional-tool packs (Fable5 roadmap item #6) ──────────
        // Only reached when a user explicitly runs `shelly install <pack>`;
        // the JS side refuses unless this build carries a pinned sha256 for
        // the pack (lib/optional-packs.ts). Kept additive and separate
        // from the APK update path above rather than reusing it, since
        // enqueueApkDownload/verifyApkFile hardcode .apk-specific mimetype
        // and extension checks.
        AsyncFunction("enqueuePackDownload") { url: String, packId: String, fileName: String ->
            val context = requireReactContext()
            val target = validatePackDownloadPath(context, packId, fileName)
            target.parentFile?.mkdirs()
            if (target.exists() && !target.delete()) {
                throw IllegalStateException("Could not replace existing pack archive: ${target.absolutePath}")
            }

            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(fileName)
                setDescription("Shelly optional pack: $packId")
                setMimeType("application/gzip")
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                setDestinationInExternalFilesDir(
                    context,
                    Environment.DIRECTORY_DOWNLOADS,
                    "packs/$fileName",
                )
            }
            val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val downloadId = try {
                manager.enqueue(request)
            } catch (e: Exception) {
                Log.e("TerminalEmulator", "enqueuePackDownload: enqueue failed", e)
                throw IllegalStateException("DownloadManager.enqueue failed: ${e.message}", e)
            }
            Log.i("TerminalEmulator", "enqueuePackDownload: id=$downloadId target=${target.absolutePath}")
            mapOf(
                "downloadId" to downloadId,
                "path" to target.absolutePath,
            )
        }

        AsyncFunction("verifyPackArchive") { archivePath: String, expectedSha256: String, expectedSizeBytes: Long ->
            val archive = java.io.File(archivePath)
            if (!archive.exists() || !archive.isFile) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to 0L,
                    "error" to "Pack archive not found: $archivePath",
                )
            }
            if (!archive.name.endsWith(".tar.gz", ignoreCase = true)) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to archive.length(),
                    "error" to "Not a pack archive (.tar.gz): $archivePath",
                )
            }
            val bytes = archive.length()
            if (expectedSizeBytes > 0 && bytes != expectedSizeBytes) {
                return@AsyncFunction mapOf(
                    "ok" to false,
                    "actualSha256" to "",
                    "bytes" to bytes,
                    "error" to "size mismatch: expected $expectedSizeBytes, got $bytes",
                )
            }
            val actualSha256 = sha256Hex(archive)
            mapOf(
                "ok" to actualSha256.equals(expectedSha256, ignoreCase = true),
                "actualSha256" to actualSha256,
                "bytes" to bytes,
                "error" to if (actualSha256.equals(expectedSha256, ignoreCase = true)) null else "sha256 mismatch",
            )
        }

        // The pinned sha256 + size travel with the call: extractPack copies
        // the archive into app-private storage and verifies THAT copy before
        // listing and extracting it (no check-then-use gap on the download).
        AsyncFunction("extractPackArchive") { packId: String, archivePath: String, tools: List<String>, expectedSha256: String, expectedSizeBytes: Long ->
            val context = requireReactContext()
            val result = LibExtractor.extractPack(context, packId, archivePath, tools, expectedSha256.lowercase(), expectedSizeBytes)
            mapOf(
                "extractedPaths" to result.extractedPaths,
                "libDir" to result.libDir,
            )
        }

        // Claude Code / Antigravity background updates are 300 MB downloads, so
        // this answers for the active network as Android sees it: Wi-Fi or
        // Ethernet the user has not marked metered. A phone hotspot reports metered.
        AsyncFunction("isNetworkUnmetered") {
            val context = requireReactContext()
            val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val capabilities = connectivity?.let { it.getNetworkCapabilities(it.activeNetwork) }
            capabilities != null &&
                capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) &&
                (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
        }

        AsyncFunction("getAppVersionInfo") {
            val context = requireReactContext()
            val packageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    context.packageName,
                    PackageManager.PackageInfoFlags.of(0),
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(context.packageName, 0)
            }
            val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                packageInfo.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                packageInfo.versionCode.toLong()
            }
            mapOf(
                "packageName" to context.packageName,
                "versionName" to (packageInfo.versionName ?: ""),
                "versionCode" to versionCode,
            )
        }

        AsyncFunction("setScouterEnabled") { enabled: Boolean ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val scouter = ScouterLifecycleService.get(context)
            runCatching {
                if (enabled) scouter.start() else scouter.stop()
            }.onFailure { error ->
                Log.w("TerminalEmulator", "setScouterEnabled($enabled) failed", error)
                if (enabled) {
                    runCatching { scouter.stop() }
                        .onFailure { Log.w("TerminalEmulator", "Failed to clean up Scouter after enable failure", it) }
                }
                throw IllegalStateException("Scouter failed to ${if (enabled) "start" else "stop"}", error)
            }
            null
        }

        AsyncFunction("getScouterDebugInfo") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterLifecycleService.get(context).debugJson().toString(2)
        }

        AsyncFunction("refreshScouter") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterLifecycleService.get(context).refreshJson().toString(2)
        }

        // MONITOR home-screen widget: the attended serial chain is driven from
        // JS (each step is its own AgentRuntime run); it reports the chain's
        // start/end here so the run stays held between steps and the widget
        // watches that agent's progress.jsonl only while the chain runs.
        AsyncFunction("notifyMonitorWidget") { agentId: String, active: Boolean ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            if (active) {
                expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.chainStarted(context, agentId)
            } else {
                expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.chainEnded(context, agentId)
            }
            null
        }

        // Mirrors the app language (lib/i18n) so widget text and currency follow it.
        AsyncFunction("setMonitorWidgetLocale") { locale: String ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.setLocale(context, locale)
            null
        }

        // RN rewrote the display-only staff roster (~/.shelly/agents/monitor-roster.json,
        // lib/monitor-roster.ts): refresh the widget once. Native only reads it.
        AsyncFunction("notifyMonitorWidgetRoster") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            expo.modules.terminalemulator.monitor.MonitorWidgetUpdater.rosterChanged(context)
            null
        }

        AsyncFunction("installScouterCodexPetZip") { uriString: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            installScouterCodexPetZipFromUri(context, uriString)
        }

        AsyncFunction("getScouterHookTemplate") { source: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterLifecycleService.get(context).hookTemplate(source).toString(2)
        }

        AsyncFunction("setScouterCodexBinding") { binding: Map<String, Any?> ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).setWidgetCodexBinding(
                codexSessionId = binding["codexSessionId"] as? String,
                ptySessionId = binding["ptySessionId"] as? String,
                shellySessionId = binding["shellySessionId"] as? String,
                cwd = binding["cwd"] as? String,
            )
            null
        }

        AsyncFunction("clearScouterWidgetCodexBinding") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).clearWidgetCodexBinding()
            ScouterWidgetProvider.updateAll(context, force = true)
            null
        }

        AsyncFunction("consumeScouterWidgetPendingPrompt") {
            codexSessionId: String?,
            ptySessionId: String?,
            shellySessionId: String? ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).consumeWidgetPromptPending(
                codexSessionId,
                ptySessionId,
                shellySessionId
            )?.let { pending ->
                mapOf(
                    "prompt" to pending.prompt,
                    "queuedAt" to pending.queuedAt,
                    "codexSessionId" to pending.codexSessionId,
                    "ptySessionId" to pending.ptySessionId,
                    "shellySessionId" to pending.shellySessionId,
                )
            }
        }

        // Widget ASK → `@agent …` registration handoff (2026-07-29): one-shot
        // consume of the pending agent command the widget prompt dialog
        // recorded before deep-linking into the app. Returns the raw typed
        // text (including the `@agent` prefix) or null; the JS side feeds it
        // through the AI Pane's existing parse + confirm-card flow.
        AsyncFunction("consumeScouterWidgetAgentCommand") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).consumeWidgetAgentCommandPending()
        }

        AsyncFunction("getScouterWidgetPendingPromptTarget") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).widgetPendingPromptTarget()?.let { target ->
                mapOf(
                    "queuedAt" to target.queuedAt,
                    "codexSessionId" to target.codexSessionId,
                    "ptySessionId" to target.ptySessionId,
                    "shellySessionId" to target.shellySessionId,
                )
            }
        }

        AsyncFunction("consumeScouterWidgetPendingApproval") {
            codexSessionId: String?,
            ptySessionId: String?,
            shellySessionId: String? ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).consumeWidgetApprovalPending(
                codexSessionId,
                ptySessionId,
                shellySessionId
            )?.let { pending ->
                mapOf(
                    "decision" to pending.decision,
                    "queuedAt" to pending.queuedAt,
                    "approvalAt" to pending.approvalAt,
                    "approvalText" to pending.approvalText,
                    "codexSessionId" to pending.codexSessionId,
                    "ptySessionId" to pending.ptySessionId,
                    "shellySessionId" to pending.shellySessionId,
                )
            }
        }

        AsyncFunction("getScouterWidgetPendingApprovalTarget") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).widgetPendingApprovalTarget()?.let { target ->
                mapOf(
                    "queuedAt" to target.queuedAt,
                    "codexSessionId" to target.codexSessionId,
                    "ptySessionId" to target.ptySessionId,
                    "shellySessionId" to target.shellySessionId,
                )
            }
        }

        AsyncFunction("markScouterWidgetPromptQueued") { prompt: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetPromptQueued(prompt)
            null
        }

        AsyncFunction("markScouterWidgetApprovalDecision") { decision: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetApprovalDecision(decision)
            null
        }

        AsyncFunction("markScouterWidgetApprovalFailed") { message: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetApprovalFailed(message)
            null
        }

        AsyncFunction("markScouterWidgetApprovalResolved") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetApprovalResolved()
            null
        }

        AsyncFunction("markScouterWidgetPromptFailed") { message: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetPromptFailed(message)
            null
        }

        AsyncFunction("markScouterWidgetChoicePending") { message: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).recordWidgetChoicePending(message)
            ScouterWidgetProvider.updateAll(context, force = true)
            null
        }

        AsyncFunction("clearScouterWidgetConversationForPrivacy") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            ScouterStateStore(context).clearWidgetConversationForPrivacy()
            ScouterWidgetProvider.updateAll(context, force = true)
            null
        }

        AsyncFunction("getAgentEscalationBridgePaths") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val requestDir = AgentEscalationBridge.requestDir(context)
            val replyDir = AgentEscalationBridge.replyDir(context)
            mapOf(
                "requestDirPath" to requestDir.absolutePath,
                "requestDirUri" to AgentEscalationBridge.requestDirUri(context),
                "replyDirPath" to replyDir.absolutePath,
                "verifierPublicKeyPath" to AgentEscalationBridge.verifierPublicKeyPath(context),
                "verifierPublicKeySha256" to AgentEscalationBridge.verifierPublicKeySha256(context),
                "preapprovalGrantFilePath" to AgentEscalationBridge.preapprovalGrantFilePath(context),
            )
        }

        AsyncFunction("notifyAgentEscalationApprovalNeeded") { request: Map<String, Any?> ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val anchor = AgentEscalationBridge.anchorFromMap(request)
                ?: throw IllegalArgumentException("invalid agent escalation request")
            val parsed = AgentEscalationBridge.fromRequestFile(context, anchor.first, anchor.second)
                ?: throw IllegalArgumentException("invalid agent escalation request")
            NotificationDispatcher(context).notifyAgentEscalationNeeded(parsed)
            // Review H1 (2026-10-31): the request AS THIS READ SAW IT — the
            // same bytes requestSha256 hashes and the notification shows — so
            // the RN chat / MONITOR ask line displays exactly what an OK there
            // is bound to (never a separate JS read the agent could swap
            // between). Mints no nonce: the notification's Allow / Deny stay
            // valid until the user answers somewhere.
            AgentEscalationBridge.toMap(parsed)
        }

        // 2026-10-31: answer a boundary-op escalation from the app (MONITOR's
        // typed OK / NO, or the agent chat thread), through the SAME native
        // path as the notification's Allow / Deny
        // (ScouterWidgetPromptActivity.handleAgentEscalationAction):
        // read mints a fresh single-use nonce in AgentEscalationBridge's
        // ledger (its own channel; the notification's stays valid), resolve consumes it in
        // writeHumanReply (Keystore-signed reply, request-hash binding,
        // one-shot pre-approval grant on accept), clears the request and
        // cancels the notification. Mirrors readAgentActionApprovalRequest /
        // resolveAgentActionApproval.
        AsyncFunction("resolveAgentEscalationApproval") { runId: String, reqId: String, decision: String, expectedRequestSha256: String, actionNonce: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val result = AgentEscalationBridge.writeHumanReply(context, runId, reqId, decision, actionNonce, expectedRequestSha256)
            AgentEscalationBridge.clearRequest(context, runId, reqId)
            context.getSystemService(NotificationManager::class.java)
                ?.cancel(AgentEscalationBridge.notificationId(runId, reqId))
            mapOf("preapproved" to (result.preapprovalGrant != null))
        }

        AsyncFunction("processAgentGrantSpendRequest") { request: Map<String, Any?> ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            AgentEscalationBridge.writeGrantSpendReply(context, request)
            null
        }

        // "Run without approval" (lib/agent-run-without-approval.ts): RN reads the
        // live request, minting the same single-use nonce the notification
        // path registers, evaluates it against the Keystore-backed per-agent
        // flag + signal/safety rules, then resolves with the SAME signed
        // reply a human tap writes, bound to these exact request bytes
        // (expectedRequestSha256). Accept-only and never mints a preapproval
        // grant. Agent processes cannot call into RN, and the signing key
        // never leaves the Keystore.
        AsyncFunction("readAgentEscalationRequest") { runId: String, reqId: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val parsed = AgentEscalationBridge.fromRequestFile(context, runId, reqId)
                ?: throw IllegalArgumentException("escalation request is no longer pending")
            val requestSha256 = parsed.requestSha256
                ?: throw IllegalStateException("escalation request hash unavailable")
            // In-app channel nonce bound to these bytes; the notification's own
            // nonce stays valid (review L1).
            val actionNonce = AgentEscalationBridge.registerAppNonce(runId, reqId, requestSha256)
            AgentEscalationBridge.toMap(parsed) + mapOf("actionNonce" to actionNonce)
        }

        AsyncFunction("resolveAgentEscalationAutoApproval") { runId: String, reqId: String, expectedRequestSha256: String, actionNonce: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            AgentEscalationBridge.writeHumanReply(
                context, runId, reqId, "accept", actionNonce, expectedRequestSha256,
                mintPreapprovalGrant = false
            )
            AgentEscalationBridge.clearRequest(context, runId, reqId)
            context.getSystemService(NotificationManager::class.java)
                ?.cancel(AgentEscalationBridge.notificationId(runId, reqId))
            null
        }

        AsyncFunction("cancelAgentEscalationApproval") { runId: String, reqId: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            context.getSystemService(NotificationManager::class.java)
                ?.cancel(AgentEscalationBridge.notificationId(runId, reqId))
            null
        }

        AsyncFunction("getAgentActionApprovalBridgePaths") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val requestDir = AgentActionApprovalBridge.requestDir(context)
            val replyDir = AgentActionApprovalBridge.replyDir(context)
            mapOf(
                "requestDirPath" to requestDir.absolutePath,
                "requestDirUri" to AgentActionApprovalBridge.requestDirUri(context),
                "replyDirPath" to replyDir.absolutePath,
            )
        }

        // POLICY-001 (lib/agent-policy-device.ts): native copy of the
        // policy.json seal, exported to every agent run by AgentRuntime as the
        // readonly SHELLY_AGENT_POLICY_SEAL. commit() (not apply()) so a run
        // launched right after a policy write already sees the new seal.
        AsyncFunction("setAgentPolicySeal") { seal: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            AgentRuntime.writeAgentPolicySeal(context, seal)
            null
        }

        // POLICY-001 re-review M1: the Keystore-backed ever-sealed marker and
        // the HMAC-verified native seal (never the raw prefs value).
        AsyncFunction("getAgentPolicySealState") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val state = AgentPolicySeal.read(context)
            mapOf("everSealed" to state.everSealed, "seal" to state.seal, "valid" to state.valid)
        }

        AsyncFunction("readAgentActionApprovalRequest") { runId: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val parsed = AgentActionApprovalBridge.fromRequestFile(context, runId)
                ?: throw IllegalArgumentException("invalid agent action approval request")
            // Mint a fresh single-use nonce the moment the request is disclosed
            // for in-app review, mirroring the notification path's registration
            // in NotificationDispatcher.notifyAgentActionApprovalNeeded. Both
            // channels feed the same ActionNonceLedger (one nonce each), so whichever
            // decision the human actually makes consumes it exactly once.
            val requestSha256 = parsed.requestSha256
                ?: throw IllegalStateException("action approval request hash unavailable")
            // In-app channel nonce bound to these bytes; the notification's own
            // nonce stays valid (review L1).
            val actionNonce = AgentActionApprovalBridge.registerAppNonce(runId, requestSha256)
            AgentActionApprovalBridge.toMap(parsed) + mapOf("actionNonce" to actionNonce)
        }

        AsyncFunction("notifyAgentActionApprovalNeeded") { request: Map<String, Any?> ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val runId = AgentActionApprovalBridge.anchorFromMap(request)
                ?: throw IllegalArgumentException("invalid agent action approval request")
            val parsed = AgentActionApprovalBridge.fromRequestFile(context, runId)
                ?: throw IllegalArgumentException("invalid agent action approval request")
            NotificationDispatcher(context).notifyAgentActionApprovalNeeded(parsed)
            // Review H1: the request as this read saw it (fields + the hash of
            // the same bytes), for the RN chat / MONITOR ask line. No nonce.
            AgentActionApprovalBridge.toMap(parsed)
        }

        AsyncFunction("resolveAgentActionApproval") { runId: String, decision: String, expectedRequestSha256: String, actionNonce: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            AgentActionApprovalBridge.writeHumanReply(context, runId, decision, expectedRequestSha256, actionNonce)
            AgentActionApprovalBridge.clearRequest(context, runId)
            context.getSystemService(NotificationManager::class.java)
                ?.cancel(AgentActionApprovalBridge.notificationId(runId))
            null
        }

        AsyncFunction("cancelAgentActionApproval") { runId: String ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            context.getSystemService(NotificationManager::class.java)
                ?.cancel(AgentActionApprovalBridge.notificationId(runId))
            null
        }

        AsyncFunction("returnToHome") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            val intent = Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            null
        }

        // Phase 0: execve verification test
        AsyncFunction("testExecve") {
            val context = appContext.reactContext ?: return@AsyncFunction mapOf("success" to false, "error" to "no context")
            val result = StringBuilder()
            try {
                // === Diagnostics ===
                result.append("== Environment ==\n")
                result.append("sdk=${android.os.Build.VERSION.SDK_INT}\n")
                result.append("abi=${android.os.Build.SUPPORTED_ABIS.joinToString(",")}\n")
                result.append("packageName=${context.packageName}\n")
                result.append("filesDir=${context.filesDir}\n")
                result.append("dataDir=${context.applicationInfo.dataDir}\n")

                // SELinux context of this process
                try {
                    val seProc = Runtime.getRuntime().exec(arrayOf("cat", "/proc/self/attr/current"))
                    val seContext = seProc.inputStream.bufferedReader().readText().trim()
                    seProc.waitFor()
                    result.append("selinux_context=$seContext\n")
                } catch (e: Exception) {
                    result.append("selinux_context=unknown\n")
                }

                // APK contents check
                val apkPath = context.applicationInfo.sourceDir
                result.append("apkPath=$apkPath\n")
                val zipFile = java.util.zip.ZipFile(apkPath)
                val soEntries = zipFile.entries().asSequence()
                    .filter { it.name.contains("libbash") }
                    .map { "${it.name} (${it.size}b, compressed=${it.compressedSize}b, method=${it.method})" }
                    .toList()
                result.append("apk_libbash_entries=${soEntries.joinToString("; ").ifEmpty { "NONE" }}\n")

                // Step 1: Try nativeLibraryDir first
                val nativeLibDir = context.applicationInfo.nativeLibraryDir
                var bashPath = "$nativeLibDir/libbash.so"
                var file = java.io.File(bashPath)
                result.append("\n== nativeLibDir ==\n")
                result.append("nativeLibDir=$nativeLibDir\n")
                result.append("exists_in_nativeLib=${file.exists()}\n")
                // List what IS in nativeLibDir
                val nativeLibFiles = java.io.File(nativeLibDir).listFiles()?.map { it.name } ?: emptyList()
                result.append("nativeLib_contents=(${nativeLibFiles.size} files) ${nativeLibFiles.take(10).joinToString(", ")}\n")

                // Step 2: If not extracted, extract from APK ourselves
                result.append("\n== Extraction ==\n")
                val libDir = java.io.File(context.filesDir, "termux-libs")
                libDir.mkdirs()

                // Map of APK entry name -> extracted file name
                val libs = mapOf(
                    "lib/arm64-v8a/libbash.so" to "libbash.so",
                    "lib/arm64-v8a/libandroid-support.so" to "libandroid-support.so",
                    "lib/arm64-v8a/libiconv.so" to "libiconv.so",
                    "lib/arm64-v8a/libreadline8.so" to "libreadline.so.8",
                    "lib/arm64-v8a/libncursesw6.so" to "libncursesw.so.6"
                )

                for ((apkEntry, fileName) in libs) {
                    val outFile = java.io.File(libDir, fileName)
                    if (!outFile.exists() || outFile.length() == 0L) {
                        val entry = zipFile.getEntry(apkEntry)
                        if (entry != null) {
                            zipFile.getInputStream(entry).use { input ->
                                outFile.outputStream().use { output ->
                                    input.copyTo(output)
                                }
                            }
                            outFile.setExecutable(true, false)
                            result.append("extracted $fileName (${outFile.length()}b)\n")
                        } else {
                            result.append("NOT FOUND in APK: $apkEntry\n")
                        }
                    } else {
                        result.append("exists $fileName (${outFile.length()}b)\n")
                    }
                }
                zipFile.close()

                val extractedBash = java.io.File(libDir, "libbash.so")
                if (!file.exists()) {
                    bashPath = extractedBash.absolutePath
                    file = extractedBash
                }
                val libDirPath = libDir.absolutePath
                result.append("libDir=$libDirPath\n")
                result.append("libDir_contents=${libDir.listFiles()?.map { it.name }}\n")

                result.append("\n== Exec ==\n")
                result.append("bashPath=$bashPath\n")
                result.append("exists=${file.exists()}\n")
                result.append("canExecute=${file.canExecute()}\n")
                result.append("canRead=${file.canRead()}\n")
                result.append("size=${file.length()}\n")

                // Check file type via `file` command
                try {
                    val fileProc = Runtime.getRuntime().exec(arrayOf("file", bashPath))
                    val fileOut = fileProc.inputStream.bufferedReader().readText().trim()
                    fileProc.waitFor()
                    result.append("file_type=$fileOut\n")
                } catch (e: Exception) {
                    result.append("file_type=unknown\n")
                }

                // Step 3: Try direct execve
                result.append("\n== Direct Exec ==\n")
                var execSuccess = false
                try {
                    val pb = ProcessBuilder(bashPath, "-c", "echo EXECVE_OK; uname -a")
                    pb.environment()["HOME"] = HomeInitializer.getHomeDir(context).absolutePath
                    pb.environment()["TERM"] = "xterm-256color"
                    pb.environment()["PATH"] = "/system/bin:/vendor/bin"
                    pb.directory(context.filesDir)
                    pb.redirectErrorStream(true)
                    val proc = pb.start()
                    val output = proc.inputStream.bufferedReader().readText()
                    val exitCode = proc.waitFor()
                    result.append("direct_output=$output\n")
                    result.append("direct_exitCode=$exitCode\n")
                    execSuccess = exitCode == 0 && output.contains("EXECVE_OK")
                } catch (e: Exception) {
                    result.append("direct_error=${e.javaClass.simpleName}: ${e.message}\n")
                }

                // Step 4: If direct exec failed, try linker64 trick
                if (!execSuccess) {
                    result.append("\n== Linker64 Trick ==\n")
                    try {
                        val linker = "/system/bin/linker64"
                        result.append("linker_exists=${java.io.File(linker).exists()}\n")
                        result.append("LD_LIBRARY_PATH=$libDirPath\n")
                        val pb2 = ProcessBuilder(linker, bashPath, "-c", "echo EXECVE_OK; uname -a")
                        pb2.environment()["HOME"] = HomeInitializer.getHomeDir(context).absolutePath
                        pb2.environment()["TERM"] = "xterm-256color"
                        pb2.environment()["PATH"] = "/system/bin:/vendor/bin"
                        pb2.environment()["LD_LIBRARY_PATH"] = libDirPath
                        pb2.directory(context.filesDir)
                        pb2.redirectErrorStream(true)
                        val proc2 = pb2.start()
                        val output2 = proc2.inputStream.bufferedReader().readText()
                        val exitCode2 = proc2.waitFor()
                        result.append("linker64_output=$output2\n")
                        result.append("linker64_exitCode=$exitCode2\n")
                        execSuccess = exitCode2 == 0 && output2.contains("EXECVE_OK")
                    } catch (e: Exception) {
                        result.append("linker64_error=${e.javaClass.simpleName}: ${e.message}\n")
                    }
                }

                mapOf("success" to execSuccess, "result" to result.toString())
            } catch (e: Exception) {
                result.append("error=${e.javaClass.simpleName}: ${e.message}\n")
                mapOf("success" to false, "result" to result.toString())
            }
        }

        AsyncFunction("scheduleAgent") { agentId: String, intervalMs: Long, triggerAtMs: Long, cron: String? ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            // Arm the alarm directly at the foreground service (getForegroundService),
            // NOT the broadcast receiver: on Android 14+/Samsung One UI the broadcast
            // trampoline was dropped while the app process was cached/frozen, so
            // unattended fires never reached the agent. The helper also cancels any
            // legacy broadcast alarm for this agent, migrating it forward on next launch.
            AgentAlarmScheduler.schedule(context, agentId, intervalMs, triggerAtMs, cron)
            null
        }

        // Catch-up reconcile (AgentAlarmScheduler.reconcile) on demand: the JS
        // startup repair calls this instead of re-arming forward when an
        // occurrence is due and unrun inside the catch-up window (re-arming
        // would replace a deferred, still pending alarm). Runs in
        // TerminalSessionService (ACTION_SCHEDULE_RECONCILE), so a late run
        // goes through the same ACTION_RUN_AGENT gates as an alarm fire.
        // Resolves true when the service start was accepted.
        AsyncFunction("reconcileAgentSchedules") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            AgentAlarmScheduler.startReconcileService(context, AgentAlarmScheduler.RECONCILE_REASON_APP)
        }

        AsyncFunction("cancelAgent") { agentId: String ->
            val context = appContext.reactContext ?: return@AsyncFunction null
            // Cancels BOTH the new service alarm and any legacy broadcast alarm.
            AgentAlarmScheduler.cancel(context, agentId)
            null
        }

        // ── Non-interactive command execution (replaces Termux bridge) ───────

        // A coroutine, because execSubprocess blocks until the command ends. As a
        // plain AsyncFunction it held Expo's one queue for that long, and with
        // it writeToSession, createSession and agent approvals. Everything up to
        // the permit still runs on that queue, in call order. See ExecLanes.
        AsyncFunction("execCommand") Coroutine { command: String, timeoutMs: Int?, lane: String?, ingressCallId: String? ->
            val context = appContext.reactContext
                ?: throw IllegalStateException("No React context")
            val timeout = timeoutMs ?: 120_000
            // Ensure bundled tools are extracted (may not have happened yet if no
            // PTY session created). Memoized per process + APK identity: after
            // the first successful extraction this is a couple of stat() calls,
            // not a full scan of the ~415 MB APK (execCommand is polled).
            val (libDir, extractedNow) = LibExtractor.ensureExtracted(context)
            val homeDir = HomeInitializer.getHomeDir(context)
            val bashPath = LibExtractor.getBashPath(context)
            val libPath = libDir.absolutePath
            val homePath = homeDir.absolutePath
            // Non-interactive Settings commands do not source ~/.bashrc, so mirror
            // the TLS environment that HomeInitializer writes for bundled tools
            // (shared with the headless MCP run_command, NativeExecEnvironment).
            NativeExecEnvironment.seedTls(context, homePath)
            val wrappedCommand = NativeExecEnvironment.wrap(libPath, homePath, command)

            // Only log when something noteworthy happened; this path is polled.
            val bashExists = java.io.File(bashPath).exists()
            if (extractedNow || !bashExists) {
                Log.i("TerminalEmulator", "execCommand: extractedNow=$extractedNow bash=$bashPath exists=$bashExists lib=$libPath home=$homePath")
            }

            // The command enforces its own timeout in shelly-exec.c (SIGKILL to the
            // process group). A JS reload cancels this coroutine, but withContext
            // waits for the blocking call, so the permit stays held until the
            // process is really gone, as it did on the queue.
            val result = ExecLanes.named(lane).withPermit {
                withContext(Dispatchers.IO) {
                    if (ingressCallId == null) {
                        ShellyJNI.execSubprocess("/system/bin/linker64", bashPath, libPath, homePath, wrappedCommand, timeout)
                    } else {
                        try {
                            ShellyJNI.execSubprocessGated(
                                "/system/bin/linker64", bashPath, libPath, homePath, wrappedCommand, timeout,
                                IngressHaltCoordinator.lock,
                            ) {
                                val refusal = IngressHaltCoordinator.installGate(context, ingressCallId, start = true)
                                if (refusal != null) throw IngressHaltCoordinator.StartRefused(refusal)
                            }
                        } catch (refused: IngressHaltCoordinator.StartRefused) {
                            arrayOf("1", org.json.JSONObject().put("error", refused.code).toString(), "")
                        }
                    }
                }
            }

            val exitCode = result[0].toInt()
            val stderr = result[2]
            if (exitCode != 0) {
                Log.e("TerminalEmulator", "execCommand FAILED: exit=$exitCode stderrLen=${stderr.length} cmdLen=${command.length}")
            }

            mapOf(
                "exitCode" to exitCode,
                "stdout" to result[1],
                "stderr" to stderr
            )
        }

        // Bug #70: list a directory directly via opendir/readdir/lstat,
        // bypassing bash/LD_PRELOAD which returns exit=0 stdout=0chars
        // on some devices (same root cause as bug #36). Used by FileTree /
        // Sidebar / FilesTab to populate the FILE TREE reliably.
        AsyncFunction("readDir") { path: String ->
            ShellyJNI.readDir(path)
        }

        // bug #73: expose the real Plan B HOME so JS-side path normalization
        // never has to hardcode /data/data/<pkg>/files/home or /data/user/0/...
        // The native side (HomeInitializer / shelly-exec.c) is the single
        // source of truth; everything else asks at runtime.
        AsyncFunction("getHomeDir") {
            val context = appContext.reactContext
                ?: throw IllegalStateException("React context unavailable")
            HomeInitializer.initialize(context).absolutePath
        }
    }
}
