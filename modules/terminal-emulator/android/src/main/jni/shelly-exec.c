/*
 * shelly-exec.c — Non-interactive command execution via fork+exec+pipe.
 *
 * Unlike shelly-pty.c (which creates a PTY for interactive terminal use),
 * this uses plain pipes to capture stdout/stderr and return them as strings.
 * Used for programmatic command execution (AI dispatch, file ops, diagnostics).
 *
 * JNI class: expo.modules.terminalemulator.ShellyJNI
 */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE 1 /* pipe2 */
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <limits.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <android/log.h>

#define TAG "ShellyExec"
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO,  TAG, __VA_ARGS__)

/* Max output buffer: 4 MB per stream */
#define MAX_OUTPUT (4 * 1024 * 1024)

/* Bumped by STOP-ALL (stopHaltableExecs). A haltable command remembers the
 * value it was forked under and is killed as soon as the two differ. */
static atomic_uint g_halt_generation;
#define HALT_POLL_MS 200

/* Read all data from fd into a malloc'd buffer. Returns length, -1 on error. */
/* Child side, between fork and exec. dup2() gives the target a clear close-on-exec
 * flag, but does nothing at all when the two are already the same fd, and then
 * the flag must be cleared by hand and the fd must not be closed. */
static void move_fd(int fd, int target) {
    if (fd == target) {
        fcntl(fd, F_SETFD, 0);
        return;
    }
    dup2(fd, target);
    close(fd);
}

static ssize_t read_all(int fd, char **out) {
    size_t capacity = 4096;
    size_t len = 0;
    char *buf = (char *)malloc(capacity);
    if (!buf) return -1;

    while (len < MAX_OUTPUT) {
        ssize_t n = read(fd, buf + len, capacity - len);
        if (n < 0) {
            if (errno == EINTR) continue;
            free(buf);
            return -1;
        }
        if (n == 0) break;
        len += n;
        if (len >= capacity) {
            capacity *= 2;
            if (capacity > MAX_OUTPUT) capacity = MAX_OUTPUT;
            char *tmp = (char *)realloc(buf, capacity);
            if (!tmp) { free(buf); return -1; }
            buf = tmp;
        }
    }
    *out = buf;
    return (ssize_t)len;
}

