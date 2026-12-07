package expo.modules.terminalview

import android.app.ActivityManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.widget.LinearLayout
import expo.modules.terminalview.gl.GLTerminalView
import expo.modules.terminalview.gl.GLTerminalRenderer
import com.termux.terminal.TerminalColors
import com.termux.terminal.TerminalSession
import com.termux.terminal.TextStyle
import com.termux.view.TerminalView
import com.termux.view.TerminalViewClient
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import expo.modules.terminalemulator.ShellyTerminalSession
import java.util.Collections
import java.util.WeakHashMap

/**
 * ShellyTerminalView — Direct Child Architecture
 *
 * TerminalView is added as a direct child of this ExpoView using
 * MATCH_PARENT layout. This ensures natural Android touch dispatch,
 * IME focus, and scroll handling — identical to how Termux works.
 *
 * Yoga layout passes during fold/unfold are handled by debouncing
 * the terminal resize (updateSize) so only the final stable size
 * triggers an emulator reset.
 */
class ShellyTerminalView(
    context: Context,
    appContext: AppContext
) : ExpoView(context, appContext), TerminalViewClient {

    companion object {
        private const val TAG = "ShellyTerminalView"
        private const val DEFAULT_FONT_SIZE = 14
        private const val OPAQUE_TERMINAL_BACKGROUND = -0x1000000
        private const val RESIZE_DEBOUNCE_MS = 150L

        // Terminal palette generation tracking (2026-10-06 Case File
        // white-on-beige regression). TerminalColors.COLOR_SCHEME is
        // process-global, but each TerminalEmulator snapshots it into its own
        // mCurrentColors ONLY at construction (TerminalColors()) and on an
        // explicit reset(). ShellyTerminalSession builds its emulator at PTY
        // creation (initializeWithStreams), which on cold start runs BEFORE
        // any ShellyTerminalView has received its colorScheme prop — and
        // applyThemeColors() can only reset() the emulator of a session that
        // is already attached. Previously the persisted theme happened to
        // arrive as a later prop CHANGE (default palette first, real palette
        // ~14s later while attached), masking this; once the boot theme gate
        // made the very first prop the persisted palette, the emulator kept
        // the stock dark scheme forever. Every distinct applied palette bumps
        // the generation; attach resets any emulator whose snapshot predates
        // it. Same-palette re-applies (view remounts) do not bump, so
        // program-set OSC 4 colors survive ordinary pane re-attaches.
        private var themeColorsGeneration = 0
        private var lastAppliedThemeColors: Map<String, String>? = null
        private val emulatorThemeGeneration =
            Collections.synchronizedMap(WeakHashMap<com.termux.terminal.TerminalEmulator, Int>())
        // bug #116 follow-up 5: a single tap on a pane body fires
        // showKeyboardWhenServed three times within the same frame —
        // onSingleTapUp (native), PaneSlot.handleFocusPane (RN touch
        // handler) → TerminalViewModule.focus → focusCommand, and the
        // onFocusRequested event handler in TerminalPane re-issuing
        // focus. Each invocation competes for IMM.mServedView and
        // triggers its own 80 ms postDelayed retry, producing cancel-
        // storm semantics. Collapse calls that land within this window.
        private const val SHOW_KEYBOARD_DEBOUNCE_MS = 50L

        // bug #116 follow-up 11 REMOVED 2026-04-25: WeakRef tracker
        // was part of the "explicitly clear sibling's focus to unstick
        // mServedView" design, which never worked on OneUI. The final
        // architecture hands IMM ownership to TerminalImeHostView so
        // no sibling-reference bookkeeping is needed.
        private val fallbackEditorViews: MutableSet<TerminalView> =
            Collections.newSetFromMap(WeakHashMap<TerminalView, Boolean>())

        private fun rememberFallbackEditor(tv: TerminalView) {
            synchronized(fallbackEditorViews) {
                fallbackEditorViews.add(tv)
            }
        }

        private fun forgetFallbackEditor(tv: TerminalView) {
            synchronized(fallbackEditorViews) {
                fallbackEditorViews.remove(tv)
            }
        }

        private fun clearFallbackEditorsExcept(keep: TerminalView? = null) {
            synchronized(fallbackEditorViews) {
                fallbackEditorViews.toList().forEach { tv ->
                    if (tv !== keep) {
                        tv.setImeEditorEnabled(false)
                        fallbackEditorViews.remove(tv)
                    }
                }
            }
        }
    }

    // Yoga layout gives correct full-width sizing from React Native.
    // Keyboard resize is handled via OnGlobalLayoutListener below.

    // TerminalView is a direct child of this ExpoView
    val terminalView: TerminalView = TerminalView(context, null)
    private val inputHandler = ShellyInputHandler()
    private var isViewVisible = true
    private var currentSessionId: String? = null
    private var currentShellySession: ShellyTerminalSession? = null
    private var glTerminalView: GLTerminalView? = null
    private var useGPU = false
    // Monotonic timestamp of the last showKeyboardWhenServed call —
    // used to debounce the triple-dispatch described in the companion
    // object. SystemClock.uptimeMillis() is monotonic and not affected
    // by wall-clock changes.
    private var lastShowKeyboardAtMs = 0L
    private var keyboardRequestGeneration = 0L

    // Track last synced size to avoid redundant resize calls
    private var lastSyncedCols = -1
    private var lastSyncedRows = -1

    // Debounce handler for terminal resize
    private val resizeHandler = Handler(Looper.getMainLooper())

    // Track last size to detect actual changes
    private var lastWidth = -1
    private var lastHeight = -1

    // Terminal panes stay opaque even when the app has a wallpaper. Letting
    // the native terminal become transparent exposes the React panel/wallpaper
    // layers during session attach and IME resize, which shows up as a gray
    // wash behind otherwise-empty terminal cells.
    private var transparentBackground = false

    // onOutputDelta belongs to the session rather than the view. React can
    // create a replacement native view before destroying the old one; keep
    // the exact callback identity so the old view cannot clear the replacement
    // view's newer wiring during OnViewDestroys.
    private var attachedOutputDeltaCallback: ((String) -> Unit)? = null

    // Event callbacks set by the Expo module
    // 2026-08-09 on-device QA finding (docs/superpowers/DEFERRED.md): this
    // was the same "nullable lambda never assigned by anyone" shape as
    // onBlockCompletedEvent (fixed in 51694a367) — onUrlDetectedEvent had
    // zero assignment sites in this repo, so TerminalPane.tsx's onUrlDetected
    // handler (URL tap-to-open) silently never fired for ANY url, case
    // notwithstanding. onOutputEvent/onSelectionChangedEvent/onBellEvent/
    // onTitleChangedEvent share the same unassigned shape but are left as-is:
    // TerminalPane.tsx passes onOutput={() => {}} (deliberately inert, the
    // native Canvas terminal doesn't need JS-side output text) and never
    // wires onSelectionChanged/onBell/onTitleChanged at all, so those three
    // have no JS-side consumer to reach — fixing them would be dead code.
    var onOutputEvent: ((text: String, isError: Boolean) -> Unit)? = null
    var onSelectionChangedEvent: ((text: String) -> Unit)? = null
    var onBellEvent: (() -> Unit)? = null
    var onTitleChangedEvent: ((title: String) -> Unit)? = null

    private val blockDetector = BlockDetector(
        onBlockCompleted = { block ->
            onBlockCompleted(
                mapOf(
                    "command" to block.command,
                    "output" to block.output,
                    "exitCode" to (block.exitCode ?: -1)
                )
            )
        }
    )

    private val linkDetector = LinkDetector

    init {
        setWillNotDraw(false)
        setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
        terminalView.setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
        // Cold-start gray-wash fix (2026-07-09, re-landed 2026-07-16 — the
        // original fix only ever shipped on an unmerged branch, never main):
        // when the TerminalView ends up holding Android view focus (cold-start
        // auto-refocus via focusCommand / showKeyboardFallback, before
        // TerminalImeHostView steals focus) AND the device is out of touch mode
        // (any real KeyEvent — e.g. an IME sending Enter/Backspace via
        // sendKeyEvent — exits touch mode, and that state persists across app
        // restarts), the framework paints its *default focus highlight* drawable
        // over the focused view's entire bounds: a ~16%-white translucent wash
        // that renders pure-black terminal cells as #292929. On-device pixel
        // forensics matched that blend exactly (0→41, 111→133, 243→244) over
        // precisely the TerminalView rect, while every color in the app's own
        // render path is opaque black. Tapping "fixed" it only because
        // onSingleTapUp routes focus to the hidden IME host view. Terminal
        // surfaces must be visually focus-inert (PaneSlot draws its own focus
        // ring), so disable the system decoration on both layers. API 26+.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            defaultFocusHighlightEnabled = false
            terminalView.defaultFocusHighlightEnabled = false
        }

        val padPx = (4 * context.resources.displayMetrics.density).toInt()
        terminalView.setPadding(padPx, 0, padPx, 0)

        terminalView.setTerminalViewClient(this)
        // bug #116 follow-up 8 (P2-1): assign a unique View id so IMM
        // logs distinguish panes. Before this, every TerminalView
        // reported aid=1073741824 (=0x40000000 = View.NO_ID), making
        // multi-pane focus-state logs ambiguous.
        if (terminalView.id == View.NO_ID) {
            terminalView.id = View.generateViewId()
        }
        // bug #116 final architecture (2026-04-25): hand IME ownership
        // off to TerminalImeHostView. Each TerminalView is now an
        // IME-inert surface; the host view is the only mServedView
        // candidate in the window. This eliminates the sibling-focus
        // migration that OneUI couldn't dispatch.
        terminalView.setImeEditorEnabled(false)
        terminalView.isFocusable = true
        terminalView.isFocusableInTouchMode = true
        // Attach the host view to the Activity's content root on first
        // construction. Idempotent — the host is a process-wide
        // singleton keyed by Activity.
        val imeHostAttached = TerminalImeHostView.ensureAttached(context) != null
        terminalView.setImeEditorEnabled(!imeHostAttached)
        if (imeHostAttached) {
            clearFallbackEditorsExcept(null)
            forgetFallbackEditor(terminalView)
        } else {
            rememberFallbackEditor(terminalView)
        }
        terminalView.setScrollStateListener { isScrolledUp ->
            onScrollStateChanged(mapOf("isScrolledUp" to isScrolledUp))
        }
        // Throttled scroll-activity ping (500ms) so JS can wake the Block
        // History FAB while the user reads scrollback without flooding the
        // bridge on every onScroll frame.
        terminalView.setScrollActivityListener {
            val now = android.os.SystemClock.uptimeMillis()
            if (now - lastScrollActivityEmitMs >= 500L) {
                lastScrollActivityEmitMs = now
                onScrollActivity(mapOf<String, Any>())
            }
        }

        // Add TerminalView as direct child with MATCH_PARENT
        addView(terminalView, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.MATCH_PARENT
        ))

        // Wire Ctrl+Shift+C/V clipboard handlers
        inputHandler.clipboardCopy = {
            copyToClipboardCommand()
        }
        inputHandler.clipboardPaste = { session ->
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            val text = clipboard?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()
            if (text != null) {
                val shellySession = currentShellySession
                if (shellySession?.terminalSession == session) {
                    Log.d("ShellyPaste", "clipboard shortcut via ShellyTerminalSession len=${text.length}")
                    shellySession.paste(text)
                } else {
                    Log.d("ShellyPaste", "clipboard shortcut via TerminalSession emulator len=${text.length}")
                    val emulator = session.emulator
                    if (emulator != null) {
                        emulator.paste(text)
                    } else {
                        val bytes = text.replace("\r\n", "\r").replace("\n", "\r").toByteArray(Charsets.UTF_8)
                        session.write(bytes, 0, bytes.size)
                    }
                }
                true
            } else {
                false
            }
        }

        // Request RUN_COMMAND permission at runtime (dangerous permission)
        ensureRunCommandPermission()

        // Set default font and size (convert sp to px)
        val defaultTypeface = FontManager.getTypeface(context, "jetbrains-mono")
        val defaultPx = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP, DEFAULT_FONT_SIZE.toFloat(), context.resources.displayMetrics
        ).toInt()
        terminalView.setTextSize(defaultPx)
        terminalView.setTypeface(defaultTypeface)

        // Wire block start detection for GL renderer
        blockDetector.onBlockStarted = lambda@{ command ->
            val gl = glTerminalView ?: return@lambda
            val emulator = terminalView.mEmulator ?: gl.renderer.session?.terminalSession?.emulator ?: return@lambda
            val cursorRow = emulator.getCursorRow()
            val topRow = emulator.screen.activeTranscriptRows
            val absoluteRow = topRow + cursorRow

            gl.renderer.addBlock(GLTerminalRenderer.BlockRange(
                commandStartRow = absoluteRow,
                outputStartRow = absoluteRow + 1,
                endRow = -1, exitCode = -1,
                command = command,
                isCollapsed = false, isRunning = true
            ))
        }

        Log.i(TAG, "init: TerminalView added as direct child")
    }

    // ===== Touch — prevent React Native from intercepting =====

    override fun dispatchTouchEvent(ev: MotionEvent?): Boolean {
        // Tell all parent views (including React Native's touch system)
        // to NOT intercept touch events meant for the terminal
        parent?.requestDisallowInterceptTouchEvent(true)
        return super.dispatchTouchEvent(ev)
    }

    override fun onDraw(canvas: Canvas) {
        if (!transparentBackground) {
            canvas.drawColor(OPAQUE_TERMINAL_BACKGROUND)
        }
        super.onDraw(canvas)
    }

    // ===== Layout — debounce Yoga's rapid layout passes =====

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w == 0 || h == 0) return
        applyTerminalSurface()
        if (w == lastWidth && h == lastHeight) return
        lastWidth = w
        lastHeight = h
        Log.i(TAG, "onSizeChanged: ${w}x${h} (was ${oldw}x${oldh})")
        scheduleTerminalResize()
    }

    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        val applied = super.onApplyWindowInsets(insets)
        applyTerminalSurface()
        return applied
    }

    /**
     * Debounced terminal resize. Yoga fires 3-5 layout passes during
     * fold/unfold/split transitions. Only the final stable size triggers
     * updateSize() + syncTmuxSize().
     */
    private fun scheduleTerminalResize() {
        resizeHandler.removeCallbacksAndMessages(null)
        resizeHandler.postDelayed({
            if (terminalView.width > 0 && terminalView.height > 0) {
                Log.i(TAG, "terminalResize: ${terminalView.width}x${terminalView.height}")
                applyTerminalSurface()
                terminalView.updateSize()
                terminalView.invalidate()
                glTerminalView?.requestRender()
                invalidate()
            }
        }, RESIZE_DEBOUNCE_MS)
    }

    override fun onDetachedFromWindow() {
        resizeHandler.removeCallbacksAndMessages(null)
        super.onDetachedFromWindow()
    }

    // ===== Session Management =====

    fun attachShellySession(shellySession: ShellyTerminalSession, sessionId: String) {
        clearOwnedOutputDeltaCallback()
        currentShellySession = shellySession
        currentSessionId = sessionId

        // Wire BlockDetector + link detection + JS output events to the
        // session's delta-text stream. Under the Plan B architecture PTY
        // output flows directly into the emulator via JNI — nothing else
        // feeds processTerminalOutput, so without this line Command Block
        // chrome never renders and onBlockCompleted never fires on JS.
        val outputDeltaCallback: (String) -> Unit = { text -> processTerminalOutput(text) }
        attachedOutputDeltaCallback = outputDeltaCallback
        shellySession.onOutputDelta = outputDeltaCallback

        if (useGPU && glTerminalView != null) {
            glTerminalView?.attachSession(shellySession, inputHandler)
            shellySession.onScreenUpdateCallback = {
                glTerminalView?.post { glTerminalView?.renderer?.onScreenUpdated() }
            }
        } else {
            terminalView.attachSession(shellySession.terminalSession)
            shellySession.onScreenUpdateCallback = {
                terminalView.post { terminalView.onScreenUpdated() }
            }
        }

        syncEmulatorThemeColors(shellySession)

        // Post updateSize to ensure layout is complete.
        //
        // Fix for the "new-session prompt invisible until I switch away and
        // back" bug. TWO root causes had to be addressed:
        //
        //   (1) Layout race (previous fix, retained): on a fresh splitPane
        //       the very first attachShellySession() can run before
        //       TerminalView.onLayout has fired, so .width/.height are
        //       still 0 and updateSize()+invalidate() below would silently
        //       skip. The OnLayoutChangeListener branch defers the blit
        //       until the view actually has dimensions.
        //
        //   (2) Buffer-content race (new, real cause observed on device):
        //       even when the view IS laid out, attach runs ~18ms after
        //       PTY fork — bash hasn't finished reading .bashrc and
        //       emitting PS1 yet. The emulator buffer is empty at blit
        //       time, so the screen paints blank. onScreenUpdateCallback
        //       *should* pick up the later PS1 arrival and re-invalidate,
        //       but on-device logcat showed that handoff is lossy for the
        //       very first screen write (likely a threading race between
        //       registering the callback and the PTY read loop delivering
        //       bytes). Switching panes and coming back worked because the
        //       re-attach blit ran against a now-populated buffer.
        //
        // Fix for (2): schedule follow-up invalidate() passes at 150ms,
        // 400ms, and 1000ms after attach. Bash startup on Android
        // typically completes in 100-300ms; the three passes bracket the
        // fast, normal, and slow cases without observable flicker
        // (invalidate is a no-op when the view area is already up to date).
        terminalView.post {
            if (terminalView.width > 0 && terminalView.height > 0) {
                Log.i(TAG, "attachSession.post: TerminalView=${terminalView.width}x${terminalView.height}")
                terminalView.updateSize()
                terminalView.invalidate()
                scheduleCatchupBlits()
            } else {
                Log.i(TAG, "attachSession.post: TerminalView not laid out yet (w=${terminalView.width}, h=${terminalView.height}) — deferring blit to onLayout")
                terminalView.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
                    override fun onLayoutChange(
                        v: View?, left: Int, top: Int, right: Int, bottom: Int,
                        oldLeft: Int, oldTop: Int, oldRight: Int, oldBottom: Int
                    ) {
                        val w = right - left
                        val h = bottom - top
                        if (w > 0 && h > 0) {
                            terminalView.removeOnLayoutChangeListener(this)
                            Log.i(TAG, "attachSession.onLayout: TerminalView=${w}x${h}")
                            terminalView.updateSize()
                            terminalView.invalidate()
                            scheduleCatchupBlits()
                        }
                    }
                })
            }
        }
    }

    /**
     * Re-snapshot the active palette into an emulator whose colors predate
     * the latest applied theme (see themeColorsGeneration). No-op until a
     * colorScheme prop has been applied in this process.
     */
    private fun syncEmulatorThemeColors(shellySession: ShellyTerminalSession) {
        if (lastAppliedThemeColors == null) return
        val emulator = shellySession.terminalSession.emulator ?: return
        if (emulatorThemeGeneration[emulator] == themeColorsGeneration) return
        emulator.mColors.reset()
        emulatorThemeGeneration[emulator] = themeColorsGeneration
        applyTerminalSurface()
        Log.i(TAG, "attachSession: refreshed stale emulator palette (gen=$themeColorsGeneration)")
    }

    /**
     * After the initial attach blit, schedule three follow-up invalidate()
     * passes to catch bash's PS1 emission even if it lands after attach
     * and onScreenUpdateCallback loses the first write to a threading
     * race. See the buffer-content race comment in attachShellySession.
     */
    private fun scheduleCatchupBlits() {
        val delays = longArrayOf(150, 400, 1000, 2000, 4000, 8000)
        for (d in delays) {
            terminalView.postDelayed({
                if (terminalView.width > 0 && currentShellySession != null) {
                    terminalView.invalidate()
                }
            }, d)
        }
    }

    fun detachCurrentSession() {
        currentShellySession?.onScreenUpdateCallback = null
        clearOwnedOutputDeltaCallback()
        currentShellySession = null
        currentSessionId = null
    }

    private fun clearOwnedOutputDeltaCallback() {
        val session = currentShellySession
        val callback = attachedOutputDeltaCallback
        if (session != null && callback != null && session.onOutputDelta === callback) {
            session.onOutputDelta = null
        }
        attachedOutputDeltaCallback = null
    }

    // ===== Font & Appearance =====

    fun setFontFamily(family: String) {
        val typeface = FontManager.getTypeface(context, family)
        terminalView.setTypeface(typeface)
    }

    fun setFontSizeDp(size: Int) {
        val px = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP, size.toFloat(), context.resources.displayMetrics
        ).toInt()
        terminalView.setTextSize(px)
    }

    fun setCursorShape(shape: String) {
        val emulator = terminalView.mEmulator ?: return
        val style = when (shape) {
            "underline" -> 1
            "bar" -> 2
            else -> 0
        }
        try {
            val field = emulator.javaClass.getDeclaredField("mCursorStyle")
            field.isAccessible = true
            field.setInt(emulator, style)
            terminalView.invalidate()
        } catch (e: Exception) {
            Log.w(TAG, "Could not set cursor style", e)
        }
    }

    fun setCursorBlinkEnabled(enabled: Boolean) {
        setTerminalCursorBlinkerRate(if (enabled) 500 else 0)
    }

    /**
     * "Quote to AI": JS passes the i18n'd menu label; blank/null removes the
     * selection-menu item. The tap emits onQuoteSelection with the selected
     * text and JS routes it into an AI composer draft (never auto-sent).
     */
    fun setQuoteActionLabel(label: String?) {
        if (label.isNullOrBlank()) {
            terminalView.setSelectionQuoteAction(null, null)
            return
        }
        terminalView.setSelectionQuoteAction(label) { text ->
            Log.i(TAG, "quoteSelection chars=${text.length}")
            onQuoteSelection(mapOf("text" to text))
        }
    }

    fun setTransparentBackground(enabled: Boolean) {
        transparentBackground = enabled
        applyTerminalSurface()
    }

    // ===== Minimum-contrast safeguard =====
    // See lib/terminal-contrast.ts (reference math) and
    // com.termux.view.MinimumContrast (Java port used by both renderers).
    private var minimumContrastRatio = 1f
    private var contrastBackground = 0

    fun setMinimumContrastRatio(ratio: Double) {
        minimumContrastRatio = if (ratio.isFinite() && ratio > 1.0) ratio.coerceAtMost(21.0).toFloat() else 1f
        applyContrastPolicy()
    }

    fun setContrastBackground(hex: String?) {
        val digits = hex?.trim()?.removePrefix("#")
        contrastBackground = if (digits != null && digits.length == 6) {
            try {
                (0xFF000000.toInt()) or digits.toInt(16)
            } catch (_: NumberFormatException) {
                0
            }
        } else {
            0
        }
        applyContrastPolicy()
    }

    private fun applyContrastPolicy() {
        terminalView.setContrastPolicy(minimumContrastRatio, contrastBackground)
        val ratio = minimumContrastRatio
        glTerminalView?.let { glView ->
            glView.queueEvent { glView.renderer.setMinimumContrast(ratio) }
        }
    }

    private fun applyTerminalSurface() {
        if (!transparentBackground) {
            applyOpaqueTerminalSurface()
            return
        }

        setWillNotDraw(false)
        setBackgroundColor(Color.TRANSPARENT)
        terminalView.setBackgroundColor(Color.TRANSPARENT)
        terminalView.setTransparentBackground(true)
        // Keep the shared palette slots deterministic in transparent mode
        // too, mirroring applyOpaqueTerminalSurface(). These writes are
        // inert for cell painting while transparent (TerminalRenderer skips
        // default-background AND indexed-black runs, and forces the opaque
        // constant for default-bg runs when opaque), but without them the
        // process-global COLOR_SCHEME.mDefaultColors / this emulator's
        // mCurrentColors[0]/[COLOR_INDEX_BACKGROUND] carry whatever the last
        // theme apply or mode toggle left behind — any future palette read
        // (OSC 10/11 reports, GL snapshot copies, new render paths) would
        // observe toggle-history-dependent values instead of the documented
        // opaque-black policy.
        TerminalColors.COLOR_SCHEME.mDefaultColors[0] = OPAQUE_TERMINAL_BACKGROUND
        TerminalColors.COLOR_SCHEME.mDefaultColors[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
        terminalView.mEmulator?.mColors?.mCurrentColors?.let { colors ->
            colors[0] = OPAQUE_TERMINAL_BACKGROUND
            colors[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
        }
        val colorsForGl = (terminalView.mEmulator?.mColors?.mCurrentColors ?: TerminalColors.COLOR_SCHEME.mDefaultColors).copyOf()
        glTerminalView?.let { glView ->
            // GLSurfaceView transparency does not reliably reveal RN wallpaper
            // content beneath it. Keep GPU terminals opaque until the GL
            // compositor path is verified on-device.
            colorsForGl[0] = OPAQUE_TERMINAL_BACKGROUND
            colorsForGl[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
            glView.alpha = 1f
            glView.setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
            glView.setTransparentBackground(false)
            glView.queueEvent {
                glView.renderer.updateAnsiColors(colorsForGl)
            }
        }
        terminalView.invalidate()
        invalidate()
    }

    private fun applyOpaqueTerminalSurface() {
        transparentBackground = false
        alpha = 1f
        terminalView.alpha = 1f
        setWillNotDraw(false)
        TerminalColors.COLOR_SCHEME.mDefaultColors[0] = OPAQUE_TERMINAL_BACKGROUND
        TerminalColors.COLOR_SCHEME.mDefaultColors[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
        terminalView.mEmulator?.mColors?.mCurrentColors?.let { colors ->
            colors[0] = OPAQUE_TERMINAL_BACKGROUND
            colors[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
        }
        setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
        terminalView.setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
        terminalView.setTransparentBackground(false)
        val colorsForGl = (terminalView.mEmulator?.mColors?.mCurrentColors ?: TerminalColors.COLOR_SCHEME.mDefaultColors).copyOf()
        glTerminalView?.let { glView ->
            glView.alpha = 1f
            glView.setBackgroundColor(OPAQUE_TERMINAL_BACKGROUND)
            glView.queueEvent {
                glView.renderer.updateAnsiColors(colorsForGl)
            }
        }
        terminalView.invalidate()
        // GPU path (when gpuRendering=true): keep the GLSurfaceView and
        // renderer clearColor opaque black as well.
        glTerminalView?.setTransparentBackground(false)
        invalidate()
    }

    /**
     * Apply a terminal color theme. Expects a map with keys:
     * color0-color15 (ANSI 16), foreground, background, cursor.
     * Values are hex color strings like "#FF5555".
     */
    fun applyThemeColors(colors: Map<String, String>) {
        try {
            val props = java.util.Properties()
            for ((key, value) in colors) {
                // Convert "#RRGGBB" to "rgb:RR/GG/BB" format expected by TerminalColorScheme
                val hex = value.removePrefix("#")
                if (hex.length == 6) {
                    val r = hex.substring(0, 2)
                    val g = hex.substring(2, 4)
                    val b = hex.substring(4, 6)
                    props.setProperty(key, "rgb:$r/$g/$b")
                }
            }
            if (colors != lastAppliedThemeColors) {
                lastAppliedThemeColors = HashMap(colors)
                themeColorsGeneration++
            }
            TerminalColors.COLOR_SCHEME.updateWith(props)
            // Force the background slots back to the opaque-black policy
            // regardless of what the theme map carried. This runs on every
            // theme (re)apply — including while transparent mode is active —
            // which is safe because cell painting never consults these slots
            // for background in either mode: TerminalRenderer skips
            // default-bg/indexed-black runs when transparent and paints the
            // literal opaque constant when opaque. applyTerminalSurface()
            // below then re-asserts the mode-appropriate view/palette state
            // after the reset() wipes mCurrentColors back to these defaults.
            TerminalColors.COLOR_SCHEME.mDefaultColors[0] = OPAQUE_TERMINAL_BACKGROUND
            TerminalColors.COLOR_SCHEME.mDefaultColors[TextStyle.COLOR_INDEX_BACKGROUND] = OPAQUE_TERMINAL_BACKGROUND
            // Reset current session colors to apply the new scheme
            terminalView.mEmulator?.let { emulator ->
                emulator.mColors.reset()
                emulatorThemeGeneration[emulator] = themeColorsGeneration
            }
            applyTerminalSurface()
            Log.i(TAG, "applyThemeColors: applied ${colors.size} colors (gen=$themeColorsGeneration)")
        } catch (e: Exception) {
            Log.w(TAG, "applyThemeColors failed", e)
        }
    }

    // ===== Visibility / Focus =====

    override fun onVisibilityChanged(changedView: View, visibility: Int) {
        super.onVisibilityChanged(changedView, visibility)
        isViewVisible = (visibility == View.VISIBLE)
        applyTerminalSurface()
        if (!isViewVisible) {
            setTerminalCursorBlinkerRate(0)
        }
    }

    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        super.onWindowFocusChanged(hasWindowFocus)
        isViewVisible = hasWindowFocus
        applyTerminalSurface()
    }

    // ===== Output Processing =====

    fun processTerminalOutput(text: String) {
        blockDetector.processOutput(text)
        val links = linkDetector.detect(text)
        for (link in links) {
            onUrlDetected(mapOf("url" to link.text, "type" to link.type.name))
        }
        onOutputEvent?.invoke(text, false)
    }

    // ===== Cleanup =====

    fun destroy() {
        resizeHandler.removeCallbacksAndMessages(null)
        blockDetector.destroy()
        inputHandler.resetModifiers()
        detachCurrentSession()
        keyboardRequestGeneration++
        forgetFallbackEditor(terminalView)
        terminalView.setImeEditorEnabled(false)
        // bug #116 final architecture: ensure the IME host un-binds
        // from this terminal so subsequent pane-tab switches don't
        // land on a destroyed reference. The host is shared across
        // the Activity; unbindIfActive no-ops if another pane is
        // already the active terminal.
        try {
            TerminalImeHostView.unbindIfActive(terminalView)
        } catch (_: Throwable) { /* best-effort; do not fail teardown */ }
    }

    fun setGpuRendering(enabled: Boolean) {
        if (enabled == useGPU) return
        useGPU = enabled && checkGLES30Support()

        if (useGPU) {
            if (glTerminalView == null) {
                glTerminalView = GLTerminalView(context).apply {
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                }
                addView(glTerminalView)
                applyContrastPolicy()
            }
            terminalView.visibility = View.GONE
            glTerminalView?.visibility = View.VISIBLE

            currentShellySession?.let { session ->
                glTerminalView?.attachSession(session, inputHandler)
            }

            glTerminalView?.onBlockLongPressEvent = { command, startRow, endRow, exitCode ->
                onBlockLongPress(mapOf(
                    "command" to command,
                    "startRow" to startRow,
                    "endRow" to endRow,
                    "exitCode" to exitCode
                ))
            }
        } else {
            terminalView.visibility = View.VISIBLE
            glTerminalView?.visibility = View.GONE
        }
        applyTerminalSurface()
    }

    private fun checkGLES30Support(): Boolean {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        return (am?.deviceConfigurationInfo?.reqGlEsVersion ?: 0) >= 0x30000
    }

    // ===== View Commands =====

    fun scrollToBottomCommand() {
        terminalView.mEmulator ?: return
        terminalView.setTopRow(0)
        terminalView.invalidate()
    }

    fun scrollToTopCommand() {
        val emulator = terminalView.mEmulator ?: return
        terminalView.setTopRow(-(emulator.screen.activeTranscriptRows))
        terminalView.invalidate()
    }

    fun selectAllCommand() {}

    fun clearSelectionCommand() {
        terminalView.stopTextSelectionMode()
    }

    fun getSelectedTextCommand(): String? = terminalView.getSelectedText()

    fun copyToClipboardCommand(): Boolean {
        val text = terminalView.getSelectedText() ?: return false
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            ?: return false
        clipboard.setPrimaryClip(ClipData.newPlainText("Terminal", text))
        terminalView.stopTextSelectionMode()
        return true
    }

    fun focusCommand() {
        terminalView.isFocusable = true
        terminalView.isFocusableInTouchMode = true
        terminalView.requestFocusFromTouch()
        showKeyboardWhenServed("focusCommand")
    }

    private fun showKeyboardWhenServed(reason: String) {
        // Debounce: collapse the triple-dispatch (native tap +
        // PaneSlot focus handler + onFocusRequested event) into one
        // IMM rebind per gesture.
        val nowMs = android.os.SystemClock.uptimeMillis()
        if (
            TerminalImeHostView.isActiveTerminal(terminalView) &&
            nowMs - lastShowKeyboardAtMs < SHOW_KEYBOARD_DEBOUNCE_MS
        ) {
            Log.i(TAG, "$reason.showKeyboard.debounced deltaMs=${nowMs - lastShowKeyboardAtMs}")
            return
        }

        // bug #116 final architecture: point the single imeHost at
        // this pane's terminal and ask IMM to rebuild the input
        // connection. Because the host view is the ONLY IME editor
        // in the window, mServedView never migrates between siblings
        // and the OneUI stuck-sibling bug can't trigger. The old
        // 80 ms hide+show retry ladder is no longer needed.
        val requestGeneration = ++keyboardRequestGeneration
        val host = TerminalImeHostView.ensureAttached(context)
        if (host != null) {
            clearFallbackEditorsExcept(null)
            forgetFallbackEditor(terminalView)
            terminalView.setImeEditorEnabled(false)
            TerminalImeHostView.bindToTerminal(terminalView)
            val shown = TerminalImeHostView.showKeyboard(reason)
            lastShowKeyboardAtMs = android.os.SystemClock.uptimeMillis()
            Log.i(TAG, "$reason.showKeyboard host shown=$shown viewHash=${System.identityHashCode(terminalView)}")
            if (shown) return
            terminalView.postDelayed({
                if (requestGeneration != keyboardRequestGeneration) {
                    Log.i(TAG, "$reason.showKeyboard hostRetry stale generation")
                    return@postDelayed
                }
                if (!TerminalImeHostView.isActiveTerminal(terminalView)) {
                    Log.i(TAG, "$reason.showKeyboard hostRetry stale activeTerminal")
                    return@postDelayed
                }
                TerminalImeHostView.bindToTerminal(terminalView)
                val retryShown = TerminalImeHostView.showKeyboard("$reason.retry")
                Log.i(TAG, "$reason.showKeyboard hostRetry shown=$retryShown")
                if (!retryShown) showKeyboardFallback(reason, requestGeneration)
            }, 80)
            return
        }

        showKeyboardFallback(reason, requestGeneration)
    }

    private fun showKeyboardFallback(reason: String, requestGeneration: Long) {
        if (requestGeneration != keyboardRequestGeneration) {
            Log.i(TAG, "$reason.showKeyboard fallback stale generation")
            return
        }
        // Fallback: if the shared host is stale or IMM refuses it after
        // install/activity recreation, keep this pane as a normal text
        // editor so there is always at least one valid InputConnection.
        clearFallbackEditorsExcept(terminalView)
        rememberFallbackEditor(terminalView)
        terminalView.setImeEditorEnabled(true)
        terminalView.requestFocusFromTouch()
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.restartInput(terminalView)
        val fallbackShown = imm?.showSoftInput(terminalView, InputMethodManager.SHOW_IMPLICIT) ?: false
        if (!fallbackShown) {
            terminalView.postDelayed({
                if (requestGeneration != keyboardRequestGeneration) {
                    Log.i(TAG, "$reason.showKeyboard fallbackRetry stale generation")
                    return@postDelayed
                }
                if (!terminalView.hasFocus() && !TerminalImeHostView.isActiveTerminal(terminalView)) {
                    Log.i(TAG, "$reason.showKeyboard fallbackRetry stale focus")
                    return@postDelayed
                }
                clearFallbackEditorsExcept(terminalView)
                rememberFallbackEditor(terminalView)
                terminalView.requestFocusFromTouch()
                val retryImm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                retryImm?.restartInput(terminalView)
                val retryShown = retryImm?.showSoftInput(terminalView, InputMethodManager.SHOW_IMPLICIT) ?: false
                Log.i(TAG, "$reason.showKeyboard fallbackRetry shown=$retryShown")
            }, 80)
        }
        lastShowKeyboardAtMs = android.os.SystemClock.uptimeMillis()
        Log.i(TAG, "$reason.showKeyboard fallback shown=$fallbackShown viewHash=${System.identityHashCode(terminalView)}")
    }

    fun scrollToRowCommand(row: Int) {
        glTerminalView?.scrollToRow(row) ?: run {
            terminalView.setTopRow(-row)
            terminalView.invalidate()
        }
    }

    fun refreshScreenCommand() {
        applyTerminalSurface()
        if (useGPU && glTerminalView != null) {
            glTerminalView?.post { glTerminalView?.renderer?.onScreenUpdated() }
        } else {
            terminalView.post {
                terminalView.onScreenUpdated()
                terminalView.invalidate()
            }
        }
    }

    // ===== TerminalViewClient Implementation =====

    override fun onScale(scale: Float): Float = scale.coerceIn(0.5f, 2.0f)

    override fun onSingleTapUp(e: MotionEvent) {
        // bug #116 final architecture (2026-04-25): the
        // TerminalImeHostView owns IMM's mServedView for the whole
        // Activity. Per-pane focus gymnastics are no longer needed —
        // we just bind the host to this pane's terminal and ask IMM
        // to rebuild the IC. Termux's upstream onSingleTapUp already
        // ran requestFocus() on our TerminalView before this handler
        // runs; that focus state still matters for gesture routing
        // within this view (e.g., touch selection) but IMM is
        // unaffected by cross-pane focus changes in this design.
        val sid = currentSessionId ?: ""
        Log.i(TAG, "onSingleTapUp sess=$sid viewHash=${System.identityHashCode(terminalView)}")
        showKeyboardWhenServed("onSingleTapUp")
        onFocusRequested(mapOf("sessionId" to sid))
    }

    // Bug: Samsung / Gboard soft keyboards fire KEYCODE_BACK when the
    // user taps the "hide keyboard" button. When this mapping was true,
    // BACK turned into ESC and reached the PTY — gemini exited with
    // "escape was pressed", vim popped out of insert mode, any REPL
    // doing ESC-bracket-seq parsing saw a bare ESC and cancelled.
    // Users have a dedicated Esc button on CommandKeyBar for intentional
    // ESC, so disabling this mapping is net-positive UX: hide-keyboard
    // just hides the keyboard like everywhere else in Android.
    override fun shouldBackButtonBeMappedToEscape(): Boolean = false
    // Keep char-based input OFF so TerminalView picks the
    // TYPE_CLASS_TEXT | NO_SUGGESTIONS branch and the IME composing path
    // stays alive: Gboard shows its conversion candidate strip and CJK
    // users confirm a conversion before it is committed to the PTY.
    // The char-based branch sets TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
    // which makes Gboard treat the field as a password box and suppress
    // the candidate strip entirely (round-1 fix for the tap-to-flush
    // symptom, reverted after on-device verification on build 3361).
    // The tap-to-flush / Enter-loss defects are fixed in the connection
    // itself: commitText("\n") and sendKeyEvent(ENTER) flush the
    // composing run via finishComposingText() before sending CR.
    override fun shouldEnforceCharBasedInput(): Boolean = false
    override fun shouldUseCtrlSpaceWorkaround(): Boolean = false
    override fun isTerminalViewSelected(): Boolean =
        terminalView.hasFocus() || TerminalImeHostView.isActiveTerminal(terminalView)

    override fun copyModeChanged(copyMode: Boolean) {
        // Lets JS hide overlays (Block History FAB) while the native
        // long-press selection handles / action menu are up.
        if (copyMode != selectionModeActive) {
            selectionModeActive = copyMode
            onSelectionModeChanged(mapOf("active" to copyMode))
        }
        if (copyMode) {
            terminalView.getSelectedText()?.let { onSelectionChangedEvent?.invoke(it) }
        }
    }

    override fun onKeyDown(keyCode: Int, e: KeyEvent, session: TerminalSession): Boolean =
        inputHandler.onKeyDown(keyCode, e, session)

    override fun onKeyUp(keyCode: Int, e: KeyEvent): Boolean =
        inputHandler.onKeyUp(keyCode, e)

    override fun onLongPress(event: MotionEvent): Boolean = false

    override fun readControlKey(): Boolean = inputHandler.ctrlDown
    override fun readAltKey(): Boolean = inputHandler.altDown
    // PC-terminal mode: never force-uppercase input through readShiftKey.
    // The previous implementation returned inputHandler.shiftDown, which
    // could latch on and cause every character to be uppercased inside
    // TerminalView.sendTextToTerminal (line ~495, `codePoint =
    // Character.toUpperCase(codePoint)`). Hardware Shift still works —
    // KeyEvent.isShiftPressed() is read directly at line ~923 of
    // TerminalView and carries the real per-event meta state. IMEs are
    // responsible for sending already-uppercased characters via commitText
    // when the user hits the shifted variant.
    override fun readShiftKey(): Boolean = false
    override fun readFnKey(): Boolean = inputHandler.fnDown

    override fun onCodePoint(codePoint: Int, ctrlDown: Boolean, session: TerminalSession): Boolean =
        inputHandler.onCodePoint(codePoint, ctrlDown || inputHandler.ctrlDown, session)

    // Expo EventDispatchers — emit to JS
    private val onResize by EventDispatcher()
    private val onScrollStateChanged by EventDispatcher()
    private val onScrollActivity by EventDispatcher()
    private val onSelectionModeChanged by EventDispatcher()
    private var lastScrollActivityEmitMs = 0L
    private var selectionModeActive = false
    private val onBlockLongPress by EventDispatcher()
    private val onBlockCompleted by EventDispatcher()
    // 2026-08-09 on-device QA finding (docs/superpowers/DEFERRED.md): the
    // "onUrlDetected" wire-format string was already registered in
    // TerminalViewModule.kt's Events(...) and TerminalPane.tsx was already
    // listening — only this native dispatch side was missing, so URL
    // tap-to-open never fired for any URL, case-sensitivity notwithstanding.
    private val onUrlDetected by EventDispatcher()
    // bug #116 follow-up: RN's onTouchStart on the parent <View> never fires
    // for taps inside the terminal body because TerminalView calls
    // requestDisallowInterceptTouchEvent(true). So `handleFocusPane` in
    // PaneSlot only ran for header/tab taps, leaving body taps with stale
    // per-pane focus. This event lets JS learn a pane was tapped and run
    // the same 4-store handoff regardless of which region was touched.
    private val onFocusRequested by EventDispatcher()
    // "Quote to AI" selection-menu action (see setQuoteActionLabel).
    private val onQuoteSelection by EventDispatcher()

    /**
     * Called by TerminalView when the emulator is (re)set after updateSize().
     * Sends resize command directly to pty-helper via Unix Domain Socket.
     */
    override fun onEmulatorSet() {
        applyTerminalSurface()
        val emulator = terminalView.mEmulator ?: return
        val cols = emulator.mColumns
        val rows = emulator.mRows
        Log.i(TAG, "onEmulatorSet: cols=$cols, rows=$rows, view=${terminalView.width}x${terminalView.height}")

        // Skip if size hasn't changed
        if (cols == lastSyncedCols && rows == lastSyncedRows) return
        lastSyncedCols = cols
        lastSyncedRows = rows

        // Direct PTY resize via JNI ioctl(TIOCSWINSZ)
        currentShellySession?.resize(rows, cols)
        onResize(mapOf("cols" to cols, "rows" to rows))
    }

    // ===== Permissions =====

    private fun ensureRunCommandPermission() {
        val perm = "com.termux.permission.RUN_COMMAND"
        val activity = (context as? android.app.Activity)
            ?: (context as? android.content.ContextWrapper)?.baseContext as? android.app.Activity
            ?: return
        if (androidx.core.content.ContextCompat.checkSelfPermission(context, perm)
            != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            Log.w(TAG, "RUN_COMMAND permission not granted, requesting...")
            androidx.core.app.ActivityCompat.requestPermissions(activity, arrayOf(perm), 9999)
        }
    }

    // ===== Logging =====

    override fun logError(tag: String, message: String) { Log.e(tag, message) }
    override fun logWarn(tag: String, message: String) { Log.w(tag, message) }
    override fun logInfo(tag: String, message: String) { Log.i(tag, message) }
    override fun logDebug(tag: String, message: String) { Log.d(tag, message) }
    override fun logVerbose(tag: String, message: String) { Log.v(tag, message) }
    override fun logStackTraceWithMessage(tag: String, message: String, e: Exception) { Log.e(tag, message, e) }
    override fun logStackTrace(tag: String, e: Exception) { Log.e(tag, "Exception", e) }

    // ===== Cursor blinker helper =====

    private fun setTerminalCursorBlinkerRate(rate: Int) {
        try {
            val field = TerminalView::class.java.getDeclaredField("mTerminalCursorBlinkerRate")
            field.isAccessible = true
            field.setInt(terminalView, rate)
        } catch (e: Exception) {
            Log.w(TAG, "Could not set cursor blink rate", e)
        }
    }
}
