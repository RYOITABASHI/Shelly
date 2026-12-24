package expo.modules.terminalemulator

object ShellyJNI {
    init {
        System.loadLibrary("shelly-pty")
        System.loadLibrary("shelly-exec")
    }

    // ── PTY (interactive terminal) ──────────────────────────────────────────

    @JvmStatic
    external fun createSubprocess(
        linkerPath: String,
        bashPath: String,
        ldLibPath: String,
        homePath: String,
        // Front agent: "agy" | "claude" for the primary session's fresh
        // fork at app start, null otherwise. Exported to the child as
        // SHELLY_FRONT_AGENT; .bashrc (v284) unsets it immediately.
        frontAgent: String?,
        rows: Int,
        cols: Int,
        resultArray: IntArray
    ): Int

    @JvmStatic
    external fun setPtyWindowSize(fd: Int, rows: Int, cols: Int)

    @JvmStatic
    external fun interruptPty(fd: Int, childPid: Int): Int

    @JvmStatic
    external fun waitFor(pid: Int): Int

    @JvmStatic
    external fun close(fd: Int)

    // ── Exec (non-interactive command execution) ────────────────────────────

    /** Fork+exec a command, capture stdout/stderr, return [exitCode, stdout, stderr] */
    @JvmStatic
    external fun execSubprocess(
        linkerPath: String,
        bashPath: String,
        ldLibPath: String,
        homePath: String,
        command: String,
        timeoutMs: Int
    ): Array<String>

    @JvmStatic
    external fun execSubprocessGated(
        linkerPath: String,
        bashPath: String,
        ldLibPath: String,
        homePath: String,
        command: String,
        timeoutMs: Int,
        monitor: Any,
        beforeFork: Runnable,
    ): Array<String>

    /** [execSubprocessGated] whose process group [stopHaltableExecs] also kills while it runs. */
    @JvmStatic
    external fun execSubprocessHaltable(
        linkerPath: String,
        bashPath: String,
        ldLibPath: String,
        homePath: String,
        command: String,
        timeoutMs: Int,
        monitor: Any,
        beforeFork: Runnable,
    ): Array<String>

    /** STOP-ALL: kill every running [execSubprocessHaltable] command. Call holding their monitor. */
    @JvmStatic
    external fun stopHaltableExecs()

    /**
     * List a directory via opendir/readdir/lstat in-process. Works around
     * bug #70 where shelling out to `ls` via bash+LD_PRELOAD fails with
     * exit=0 stdout=0chars on some devices (same root cause as bug #36).
     *
     * Returns tab-delimited lines: `NAME\tTYPE\tSIZE\n` where TYPE is one
     * of 'd' (dir), 'f' (regular file), 'l' (symlink), '?' (other). Dots
     * ('.' / '..') are skipped. Returns an empty string on any error.
     * Never throws.
     */
    @JvmStatic
    external fun readDir(path: String): String

    /**
     * renameat2(src, dst, RENAME_NOREPLACE) (shelly-exec.c): an atomic move
     * that never replaces an existing [dst]. 0 on success, else the errno
     * (EEXIST = dst taken). Call only on API 30+ (see McpHandoffMove).
     * Never throws.
     */
    @JvmStatic
    external fun renameNoReplace(src: String, dst: String): Int
}