static jobjectArray exec_subprocess(
        JNIEnv *env,
        jstring linkerPathJ,
        jstring bashPathJ,
        jstring ldLibPathJ,
        jstring homePathJ,
        jstring commandJ,
        jint    timeoutMs,
        jobject monitor,
        jobject beforeFork,
        int     haltable)
{
    const char *linkerPath = (*env)->GetStringUTFChars(env, linkerPathJ, NULL);
    const char *bashPath   = (*env)->GetStringUTFChars(env, bashPathJ,   NULL);
    const char *ldLibPath  = (*env)->GetStringUTFChars(env, ldLibPathJ,  NULL);
    const char *homePath   = (*env)->GetStringUTFChars(env, homePathJ,   NULL);
    const char *command    = (*env)->GetStringUTFChars(env, commandJ,    NULL);

    if (!linkerPath || !bashPath || !ldLibPath || !homePath || !command) {
        LOGE("GetStringUTFChars failed");
        jclass ex = (*env)->FindClass(env, "java/lang/RuntimeException");
        (*env)->ThrowNew(env, ex, "GetStringUTFChars failed");
        return NULL;
    }

    /* Create pipes for stdout and stderr. Close-on-exec, because execCommand can
     * now run on two threads and other native code forks too: a child forked
     * elsewhere while these are open would inherit the write ends, and this
     * command's reader would see no EOF until that child exited. */
    int stdout_pipe[2], stderr_pipe[2];
    if (pipe2(stdout_pipe, O_CLOEXEC) < 0 || pipe2(stderr_pipe, O_CLOEXEC) < 0) {
        LOGE("pipe: %s", strerror(errno));
        jclass ex = (*env)->FindClass(env, "java/lang/RuntimeException");
        (*env)->ThrowNew(env, ex, "pipe() failed");
        goto release_strings;
    }

    /* 2026-07-21 "exit 127" root cause (docs/superpowers/DEFERRED.md):
     * previously the full command string was passed as a single execve()
     * argv element (`bash -c "<command>"`). The kernel caps EACH argv/envp
     * string at MAX_ARG_STRLEN (32 * PAGE_SIZE = 128 KiB on 4 KiB-page
     * kernels); exceeding it makes execve() fail with E2BIG, and the old
     * child branch fell through to a silent _exit(127) with zero
     * stdout/stderr. lib/agent-manager.ts's materialize batch (metadata
     * JSON + full generated run script + PlanSpec JSON in ONE runCommand
     * string) crosses that cap for orchestrated agents whose later-step
     * prompts embed prior-step results — observed on-device as two
     * consecutive exit=127 / 0-byte calls sandwiched between normal ones.
     *
     * Fix: stage the command in a private temp file and exec
     * `bash <file>` (small fixed-size argv) instead of `bash -c "<huge
     * string>"`. The file is written HERE in the parent, before fork(),
     * so the child branch stays exec-only (no new file I/O between fork
     * and execve). Staged under $HOME/tmp — the same TMPDIR the .bashrc
     * exports and shelly-agent-driver.js uses — with a $HOME-root
     * fallback for a first run before that dir exists. mkstemp gives a
     * unique 0600 file per call (cmdFilePath is a per-call stack buffer),
     * so concurrent execCommand() calls can't collide. bash only READS
     * the file (no exec bit / binfmt_script involved, so the Knox
     * app_data_file shebang deny documented in CLAUDE.md does not apply).
     * Unlinked by the parent after waitpid() on every path below. */
    char cmdFilePath[PATH_MAX];
    int cmdFileFd = -1;
    {
        char tmpDir[PATH_MAX];
        snprintf(tmpDir, sizeof(tmpDir), "%s/tmp", homePath);
        if (mkdir(tmpDir, 0700) == 0 || errno == EEXIST) {
            snprintf(cmdFilePath, sizeof(cmdFilePath),
                     "%s/.shelly-exec-cmd-XXXXXX", tmpDir);
            cmdFileFd = mkstemp(cmdFilePath);
        }
        if (cmdFileFd < 0) {
            snprintf(cmdFilePath, sizeof(cmdFilePath),
                     "%s/.shelly-exec-cmd-XXXXXX", homePath);
            cmdFileFd = mkstemp(cmdFilePath);
        }
    }
    if (cmdFileFd < 0) {
        LOGE("mkstemp for command file failed: %s", strerror(errno));
        close(stdout_pipe[0]); close(stdout_pipe[1]);
        close(stderr_pipe[0]); close(stderr_pipe[1]);
        jclass ex = (*env)->FindClass(env, "java/lang/RuntimeException");
        (*env)->ThrowNew(env, ex, "failed to stage command file");
        goto release_strings;
    }
    {
        size_t cmdLen = strlen(command);
        size_t written = 0;
        while (written < cmdLen) {
            ssize_t n = write(cmdFileFd, command + written, cmdLen - written);
            if (n < 0) {
                if (errno == EINTR) continue;
                LOGE("write command file failed: %s", strerror(errno));
                close(cmdFileFd);
                unlink(cmdFilePath);
                close(stdout_pipe[0]); close(stdout_pipe[1]);
                close(stderr_pipe[0]); close(stderr_pipe[1]);
                jclass ex = (*env)->FindClass(env, "java/lang/RuntimeException");
                (*env)->ThrowNew(env, ex, "failed to write command file");
                goto release_strings;
            }
            written += (size_t)n;
        }
        close(cmdFileFd);
    }

    /* Check and fork in one monitor interval. The child never calls JNI. */
    if (monitor) {
        jclass runnable = (*env)->FindClass(env, "java/lang/Runnable");
        jmethodID run = runnable ? (*env)->GetMethodID(env, runnable, "run", "()V") : NULL;
        if (!run || (*env)->MonitorEnter(env, monitor) != JNI_OK) goto refused_start;
        (*env)->CallVoidMethod(env, beforeFork, run);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->MonitorExit(env, monitor);
            goto refused_start;
        }
    }
    /* Read while the monitor is held: STOP-ALL bumps it under the same one. */
    const unsigned halt_generation = atomic_load(&g_halt_generation);
    pid_t pid = fork();
    int fork_errno = errno;
    if (monitor && pid != 0) (*env)->MonitorExit(env, monitor);
    errno = fork_errno;

    if (pid < 0) {
        LOGE("fork: %s", strerror(errno));
        close(stdout_pipe[0]); close(stdout_pipe[1]);
        close(stderr_pipe[0]); close(stderr_pipe[1]);
        unlink(cmdFilePath);
        jclass ex = (*env)->FindClass(env, "java/lang/RuntimeException");
        (*env)->ThrowNew(env, ex, "fork() failed");
        goto release_strings;
    }

    if (pid == 0) {
        /* ============ CHILD ============ */
        setsid();

        /* Redirect stdout/stderr to pipes */
        close(stdout_pipe[0]);
        close(stderr_pipe[0]);
        move_fd(stdout_pipe[1], STDOUT_FILENO);
        move_fd(stderr_pipe[1], STDERR_FILENO);

        /* Close stdin (not interactive) */
        close(STDIN_FILENO);
        open("/dev/null", O_RDONLY);

        /* Reset signals */
        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = SIG_DFL;
        /* Not SIGSEGV: ART's sigaction() wrapper (libsigchain) logs a stack trace
         * for it, which takes locks another thread may have held at fork(), and
         * the child then hangs before exec. exec resets handlers by itself. */
        for (int s = 1; s < 32; s++) {
            if (s == SIGSEGV) continue;
            sigaction(s, &sa, NULL);
        }
        sigset_t sigs;
        sigfillset(&sigs);
        sigprocmask(SIG_UNBLOCK, &sigs, NULL);

        /* Build environment — use explicit envp array instead of clearenv+setenv
         * because Android Bionic's clearenv() can leave environ in a state
         * where subsequent setenv() calls don't actually populate the
         * environ pointer used by execve(). */
        char pathBuf[2048];
        snprintf(pathBuf, sizeof(pathBuf),
                 "PATH=%s:%s/node_modules/npm/bin:%s/node_modules/.bin:/usr/bin:/usr/sbin:/bin:/sbin",
                 ldLibPath, ldLibPath, ldLibPath);

        char homeBuf[512];
        snprintf(homeBuf, sizeof(homeBuf), "HOME=%s", homePath);

        char ldBuf[512];
        snprintf(ldBuf, sizeof(ldBuf), "LD_LIBRARY_PATH=%s", ldLibPath);

        char shellBuf[512];
        snprintf(shellBuf, sizeof(shellBuf), "SHELL=%s", bashPath);

        /* LD_PRELOAD exec wrapper for linker64 redirection */
        char preloadBuf[1024];
        snprintf(preloadBuf, sizeof(preloadBuf),
                 "LD_PRELOAD=%s/libexec_wrapper.so", ldLibPath);

        /* bug #151 (2026-07-16): this envp is used for non-interactive
         * execCommand()/agent subprocess invocation (separate from the
         * PTY/.bashrc path in shelly-pty.c + HomeInitializer.kt). Without
         * TERMINFO, ncurses-linked binaries invoked through this path
         * (e.g. less/nano/vim run via execCommand, or by a scheduled
         * agent) can't resolve even the "dumb" terminfo entry from
         * ldLibPath/terminfo, since Termux's compiled-in fallback path
         * doesn't exist on-device. ldLibPath here is the same libDir
         * LibExtractor.extractAll() extracts assets/terminfo.tar.gz into. */
        char terminfoBuf[512];
        snprintf(terminfoBuf, sizeof(terminfoBuf), "TERMINFO=%s/terminfo", ldLibPath);

        char *envp[] = {
            pathBuf,
            homeBuf,
            (char *)"TERM=dumb",
            (char *)"LANG=en_US.UTF-8",
            ldBuf,
            shellBuf,
            preloadBuf,
            terminfoBuf,
            NULL
        };

        if (chdir(homePath) != 0) { /* non-fatal */ }

        /* execve: linker64 → bash <cmdFilePath>. See the MAX_ARG_STRLEN
         * comment above fork() for why the command is staged in a file
         * instead of being passed inline via `bash -c`. No generated
         * script relies on -c semantics: nothing in lib/agent-executor.ts
         * or lib/agent-manager.ts reads $0/BASH_SOURCE at top level, no
         * positional parameters are passed, and process discovery uses
         * pidfiles (generateStopCommand), not /proc/cmdline matching. */
        char *argv[] = {
            (char *)linkerPath,
            (char *)bashPath,
            cmdFilePath,
            NULL
        };
        execve(linkerPath, argv, envp);

        /* execve failed — log errno before dying so the failure mode is
         * diagnosable from logcat (the 2026-07-21 exit-127 bug was opaque
         * precisely because this path used to say nothing). Note:
         * __android_log_print is not formally async-signal-safe, but it is
         * a last-gasp line on a path that ends in _exit(127) either way,
         * and the pre-existing child branch already calls snprintf. */
        LOGE("execve failed: errno=%d (%s) linker=%s bash=%s cmdFile=%s",
             errno, strerror(errno), linkerPath, bashPath, cmdFilePath);
        _exit(127);
    }

    /* ============ PARENT ============ */
    close(stdout_pipe[1]);
    close(stderr_pipe[1]);

    LOGI("execSubprocess: child pid=%d, cmdLen=%zu", (int)pid, strlen(command));

    /* Set non-blocking on read ends for timeout support */
    fcntl(stdout_pipe[0], F_SETFL, O_NONBLOCK);
    fcntl(stderr_pipe[0], F_SETFL, O_NONBLOCK);

    /* Read stdout and stderr with timeout */
    int timeout_sec = (timeoutMs > 0) ? (timeoutMs / 1000) : 120;
    if (timeout_sec < 1) timeout_sec = 1;

    /* Use poll() with timeout to read both pipes. Not select(): FD_SET on an
     * fd >= FD_SETSIZE (1024) is a FORTIFY abort that kills the whole app
     * process, and a long-lived Shelly process does reach fd numbers above
     * 1024 (2026-11-24 on-device SIGABRT, "FD_SET: file descriptor 1035 >=
     * FD_SETSIZE 1024", via AgentRuntime.runPlanAgent). poll() has no fd
     * number limit. */
    char *stdout_buf = NULL, *stderr_buf = NULL;
    size_t stdout_len = 0, stderr_len = 0;
    size_t stdout_cap = 4096, stderr_cap = 4096;
    stdout_buf = (char *)malloc(stdout_cap);
    stderr_buf = (char *)malloc(stderr_cap);

    time_t deadline = time(NULL) + timeout_sec;
    int stdout_eof = 0, stderr_eof = 0;
    /* bug #70 regression guard: count EAGAIN spurious-wake retries so
     * logcat can confirm the fix is live on real hardware. If we ever
     * see a stdout buffer come back empty again, the eagain counter
     * tells us whether the read loop was actually exercised or whether
     * poll fired zero times. */
    int stdout_eagain = 0, stderr_eagain = 0;
    int halt_killed = 0;

    while (!stdout_eof || !stderr_eof) {
        /* A negative fd makes poll() skip the entry (revents = 0), so a
         * stream that has hit EOF is simply left out. */
        struct pollfd pfds[2];
        pfds[0].fd = stdout_eof ? -1 : stdout_pipe[0];
        pfds[0].events = POLLIN;
        pfds[0].revents = 0;
        pfds[1].fd = stderr_eof ? -1 : stderr_pipe[0];
        pfds[1].events = POLLIN;
        pfds[1].revents = 0;

        time_t remaining = deadline - time(NULL);
        if (remaining <= 0) {
            LOGE("execSubprocess: timeout after %ds, killing process group %d", timeout_sec, (int)pid);
            if (kill(-pid, SIGKILL) != 0) {
                kill(pid, SIGKILL);
            }
            break;
        }
        if (haltable && atomic_load(&g_halt_generation) != halt_generation) {
            LOGI("execSubprocess: STOP-ALL, killing process group %d", (int)pid);
            halt_killed = 1;
            if (kill(-pid, SIGKILL) != 0) {
                kill(pid, SIGKILL);
            }
            break;
        }
        int poll_ms = (int)((remaining > 2) ? 2 : remaining) * 1000;
        if (haltable && poll_ms > HALT_POLL_MS) poll_ms = HALT_POLL_MS;

        int ret = poll(pfds, 2, poll_ms);
        if (ret < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (ret == 0) continue; /* timeout on poll, loop will check deadline */

        /* select() reported an fd readable on data, hangup and error alike,
         * and the read below then sorted out which (data / EOF / error).
         * poll() reports a closed write end as POLLHUP, possibly without
         * POLLIN, so all three must lead to the read or EOF would never be
         * seen. POLLNVAL (fd not open) made select() fail with EBADF and end
         * the loop; here it ends that stream, so poll() cannot spin on it. */
        if (pfds[0].revents & POLLNVAL) {
            LOGE("execSubprocess: stdout fd invalid (POLLNVAL)");
            stdout_eof = 1;
        }
        if (pfds[1].revents & POLLNVAL) {
            LOGE("execSubprocess: stderr fd invalid (POLLNVAL)");
            stderr_eof = 1;
        }
        int stdout_ready = (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) != 0;
        int stderr_ready = (pfds[1].revents & (POLLIN | POLLHUP | POLLERR)) != 0;

        /* Read stdout.
         *
         * bug #70: the previous version treated any `n <= 0` as EOF, which
         * misclassified EAGAIN/EWOULDBLOCK (transient empty-pipe state on a
         * non-blocking fd) as end-of-stream. On devices where the child
         * takes a beat to write before closing (common with bash + tiny
         * commands like `git status | wc -l`), the parent would read once,
         * see nothing, flag EOF, and return exitCode=0 + stdout="" while
         * the child was still mid-flight. The fix is to only flag EOF on
         * a genuine read=0 return; treat n<0 with EAGAIN/EWOULDBLOCK/EINTR
         * as "try again next poll tick".
         */
        if (!stdout_eof && stdout_ready) {
            if (stdout_len >= stdout_cap) {
                stdout_cap *= 2;
                if (stdout_cap > MAX_OUTPUT) stdout_cap = MAX_OUTPUT;
                stdout_buf = (char *)realloc(stdout_buf, stdout_cap);
            }
            ssize_t n = read(stdout_pipe[0], stdout_buf + stdout_len,
                           (stdout_cap - stdout_len > 4096) ? 4096 : stdout_cap - stdout_len);
            if (n == 0) {
                stdout_eof = 1;
            } else if (n < 0) {
                if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                    LOGE("execSubprocess: stdout read error errno=%d (%s)",
                         errno, strerror(errno));
                    stdout_eof = 1;
                } else {
                    stdout_eagain++;
                }
                /* else: spurious wake, retry on next poll tick */
            } else {
                stdout_len += n;
            }
        }

        /* Read stderr */
        if (!stderr_eof && stderr_ready) {
            if (stderr_len >= stderr_cap) {
                stderr_cap *= 2;
                if (stderr_cap > MAX_OUTPUT) stderr_cap = MAX_OUTPUT;
                stderr_buf = (char *)realloc(stderr_buf, stderr_cap);
            }
            ssize_t n = read(stderr_pipe[0], stderr_buf + stderr_len,
                           (stderr_cap - stderr_len > 4096) ? 4096 : stderr_cap - stderr_len);
            if (n == 0) {
                stderr_eof = 1;
            } else if (n < 0) {
                if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                    LOGE("execSubprocess: stderr read error errno=%d (%s)",
                         errno, strerror(errno));
                    stderr_eof = 1;
                } else {
                    stderr_eagain++;
                }
            } else {
                stderr_len += n;
            }
        }
    }

    close(stdout_pipe[0]);
    close(stderr_pipe[0]);

    /* Wait for child */
    int status = 0;
    if (haltable) {
        /* A command that closed its own stdout/stderr is still running here. */
        while (waitpid(pid, &status, WNOHANG) == 0) {
            const int halted = atomic_load(&g_halt_generation) != halt_generation;
            if (halted) halt_killed = 1;
            if ((halted || time(NULL) >= deadline) && kill(-pid, SIGKILL) != 0) {
                kill(pid, SIGKILL);
            }
            poll(NULL, 0, 20);
        }
    } else {
        waitpid(pid, &status, 0);
    }
    /* Child (and its bash) is gone — the staged command file is one-shot.
     * This is the single cleanup point for every parent path: normal exit,
     * timeout/SIGKILL (breaks the read loop above and still reaches here),
     * and read errors. Only a hard app-process death mid-exec can leak one,
     * and those land in $HOME/tmp where stale files are harmless. */
    unlink(cmdFilePath);
    int exitCode = WIFEXITED(status) ? WEXITSTATUS(status) : (WIFSIGNALED(status) ? 128 + WTERMSIG(status) : -1);

    LOGI("execSubprocess: pid=%d exited with code %d, stdout=%zu bytes (eagain=%d), stderr=%zu bytes (eagain=%d)",
         (int)pid, exitCode, stdout_len, stdout_eagain, stderr_len, stderr_eagain);

    /* Build result array: [exitCodeStr, stdout, stderr], plus "1"/"0" for
     * "STOP-ALL killed it" when haltable: the exit code cannot tell, since
     * bash may have exited 0 while a child still held the pipes. */
    jclass strClass = (*env)->FindClass(env, "java/lang/String");
    jobjectArray result = (*env)->NewObjectArray(env, haltable ? 4 : 3, strClass, NULL);

    char exitStr[16];
    snprintf(exitStr, sizeof(exitStr), "%d", exitCode);
    (*env)->SetObjectArrayElement(env, result, 0, (*env)->NewStringUTF(env, exitStr));

    /* Null-terminate before handing to NewStringUTF. Must make room first:
     * if stdout_len == stdout_cap (capacity exactly filled, which happens at
     * the 4 MiB MAX_OUTPUT ceiling), writing buf[stdout_len] would be a
     * 1-byte heap OOB. realloc to +1 if needed. */
    if (stdout_buf && stdout_len == stdout_cap) {
        char *grown = (char *)realloc(stdout_buf, stdout_cap + 1);
        if (grown) stdout_buf = grown;
        else stdout_len = stdout_cap ? stdout_cap - 1 : 0; /* fall back to truncate */
    }
    if (stderr_buf && stderr_len == stderr_cap) {
        char *grown = (char *)realloc(stderr_buf, stderr_cap + 1);
        if (grown) stderr_buf = grown;
        else stderr_len = stderr_cap ? stderr_cap - 1 : 0;
    }

    /* Create Java strings from buffers */
    jstring stdoutJ = stdout_buf ? (*env)->NewStringUTF(env, stdout_len > 0 ? (stdout_buf[stdout_len] = '\0', stdout_buf) : "") : (*env)->NewStringUTF(env, "");
    jstring stderrJ = stderr_buf ? (*env)->NewStringUTF(env, stderr_len > 0 ? (stderr_buf[stderr_len] = '\0', stderr_buf) : "") : (*env)->NewStringUTF(env, "");

    (*env)->SetObjectArrayElement(env, result, 1, stdoutJ);
    (*env)->SetObjectArrayElement(env, result, 2, stderrJ);
    if (haltable) {
        (*env)->SetObjectArrayElement(env, result, 3, (*env)->NewStringUTF(env, halt_killed ? "1" : "0"));
    }

    free(stdout_buf);
    free(stderr_buf);

    /* Release strings */
    (*env)->ReleaseStringUTFChars(env, linkerPathJ, linkerPath);
    (*env)->ReleaseStringUTFChars(env, bashPathJ,   bashPath);
    (*env)->ReleaseStringUTFChars(env, ldLibPathJ,   ldLibPath);
    (*env)->ReleaseStringUTFChars(env, homePathJ,    homePath);
    (*env)->ReleaseStringUTFChars(env, commandJ,     command);

    return result;

