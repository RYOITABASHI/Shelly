// @ts-expect-error — expo-modules-core types not exposed by pnpm hoisting; runtime resolves fine
import { NativeModule, requireNativeModule } from 'expo-modules-core';

export interface SessionConfig {
  sessionId: string;
  rows?: number;
  cols?: number;
  /**
   * Front agent: 'agy' | 'claude' for the primary session's fresh fork at
   * app start only (lib/front-agent.ts). Native allowlists it and exports
   * SHELLY_FRONT_AGENT to that one bash, whose .bashrc starts the
   * interactive TUI. Ignored when the session is resumed.
   */
  frontAgent?: 'agy' | 'claude';
}

export interface OnDeviceSttNativeStatus {
  available: boolean;
  /** installed | pending | downloadable | unsupported | unknown */
  languageStatus: string;
  reason?: string;
  sdkInt?: number;
  language?: string;
  micPermission?: boolean;
}

/** Real IME window inset snapshot (px, relative to the window bottom). */
export interface ImeInsetsSnapshot {
  available: boolean;
  visible?: boolean;
  imeBottomPx?: number;
  navBottomPx?: number;
  density?: number;
}

declare class TerminalEmulatorModuleType extends NativeModule {
  /** Starts forwarding ime WindowInsets changes as `onImeInsets` events; resolves with the current snapshot. */
  watchImeInsets(): Promise<ImeInsetsSnapshot>;
  /** Current ime WindowInsets snapshot (polling fallback). */
  getImeInsets(): Promise<ImeInsetsSnapshot>;
  createSession(config: SessionConfig): Promise<{ sessionId: string; resumed: boolean }>;
  destroySession(sessionId: string): Promise<void>;
  writeToSession(sessionId: string, data: string): Promise<void>;
  interruptSession(sessionId: string): Promise<number>;
  sendKeyEvent(sessionId: string, keyCode: number, modifiers: number): Promise<void>;
  resizeSession(sessionId: string, rows: number, cols: number): Promise<void>;
  isSessionAlive(sessionId: string): Promise<boolean>;
  hasEmulator(sessionId: string): Promise<boolean>;
  getTranscriptText(sessionId: string, maxLines: number): Promise<string>;
  getScreenText(sessionId: string): Promise<string>;
  writeToEmulator(sessionId: string, text: string): Promise<void>;
  getSessionTitle(sessionId: string): Promise<string>;
  startSessionService(): Promise<void>;
  stopSessionService(): Promise<void>;
  updateSessionNotification(info: string): Promise<void>;
  runAgent(agentId: string): Promise<void>;
  runLocalPlanAgent(agentId: string, planText: string): Promise<void>;
  /** Emits "onAgentKeepAliveTick" every second from a native thread until
   *  stopped or timed out (lib/agent-keepalive.ts). */
  startAgentKeepAlive?(timeoutMs: number): Promise<void>;
  stopAgentKeepAlive?(): Promise<void>;
  isIgnoringBatteryOptimizations(): Promise<boolean>;
  requestBatteryOptimizationExemption(): Promise<void>;
  /** P1-B: Android 12+ SCHEDULE_EXACT_ALARM special-app-access check
   *  (AlarmManager.canScheduleExactAlarms()). Always true below API 31, where
   *  the permission doesn't gate setExactAndAllowWhileIdle. */
  canScheduleExactAlarms(): Promise<boolean>;
  /** P1-B: opens Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM so the user can
   *  grant exact-alarm scheduling. No-op when already granted or API < 31. */
  requestScheduleExactAlarm(): Promise<void>;
  /** bug #92: Android 11+ MANAGE_EXTERNAL_STORAGE gate — true on < API 30 since legacy perms cover /sdcard. */
  hasAllFilesAccess(): Promise<boolean>;
  /** bug #92: Fires the per-package all-files-access settings intent. No-op when already granted or API < 30. */
  requestAllFilesAccess(): Promise<void>;
  /** NOTIFY-001 Increment 0: OS-level "Notification access" special permission check (Settings.Secure.ENABLED_NOTIFICATION_LISTENERS). */
  hasNotificationListenerAccess(): Promise<boolean>;
  /** NOTIFY-001 Increment 0: opens Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS so the user can grant notification-listener access. */
  requestNotificationListenerAccess(): Promise<void>;
  /** NOTIFY-001 Increment 2: reads Shelly's own dormant flag (SharedPreferences, default false) gating the notification-trigger feature. */
  getNotificationTriggerEnabled(): Promise<boolean>;
  /** NOTIFY-001 Increment 2: writes Shelly's own dormant flag gating the notification-trigger feature. */
  setNotificationTriggerEnabled(enabled: boolean): Promise<void>;
  /** Independent, default-off native gate for sending notification replies. */
  getNotificationReplyEnabled(): Promise<boolean>;
  /**
   * "Keep ChatGPT connected" (CodexRemoteHost.kt): the Keystore-HMAC'd native
   * switch behind settings.codexRemoteAutostart. The shell can only turn it off
   * (`shelly codex autostart off`).
   */
  getCodexRemoteAutostart(): Promise<CodexRemoteAutostartStatus | null>;
  /**
   * The only way to turn it on (call after an in-app confirmation). Refused
   * while STOP-ALL is active; off also stops a running host.
   */
  setCodexRemoteAutostart(enabled: boolean): Promise<CodexRemoteAutostartStatus | null>;
  /**
   * Sign-out: turns the switch off, stops the tracked host AND sweeps every
   * same-uid `remote-control` process (like the notification's Disconnect).
   * Optional so an older native build without it is detected, not crashed.
   */
  disconnectCodexRemoteForSignOut?(): Promise<
    (CodexRemoteAutostartStatus & { remainingRemoteControlProcesses: number }) | null
  >;
  /** Re-run the Codex remote-control supervisor now (STOP-ALL / resume). */
  wakeCodexRemoteHost(): Promise<void>;
  /** Reconcile supervised services after Resume clears STOP-ALL. */
  reconcileManagedServicesAfterResume?(): Promise<void>;
  /**
   * "MCP: Run without approval" (McpSkipApprovalStore.kt): the Keystore-HMAC'd
   * native switch behind settings.mcpSkipApproval. Optional so an older native
   * build reads as off.
   */
  getMcpSkipApproval?(): Promise<boolean>;
  /**
   * ON only from the Settings toggle (lib/mcp-skip-approval.ts); OFF from
   * anywhere, with a short reason for logcat. Resolves the verified state.
   */
  setMcpSkipApproval?(enabled: boolean, reason?: string | null): Promise<boolean>;
  /** JSON of the headless MCP run_command windows and agent requests (McpNativeIngress.kt). */
  getMcpNativeIngress?(): Promise<string>;
  /** "Skip all approvals" (ApproveAllStore.kt, Keystore-HMAC'd); the setting only mirrors it. */
  getApproveAllWithoutAsking?(): Promise<boolean>;
  /** ON only from the Settings toggle (lib/approve-all-without-asking.ts); refused while STOP-ALL. Resolves the verified state. */
  setApproveAllWithoutAsking?(enabled: boolean, reason?: string | null): Promise<boolean>;
  /** The master switch's decision token (ApprovalSwitchCore generation), or null when off / STOP-ALL. */
  getApproveAllToken?(): Promise<string | null>;
  /** Master-switch accept of an escalation; native re-checks switch, `.halted` and token under its lock. False = not written. */
  resolveApproveAllEscalation?(runId: string, reqId: string, requestSha256: string, actionNonce: string, token: string): Promise<boolean>;
  /** Master-switch accept of a per-run action (same re-check). False = not written. */
  resolveApproveAllAction?(runId: string, requestSha256: string, actionNonce: string, token: string): Promise<boolean>;
  /** Is the master-switch token still current (before RN fires an intent)? */
  checkApproveAllToken?(token: string): Promise<boolean>;
  /** STOP-ALL. An empty failure list acknowledges native latch, drains and cleanup. */
  haltIngress(agentIds: string[]): Promise<string[]>;
  resumeIngress(): Promise<void>;
  ingressInstallGate(callId: string): Promise<'stop_all_active' | 'revoked' | 'expired' | null>;
  ingressHandoffLive(callId: string): Promise<boolean>;
  completeIngressHandoff(callId: string, body: string): Promise<boolean>;
  attachIngressPresentation(callId: string, deadline: number): Promise<string | null>;
  bringMcpApprovalToForeground(waitUntilMs: number): Promise<string>;
  setNotificationReplyEnabled(enabled: boolean): Promise<void>;
  sendNotificationReply(packageName: string, replyText: string): Promise<boolean>;
  findDmPairingCandidates(code: string): Promise<Array<{
    packageName: string;
    notificationId: number;
    notificationTag: string | null;
    shortcutId: string | null;
    title: string;
    textPreview: string;
  }>>;
  sendPairedDmReply(dmPairingId: string, replyText: string): Promise<boolean>;
  postDmReplyTestNotification(): Promise<boolean>;
  getDmReplyTestResult(): Promise<{ receivedText: string | null; receivedAtMs: number | null }>;
  clearDmReplyTestResult(): Promise<void>;
  testExecve(): Promise<{ success: boolean; result?: string; error?: string }>;
  scheduleAgent(agentId: string, intervalMs: number, triggerAtMs: number, cron?: string | null): Promise<void>;
  cancelAgent(agentId: string): Promise<void>;
  /** Ask TerminalSessionService for a catch-up reconcile of every recurring
   *  schedule (AgentAlarmScheduler.reconcile): a due, unrun occurrence inside
   *  its catch-up window runs late through the normal ACTION_RUN_AGENT gates;
   *  older ones are recorded as missed and re-armed. Resolves true when the
   *  service start was accepted. Optional: absent on builds without it. */
  reconcileAgentSchedules?(): Promise<boolean>;
  /** `lane: 'long'` is for the CLI installer only; everything else runs one at a time. See ExecLanes. */
  execCommand(command: string, timeoutMs?: number, lane?: 'long', ingressCallId?: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readDir(path: string): Promise<string>;
  getHomeDir(): Promise<string>;
  getAppVersionInfo(): Promise<{ packageName: string; versionName: string; versionCode: number }>;
  /** Active network is unmetered Wi-Fi or Ethernet. Optional: older native builds lack it. */
  isNetworkUnmetered?(): Promise<boolean>;
  installApk(apkPath: string): Promise<void>;
  stageInstallGeneration(): number;
  refreshStageInstallResultMirror?(): Promise<boolean>;
  invalidateStageInstalls?(clearLastResult?: boolean): boolean;
  resolveStageInstallPath(apkPath: string, deadlineMs: number): Promise<
    { path: string; sha256: string } | { error: string; code?: 'timeout' }
  >;
  stageInstallApk(apkPath: string, approvedSha256: string, expectedSha256: string | null, deadlineMs: number, generation: number, callId?: string): Promise<
    { sessionId: number; packageName?: string; versionCode?: number } |
    { error: string; code?: 'digest_changed' | 'timeout' | 'revoked' | 'stop_all_active' | 'expired' }
  >;
  getStageInstallResult(sessionId: number, waitMs?: number): Promise<
    | { status: 'pending' }
    | { status: 'success' | 'user_action_required'; at: number }
    | { status: 'failure'; statusCode: number; message: string; at: number }
  >;
  getLastStageInstallResult?(): Promise<
    | { status: 'none' }
    | { status: 'success'; at: number; sessionId?: number }
    | { status: 'failure'; statusCode: number; message: string; at: number; sessionId?: number }
  >;
  /** Toggle FLAG_SECURE on the activity window (no screenshots / recents thumbnail). Optional: older native builds lack it. */
  setWindowSecure?(secure: boolean): Promise<boolean>;
  /**
   * Signer certificates (lowercase hex SHA-256 of the DER cert) of a
   * downloaded APK and of the installed app. Used by the updater to detect a
   * signing-key change (see lib/apk-signer-check.ts). Optional: older native
   * builds lack it.
   */
  getApkSignerInfo?(apkPath: string): Promise<{
    apkPackageName: string;
    apkSigners: string[];
    /** v3 proof-of-rotation lineage of the APK, oldest first (API 28+, single signer). */
    apkSignerHistory?: string[];
    installedSigners: string[];
    installedSignerHistory?: string[];
  }>;
  /** getExternalFilesDir(DIRECTORY_DOWNLOADS) absolute path; user-aware (e.g. /storage/emulated/95/... for a Dual Messenger clone). */
  getApkDownloadDir?(): Promise<string>;
  enqueueApkDownload(url: string, downloadSubdir: string, fileName: string): Promise<{ downloadId: number; path: string }>;
  getApkDownloadStatus(downloadId: number): Promise<{
    downloadId: number;
    status: 'pending' | 'running' | 'paused' | 'successful' | 'failed' | 'missing' | 'unknown';
    reason: number;
    downloadedBytes: number;
    totalBytes: number;
    localUri?: string | null;
  }>;
  verifyApkFile(apkPath: string, expectedSha256: string, expectedSizeBytes: number): Promise<{
    ok: boolean;
    actualSha256: string;
    bytes: number;
    error?: string | null;
  }>;
  removeApkDownload(downloadId: number): Promise<void>;
  /**
   * Stale updater APK cleanup (lib/release-apk-cleanup.ts). Names of direct,
   * regular-file (non-symlink) children of getExternalFilesDir(DOWNLOADS)
   * matching ^Shelly-android-[A-Za-z0-9._-]+\.apk$. Optional: older native
   * builds lack it.
   */
  listReleaseApks?(): Promise<string[]>;
  /** Delete one such child by name; false if the name/file is not eligible or delete failed. */
  deleteReleaseApk?(name: string): Promise<boolean>;
  /** Legacy public Downloads `shelly-update-*` dirs and their entries (non-regular files report isDirectory=true). */
  listLegacyUpdateDirs?(): Promise<{ name: string; entries: { name: string; isDirectory: boolean }[] }[]>;
  /** Delete a legacy dir only if it holds nothing but plain `.apk` files (re-checked natively). */
  deleteLegacyUpdateDir?(name: string): Promise<boolean>;
  /**
   * On-demand optional-tool pack download (Fable5 roadmap item #6, dormant
   * infra — see lib/optional-packs.ts / lib/optional-pack-installer.ts).
   * Same DownloadManager mechanism as enqueueApkDownload
   * (setDestinationInExternalFilesDir, never the public Downloads dir, which
   * throws SecurityException on targetSdk>=29) but generic — no APK-specific
   * mimetype/extension — targeting Download/packs/<fileName> instead of
   * Download/<fileName>. Poll with the existing getApkDownloadStatus /
   * removeApkDownload (both already generic, keyed only by downloadId).
   */
  enqueuePackDownload?(url: string, packId: string, fileName: string): Promise<{ downloadId: number; path: string }>;
  /**
   * Sibling of verifyApkFile for a downloaded pack archive (.tar.gz instead
   * of .apk). expectedSizeBytes <= 0 skips the size check (used when the
   * manifest doesn't know the size yet).
   */
  verifyPackArchive?(archivePath: string, expectedSha256: string, expectedSizeBytes: number): Promise<{
    ok: boolean;
    actualSha256: string;
    bytes: number;
    error?: string | null;
  }>;
  /**
   * Copies a downloaded pack .tar.gz into app-private storage, verifies the
   * copy against the pinned sha256 + size, rejects unsafe tar entries, and
   * atomically installs it under termux-libs/packs/<packId>/ (the bash
   * wrappers resolve tools there at call time).
   */
  extractPackArchive?(
    packId: string,
    archivePath: string,
    tools: string[],
    expectedSha256: string,
    expectedSizeBytes: number
  ): Promise<{
    extractedPaths: string[];
    libDir: string;
  }>;
  pasteToSession(sessionId: string, text: string): Promise<void>;
  pasteClipboardToSession(sessionId: string): Promise<void>;
  setScouterEnabled(enabled: boolean): Promise<void>;
  getScouterDebugInfo(): Promise<string>;
  refreshScouter?(): Promise<string>;
  /** MONITOR home-screen widget: an attended (JS) chain of `agentId` started / ended. */
  notifyMonitorWidget?(agentId: string, active: boolean): Promise<void>;
  /** MONITOR home-screen widget: mirror the app language ('en' | 'ja'). */
  setMonitorWidgetLocale?(locale: string): Promise<void>;
  /** MONITOR home-screen widget: the staff roster file (monitor-roster.json) changed — refresh once. */
  notifyMonitorWidgetRoster?(): Promise<void>;
  installScouterCodexPetZip?(uri: string): Promise<{
    installedCount: number;
    installedIds: string[];
    targetRoot: string;
  }>;
  getScouterHookTemplate(source: 'cc' | 'codex' | string): Promise<string>;
  setScouterCodexBinding?(binding: {
    codexSessionId: string;
    ptySessionId?: string | null;
    shellySessionId?: string | null;
    cwd?: string | null;
  }): Promise<void>;
  clearScouterWidgetCodexBinding?(): Promise<void>;
  clearScouterWidgetConversationForPrivacy?(): Promise<void>;
  consumeScouterWidgetPendingPrompt?(
    codexSessionId?: string | null,
    ptySessionId?: string | null,
    shellySessionId?: string | null,
  ): Promise<{
    prompt: string;
    queuedAt: number;
    codexSessionId?: string | null;
    ptySessionId?: string | null;
    shellySessionId?: string | null;
  } | null>;
  /**
   * Widget ASK → `@agent …` registration handoff (2026-07-29): one-shot
   * consume of the agent command typed into the widget prompt dialog.
   * Returns the raw text (including the `@agent` prefix) or null when
   * nothing is pending / the pending entry expired (2-minute window,
   * mirrored from the native widget-prompt expiry).
   */
  consumeScouterWidgetAgentCommand?(): Promise<string | null>;
  getScouterWidgetPendingPromptTarget?(): Promise<{
    queuedAt: number;
    codexSessionId?: string | null;
    ptySessionId?: string | null;
    shellySessionId?: string | null;
  } | null>;
  consumeScouterWidgetPendingApproval?(
    codexSessionId?: string | null,
    ptySessionId?: string | null,
    shellySessionId?: string | null,
  ): Promise<{
    decision: 'allow' | 'deny';
    queuedAt: number;
    approvalAt?: number | null;
    approvalText?: string | null;
    codexSessionId?: string | null;
    ptySessionId?: string | null;
    shellySessionId?: string | null;
  } | null>;
  getScouterWidgetPendingApprovalTarget?(): Promise<{
    queuedAt: number;
    codexSessionId?: string | null;
    ptySessionId?: string | null;
    shellySessionId?: string | null;
  } | null>;
  markScouterWidgetPromptQueued?(prompt: string): Promise<void>;
  markScouterWidgetApprovalDecision?(decision: 'allow' | 'deny'): Promise<void>;
  markScouterWidgetApprovalFailed?(message: string): Promise<void>;
  markScouterWidgetApprovalResolved?(): Promise<void>;
  markScouterWidgetPromptFailed?(message: string): Promise<void>;
  markScouterWidgetChoicePending?(message: string): Promise<void>;
  getAgentEscalationBridgePaths?(): Promise<{
    requestDirPath: string;
    requestDirUri: string;
    replyDirPath: string;
    verifierPublicKeyPath: string;
    verifierPublicKeySha256?: string;
    preapprovalGrantFilePath?: string;
  }>;
  notifyAgentEscalationApprovalNeeded?(request: {
    runId: string;
    agentId?: string | null;
    reqId: string;
    command: string;
    commandSha256?: string | null;
    workspaceRoot?: string | null;
    cwd?: string | null;
    reason?: string | null;
    signals?: string[];
    level?: string | null;
    ts?: string | null;
    state?: string | null;
    queuedAt?: string | null;
    /** Review H1: resolves to the request exactly as native read it (every
     *  field + requestSha256 of the same bytes). Display only this. */
  }): Promise<Record<string, unknown> | null>;
  /** AgentEscalationBridge.writeHumanReply (the notification's Allow / Deny
   *  path) + clear the request + cancel its notification. */
  resolveAgentEscalationApproval?(
    runId: string,
    reqId: string,
    decision: 'accept' | 'decline',
    expectedRequestSha256: string,
    actionNonce: string,
  ): Promise<{ preapproved?: boolean } | null>;
  processAgentGrantSpendRequest?(request: {
    type: 'grant_spend_request';
    grantId: string;
    reqId: string;
    requestSha256: string;
    ts?: string | null;
  }): Promise<void>;
  cancelAgentEscalationApproval?(runId: string, reqId: string): Promise<void>;
  /** Re-read a live gate escalation request and mint an in-app single-use
   *  nonce bound to these bytes (the notification's own nonce stays valid). Used by MONITOR / chat typed
   *  OK / NO and by "承認なしで実行". Rejects when nothing is pending. */
  readAgentEscalationRequest?(runId: string, reqId: string): Promise<{
    runId: string;
    agentId: string;
    reqId: string;
    command: string;
    commandSha256?: string | null;
    workspaceRoot?: string | null;
    cwd?: string | null;
    reason?: string | null;
    signals?: string[];
    level?: string | null;
    ts?: string | null;
    state?: string | null;
    queuedAt?: string | null;
    requestSha256?: string | null;
    actionNonce?: string | null;
  }>;
  /** Accept-only signed reply for a request read above (no preapproval grant). */
  resolveAgentEscalationAutoApproval?(
    runId: string,
    reqId: string,
    expectedRequestSha256: string,
    actionNonce: string
  ): Promise<void>;
  getAgentActionApprovalBridgePaths?(): Promise<{
    requestDirPath: string;
    requestDirUri: string;
    replyDirPath: string;
  }>;
  /** POLICY-001: record the policy.json seal (comma-separated sha256 hex)
   *  natively; AgentRuntime exports it as SHELLY_AGENT_POLICY_SEAL. */
  setAgentPolicySeal?(seal: string): Promise<void>;
  /** POLICY-001: Keystore ever-sealed marker + HMAC-verified native seal. */
  getAgentPolicySealState?(): Promise<{ everSealed: boolean; seal: string; valid: boolean }>;
  readAgentActionApprovalRequest?(runId: string): Promise<{
    runId: string;
    agentId: string;
    actionType: 'draft' | 'notify' | 'webhook' | 'cli' | 'intent' | 'dm-reply' | 'browser-pane' | 'social-post' | 'api-call';
    preview?: string | null;
    destinationHost?: string | null;
    destinationHostAllowlisted?: boolean;
    command?: string | null;
    safetyLevel?: string | null;
    safetyReason?: string | null;
    payloadPath?: string | null;
    resultPath?: string | null;
    ts?: string | null;
    expiresAt?: number | null;
    requestSha256?: string | null;
    intentMode?: 'launch' | 'share' | 'closepaw' | null;
    intentTarget?: string | null;
    intentShareText?: string | null;
    dmPairingId?: string | null;
    dmPairingLabel?: string | null;
    dmReplyText?: string | null;
    browserPaneActionKind?: string | null;
    browserPaneSelector?: string | null;
    actionNonce?: string | null;
  }>;
  notifyAgentActionApprovalNeeded?(request: {
    runId: string;
    agentId?: string | null;
    actionType: 'draft' | 'notify' | 'webhook' | 'cli' | 'intent' | 'dm-reply' | 'browser-pane' | 'social-post' | 'api-call';
    preview?: string | null;
    destinationHost?: string | null;
    destinationHostAllowlisted?: boolean;
    command?: string | null;
    safetyLevel?: string | null;
    safetyReason?: string | null;
    payloadPath?: string | null;
    resultPath?: string | null;
    ts?: string | null;
    expiresAt?: number | null;
    intentMode?: 'launch' | 'share' | 'closepaw' | null;
    intentTarget?: string | null;
    intentShareText?: string | null;
    dmPairingId?: string | null;
    dmPairingLabel?: string | null;
    dmReplyText?: string | null;
    /** Review H1: resolves to the request exactly as native read it (fields
     *  + requestSha256 of the same bytes) for the RN ask line. */
  }): Promise<Record<string, unknown> | null>;
  resolveAgentActionApproval?(
    runId: string,
    decision: 'accept' | 'decline',
    expectedRequestSha256: string,
    actionNonce: string
  ): Promise<void>;
  cancelAgentActionApproval?(runId: string): Promise<void>;
  /** Resolves null for launch/share; for closepaw resolves 'launched' (direct
   *  start) or 'notified' (Shelly was backgrounded, so a tap-to-continue
   *  notification was posted). With the Shelly-trusted ClosePaw variant
   *  v0.1.0-4+ it resolves 'background' (running on ClosePaw's virtual
   *  display) or 'main-display', and rejects with CLOSEPAW_REFUSED:<reason>
   *  for ClosePaw's refusal codes 10-16 (lib/closepaw-background.ts). See
   *  ClosePawHandoff.kt. */
  fireAgentIntent?(mode: 'launch' | 'share' | 'closepaw', target: string, shareText?: string | null): Promise<'launched' | 'notified' | 'background' | 'main-display' | null>;
  /** fix/closepaw-background: hand a legacy `closepaw:` command-queue line to
   *  the native single owner (ClosePawHandoff.handleLine). Resolves the result
   *  code it wrote for the shim, or null when the line was unanswerable. */
  handOffClosePawQueueLine?(line: string): Promise<string | null>;
  /** `shelly agent add` (lib/agent-add-flow.ts): replace the "tap to review"
   *  notification with the parsed summary + [Approve] (approvable && API 31+,
   *  device unlock required) [Review in Shelly] [Reject]. Nonces are 32 hex. */
  postAgentAddApprovalNotification?(
    reqId: string,
    title: string,
    body: string,
    approvable: boolean,
    approveNonce: string,
    rejectNonce: string,
  ): Promise<boolean>;
  cancelAgentAddNotification?(): Promise<void>;
  /** Audit notification after a ChatGPT (`shelly agent confirm`) approval,
   *  with a one-tap Disable (device unlock required on API 31+). */
  postAgentAddAuditNotification?(agentId: string, title: string, body: string, disableNonce: string): Promise<boolean>;
  /** True when ClosePaw (ai.closepaw) is installed and resolvable. */
  isClosePawInstalled?(): Promise<boolean>;
  /** Start time (ms) of the agent run this process's AgentRuntime is
   *  executing for agentId, or null. Process memory only — a same-uid process
   *  cannot fake it (unlike files under $HOME). */
  getActiveAgentRunStartedAt?(agentId: string): Promise<number | null>;
  /** True while agentId has a native run whose single pre-approved ClosePaw
   *  hand-off is unclaimed (NativeAgentRunRegistry). */
  isClosePawHandoffAvailable?(agentId: string): Promise<boolean>;
  /** Atomically claim that hand-off; true exactly once per run. */
  claimClosePawHandoffForRun?(agentId: string): Promise<boolean>;
  /** True when the installed ai.closepaw is the Shelly-trusted variant
   *  (signed by the pinned certificate) — it then skips its own dialog. */
  isClosePawTrustedVariantInstalled?(): Promise<boolean>;
  /** JSON array of pending `shelly closepaw` approvals: {reqId, goal, hash8, expiresAt}. */
  listClosePawShellApprovals?(): Promise<string>;
  /** Tap on a deferred ClosePaw hand-off notification (trusted variant).
   *  Single-use nonce; re-checks the variant certificate at tap time. */
  launchDeferredClosePaw?(nonce: string): Promise<string>;
  /** Resolve one (via 'notification' + nonce | 'chatgpt' + hash8 | 'chat' +
   *  hash8). Returns JSON {ok, code, message}. Approve launches ClosePaw. */
  resolveClosePawShellApproval?(reqId: string, decision: 'approve' | 'reject', via: 'notification' | 'chatgpt' | 'chat', secret: string): Promise<string>;
  /** "Save drafts without approval" (ClosePawDraftPreapproval.kt). Call ONLY
   *  for words the owner typed in the AI pane composer
   *  (lib/closepaw-draft-preapproval.ts). destinations: 'note' | 'substack' |
   *  'substack:<subdomain>'. Returns JSON {ok, code, entries, enabled?, subdomains?}. */
  setDraftPreapproval?(destinations: string[], dailyCap: number): Promise<string>;
  /** OFF for these destinations ('note' | 'substack:<sub>'); [] = all. Returns status JSON. */
  disableDraftPreapproval?(destinations: string[]): Promise<string>;
  /** Status JSON {entries: [{dest, cap, enabledAt, usedToday, remainingToday}]}. */
  getDraftPreapproval?(): Promise<string>;
  /** "Web search on notification-triggered runs" (WebSearchOptInStore.kt).
   *  JSON {ok, code, pipelines: [{agentId, name, pipelineId, definitionSha256,
   *  webSearchFingerprint, webSearchStep, state: 'on'|'off'|'lapsed', enabledAt, missing}]}. */
  getWebSearchOptIns?(): Promise<string>;
  /** Call with enabled=true ONLY from the owner's Settings toggle
   *  (lib/web-search-opt-in.ts). Native resolves and stores the fingerprint;
   *  expectedSha256 (the listed fingerprint) must match it. false is safe from
   *  anywhere. Returns JSON {ok, code}. */
  setWebSearchOptIn?(agentId: string, enabled: boolean, expectedSha256: string | null): Promise<string>;
  /** Rebinds existing consent after the approved pipeline config commit. */
  rebindWebSearchOptIns(pipelineIds: string[]): Promise<{ rebound: string[]; failed: string[] }>;
  /** "Run ClosePaw without Shelly's approval" (ClosePawShellPreapproval.kt).
   *  Call with true ONLY for words the owner typed in the AI pane composer
   *  (lib/closepaw-shell-preapproval.ts); false is safe from anywhere.
   *  Returns JSON {ok, code, on, enabledAt?}. */
  setClosePawShellPreapproval?(on: boolean): Promise<string>;
  /** Status JSON {on, enabledAt?}. */
  getClosePawShellPreapproval?(): Promise<string>;
  /** MCP always-allow rules for typed ops (McpAlwaysAllowStore.kt). Use lib/mcp-always-allow.ts.
   *  Status JSON {version, status: 'empty'|'ok'|'unreadable', rules: [{id, principal, op, target, bind?, label, createdAt}]}. */
  mcpAlwaysAllowList?(): Promise<string>;
  /** True when a rule allows (principal, op, target) with this binding hash. Never writes. */
  mcpAlwaysAllowMatch?(principal: string, op: string, target: string, bind: string | null): Promise<boolean>;
  /** ONLY the MCP bridge after a human "always allow" tap. Returns JSON {ok, code, id?}. */
  mcpAlwaysAllowAdd?(principal: string, op: string, target: string, bind: string | null, label: string, actionPolicyPin?: string | null, callId?: string): Promise<string>;
  /** Settings revoke. Returns status JSON plus `ok`. */
  mcpAlwaysAllowRemove?(ids: string[]): Promise<string>;
  /** Token cascade: null removes every rule. Resolves true only when confirmed. */
  mcpAlwaysAllowPurgeExcept?(principal: string | null): Promise<boolean>;
  /** put_stream_feed store (StreamFeedStore.kt), called by the RN MCP bridge only after a tap or a rule match.
   *  Native re-validates and re-checks STOP-ALL and deadlineMs (epoch ms; 0 = refuse) right before the rename. Resolves JSON {ok:true, sha256, bytes, receivedAt} or {ok:false, code}. */
  streamFeedPut?(feedJson: string, expectedSha256: string, expectedBytes: number, principal: string, deadlineMs: number, callId: string): Promise<string>;
  /** apply_staged_env_secret (StagedEnvSecretStore.kt), called by the RN MCP bridge only after a tap or a rule match.
   *  Native reads the staged file, places the value, runs the Codex check and returns the final ToolResult JSON.
   *  No argument or result ever carries the value. */
  applyStagedEnvSecret?(name: string, expectedSha256: string, expectedBytes: number, principal: string, deadlineMs: number, callId: string): Promise<string>;
  /** put_file (PutFileStore.kt), RN MCP bridge only: the policy deny + idempotency stages. Parse with lib/mcp-put-file.ts parsePutFileResolve. */
  putFileResolve?(path: string, roots: string[], principal: string, requestId: string | null, sha256: string, bytes: number): Promise<string>;
  /** put_file write after a tap / rule match: temp file → provenance record → rename. `argsJson` is the client's arguments object. Parse with parsePutFileWriteResult. */
  putFileWrite?(argsJson: string, principal: string, deadlineMs: number, callId: string, roots: string[], expectedRealPath: string): Promise<string>;
  /** Trusted callers of the launcher ingress (TrustedCallerStore.kt). Status JSON. */
  trustedCallerList?(): Promise<string>;
  /** Register / update an origin's caller (package + 1..4 SHA-256 pins). Status JSON plus `ok`, `code`. */
  trustedCallerSet?(origin: string, packageName: string, pins: string[], enabled: boolean): Promise<string>;
  /** D1: grant (bound to the confirmed pin digest) or withdraw the taint exemption. Status JSON plus `ok`, `code`. */
  trustedCallerSetExemption?(origin: string, op: string, grant: boolean, expectedDigest: string | null): Promise<string>;
  /** Remove an origin's caller and its always-allow rules. Status JSON plus `ok`, `code`. */
  trustedCallerRemove?(origin: string): Promise<string>;
  /** Launcher ingress Phase 2 (LauncherSubmissions.kt): the approval inbox JSON (no instruction text), or null. Use lib/launcher-approval.ts. */
  launcherSubmissionInbox?(): Promise<string | null>;
  /** The pending submission ids, oldest first, and STOP-ALL: JSON {v, halted, ids}, or null. */
  launcherSubmissionPending?(): Promise<string | null>;
  /** The prompt of one PENDING submission, with its text for the on-device prompt only (never log it), or null. */
  launcherSubmissionPrompt?(id: string): Promise<string | null>;
  /** The owner's decision with the existing kinds 'deny' | 'once' | 'always'. JSON {ok, code, state?, rule?}. */
  launcherSubmissionDecide?(id: string, decision: string): Promise<string>;
  /** MCP `run_agent` launch (McpRunTickets.kt). Writes the `accepted` ticket, then
   *  starts the run with origin "event" and ingress taint "mcp". runHandle is
   *  `mr_` + 32 hex; principal is 32 hex. Resolves true when the run was sent
   *  or returns the native backoff message when that check refuses the run. */
  /** deadlineMs: epoch ms after which native neither writes the ticket nor starts the run
   *  (null = refused). approvedBind: the agent binding the tap / rule approved; ruleId: the
   *  always-allow rule that authorized the run without a tap (null = a dialog tap). Native
   *  re-checks all of them under its ticket lock and again when the service starts the run.
   *  policyPin: sha256 of the policy.json RN evaluated ('absent' when missing, null = unknown);
   *  for an agent that declares actions native refuses when the file differs. */
  runAgentForMcp?(
    agentId: string,
    runHandle: string,
    principal: string,
    requestId: string | null,
    deadlineMs: number | null,
    approvedBind: string,
    ruleId: string | null,
    authorization: { callId: string; policyPin: string | null },
  ): Promise<boolean | string>;
  /** Ticket JSON {v, handle, principal, requestId?, agentId, state, reason?, acceptedAt,
   *  startedAt?, finishedAt?, exitCode?, runLog?, outputFile?}, or null. Untrusted data. */
  readMcpRunTicket?(runHandle: string): Promise<string | null>;
  /** The run's output snapshot, at most maxBytes (≤ 65536) on a UTF-8 boundary, or null. */
  readMcpRunOutput?(runHandle: string, maxBytes: number): Promise<string | null>;
  /** Every ticket of `principal` (stale rule applied) as a JSON array, or null. Untrusted data. */
  listMcpRunTickets?(principal: string): Promise<string | null>;
  /** Token revoke: live tickets of `principal` (null = all) become cancelled. Count, or -1. */
  cancelMcpRunTickets?(principal: string | null): Promise<number>;
  /** MCP typed-op refusal audit line; `json` holds only kind / event / agentId / principal / code.
   *  Rebuilt and timestamped natively (IngressAuditWriter.kt). Resolves true when written. */
  appendMcpIngressAudit?(agentId: string | null, json: string): Promise<boolean>;
  /** MCP service_control (ManagedServiceSupervisor.kt): start / stop / status of a registered
   *  service. Untrusted shape: parse with lib/mcp-service-control.ts parseServiceControlResult.
   *  Optional: absent on builds without the native method. */
  serviceControl?(action: string, serviceId: string, principal: string | null, callId?: string): Promise<unknown>;
  /** Search parity item 4 (MCP request_pipeline_refire): {code, requestId}. */
  requestPipelineRefire?(pipelineId: string, principal: string | null, callId?: string): Promise<unknown>;
  /** Per-agent MCP ingress taint (AgentIngressTaint.kt). Use lib/agent-ingress-taint.ts.
   *  Write methods return status JSON {status: 'empty'|'ok'|'unreadable'|'overflow', overflow, entries}. */
  markAgentIngress?(agentId: string, source: 'mcp', principal: string): Promise<string>;
  isAgentIngressTainted?(agentId: string, mcpEverEnabled: boolean): Promise<boolean>;
  /** Owner only. */
  clearAgentIngress?(agentId: string, mcpEverEnabled: boolean): Promise<string>;
  /** Owner's explicit agent delete only. */
  removeAgentIngress?(agentId: string, mcpEverEnabled: boolean): Promise<string>;
  /** Owner only: forget every mark (the way out of 'unreadable' / 'overflow'). */
  resetAgentIngress?(): Promise<string>;
  getAgentIngressStatus?(mcpEverEnabled: boolean): Promise<string>;
  /** Native primitive for LockPromptActivity's lock-screen bridge
   *  (docs/superpowers/specs/2026-07-11-app-act-design.md §0.1): if the
   *  device is already unlocked, resolves true immediately with no UI. If
   *  locked, wakes the screen and shows a prompt over the keyguard asking
   *  the user to unlock via the OS's own PIN/pattern/biometric challenge
   *  (Shelly never sees the credential), then resolves true iff they
   *  succeed before the internal timeout. Not wired into any RN UI in this
   *  pass — for on-device testing of the primitive itself. */
  debugTestLockPrompt?(): Promise<boolean>;
  returnToHome?(): Promise<void>;
  /**
   * Full-duplex realtime voice via the Gemini Live API (VoiceBridge.kt).
   * Spawns a live-piped Node process (scripts/shelly-gemini-live-client.js)
   * that speaks the Live API's WebSocket protocol directly, streams mic
   * PCM in via AudioRecord and plays response PCM back via AudioTrack.
   * Progress/transcript/error events arrive via the on* listeners below —
   * this call resolves once the session is spawned, not once it's ready
   * (wait for the "onVoiceReady" event for that).
   */
  startVoiceSession(apiKey: string): Promise<void>;
  /** Ends the session (closes the process's stdin so the script closes the
   *  WebSocket cleanly) and releases the mic/speaker. Safe to call when no
   *  session is active. */
  stopVoiceSession(): Promise<void>;
  isVoiceSessionActive(): Promise<boolean>;
  /**
   * Keyless on-device speech-to-text (SpeechRecognizerBridge.kt,
   * SpeechRecognizer.createOnDeviceSpeechRecognizer — Android 12+, runtime
   * SDK guarded). Optional: older native builds don't have it.
   * Events: onSttPartial {sessionId,text} / onSttFinal {sessionId,text} /
   * onSttError {sessionId,code,message}.
   */
  getOnDeviceSttStatus?(language: string): Promise<OnDeviceSttNativeStatus>;
  /** API 33+: asks the on-device service to download the language model. */
  triggerOnDeviceSttModelDownload?(language: string): Promise<boolean>;
  startOnDeviceStt?(sessionId: string, language: string): Promise<void>;
  /** Ends listening; the accumulated text arrives as onSttFinal. */
  stopOnDeviceStt?(sessionId: string): Promise<void>;
  /** Tears the session down without emitting a final result. */
  cancelOnDeviceStt?(sessionId: string | null): Promise<void>;
  /**
   * A2A (Agent2Agent) protocol server (A2ABridge.kt / scripts/shelly-a2a-server.js).
   * Long-lived, not session-scoped like voice: starts on toggle-on and runs
   * for as long as the app process is alive, listening on the LAN for A2A
   * clients. Resolves true if the server is (now) running.
   */
  startA2AServer(): Promise<boolean>;
  stopA2AServer(): Promise<void>;
  isA2AServerRunning(): Promise<boolean>;
  /**
   * MCP (Model Context Protocol) server (MCPBridge.kt /
   * scripts/shelly-mcp-server.js). Read-only tools only (see the script's
   * own header for why exec/write tools aren't exposed yet). Long-lived
   * like the A2A server, not session-scoped like voice. `token` is the
   * pre-shared bearer token the caller must send as `Authorization: Bearer
   * <token>` — generate and persist it via lib/secure-store.ts, never pass
   * a hardcoded value. `exec` / `readTerminal` / `diagnostics` / `typedOps` are
   * settings.mcpExecEnabled / mcpReadTerminalEnabled / mcpDiagnosticsEnabled / mcpTypedOpsEnabled
   * at start time: the server leaves run_command / write_file /
   * read_terminal_output / read_logs / get_settings out of tools/list when
   * they are off, so restart the server when any of them changes. `bridgeKey` (64 hex, new per
   * start, RN memory only) signs the queue requests the server writes
   * (lib/mcp-request-auth.ts); a server running with another key is restarted.
   */
  startMCPServer(token: string, exec: boolean, readTerminal: boolean, diagnostics: boolean, typedOps: boolean, bridgeKey: string): Promise<boolean>;
  /**
   * Non-identifying device status for the MCP `device_status` tool
   * (DeviceStatusBridge.mcpDeviceStatus): battery, thermal, memory, storage,
   * app version, uptimes, plus capturedAtMs. A section the device can't
   * report is null. Optional: older native builds lack it.
   */
  getDeviceStatus?(): Promise<{
    capturedAtMs: number;
    battery: Record<string, unknown> | null;
    thermal: Record<string, unknown> | null;
    memory: Record<string, unknown> | null;
    storage: Record<string, unknown> | null;
    app: Record<string, unknown> | null;
    uptime: Record<string, unknown> | null;
  }>;
  /** Stops the server; nothing is wanted afterwards (the native watchdog
   *  does not restart it and the MCP foreground service stops). Also clears
   *  the auto-start mirror; RN rewrites it for the new state. */
  getMCPAutostartToken?(): Promise<string | null>;

  getMCPTokenFingerprint(): Promise<string | null>;
  revokeMCPTokenFingerprint(): Promise<boolean>;
  setMCPTokenFingerprint(fingerprint: string): Promise<boolean>;
  stopMCPServer(): Promise<boolean>;
  /** True while the server runs OR is wanted and about to be restarted by
   *  the native watchdog (McpServerSupervisor.isRunningOrWanted). */
  isMCPServerRunning(): Promise<boolean>;
  /**
   * Native-readable copy of the MCP settings + token used by the boot /
   * app-update auto-start (McpAutostartStore.kt: Keystore-encrypted, re-keyed
   * on every write). Write it with every settings / token change (use
   * lib/mcp-autostart-mirror.ts). `enabled: false` clears the mirror AND
   * stops the server and its foreground service. Resolves whether the mirror
   * now matches the request (false = cleared, auto-start OFF).
   */
  setMCPAutostartMirror(enabled: boolean, exec: boolean, readTerminal: boolean, diagnostics: boolean, typedOps: boolean, token: string | null): Promise<boolean>;
  /**
   * "Wi-Fi連動オートパイロット" (connectivity guardian) toggle mirror
   * (ConnectivityGuardianStore.kt: Keystore-encrypted, re-keyed on every
   * write, unreadable = OFF). Write it at app start and with every change of
   * settings.connectivityGuardianEnabled (use lib/connectivity-guardian-mirror.ts).
   * `false` clears it and unregisters the guardian's Wi-Fi callbacks.
   * Resolves whether the mirror now matches the request. Optional: older
   * native builds do not have it.
   */
  setConnectivityGuardianMirror?(enabled: boolean): Promise<boolean>;
  addListener(eventName: string, listener: (event: any) => void): { remove(): void };
}

export default requireNativeModule<TerminalEmulatorModuleType>('TerminalEmulator');

export type CodexRemoteAutostartStatus = {
  enabled: boolean;
  /** STOP-ALL is active (or was seen this process); ON is refused until resumed. */
  halted: boolean;
  running: boolean;
  online: boolean;
  /** The host only runs while its warning notification can be shown. */
  notificationsEnabled: boolean;
};