refused_start:
    close(stdout_pipe[0]); close(stdout_pipe[1]);
    close(stderr_pipe[0]); close(stderr_pipe[1]);
    unlink(cmdFilePath);
release_strings:
    if (linkerPath) (*env)->ReleaseStringUTFChars(env, linkerPathJ, linkerPath);
    if (bashPath)   (*env)->ReleaseStringUTFChars(env, bashPathJ,   bashPath);
    if (ldLibPath)  (*env)->ReleaseStringUTFChars(env, ldLibPathJ,  ldLibPath);
    if (homePath)   (*env)->ReleaseStringUTFChars(env, homePathJ,   homePath);
    if (command)    (*env)->ReleaseStringUTFChars(env, commandJ,    command);
    return NULL;
}

JNIEXPORT jobjectArray JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_execSubprocess(
        JNIEnv *env, jclass clazz __attribute__((unused)),
        jstring linker, jstring bash, jstring libs, jstring home, jstring command, jint timeout)
{
    return exec_subprocess(env, linker, bash, libs, home, command, timeout, NULL, NULL, 0);
}

JNIEXPORT jobjectArray JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_execSubprocessGated(
        JNIEnv *env, jclass clazz __attribute__((unused)),
        jstring linker, jstring bash, jstring libs, jstring home, jstring command, jint timeout,
        jobject monitor, jobject beforeFork)
{
    return exec_subprocess(env, linker, bash, libs, home, command, timeout, monitor, beforeFork, 0);
}

/* As execSubprocessGated, and STOP-ALL also kills it while it runs. */
JNIEXPORT jobjectArray JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_execSubprocessHaltable(
        JNIEnv *env, jclass clazz __attribute__((unused)),
        jstring linker, jstring bash, jstring libs, jstring home, jstring command, jint timeout,
        jobject monitor, jobject beforeFork)
{
    return exec_subprocess(env, linker, bash, libs, home, command, timeout, monitor, beforeFork, 1);
}

JNIEXPORT void JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_stopHaltableExecs(
        JNIEnv *env __attribute__((unused)), jclass clazz __attribute__((unused)))
{
    atomic_fetch_add(&g_halt_generation, 1);
}

/*
 * readDir(path) — list a directory directly via opendir/readdir/lstat in
 * the app process. Bug #70: shelling out to `ls` via bash+LD_PRELOAD/linker64
 * fails with exit=0 stdout=0chars on some devices (same root cause as bug
 * #36), breaking the Sidebar FILE TREE / FilesTab preview. Going through
 * plain libc syscalls from the app uid sidesteps PATH / SELinux / LD_*
 * interactions entirely.
 *
 * Output format: one line per entry, tab-delimited:
 *     NAME\tTYPE\tSIZE\n
 * where TYPE is 'd' (dir), 'f' (regular file), 'l' (symlink), '?' (other).
 * "." and ".." are skipped; callers re-add them if needed.
 *
 * Returns an empty string on any error (ENOENT, EACCES, OOM). Never throws.
 */
JNIEXPORT jstring JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_readDir(
        JNIEnv *env,
        jclass  clazz __attribute__((unused)),
        jstring pathJ)
{
    if (!pathJ) return (*env)->NewStringUTF(env, "");
    const char *path = (*env)->GetStringUTFChars(env, pathJ, NULL);
    if (!path) return (*env)->NewStringUTF(env, "");

    DIR *dir = opendir(path);
    if (!dir) {
        LOGE("readDir: opendir(%s) failed: %s", path, strerror(errno));
        (*env)->ReleaseStringUTFChars(env, pathJ, path);
        return (*env)->NewStringUTF(env, "");
    }

    size_t cap = 65536;
    size_t used = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) {
        closedir(dir);
        (*env)->ReleaseStringUTFChars(env, pathJ, path);
        return (*env)->NewStringUTF(env, "");
    }

    struct dirent *entry;
    char fullpath[4096];
    while ((entry = readdir(dir)) != NULL) {
        const char *name = entry->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;  /* skip . and .. */
        }

        /* lstat for size + type (don't follow symlinks) */
        snprintf(fullpath, sizeof(fullpath), "%s/%s", path, name);
        struct stat st;
        char type = '?';
        long long size = 0;
        if (lstat(fullpath, &st) == 0) {
            if (S_ISDIR(st.st_mode)) type = 'd';
            else if (S_ISLNK(st.st_mode)) type = 'l';
            else if (S_ISREG(st.st_mode)) type = 'f';
            size = (long long)st.st_size;
        }

        /* Grow the buffer if this line might not fit (worst-case name ~256,
         * plus type+size+delims ~32; double until it does, cap at 4 MiB). */
        size_t need = strlen(name) + 48;
        while (used + need >= cap) {
            size_t newCap = cap * 2;
            if (newCap > MAX_OUTPUT) newCap = MAX_OUTPUT;
            if (newCap <= cap) { need = 0; break; } /* hit ceiling */
            char *tmp = (char *)realloc(buf, newCap);
            if (!tmp) { need = 0; break; }
            buf = tmp;
            cap = newCap;
        }
        if (need == 0) break;

        int written = snprintf(buf + used, cap - used,
                               "%s\t%c\t%lld\n", name, type, size);
        if (written <= 0 || (size_t)written >= cap - used) break;
        used += (size_t)written;
    }

    closedir(dir);
    buf[used] = '\0';

    LOGI("readDir: %s -> %zu bytes", path, used);

    jstring result = (*env)->NewStringUTF(env, buf);
    free(buf);
    (*env)->ReleaseStringUTFChars(env, pathJ, path);
    return result;
}


/*
 * renameNoReplace — rename(2) that never replaces an existing destination:
 * renameat2(AT_FDCWD, src, AT_FDCWD, dst, RENAME_NOREPLACE). Atomic; fails
 * with EEXIST when dst is taken. Used by the MCP typed-op handoff
 * (McpTypedOpConsumer / McpHandoffMove) instead of link(2) + unlink(2):
 * SELinux denies untrusted_app the `link` permission on app_data_file, but
 * `rename` is allowed.
 *
 * Called directly as a syscall (bionic's renameat2() wrapper only exists from
 * API 30). The Kotlin caller only calls this on API 30+, where the app seccomp
 * filter allows renameat2 (bionic exposes it); below that it never reaches here.
 *
 * Returns 0 on success, otherwise the errno (positive). Never throws.
 */
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif

JNIEXPORT jint JNICALL
Java_expo_modules_terminalemulator_ShellyJNI_renameNoReplace(
        JNIEnv *env,
        jclass  clazz __attribute__((unused)),
        jstring srcJ,
        jstring dstJ)
{
#ifndef __NR_renameat2
    (void)env; (void)srcJ; (void)dstJ;
    return ENOSYS;
#else
    if (!srcJ || !dstJ) return EINVAL;
    const char *src = (*env)->GetStringUTFChars(env, srcJ, NULL);
    if (!src) return ENOMEM;
    const char *dst = (*env)->GetStringUTFChars(env, dstJ, NULL);
    if (!dst) {
        (*env)->ReleaseStringUTFChars(env, srcJ, src);
        return ENOMEM;
    }
    long rc = syscall(__NR_renameat2, AT_FDCWD, src, AT_FDCWD, dst, RENAME_NOREPLACE);
    int err = rc == 0 ? 0 : errno;
    (*env)->ReleaseStringUTFChars(env, dstJ, dst);
    (*env)->ReleaseStringUTFChars(env, srcJ, src);
    if (rc != 0 && err == 0) err = EIO;
    return err;
#endif
}
