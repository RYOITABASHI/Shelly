import "@/global.css";
// Side-effect only: registers expo-notifications' foreground display handler.
// Without this, JS-scheduled notifications (skill-save, etc.) never
// surface while the app is in the foreground -- this module was never
// imported anywhere, silently disabling that class of notification.
import "@/lib/command-notifier";
import React, { useCallback, useEffect, useState } from "react";
import { logInfo, logError, logLifecycle } from '@/lib/debug-logger';
import { onAgentKeepAliveTick } from '@/lib/agent-keepalive';
import { Stack, SplashScreen, type ErrorBoundaryProps } from "expo-router";
import { applyThemeFromSettings, startBootThemeGate } from '@/lib/boot-theme-gate';
import { startConnectivityGuardianMirror } from '@/lib/connectivity-guardian-mirror';
import { StatusBar } from "expo-status-bar";
import { Alert, AppState, View, Text, Pressable, ScrollView, StyleSheet, ToastAndroid } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import "react-native-reanimated";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useFonts } from "expo-font";
import { JetBrainsMono_400Regular, JetBrainsMono_700Bold } from "@expo-google-fonts/jetbrains-mono";
import { useTerminalStore } from "@/store/terminal-store";
import { useSoundStore, unloadSounds } from "@/lib/sounds";
import { loadAgentsFromDisk, syncAgentRunLogsFromDisk, captureBrowserExtractMemory, isSafeAgentId } from "@/lib/agent-manager";
import {
  actionApprovalStaleReason,
  dropStaleApprovalRequest,
  escalationStaleReason,
  resolveAgentGone,
} from '@/lib/agent-stale-approval';
import { reconcileApiKeysToEnv } from "@/lib/agent-env-sync";
import { t as translateStatic, useI18n, useTranslation } from '@/lib/i18n';
import { useThemeStore } from '@/lib/theme-engine';
import { useA11yStore } from '@/lib/accessibility';
import { usePluginStore } from '@/lib/plugin-api';
import { useCosmeticStore } from '@/store/cosmetic-store';
import { useSettingsStore } from '@/store/settings-store';
import { useThemeVersionStore } from '@/store/theme-version-store';
import { useDmPairingStore } from '@/store/dm-pairing-store';
import { useDotfilesStore } from '@/lib/dotfiles-sync';
import { completeXOAuthCallback, isXOAuthSuccess, type XOAuthCallbackResult } from '@/lib/x-oauth-connect';
import * as Linking from 'expo-linking';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import * as WebBrowser from 'expo-web-browser';
import { useBrowserStore } from '@/store/browser-store';
import { resolveQueueLine } from '@/lib/deep-link-queue-policy';
import { isHayatoSchemeUrl, resolveHayatoChatLink } from '@/lib/hayato-chat-link';
import { hayatoChatRequestQueue } from '@/lib/hayato-chat-requests';
import { createOpenGuard, openGuardKey } from '@/lib/deep-link-open-guard';
import { useBackupModalStore } from '@/store/backup-modal-store';
import { useMultiPaneStore } from '@/hooks/use-multi-pane';
import { ensurePaneByTab, focusPaneByTab, multiPaneSlotOps } from '@/lib/pane-focus';
import { openMonitorFromWidgetLink, swapSlotToMonitor } from '@/lib/monitor-widget-link';
import { usePaneStore } from '@/store/pane-store';
import { useAIPaneStore } from '@/store/ai-pane-store';
import { COMPANION_CONVERSATION_KEY } from '@/store/ai-pane-store';
import { useProfileStore } from '@/store/profile-store';
import { useAgentChatStore, type AgentChatSession } from '@/store/agent-chat-store';
import { useAgentStore } from '@/store/agent-store';
import {
  AgentRunLogNoticeTracker,
  postAgentCompanionNotice,
  postAgentHandoffDigest,
  postSeededAgentsOffNotice,
} from '@/lib/agent-companion-notice';
import { hasTurnedOffSeededSample } from '@/lib/agent-seeded-sample-migration';
import { resumeCodexSession, coldStartCodexAndDeliverWidgetPrompt } from '@/lib/codex-session-resume';
import {
  getCodexApprovalReadiness,
  getCodexReplyReadiness,
  sendCodexApproval,
  sendCodexReply,
  type CodexApprovalDecision,
} from '@/lib/codex-session-reply';
import { detectCodexApprovalPrompt, detectCodexInteractivePrompt } from '@/lib/codex-pty-detection';
import { execCommand } from '@/hooks/use-native-exec';
import { useTelegramInbound } from '@/hooks/use-telegram-inbound';
import { useNacreBridge } from '@/hooks/use-nacre-bridge';
import { useA2ABridge } from '@/hooks/use-a2a-bridge';
import { useMCPServerBridge } from '@/hooks/use-mcp-server-bridge';
import { startMcpApprovalForegrounding } from '@/lib/mcp-approval-foregrounding';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { getOptionalPack } from '@/lib/optional-packs';
import { installOptionalPack } from '@/lib/optional-pack-installer';
import { handleTeachQueueLine, sweepOrphanedTeachLog } from '@/lib/teach-controller';
import {
  closePawReviewLine,
  fireReviewedAgentIntent,
  intentRequiresHumanReview,
  isAgentIntentMode,
  isClosePawNotInstalledError,
} from '@/lib/agent-intent-review';
import {
  CLOSEPAW_QUEUE_PREFIX,
  forwardLegacyClosePawLine,
} from '@/lib/closepaw-queue';
import {
  createAgentAddDrainState,
  drainAgentAddRequests,
  agentAddResultFileName,
  agentCtlResultFileName,
} from '@/lib/agent-add-queue';
import { syncNativeMcpIngress } from '@/lib/mcp-native-ingress';
import { handleAgentCtl, handleAgentAddDecisionDeepLink, handleAgentAddDisableDeepLink } from '@/lib/agent-add-flow';
import { closePawRunProvenanceOk, isClosePawPreapproved } from '@/lib/agent-closepaw-preapproval';
import { isClosePawShellPreapprovalOn } from '@/lib/closepaw-shell-preapproval';
import { closePawOutcomeKey, closePawRefusalFromError, closePawRefusalKey, postClosePawChatLine } from '@/lib/closepaw-background';
import { handleClosePawDecisionDeepLink, syncClosePawShellApprovalsToChat } from '@/lib/closepaw-shell-approval';
import {
  fireReviewedAgentBrowserPaneAction,
  resolveTargetBrowserPaneId,
  isAcceptedBrowserPaneResult,
} from '@/lib/agent-browser-pane-review';
import { executeBrowserPaneAction, BROWSER_PANE_URL_NOT_ALLOWLISTED_ERROR } from '@/lib/browser-pane-automation';
import { truncateAtCodePointBoundary } from '@/lib/text-truncate';
import {
  ensureUserPolicyLoaded,
  evaluateApprovalRequestPolicy,
  recordHumanApprovalDecision,
  trustedRequestOrigin,
  type TrustOffer,
} from '@/lib/agent-policy-approval';
import { noteAttendedApprovalResolved, noteAttendedApprovalWaiting } from '@/lib/agent-progress-writer';
import {
  noteActionApprovalGone,
  noteEscalationGone,
  postActionApprovalAsk,
  postEscalationAsk,
  subscribeActionReviewRequests,
} from '@/lib/agent-action-chat-approval';
import { isProactiveOrigin } from '@/lib/agent-action-policy';
import '@/lib/agent-policy-device';
import { startMonitorRoster } from '@/lib/monitor-roster-device';
import { getTrustAllowSeal, loadTrustAllowSeal } from '@/lib/agent-trust-allow-seal';
import {
  decideActionAutoApproval,
  autoApprovalLinkProbe,
  auditCommandText,
  escalationAutoApprovable,
  linkProbeIsClean,
  getRunWithoutApprovalSetting,
  ingressTaintReasonForApproval,
  isIngressTaintedForApproval,
  isRunWithoutApprovalEnabled,
  postRunWithoutApprovalAuditLine,
  runWithoutApprovalAuditKey,
} from '@/lib/agent-run-without-approval';
import { registeredRunOrigin } from '@/lib/agent-run-origin-registry';
import {
  APPROVE_ALL_AUDIT_KEY,
  approveAllActionVerdict,
  approveAllEscalationVerdict,
  approveAllMintedRefusal,
  approveAllPolicyBlocks,
  decideApproveAllActionApproval,
  isApproveAllWithoutAskingOn,
  approveAllToken,
  checkApproveAllToken,
  resolveApproveAllAction,
  resolveApproveAllEscalation,
  type ApproveAllActionOpts,
} from '@/lib/approve-all-without-asking';
import {
  installHeadlessRunWithoutApprovalDrain,
  markForegroundActionDrainMounted,
  releaseActionApprovalDrain,
  tryAcquireActionApprovalDrain,
} from '@/lib/agent-action-approval-headless';
import { getHomePath } from '@/lib/home-path';
import { defaultAgentWorkspace } from '@/lib/agent-default-workspace';
import enStrings from '@/lib/i18n/locales/en';
import jaStrings from '@/lib/i18n/locales/ja';
import { colors as C } from '@/theme.config';
import { createThemedStyles } from '@/lib/themed-stylesheet';

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  logError('ErrorBoundary', 'Uncaught error', error);
  return (
    <View style={ebStyles.container}>
      <Text style={ebStyles.title}>Something went wrong</Text>
      <Text style={ebStyles.message}>{error.message}</Text>
      <Pressable style={ebStyles.button} onPress={retry}>
        <Text style={ebStyles.buttonText}>Try Again</Text>
      </Pressable>
    </View>
  );
}

const ebStyles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0D1117', justifyContent: 'center', alignItems: 'center', padding: 24 },
  title: { color: '#F85149', fontSize: 20, fontWeight: '700', fontFamily: 'JetBrainsMono_400Regular', marginBottom: 12 },
  message: { color: '#8B949E', fontSize: 14, fontFamily: 'JetBrainsMono_400Regular', textAlign: 'center', marginBottom: 24 },
  button: { backgroundColor: '#21262D', borderWidth: 1, borderColor: '#30363D', borderRadius: 8, paddingHorizontal: 24, paddingVertical: 12 },
  buttonText: { color: '#C9D1D9', fontSize: 14, fontFamily: 'JetBrainsMono_400Regular', fontWeight: '600' },
});

// Boot theme gate (lib/boot-theme-gate.ts): keep the native splash up until
// the persisted theme preset is applied, so the first painted frame is
// already in the user's theme instead of the module-load default palette.
// User-controlled hide means expo-router's own auto-hide is suppressed;
// RootLayout hides it on gate ready (or the gate's safety timeout).
SplashScreen.preventAutoHideAsync().catch(() => undefined);

export const unstable_settings = {
  initialRouteName: "index",
};

// ─── POLICY-001 helpers (lib/agent-policy-approval.ts) ───────────────────────
const policyShellRunner = async (cmd: string): Promise<string> => {
  const result = await execCommand(cmd, 30_000);
  if (result.exitCode !== 0) throw new Error(result.stderr || `exit ${result.exitCode}`);
  return result.stdout;
};

// "承認なしで実行" while RootLayout is unmounted (activity destroyed): the
// action-approval drain lives in RootLayout's effect and is torn down with
// it, so a flagged agent's draft / notify approval of an attended Run now
// sat until the executor's 5-minute timeout (2026-11-14). Installed at
// module scope, driven by the native keep-alive tick (fires only during user
// runs), and idle whenever the foreground drain is mounted — see
// lib/agent-action-approval-headless.ts.
installHeadlessRunWithoutApprovalDrain(onAgentKeepAliveTick, {
  listRequests: async () => {
    const paths = await TerminalEmulator.getAgentActionApprovalBridgePaths?.().catch(() => null);
    const dirUri = (paths?.requestDirUri
      ?? `${FileSystem.documentDirectory}home/.shelly/agents/action-approvals`).replace(/\/+$/, '');
    const names = await FileSystem.readDirectoryAsync(dirUri).catch(() => [] as string[]);
    const out: unknown[] = [];
    for (const name of names) {
      if (!/^action-[A-Za-z0-9_.=-]+\.json$/.test(name)) continue;
      try {
        out.push(JSON.parse(await FileSystem.readAsStringAsync(`${dirUri}/${name}`)));
      } catch {
        // consumed meanwhile / unreadable: the foreground drain reports these
      }
    }
    return out;
  },
  readMinted: async (runId) => {
    if (!TerminalEmulator.readAgentActionApprovalRequest) return null;
    return TerminalEmulator.readAgentActionApprovalRequest(runId);
  },
  resolve: async (runId, decision, requestSha256, actionNonce) => {
    if (!TerminalEmulator.resolveAgentActionApproval) throw new Error('resolveAgentActionApproval unavailable');
    return TerminalEmulator.resolveAgentActionApproval(runId, decision, requestSha256, actionNonce);
  },
  agentFor: (agentId) => useAgentStore.getState().agents.find((a) => a.id === agentId) ?? null,
  getSetting: (agent) => getRunWithoutApprovalSetting(agent as Parameters<typeof getRunWithoutApprovalSetting>[0]),
  originOf: trustedRequestOrigin,
  policyEngineEnabled: () => useSettingsStore.getState().settings.agentPolicyEngine === true,
  evaluatePolicy: async (req) => {
    await ensureUserPolicyLoaded(policyShellRunner).catch(() => undefined);
    if (!getTrustAllowSeal()) await loadTrustAllowSeal();
    return evaluateApprovalRequestPolicy(req, getTrustAllowSeal()).decision;
  },
  policyBlocksApproveAll: async (req) => {
    await ensureUserPolicyLoaded(policyShellRunner).catch(() => undefined);
    if (!getTrustAllowSeal()) await loadTrustAllowSeal();
    return approveAllPolicyBlocks(evaluateApprovalRequestPolicy(req, getTrustAllowSeal()));
  },
  audit: (agentId, setting, what) => {
    postRunWithoutApprovalAuditLine(agentId, translateStatic(runWithoutApprovalAuditKey(setting), { command: what }));
  },
  approveAllOn: isApproveAllWithoutAskingOn,
  approveAllToken,
  resolveApproveAll: resolveApproveAllAction,
  auditApproveAll: (agentId, what) => {
    postRunWithoutApprovalAuditLine(agentId, translateStatic(APPROVE_ALL_AUDIT_KEY, { command: what }));
  },
  log: (line) => logInfo('AgentActionApproval', line),
});

/** Post the trust-ramp proposal as a plain chat turn (never a card/modal). */
const postTrustRampOffer = (offer: TrustOffer): void => {
  const strings = useI18n.getState().locale === 'ja' ? jaStrings : enStrings;
  const now = Date.now();
  useAIPaneStore.getState().addMessage(COMPANION_CONVERSATION_KEY, {
    id: `policy-trust-${now.toString(36)}`,
    role: 'assistant',
    content: strings['policy.trust_offer']
      .split('{{agent}}').join(offer.agentName)
      .split('{{command}}').join(offer.command)
      .split('{{count}}').join(String(offer.count)),
    timestamp: now,
    pendingTrustRule: { key: offer.key, label: offer.label, command: offer.command, agentId: offer.agentId },
    flowTurn: true,
  });
};

// Defer startup disk work until this delay elapses or Shelly enters foreground.
const BACKGROUND_AGENT_LOG_START_DELAY_MS = 45_000;
const BACKGROUND_AGENT_REPAIR_DELAY_MS = 90_000;
const AGENT_LOG_SYNC_INTERVAL_MS = 60_000;

type WidgetPromptTarget = {
  queuedAt?: number;
  codexSessionId?: string | null;
  ptySessionId?: string | null;
  shellySessionId?: string | null;
};

type AgentEscalationRequest = {
  runId: string;
  agentId: string;
  reqId: string;
  command: string;
  commandSha256?: string | null;
  workspaceRoot?: string | null;
  cwd?: string | null;
  reason?: string | null;
  signals: string[];
  level?: string | null;
  ts?: string | null;
  state?: string | null;
  queuedAt?: string | null;
};

type AgentGrantSpendRequest = {
  type: 'grant_spend_request';
  grantId: string;
  reqId: string;
  requestSha256: string;
  ts?: string | null;
};

type AgentActionApprovalRequest = {
  runId: string;
  agentId: string;
  agentName?: string | null;
  toolLabel?: string | null;
  // 'social-post' added 2026-08-29 (Codex review finding): native
  // (AgentActionApprovalBridge.kt) has accepted 'social-post' since
  // 2026-07-22 and requires a mandatory human tap for non-allowlisted
  // destination hosts, but this JS-side parser/review-bucket/UI never
  // learned the type — a non-allowlisted social-post approval request could
  // only ever time out, the human never seeing an Allow/Deny prompt.
  // 'api-call' added the same day (same review, same class of gap): native
  // accepts it too but this parser didn't — see
  // lib/agent-action-types.ts's ALL_APPROVAL_ACTION_TYPES, which every
  // duplicate of this list (including this one) is checked against by
  // __tests__/agent-action-type-schema-parity.test.ts. api-call never
  // reaches the confirm modal below in practice (it is NOT in
  // REVIEW_REQUIRED_ACTION_TYPES — same one-tap-Allow-from-notification path
  // as webhook), but the type/parser stay complete for consistency and so a
  // future review-required flag flip for it doesn't ALSO require rediscovering
  // this gap.
  actionType: 'draft' | 'notify' | 'webhook' | 'cli' | 'intent' | 'dm-reply' | 'browser-pane' | 'social-post' | 'api-call';
  /** POLICY-001: executor-written, UNTRUSTED run origin (informational only;
   *  policy uses trustedRequestOrigin() — lib/agent-policy-approval.ts, M2). */
  origin?: string | null;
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
  /** browser-pane: already-validated action kind + selector, and the
   *  ALREADY {{result}}-resolved fill value (mirrors dmReplyText). See
   *  lib/agent-browser-pane-review.ts's ReviewedAgentBrowserPaneAction. */
  browserPaneActionKind?: 'click' | 'fill' | 'extractText' | null;
  browserPaneSelector?: string | null;
  browserPaneValue?: string | null;
  /** JSON-encoded string[] — see lib/agent-browser-pane-review.ts's
   *  parseUrlAllowlist for the decode side. */
  browserPaneUrlAllowlist?: string | null;
  actionNonce?: string | null;
  /** Project owner directive 2026-07-14: the executor resolved the global/
   *  per-agent runtime-approval default to 'auto' for this request. Only
   *  meaningful for intent/dm-reply here (the only two types that still
   *  always reach this bridge regardless of mode) — see
   *  autoResolveActionApproval below. */
  autoAccept?: boolean;
};

/** browser-pane's URL allowlist arrives as a JSON-encoded string[] — render
 *  it one entry per line so the reviewer sees exactly which origins/paths
 *  this action may touch. */
function browserPaneUrlAllowlistPreviewText(allowlist: string | null | undefined): string {
  if (!allowlist) return '';
  try {
    const parsed = JSON.parse(allowlist);
    if (!Array.isArray(parsed)) return '';
    return parsed.filter((entry): entry is string => typeof entry === 'string').join('\n');
  } catch {
    return '';
  }
}

// bug #137 (DEFERRED.md): only call addPane('browser') if no Browser Pane
// is already mounted. addPane unconditionally allocates a new slot, so
// calling it when a Browser Pane already exists creates a SECOND one — and
// even worse, the new pane misses the openSignal because its
// lastOpenSeqRef captures the current (post-openUrl) seq on mount and the
// useEffect skips the navigation. Extracted from three near-identical
// call sites (handleDeepLink's browser branch, dispatchExternalBrowser's
// in-app last resort, dispatchInApp) that had drifted into copy-paste
// duplication.
function ensureBrowserPane(): void {
  try {
    const slots = useMultiPaneStore.getState().slots;
    const hasBrowser = slots.some((s) => s?.tab === 'browser');
    if (!hasBrowser) {
      useMultiPaneStore.getState().addPane('browser');
    }
  } catch {}
}

export default function RootLayout() {
  const { t } = useTranslation();
  const [fontsLoaded] = useFonts({
    'JetBrainsMono_400Regular': JetBrainsMono_400Regular,
    'JetBrainsMono_700Bold': JetBrainsMono_700Bold,
    // Loaded from the same .ttf already bundled for the native terminal
    // view (assets/fonts/, OFL-1.1) so the app-chrome font picker
    // (settings.appFontFamily) has a real family name to apply.
    'DotGothic16_400Regular': require('../assets/fonts/DotGothic16-Regular.ttf'),
  });
  const fontsLoadedRef = React.useRef(fontsLoaded);
  fontsLoadedRef.current = fontsLoaded;
  // Phase 3 inbound gateway: long-poll Telegram for the authorized chat (no-op
  // unless enabled + token + chat id are configured). Enqueues confirm cards only.
  useTelegramInbound();
  // Nacre Bridge (feature B): while foregrounded, shares a sanitized slice of
  // terminal context with the Nacre IME via shared storage. No-op when
  // settings.nacreBridgeEnabled is off. See hooks/use-nacre-bridge.ts.
  useNacreBridge();
  // A2A (Agent2Agent) protocol server: exposes a read-only list_agents
  // skill to LAN/VPN clients. No-op when settings.a2aServerEnabled is off
  // (the default). See hooks/use-a2a-bridge.ts.
  useA2ABridge();
  useEffect(startMcpApprovalForegrounding, []);
  // MCP (Model Context Protocol) server: exposes read-only tools
  // (read_terminal_output, git_status, list_agents, list_repos) to MCP
  // clients (Claude Code, Claude Desktop) on the same network. No-op when
  // settings.mcpServerEnabled is off (the default). See
  // hooks/use-mcp-server-bridge.ts.
  useMCPServerBridge();
  const [pendingAgentActionApproval, setPendingAgentActionApproval] =
    useState<AgentActionApprovalRequest | null>(null);
  const [agentActionResolving, setAgentActionResolving] = useState(false);
  const uiFont = useSettingsStore((s) => s.settings.uiFont ?? 'blue');
  const baseSettingsLoaded = useSettingsStore((s) => s.isBaseSettingsLoaded);
  const [bootThemeReady, setBootThemeReady] = useState(
    () => useSettingsStore.getState().isBaseSettingsLoaded,
  );
  const appFontFamily = useSettingsStore((s) => s.settings.appFontFamily ?? 'default');
  const loadSettings = useTerminalStore((s) => s.loadSettings);
  const resolvePendingAgentActionApproval = useCallback(async (decision: 'accept' | 'decline') => {
    const request = pendingAgentActionApproval;
    if (!request) return;
    if (!TerminalEmulator.resolveAgentActionApproval) {
      Alert.alert(t('agent_action_confirm_not_ready'));
      return;
    }
    // Fail closed: the native writeHumanReply now requires both the content
    // hash and the single-use action nonce minted when this request was read
    // for review (readAgentActionApprovalRequest). Bail out here with a clear
    // message rather than letting a missing value reach the native call and
    // surface as a generic error.
    const requestSha256 = request.requestSha256;
    const actionNonce = request.actionNonce;
    if (!requestSha256 || !actionNonce) {
      Alert.alert(t('agent_action_confirm_not_ready'));
      return;
    }
    setAgentActionResolving(true);
    if (decision === 'accept' && request.actionType === 'intent') {
      if (!TerminalEmulator.fireAgentIntent) {
        Alert.alert(t('agent_action_confirm_not_ready'));
        setAgentActionResolving(false);
        return;
      }
      try {
        const outcome = await fireReviewedAgentIntent(request, TerminalEmulator.fireAgentIntent);
        if (request.intentMode === 'closepaw') {
          // Variant v0.1.0-4+: 'background' / 'main-display' (broadcast
          // entry); else the activity path's 'launched' / 'notified'.
          const key = closePawOutcomeKey(outcome);
          if (key) postClosePawChatLine(t(key));
        }
      } catch (e) {
        // Platform intent-dispatch exceptions (e.g. ActivityNotFoundException)
        // embed the raw Intent.toString() -- including the deep-link URI or
        // share text -- inside error.message. redactSecrets() only recognizes
        // known secret patterns, not arbitrary URIs, so logging `e` directly
        // here would leak intent content into logcat. Log only the error
        // class/type, matching this feature's redacted-native-logging intent.
        const errorKind = (e as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? 'UnknownError';
        logError('AgentActionApproval', `fireAgentIntent failed: ${errorKind}`);
        // Fail closed: tell the waiting executor "declined" (a fast, honest
        // signal) rather than leaving it to time out after a failed fire.
        await TerminalEmulator.resolveAgentActionApproval?.(request.runId, 'decline', requestSha256, actionNonce).catch(() => undefined);
        setPendingAgentActionApproval(null);
        setAgentActionResolving(false);
        const refusal = request.intentMode === 'closepaw' ? closePawRefusalFromError(e) : null;
        if (refusal) {
          // ClosePaw (trusted variant) refused for a fixable reason: say
          // exactly what to fix, in the chat and the alert.
          postClosePawChatLine(t(closePawRefusalKey(refusal)));
          Alert.alert(t(closePawRefusalKey(refusal)));
          return;
        }
        Alert.alert(
          request.intentMode === 'closepaw' && isClosePawNotInstalledError(e)
            ? t('agent_action_confirm_closepaw_not_installed')
            : t('agent_action_confirm_intent_failed'),
        );
        return;
      }
    }
    if (decision === 'accept' && request.actionType === 'dm-reply') {
      let sent = false;
      try {
        sent = await TerminalEmulator.sendPairedDmReply(
          request.dmPairingId ?? '',
          request.dmReplyText ?? '',
        );
      } catch (error) {
        logError('AgentActionApproval', 'sendPairedDmReply failed', error);
      }
      if (!sent) {
        await TerminalEmulator.resolveAgentActionApproval(
          request.runId,
          'decline',
          requestSha256,
          actionNonce,
        ).catch(() => undefined);
        setPendingAgentActionApproval(null);
        setAgentActionResolving(false);
        Alert.alert(t('agent_action_confirm_dmreply_failed'));
        return;
      }
    }
    if (decision === 'accept' && request.actionType === 'browser-pane') {
      // Resolve WHICH Browser Pane receives the action the SAME way
      // BrowserPane.tsx's own openUrl-signal targeting does (focused pane if
      // it is a Browser Pane, else the first Browser Pane in slot order) —
      // see lib/agent-browser-pane-review.ts's resolveTargetBrowserPaneId.
      // Zero Browser Panes mounted is the concrete fail-closed case for this
      // action type's attended-only, live-UI-required design: nothing to act
      // on, so decline rather than guess.
      const targetPaneId = resolveTargetBrowserPaneId(
        useMultiPaneStore.getState().slots,
        usePaneStore.getState().focusedPaneId,
      );
      if (!targetPaneId) {
        await TerminalEmulator.resolveAgentActionApproval(
          request.runId,
          'decline',
          requestSha256,
          actionNonce,
        ).catch(() => undefined);
        setPendingAgentActionApproval(null);
        setAgentActionResolving(false);
        Alert.alert(t('agent_action_confirm_browserpane_no_pane'));
        return;
      }
      try {
        const browserPaneResult = await fireReviewedAgentBrowserPaneAction(
          request,
          targetPaneId,
          request.runId,
          executeBrowserPaneAction,
        );
        // browser-pane-automation.ts resolves (never rejects) an in-page
        // failure (element not found, not fillable, a caught DOM exception)
        // as `{ ok: false, error }` — only pre-flight/messaging-layer
        // problems reject. Without this check, a resolved-but-failed result
        // fell through to the accept path below and reported a failed DOM
        // action as an accepted one to the run log (see
        // isAcceptedBrowserPaneResult's doc comment).
        if (!isAcceptedBrowserPaneResult(browserPaneResult)) {
          throw new Error('Browser action did not succeed.');
        }
        // Fable5 review (2026-08-29, Hermes Agent parity audit): extractText's
        // whole point is to hand page content back to the human/agent, but
        // this accept path only ever checked ok/error and discarded
        // browserPaneResult.text -- an agent could successfully extract a
        // page's text and the user would never see it (DEFERRED.md 2026-08
        // finding). The executor process has already exited by this point
        // (browser-pane's "fire-then-reply" design runs the DOM action only
        // AFTER the executor wrote a fixed run-log success, so there is no
        // run-log field left to backfill) -- an in-app alert is the only
        // remaining place a human can actually see this text.
        if (browserPaneResult.kind === 'extractText') {
          // Fable5 follow-up: `&& browserPaneResult.text` alone treats an
          // empty-string extraction (a real, successful result — the
          // selector matched an empty element) the same as "nothing to
          // show", so the alert silently never appeared and a user had no
          // way to tell "it extracted nothing" apart from "did this even
          // run?". Show the empty-result copy explicitly instead.
          const text = browserPaneResult.text ?? '';
          // truncateAtCodePointBoundary (lib/text-truncate.ts): a plain
          // `.slice(0, 1000)` can split a surrogate pair (emoji, some CJK
          // extension characters) right at the cut, leaving a lone
          // unpaired surrogate that renders as mojibake (DEFERRED.md).
          const preview = truncateAtCodePointBoundary(text, 1000);
          Alert.alert(
            t('agent_action_confirm_browserpane_extracted_title'),
            preview || t('agent_action_confirm_browserpane_extracted_empty'),
          );
          // Fable5 P1 (2026-08-29, promoted to top priority after vision
          // wiring landed): the Alert above is human-only — the agent itself
          // never perceives what it extracted, since the executor process
          // that made this request already exited (fire-then-reply design,
          // see the comment above this block). Best-effort mirror into the
          // agent's own memory (opt-in via agent.memory.remember, same gate
          // every other memory write in lib/agent-manager.ts respects) so it
          // is recalled into the agent's OWN next run prompt. Never blocks or
          // fails this approval flow — a memory-write failure here must not
          // turn into a declined browser-pane action.
          if (text) {
            void captureBrowserExtractMemory(request.agentId, text, async (cmd) => {
              const result = await execCommand(cmd, 30_000);
              if (result.exitCode !== 0) throw new Error(result.stderr || `exit ${result.exitCode}`);
              return result.stdout;
            }).catch((e) => {
              logError('AgentActionApproval', 'captureBrowserExtractMemory failed', e);
            });
          }
        }
      } catch (e) {
        // Mirrors resolvePendingAgentActionApproval's other catches: log only
        // the error class/type (a thrown message can echo page-derived
        // content, e.g. "Element not found" for an attacker-chosen selector
        // string), fail closed (decline) rather than leaving the executor to
        // time out after a failed/partial DOM mutation.
        const errorKind = (e as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? 'UnknownError';
        logError('AgentActionApproval', `fireReviewedAgentBrowserPaneAction failed: ${errorKind}`);
        await TerminalEmulator.resolveAgentActionApproval(
          request.runId,
          'decline',
          requestSha256,
          actionNonce,
        ).catch(() => undefined);
        setPendingAgentActionApproval(null);
        setAgentActionResolving(false);
        // 2026-08-05 on-device QA finding (DEFERRED.md 2026-08-05 QAスイープ
        // バグ4): URL-allowlist mismatch is a fixed, app-controlled string —
        // never page-derived content — so matching it EXACTLY (not echoing
        // e.message generally, which stays fail-closed against any future
        // page-derived rejection reason per the comment above) is safe and
        // lets this one common case explain itself instead of the opaque
        // generic "declined" alert.
        Alert.alert(
          t(
            e instanceof Error && e.message === BROWSER_PANE_URL_NOT_ALLOWLISTED_ERROR
              ? 'agent_action_confirm_browserpane_failed_url_mismatch'
              : 'agent_action_confirm_browserpane_failed',
          ),
        );
        return;
      }
    }
    try {
      await TerminalEmulator.resolveAgentActionApproval(
        request.runId,
        decision,
        requestSha256,
        actionNonce,
      );
      setPendingAgentActionApproval(null);
      // POLICY-001 (B): count this HUMAN decision for the trust ramp. Fire-
      // and-forget: never delays or fails the approval itself.
      if (useSettingsStore.getState().settings.agentPolicyEngine === true) {
        void recordHumanApprovalDecision(request, decision, policyShellRunner, {
          threshold: useSettingsStore.getState().settings.agentTrustRampThreshold,
        }).then((offer) => {
          if (offer) postTrustRampOffer(offer);
        });
      }
    } catch (e) {
      logError('AgentActionApproval', `resolve ${decision} failed`, e);
      Alert.alert(t('agent_action_confirm_not_ready'));
    } finally {
      setAgentActionResolving(false);
    }
  }, [pendingAgentActionApproval]);
  // Boot theme gate: apply the persisted preset as soon as the non-secret
  // settings blob is hydrated (NOT waiting on fonts or SecureStore), then
  // allow the tree to mount and hide the splash. See lib/boot-theme-gate.ts.
  // Wi-Fi連動オートパイロット: mirror settings.connectivityGuardianEnabled to
  // the native guardian's Keystore store once hydrated and on every change.
  useEffect(() => startConnectivityGuardianMirror(
    TerminalEmulator,
    {
      getState: () => useSettingsStore.getState(),
      subscribe: (listener) => useSettingsStore.subscribe(listener),
    },
    (e) => logError('ConnectivityGuardian', 'mirror write failed', e),
  ), []);
  useEffect(() => {
    const dispose = startBootThemeGate({
      isBaseSettingsLoaded: () => useSettingsStore.getState().isBaseSettingsLoaded,
      subscribe: (listener) => useSettingsStore.subscribe(listener),
      applyPersistedTheme: () => {
        const s = useSettingsStore.getState().settings;
        applyThemeFromSettings(s.uiFont ?? 'blue', s.appFontFamily ?? 'default', fontsLoadedRef.current);
        // The Case File pseudo-boot flash is meant for an actual visible
        // transition INTO Case File (e903916bb). Here the persisted preset is
        // applied behind the native splash before the tree mounts, so there
        // is no transition to disguise — drop the one-shot flag so a cold
        // start never shows it (2026-10-08 build 2478 stuck-overlay report).
        useThemeVersionStore.getState().clearCaseFileBootFlash();
        logInfo('RootLayout', 'Boot theme preset applied: ' + (s.uiFont ?? 'blue'));
      },
      onReady: (reason) => {
        logInfo('RootLayout', 'Boot theme gate ready: ' + reason);
        setBootThemeReady(true);
      },
    });
    return dispose;
  }, []);
  useEffect(() => {
    if (!bootThemeReady) return;
    SplashScreen.hideAsync().catch(() => undefined);
  }, [bootThemeReady]);

  // Runtime theme preset swap. applyThemePreset() rewrites the live
  // colors object in place, re-injects Text.defaultProps.style.fontFamily,
  // and bumps the theme-version store so ShellLayout's root re-mounts
  // with the fresh palette. PTY sessions are unaffected because only
  // JS styles re-compute. Gated on base-settings hydration (never applies
  // the DEFAULT uiFont over a not-yet-loaded persisted one); re-runs when
  // fonts finish loading so Text picks up the real face. De-duplicated
  // against the boot gate's apply by applyThemeFromSettings.
  useEffect(() => {
    if (!baseSettingsLoaded) return;
    if (applyThemeFromSettings(uiFont, appFontFamily, fontsLoaded)) {
      logInfo('RootLayout', 'Theme preset applied: ' + uiFont);
    }
  }, [uiFont, appFontFamily, fontsLoaded, baseSettingsLoaded]);

  useEffect(() => {
    logLifecycle('RootLayout', 'mounted');
    logInfo('RootLayout', 'Initializing stores...');

    useI18n.getState().loadLocale();
    logInfo('RootLayout', 'Loaded: i18n');
    useThemeStore.getState().loadTheme();
    logInfo('RootLayout', 'Loaded: theme');
    useA11yStore.getState().loadConfig();
    logInfo('RootLayout', 'Loaded: a11y');
    usePluginStore.getState().loadPlugins();
    logInfo('RootLayout', 'Loaded: plugins');
    useCosmeticStore.getState().loadCosmetics();
    logInfo('RootLayout', 'Loaded: cosmetics');
    useDmPairingStore.getState().loadPairings();
    logInfo('RootLayout', 'Loaded: dm-pairings');
    // 2026-08-06 on-device QA finding (docs/superpowers/DEFERRED.md):
    // useDotfilesStore.loadConfig() had no caller anywhere in the codebase,
    // so the PAT/gistId/includeAgentData toggle never survived an app
    // restart — every store above follows this same boot-time load pattern.
    useDotfilesStore.getState().loadConfig();
    logInfo('RootLayout', 'Loaded: dotfiles-sync');
    // 2026-08-06 on-device QA finding: restores the last real page any
    // Browser Pane visited, so a cold start (e.g. from a browser-pane
    // agent action's approval notification tap) has it available as
    // BrowserPane.tsx's fallback initial URL — see that file's
    // initialResolvedUrl comment.
    useBrowserStore.getState().loadLastOpenedUrl();
    logInfo('RootLayout', 'Loaded: browser-last-url');
    // 2026-08-06 on-device QA follow-up (same "load() has no caller" pattern
    // as useDotfilesStore above, found by Codex while reviewing that fix):
    // AI Pane conversation history was persisted on every update but never
    // read back, so every restart silently emptied all chat history.
    useAIPaneStore.getState().load();
    logInfo('RootLayout', 'Loaded: ai-pane-conversations');
    // Same pattern: SSH profiles were persisted on add/update but never
    // loaded back, so every restart silently emptied the profile list even
    // though the underlying AsyncStorage data was intact.
    useProfileStore.getState().loadProfiles();
    logInfo('RootLayout', 'Loaded: ssh-profiles');

    // Resolve dynamic HOME path from native layer
    import('@/lib/home-path').then(({ initHomePath }) => {
      initHomePath().then(() => logInfo('RootLayout', 'Loaded: homePath'));
    });

    loadSettings().then(() => {
      logInfo('RootLayout', 'Loaded: settings');
      // Boot-time .env reconciliation (2026-08-03, docs/superpowers/DEFERRED.md):
      // a key configured before flushPendingAgentEnvSync existed (or never
      // re-saved since) can be correctly in SecureStore/Settings while
      // ~/.shelly/agents/.env has no matching line, so the capability broker
      // fails closed on every autonomous run needing it — see
      // reconcileApiKeysToEnv's own doc comment for the reproduction.
      void reconcileApiKeysToEnv();
    }).catch((e: any) => {
      logError('RootLayout', 'loadSettings failed', e);
    });

    let disposed = false;
    const runNativeShell = async (cmd: string, timeoutMs = 30_000) => {
      const result = await execCommand(cmd, timeoutMs);
      if (result.exitCode !== 0) throw new Error(result.stderr || `exit ${result.exitCode}`);
      return result.stdout;
    };

    // Restore agent metadata immediately so manual @agent commands work after
    // launch. Heavy log sync and script/alarm repair are still deferred below.
    void (async () => {
      try {
        const { initHomePath } = await import('@/lib/home-path');
        await initHomePath();
        if (disposed) return;
        await loadAgentsFromDisk(runNativeShell, {
          syncLogs: false,
          repairSchedules: true,
          repairDelayMs: BACKGROUND_AGENT_REPAIR_DELAY_MS,
          shouldRepair: () => !disposed && AppState.currentState === 'active',
        });
        logInfo('RootLayout', 'Loaded: agents');
      } catch (e: any) {
        logError('RootLayout', 'loadAgentsFromDisk failed', e);
      }
    })();

    // In-app updater disk hygiene (DEFERRED.md P1 (p)): delete already-installed
    // Shelly-android-*.apk downloads (~660MB each) from the app-owned download
    // dir. Deferred so it never competes with boot work.
    const staleApkCleanupTimer = setTimeout(() => {
      if (disposed) return;
      void import('@/components/layout/BuildsModal')
        .then(({ cleanupStaleReleaseApksOnStartup }) => cleanupStaleReleaseApksOnStartup())
        .catch((e: any) => logError('RootLayout', 'stale APK cleanup failed', e));
    }, 15_000);

    // Claude Code / Antigravity follow their vendors on unmetered Wi-Fi. Late, so
    // it never competes with boot work; the script limits how often it checks.
    const managedCliUpdateTimer = setTimeout(() => {
      if (disposed) return;
      void import('@/lib/managed-cli-update')
        .then(({ runManagedCliAutoUpdate }) => runManagedCliAutoUpdate(useSettingsStore.getState().settings.cliAutoUpdateWifi))
        .catch((e: any) => logError('RootLayout', 'managed CLI update failed', e));
    }, 60_000);

    // Refresh on-disk run logs immediately on active startup or foregrounding.
    // After an immediate sync, the startup timer only starts the periodic refresh.
    let agentLogSyncInFlight = false;
    let agentLogSyncReady = false;
    let agentLogInterval: ReturnType<typeof setInterval> | null = null;
    const agentRunLogNoticeTracker = new AgentRunLogNoticeTracker();
    const syncAgentLogs = async () => {
      if (disposed || agentLogSyncInFlight) return;
      agentLogSyncInFlight = true;
      try {
        await import('@/lib/home-path').then(({ initHomePath }) => initHomePath());
        if (disposed) return;
        agentRunLogNoticeTracker.beginSync(useAgentStore.getState().runHistory);
        await syncAgentRunLogsFromDisk(runNativeShell);
        if (disposed) return;
        const agentState = useAgentStore.getState();
        for (const log of agentRunLogNoticeTracker.completeSync(agentState.runHistory)) {
          const agentName = agentState.agents.find((agent) => agent.id === log.agentId)?.name ?? log.agentId;
          // A skipped run (STOP-ALL, previous run still active) is not "Done."
          postAgentCompanionNotice(log, agentName, t(log.status === 'skipped' ? 'agentplan.run_now_skipped' : 'agentplan.run_now_done'));
          // Unattended multi-step runs: replay the log's per-step records as
          // one hand-off digest in the agent's own thread (lib/agent-handoff.ts).
          // Own try/catch: a narration failure must never skip the remaining
          // companion notices in this batch.
          try {
            postAgentHandoffDigest(log, agentName, t);
          } catch (handoffError: any) {
            logError('Handoff', 'digest post failed', handoffError);
          }
        }
      } catch (e: any) {
        logError('RootLayout', 'syncAgentRunLogsFromDisk failed', e);
      } finally {
        agentLogSyncInFlight = false;
      }
    };
    const agentLogStartTimer = setTimeout(() => {
      if (disposed) return;
      if (!agentLogSyncReady) {
        agentLogSyncReady = true;
        void syncAgentLogs();
      }
      agentLogInterval = setInterval(syncAgentLogs, AGENT_LOG_SYNC_INTERVAL_MS);
    }, BACKGROUND_AGENT_LOG_START_DELAY_MS);
    const agentLogSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        agentLogSyncReady = true;
        void syncAgentLogs();
      }
    });
    if (AppState.currentState === 'active') {
      agentLogSyncReady = true;
      void syncAgentLogs();
    }



    // Wire savepoint auto-save subscriber. The store's `pendingRequest` is
    // set from use-terminal-output (file-change-detected) and from other hooks,
    // but after the Plan B / Superset migration nothing consumed it — so the
    // 💾 badge never fired. Subscribe here at the root and run checkAndSave
    // via JNI execCommand in the active session's currentDir.
    import('@/store/savepoint-store').then(({ useSavepointStore }) => {
      import('@/hooks/use-native-exec').then(({ execCommand }) => {
        import('@/lib/auto-savepoint').then(({ checkAndSave, initGitIfNeeded, isHomeDir }) => {
          import('@/store/terminal-store').then(({ useTerminalStore }) => {
            const runCmd = async (cmd: string) => {
              const r = await execCommand(cmd, 30_000);
              return { stdout: r.stdout, exitCode: r.exitCode };
            };
            let inFlight = false;
            useSavepointStore.subscribe((state, prev) => {
              if (!state.pendingRequest || state.pendingRequest === prev.pendingRequest) return;
              if (inFlight) return;
              if (!state.isEnabled) {
                useSavepointStore.getState().clearPendingRequest();
                return;
              }
              const ts = useTerminalStore.getState();
              const session = ts.sessions.find((s) => s.id === ts.activeSessionId);
              const dir = session?.currentDir;
              if (!dir) {
                useSavepointStore.getState().clearPendingRequest();
                return;
              }
              inFlight = true;
              useSavepointStore.getState().setSaving(true);
              (async () => {
                try {
                  // Never make $HOME a savepoint repo (credentials live there).
                  if (await isHomeDir(dir, runCmd)) return;
                  await initGitIfNeeded(dir, runCmd);
                  const result = await checkAndSave(dir, runCmd, (issues) => {
                    useSavepointStore.getState().setSecurityWarnings(
                      issues.map((i) => `${i.file}: ${i.label}`),
                    );
                  });
                  if (result) {
                    useSavepointStore.getState().flashBadge();
                  }
                } catch (e) {
                  logError('SavepointBridge', 'checkAndSave failed', e);
                } finally {
                  useSavepointStore.getState().setSaving(false);
                  useSavepointStore.getState().clearPendingRequest();
                  inFlight = false;
                }
              })();
            });
            logInfo('RootLayout', 'Loaded: savepoint bridge');
          });
        });
      });
    });

    // Wire voice-chain bridge so VoiceChat can execute terminal commands.
    // The bridge was exported but never hooked up, leaving the voice dialogue
    // loop unable to reach the terminal.
    import('@/hooks/use-voice-chat').then(({ setVoiceChainBridge }) => {
      import('@/hooks/use-native-exec').then(({ execCommand }) => {
        setVoiceChainBridge(async (cmd) => {
          const r = await execCommand(cmd, 30_000);
          return { stdout: r.stdout, stderr: r.stderr };
        });
        logInfo('RootLayout', 'Loaded: voice-chain bridge');
      });
    });

    // Initialize reduce-motion detection for sound/animation system
    useSoundStore.getState().initReduceMotion();

    // Deep-link handler — routes `shelly://` URLs into the right in-app
    // surface instead of kicking users out to an external browser.
    //
    // Supported schemes so far:
    //   shelly://browser?url=<encoded>  — navigate the Browser Pane to a URL.
    //                                     Adds a browser pane if none exists.
    //   shelly://scouter                 — open Scouter detail.
    //   shelly://backup | shelly://restore — open the encrypted backup / restore modal.
    //   shelly:///agent-chat?compose=1   — open Agent Chat and focus input.
    //   shelly://agent-chat?compose=1    — legacy form, still accepted.
    //
    // Primary client today is `shelly-cs open <codespace>` which fires
    //   am start -a android.intent.action.VIEW \
    //     -d 'shelly://browser?url=https%3A%2F%2F<name>.github.dev'
    // to keep the codespace web UI inside Shelly instead of Chrome.
    let agentChatResumeInFlight = false;

    const normalizeDeepLinkTarget = (parsed: { hostname?: string | null; path?: string | null }) => {
      const pathTarget = typeof parsed.path === 'string'
        ? parsed.path.replace(/^\/+/, '').split('/')[0]
        : '';
      const hostTarget = typeof parsed.hostname === 'string' ? parsed.hostname : '';
      return pathTarget || hostTarget;
    };

    // focusPaneByTab (and its visiblePresetForSlot helper) now live in
    // lib/pane-focus.ts — shared with components/panes/TerminalPane.tsx's
    // `@agent` mention hand-off, which needs the identical "make the AI
    // pane visible before queuing a hand-off" sequence.

    const waitForMultiPaneHydration = () => new Promise<void>((resolve) => {
      if (useMultiPaneStore.getState()._hasHydrated) {
        resolve();
        return;
      }
      let unsubscribe: (() => void) | null = null;
      const done = () => {
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        resolve();
      };
      unsubscribe = useMultiPaneStore.subscribe((state) => {
        if (state._hasHydrated) done();
      });
    });

    const sleep = (ms: number) => new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

    const matchesWidgetPromptTarget = (
      session: AgentChatSession,
      target: WidgetPromptTarget | null | undefined,
    ) => {
      if (!target) return false;
      return Boolean(
        (target.codexSessionId && sameCodexSessionId(session.codexSessionId, target.codexSessionId)) ||
          (target.ptySessionId && session.ptySessionId === target.ptySessionId) ||
          (target.shellySessionId && session.shellySessionId === target.shellySessionId),
      );
    };

    const normalizeCodexSessionId = (sessionId: string | null | undefined): string | null => {
      const trimmed = sessionId?.trim();
      if (!trimmed) return null;
      return /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(trimmed)?.[1] ?? trimmed;
    };

    const sameCodexSessionId = (
      left: string | null | undefined,
      right: string | null | undefined,
    ): boolean => {
      const leftValue = normalizeCodexSessionId(left);
      const rightValue = normalizeCodexSessionId(right);
      return Boolean(leftValue && rightValue && leftValue === rightValue);
    };

    const ptyAuthoritativeWidgetSession = (session: AgentChatSession): AgentChatSession => ({
      ...session,
      currentStatus: 'idle',
    });

    const approvalAuthoritativeWidgetSession = (session: AgentChatSession): AgentChatSession => ({
      ...session,
      currentStatus: 'WAITING_PERMISSION',
    });

    const resumeLatestAgentChatSession = async (
      preferredTarget?: WidgetPromptTarget | null,
    ): Promise<{ session: AgentChatSession; resumedSession: AgentChatSession } | null> => {
      await useAgentChatStore.getState().refresh().catch((e) => {
        logError('DeepLink', 'Agent Chat refresh before resume failed', e);
      });
      const { sessions, latestSessionId, bindCodexSessionToPty } = useAgentChatStore.getState();
      const session = sessions.find((candidate) => matchesWidgetPromptTarget(candidate, preferredTarget))
        ?? sessions.find((candidate) => candidate.codexSessionId === latestSessionId)
        ?? sessions[0]
        ?? null;
      if (!session) {
        logInfo('DeepLink', 'Agent Chat resume skipped: no Codex session');
        return null;
      }

      const result = await resumeCodexSession(session, {
        addTerminalPane: (tab) => useMultiPaneStore.getState().addPane(tab),
      }).catch((e) => {
        logError('DeepLink', 'Agent Chat resume failed', e);
        return null;
      });
      if (!result) return null;
      if (result.status === 'failed') {
        logInfo('DeepLink', `Agent Chat resume failed: ${result.reason}`);
        return null;
      }

      let resumedSession = session;
      const terminalSession = useTerminalStore.getState().sessions.find((candidate) => candidate.id === result.sessionId);
      if (terminalSession?.nativeSessionId) {
        const now = Date.now();
        const cwd = session.cwd ?? terminalSession.currentDir;
        bindCodexSessionToPty(session.codexSessionId, {
          ptySessionId: terminalSession.nativeSessionId,
          shellySessionId: terminalSession.id,
          cwd,
          startedAt: now,
          lastSeenAt: now,
        });
        resumedSession = {
          ...session,
          ptySessionId: terminalSession.nativeSessionId,
          shellySessionId: terminalSession.id,
          cwd,
          bindingConfidence: 'reliable',
        };
      }
      logInfo('DeepLink', `Agent Chat resume ${result.status}: ${result.sessionId}`);
      return { session, resumedSession };
    };

    const latestWidgetSession = (session: AgentChatSession): AgentChatSession => {
      const latest = useAgentChatStore.getState().sessions
        .find((candidate) => sameCodexSessionId(candidate.codexSessionId, session.codexSessionId));
      if (!latest) return session;
      return {
        ...latest,
        ptySessionId: session.ptySessionId ?? latest.ptySessionId,
        shellySessionId: session.shellySessionId ?? latest.shellySessionId,
        bindingConfidence: session.bindingConfidence === 'reliable'
          ? 'reliable'
          : latest.bindingConfidence,
      };
    };

    const waitForWidgetCodexReady = async (session: AgentChatSession, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      let current = latestWidgetSession(session);
      let last = await getCodexReplyReadiness(ptyAuthoritativeWidgetSession(current)).catch(() => null);
      while (!last?.ready && Date.now() < deadline) {
        if (last?.reason === 'interactive_prompt') break;
        await sleep(650);
        await useAgentChatStore.getState().refresh().catch(() => undefined);
        current = latestWidgetSession(current);
        last = await getCodexReplyReadiness(ptyAuthoritativeWidgetSession(current)).catch(() => null);
      }
      return { readiness: last, session: current };
    };

    const waitForWidgetCodexApprovalReady = async (session: AgentChatSession, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      let noApprovalPromptSince: number | null = null;
      let current = latestWidgetSession(session);
      let last = await getCodexApprovalReadiness(approvalAuthoritativeWidgetSession(current)).catch(() => null);
      while (!last?.ready && Date.now() < deadline) {
        if (last?.reason === 'no_approval_prompt') {
          noApprovalPromptSince ??= Date.now();
          if (Date.now() - noApprovalPromptSince >= 3_000) break;
        } else {
          noApprovalPromptSince = null;
        }
        await sleep(650);
        await useAgentChatStore.getState().refresh().catch(() => undefined);
        current = latestWidgetSession(current);
        last = await getCodexApprovalReadiness(approvalAuthoritativeWidgetSession(current)).catch(() => null);
      }
      return { readiness: last, session: current };
    };

    const drainWidgetPromptForSession = async (session: AgentChatSession) => {
      if (!TerminalEmulator.consumeScouterWidgetPendingPrompt) {
        await TerminalEmulator.markScouterWidgetPromptFailed?.('Widget prompt bridge unavailable').catch(() => undefined);
        return;
      }
      const { readiness, session: readySession } = await waitForWidgetCodexReady(session);
      const ready = readiness;
      if (!ready?.ready) {
        if (ready?.reason === 'interactive_prompt') {
          await TerminalEmulator.markScouterWidgetChoicePending?.('Codex is waiting for a terminal choice').catch(() => undefined);
        } else {
          // Retention: do NOT mark failed here — recordWidgetPromptFailed clears
          // the pending prompt, losing it permanently. A resumed Codex that is
          // just slow to become ready (cold post-update boot, rate-limit
          // handshake) should keep the prompt pending so a subsequent widget
          // tap / deep link can redeliver within the native 2-minute window.
          logInfo('DeepLink', `Widget prompt kept pending (not ready: ${ready?.reason ?? 'not_ready'})`);
          return;
        }
        logInfo('DeepLink', `Widget prompt drain skipped: ${ready?.reason ?? 'not_ready'}`);
        return;
      }
      const screenText = await TerminalEmulator.getScreenText(ready.nativeSessionId).catch(() => null);
      if (typeof screenText === 'string' && detectCodexApprovalPrompt(screenText)) {
        await TerminalEmulator.markScouterWidgetPromptFailed?.('Codex approval is pending').catch(() => undefined);
        logInfo('DeepLink', 'Widget prompt drain skipped: approval pending');
        return;
      }
      if (typeof screenText === 'string' && detectCodexInteractivePrompt(screenText)) {
        await TerminalEmulator.markScouterWidgetChoicePending?.('Codex is waiting for a terminal choice').catch(() => undefined);
        logInfo('DeepLink', 'Widget prompt drain skipped: interactive choice pending');
        return;
      }
      const pending = await TerminalEmulator.consumeScouterWidgetPendingPrompt(
        readySession.codexSessionId,
        readySession.ptySessionId ?? null,
        readySession.shellySessionId ?? null,
      ).catch((e) => {
        logError('DeepLink', 'Widget prompt consume failed', e);
        return null;
      });
      if (!pending?.prompt?.trim()) {
        await TerminalEmulator.markScouterWidgetPromptFailed?.('Widget prompt no longer matches the resumed Codex session').catch(() => undefined);
        logInfo('DeepLink', 'Widget prompt drain skipped: no matching pending prompt');
        return;
      }

      const result = await sendCodexReply(ptyAuthoritativeWidgetSession(readySession), pending.prompt).catch(() => ({
        status: 'failed' as const,
        reason: 'screen_unavailable' as const,
      }));
      if (result.status === 'sent') {
        await TerminalEmulator.markScouterWidgetPromptQueued?.(pending.prompt).catch(() => undefined);
        await useAgentChatStore.getState().refresh().catch(() => undefined);
        logInfo('DeepLink', 'Widget prompt sent after Codex resume');
        return;
      }
      const reason = result.reason;
      await TerminalEmulator.markScouterWidgetPromptFailed?.(`Codex prompt send blocked: ${reason}`).catch(() => undefined);
      logInfo('DeepLink', `Widget prompt send blocked: ${reason}`);
    };

    const normalizeApprovalDecision = (value: string | null | undefined): CodexApprovalDecision | null => {
      if (value === 'allow' || value === 'deny') return value;
      return null;
    };

    const markWidgetApprovalFailed = async (message: string) => {
      if (TerminalEmulator.markScouterWidgetApprovalFailed) {
        await TerminalEmulator.markScouterWidgetApprovalFailed(message).catch(() => undefined);
      } else {
        await TerminalEmulator.markScouterWidgetPromptFailed?.(message).catch(() => undefined);
      }
    };

    const markWidgetApprovalResolved = async () => {
      await TerminalEmulator.markScouterWidgetApprovalResolved?.().catch(() => undefined);
    };

    const drainWidgetApprovalForSession = async (
      session: AgentChatSession,
      requestedDecision: CodexApprovalDecision | null,
    ) => {
      if (!TerminalEmulator.consumeScouterWidgetPendingApproval) {
        await markWidgetApprovalFailed('Widget approval bridge unavailable');
        return;
      }
      const { readiness, session: readySession } = await waitForWidgetCodexApprovalReady(session);
      const ready = readiness;
      if (!ready?.ready) {
        if (ready?.reason === 'no_approval_prompt') {
          const pending = await TerminalEmulator.consumeScouterWidgetPendingApproval(
            readySession.codexSessionId,
            readySession.ptySessionId ?? null,
            readySession.shellySessionId ?? null,
          ).catch((e) => {
            logError('DeepLink', 'Widget approval auto-resolve consume failed', e);
            return null;
          });
          const pendingDecision = normalizeApprovalDecision(pending?.decision);
          if (pending && (!requestedDecision || pendingDecision === requestedDecision)) {
            await markWidgetApprovalResolved();
            await useAgentChatStore.getState().refresh().catch(() => undefined);
            logInfo('DeepLink', 'Widget approval resolved without prompt after Codex resume');
            return;
          }
        }
        await markWidgetApprovalFailed(
          `Codex approval resume did not become ready: ${ready?.reason ?? 'not_ready'}`,
        );
        logInfo('DeepLink', `Widget approval drain skipped: ${ready?.reason ?? 'not_ready'}`);
        return;
      }
      const pending = await TerminalEmulator.consumeScouterWidgetPendingApproval(
        readySession.codexSessionId,
        readySession.ptySessionId ?? null,
        readySession.shellySessionId ?? null,
      ).catch((e) => {
        logError('DeepLink', 'Widget approval consume failed', e);
        return null;
      });
      if (!pending) {
        await markWidgetApprovalFailed('Widget approval no longer matches the resumed Codex session');
        logInfo('DeepLink', 'Widget approval drain skipped: no matching pending approval');
        return;
      }
      const decision = normalizeApprovalDecision(pending.decision);
      if (!decision) {
        await markWidgetApprovalFailed('Widget approval decision is missing');
        logInfo('DeepLink', 'Widget approval drain skipped: missing decision');
        return;
      }
      if (requestedDecision && requestedDecision !== decision) {
        await markWidgetApprovalFailed('Widget approval decision changed before Codex resumed');
        logInfo('DeepLink', 'Widget approval drain skipped: decision mismatch');
        return;
      }

      const result = await sendCodexApproval(approvalAuthoritativeWidgetSession(readySession), decision).catch(() => ({
        status: 'failed' as const,
        reason: 'screen_unavailable' as const,
      }));
      if (result.status === 'sent') {
        await TerminalEmulator.markScouterWidgetApprovalDecision?.(decision).catch(() => undefined);
        await useAgentChatStore.getState().refresh().catch(() => undefined);
        logInfo('DeepLink', `Widget approval ${decision} sent after Codex resume`);
        return;
      }
      const reason = result.reason;
      await markWidgetApprovalFailed(`Codex approval send blocked: ${reason}`);
      logInfo('DeepLink', `Widget approval send blocked: ${reason}`);
    };

    const queryValue = (value: string | string[] | undefined): string | undefined =>
      Array.isArray(value) ? value[0] : value;

    const returnHomeFromWidgetFlow = () => {
      void TerminalEmulator.returnToHome?.().catch(() => undefined);
    };

    const fallbackActionApprovalRequestDirUri = `${FileSystem.documentDirectory}home/.shelly/agents/action-approvals`;
    const notifiedActionApprovals = new Map<string, { runId: string; agentId?: string; seenAt: number }>();
    let actionApprovalRequestDirUri: string | null = null;
    const trimActionFileUri = (uri: string) => uri.replace(/\/+$/, '');
    const joinActionFileUri = (dirUri: string, name: string) => `${trimActionFileUri(dirUri)}/${name}`;
    const safeActionFilePart = (value: string) =>
      value.replace(/[^A-Za-z0-9_.=-]/g, '_').slice(0, 160) || 'request';

    // Stale-request screening (lib/agent-stale-approval.ts): both request
    // dirs live directly under ~/.shelly/agents, so the agent JSON and the
    // deleteAgent tombstone are resolved relative to the request dir's parent.
    const isApprovalAgentGone = async (requestDirUri: string, agentId: string) => {
      const agentsDirUri = trimActionFileUri(requestDirUri).replace(/\/[^/]+$/, '');
      const state = useAgentStore.getState();
      return resolveAgentGone(agentId, {
        isSafeAgentId,
        storeLoaded: state.isLoaded,
        storeHasAgent: (id) => state.agents.some((a) => a.id === id),
        pathExists: async (rel) => {
          const info = await FileSystem.getInfoAsync(`${agentsDirUri}/${rel}`).catch(() => null);
          return info ? info.exists : null;
        },
      });
    };

    const parseActionApprovalRequest = (raw: unknown): AgentActionApprovalRequest | null => {
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
      if (!value) return null;
      const str = (field: string) => typeof value[field] === 'string' ? (value[field] as string).trim() : '';
      const runId = str('runId');
      const agentId = str('agentId');
      const actionType = str('actionType');
      if (!runId || !agentId) return null;
      if (
        actionType !== 'draft' &&
        actionType !== 'notify' &&
        actionType !== 'webhook' &&
        actionType !== 'cli' &&
        actionType !== 'intent' &&
        actionType !== 'dm-reply' &&
        actionType !== 'browser-pane' &&
        actionType !== 'social-post' &&
        actionType !== 'api-call'
      ) {
        return null;
      }
      const expiresAtRaw = value.expiresAt;
      const expiresAt = typeof expiresAtRaw === 'number' && Number.isFinite(expiresAtRaw)
        ? expiresAtRaw
        : null;
      const intentModeRaw = str('intentMode');
      const intentMode = isAgentIntentMode(intentModeRaw) ? intentModeRaw : null;
      const browserPaneActionKindRaw = str('browserPaneActionKind');
      const browserPaneActionKind =
        browserPaneActionKindRaw === 'click' || browserPaneActionKindRaw === 'fill' || browserPaneActionKindRaw === 'extractText'
          ? browserPaneActionKindRaw
          : null;
      return {
        runId,
        agentId,
        agentName: str('agentName') || null,
        toolLabel: str('toolLabel') || null,
        actionType,
        preview: str('preview') || null,
        destinationHost: str('destinationHost') || null,
        destinationHostAllowlisted: value.destinationHostAllowlisted === true,
        command: str('command') || null,
        safetyLevel: str('safetyLevel') || null,
        safetyReason: str('safetyReason') || null,
        payloadPath: str('payloadPath') || null,
        resultPath: str('resultPath') || null,
        ts: str('ts') || null,
        expiresAt,
        requestSha256: str('requestSha256') || null,
        intentMode,
        intentTarget: str('intentTarget') || null,
        intentShareText: str('intentShareText') || null,
        dmPairingId: str('dmPairingId') || null,
        dmPairingLabel: str('dmPairingLabel') || null,
        dmReplyText: typeof value.dmReplyText === 'string' ? value.dmReplyText : null,
        browserPaneActionKind,
        browserPaneSelector: str('browserPaneSelector') || null,
        browserPaneValue: typeof value.browserPaneValue === 'string' ? value.browserPaneValue : null,
        browserPaneUrlAllowlist: typeof value.browserPaneUrlAllowlist === 'string' ? value.browserPaneUrlAllowlist : null,
        // Only ever populated by the native readAgentActionApprovalRequest
        // round trip (freshly minted per read). The raw-JSON fallback path
        // and the notify-only poll loop below never set it, and must not --
        // resolvePendingAgentActionApproval treats a missing nonce as "not
        // ready" rather than silently skipping the replay check.
        actionNonce: str('actionNonce') || null,
        // 2026-07-14: accepts a real JSON boolean (Node executor) or the
        // string "true"/"false" the .sh executor emits via bash printf —
        // never "1"/"0" (both executors were updated to avoid that shape
        // specifically so this parses identically either way).
        autoAccept: value.autoAccept === true || value.autoAccept === 'true',
        // POLICY-001: informational only — the executor writes this file, so
        // policy decisions use trustedRequestOrigin() instead (review M2).
        origin: typeof value.origin === 'string' ? value.origin : null,
      };
    };

    const actionApprovalKey = (request: AgentActionApprovalRequest) => JSON.stringify({
      runId: request.runId,
      agentId: request.agentId,
      actionType: request.actionType,
      preview: request.preview,
      destinationHost: request.destinationHost,
      destinationHostAllowlisted: request.destinationHostAllowlisted,
      command: request.command,
      safetyLevel: request.safetyLevel,
      safetyReason: request.safetyReason,
      payloadPath: request.payloadPath,
      resultPath: request.resultPath,
      ts: request.ts,
      expiresAt: request.expiresAt,
      requestSha256: request.requestSha256,
      intentMode: request.intentMode,
      intentTarget: request.intentTarget,
      intentShareText: request.intentShareText,
      dmPairingId: request.dmPairingId,
      dmPairingLabel: request.dmPairingLabel,
      dmReplyText: request.dmReplyText,
      browserPaneActionKind: request.browserPaneActionKind,
      browserPaneSelector: request.browserPaneSelector,
      browserPaneValue: request.browserPaneValue,
      browserPaneUrlAllowlist: request.browserPaneUrlAllowlist,
    });

    const getActionApprovalRequestDirUri = async () => {
      if (actionApprovalRequestDirUri) return actionApprovalRequestDirUri;
      if (TerminalEmulator.getAgentActionApprovalBridgePaths) {
        const paths = await TerminalEmulator.getAgentActionApprovalBridgePaths().catch((e) => {
          logError('AgentActionApproval', 'bridge path lookup failed', e);
          return null;
        });
        if (paths?.requestDirUri) {
          actionApprovalRequestDirUri = trimActionFileUri(paths.requestDirUri);
          logInfo('AgentActionApproval', `watching ${paths.requestDirPath}`);
          return actionApprovalRequestDirUri;
        }
      }
      actionApprovalRequestDirUri = trimActionFileUri(fallbackActionApprovalRequestDirUri);
      return actionApprovalRequestDirUri;
    };

    const readActionApprovalRequest = async (runId: string) => {
      if (TerminalEmulator.readAgentActionApprovalRequest) {
        return parseActionApprovalRequest(await TerminalEmulator.readAgentActionApprovalRequest(runId));
      }
      const dirUri = await getActionApprovalRequestDirUri();
      const name = `action-${safeActionFilePart(runId)}.json`;
      const fileUri = joinActionFileUri(dirUri, name);
      const raw = await FileSystem.readAsStringAsync(fileUri);
      return parseActionApprovalRequest(JSON.parse(raw));
    };

    const handleAgentActionConfirm = async (runId: string) => {
      if (!runId) return;
      try {
        const request = await readActionApprovalRequest(runId);
        if (
          !request ||
          (request.actionType !== 'cli' &&
            request.actionType !== 'intent' &&
            request.actionType !== 'dm-reply' &&
            request.actionType !== 'browser-pane' &&
            request.actionType !== 'social-post')
        ) {
          Alert.alert(t('agent_action_confirm_not_ready'));
          return;
        }
        if (request.expiresAt && request.expiresAt < Date.now()) {
          Alert.alert(t('agent_action_confirm_expired'));
          return;
        }
        setPendingAgentActionApproval(request);
      } catch (e) {
        logError('AgentActionApproval', `read request failed run=${runId}`, e);
        Alert.alert(t('agent_action_confirm_not_ready'));
      }
    };

    // Isolated from handleDeepLink's own (very large) control-flow graph on
    // purpose — TS's narrowing of a fresh discriminated union inside a huge,
    // deeply-nested async function was unreliable here (a bare `if
    // (result.ok)` inline still reported "Property 'error' does not exist on
    // type '{ ok: true; ... }'" in the else branch); a small standalone
    // function narrows the SAME type correctly.
    const logXOAuthResult = (result: XOAuthCallbackResult) => {
      if (isXOAuthSuccess(result)) {
        logInfo('DeepLink', `X OAuth connect succeeded: ${result.connectorId}`);
      } else {
        logError('DeepLink', `X OAuth connect failed: ${result.error ?? 'unknown error'}`);
      }
    };

    const handleHayatoChatLink = async (url: string) => {
      const res = resolveHayatoChatLink(url, useSettingsStore.getState().settings.hayatoChatSlugs);
      if (res.kind === 'ignore') return;
      if (res.kind === 'unresolved') {
        ToastAndroid.show(t('hayato_chat.unresolved'), ToastAndroid.SHORT);
        return;
      }
      try {
        const queued = await hayatoChatRequestQueue.enqueue(res.slug);
        if (queued) ToastAndroid.show(t('hayato_chat.queued', { slug: res.slug }), ToastAndroid.SHORT);
      } catch {
        logError('DeepLink', 'chat request enqueue failed');
      }
    };

    const handleDeepLink = async (url: string) => {
      try {
        // hayato://chat/<slug>: display + enqueue only (lib/hayato-chat-link.ts).
        // Handled before the generic shelly:// target logic below, which would
        // read the slug as the target. Never logs the URI or slug.
        if (isHayatoSchemeUrl(url)) {
          await handleHayatoChatLink(url);
          return;
        }
        const parsed = Linking.parse(url);
        const target = normalizeDeepLinkTarget(parsed);
        // `shelly agent add` notification Approve/Reject: handled BEFORE the
        // generic "received:" log line below, which would otherwise write the
        // single-use nonce to logcat (readable by the shell's uid).
        if (target === 'agent-add-decision') {
          await waitForMultiPaneHydration();
          const q = parsed.queryParams ?? {};
          const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);
          logInfo('DeepLink', 'received: agent-add-decision');
          await handleAgentAddDecisionDeepLink({
            reqId: first(q.reqId),
            decision: first(q.decision),
            nonce: first(q.nonce),
          });
          return;
        }
        if (target === 'closepaw-launch') {
          const q = parsed.queryParams ?? {};
          const nonce = Array.isArray(q.nonce) ? q.nonce[0] : q.nonce;
          logInfo('DeepLink', 'received: closepaw-launch');
          if (typeof nonce === 'string' && TerminalEmulator.launchDeferredClosePaw) {
            const outcome = await TerminalEmulator.launchDeferredClosePaw(nonce).catch(() => 'failed');
            logInfo('DeepLink', `closepaw-launch -> ${outcome}`);
            const key = closePawOutcomeKey(outcome);
            if (key) postClosePawChatLine(t(key));
          }
          return;
        }
        if (target === 'closepaw-decision') {
          await waitForMultiPaneHydration();
          const q = parsed.queryParams ?? {};
          const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);
          logInfo('DeepLink', 'received: closepaw-decision');
          await handleClosePawDecisionDeepLink({ reqId: first(q.reqId), decision: first(q.decision), nonce: first(q.nonce) });
          return;
        }
        if (target === 'agent-add-disable') {
          await waitForMultiPaneHydration();
          const q = parsed.queryParams ?? {};
          const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);
          logInfo('DeepLink', 'received: agent-add-disable');
          await handleAgentAddDisableDeepLink({ agentId: first(q.agentId), nonce: first(q.nonce) });
          return;
        }
        logInfo(
          'DeepLink',
          `received: ${url} → target=${target || '(none)'} host=${parsed.hostname ?? '(null)'} path=${parsed.path ?? '(null)'} params=${JSON.stringify(parsed.queryParams)}`,
        );
        if (target === 'browser') {
          await waitForMultiPaneHydration();
          const raw = parsed.queryParams?.url;
          const browserUrl = Array.isArray(raw) ? raw[0] : raw;
          if (typeof browserUrl === 'string' && browserUrl.length > 0) {
            // Only addPane('browser') when no Browser Pane is mounted.
            // The store's addPane unconditionally creates a new slot; if
            // we called it on every deep link, repeated `shelly://browser`
            // dispatches would spawn extra Browser Panes side-by-side.
            // BrowserPane reads openSignal.url at initial mount so a
            // freshly-created pane still picks up the URL on first
            // render. (Was: "addPane is idempotent" — that was wrong;
            // verified by use-multi-pane.ts:471.)
            ensureBrowserPane();
            useBrowserStore.getState().openUrl(browserUrl);
            logInfo('DeepLink', `openUrl dispatched: ${browserUrl}`);
          }
        } else if (target === 'clipboard') {
          // shelly://clipboard?text=<encoded>
          // Used by shelly-cs auth to copy the OAuth device code to the
          // clipboard automatically. Avoids making the user squint at the
          // terminal and type the 8-char code by hand.
          const rawText = parsed.queryParams?.text;
          const text = Array.isArray(rawText) ? rawText[0] : rawText;
          if (typeof text === 'string' && text.length > 0) {
            Clipboard.setStringAsync(text).catch((e) => {
              logError('DeepLink', 'clipboard set failed', e);
            });
            logInfo('DeepLink', `clipboard set (${text.length} chars)`);
          }
        } else if (target === 'scouter') {
          useSettingsStore.getState().setShowScouterDetail(true);
          logInfo('DeepLink', 'Scouter detail opened');
        } else if (target === 'monitor') {
          // MONITOR home-screen widget tap (lib/monitor-widget-link.ts).
          await waitForMultiPaneHydration();
          const opened = openMonitorFromWidgetLink(parsed.queryParams, {
            // No free slot (one terminal on the cover screen, or a full grid
            // of terminals): show MONITOR in the focused slot for now; the
            // pane's BACK key puts the previous tab back.
            showMonitorPane: () =>
              ensurePaneByTab('monitor') ||
              swapSlotToMonitor(multiPaneSlotOps()),
            setMonitor: (patch) => useAgentStore.getState().setMonitor(patch),
          });
          logInfo('DeepLink', `MONITOR widget link → pane ${opened ? 'shown' : 'unavailable'}`);
        } else if (target === 'backup' || target === 'restore') {
          // shelly://backup | shelly://restore — open the in-app encrypted
          // backup / restore flow. No query parameter is honoured (no
          // prefilled paths), and the shell file-queue deliberately does NOT
          // accept these (lib/deep-link-queue-policy.ts rejects non-http(s)),
          // so a process in the app sandbox cannot drive the flow.
          useBackupModalStore.getState().open(target);
          logInfo('DeepLink', `backup modal opened (${target})`);
        } else if (target === 'agent-action-confirm') {
          const runId = queryValue(parsed.queryParams?.runId);
          if (typeof runId === 'string') {
            await handleAgentActionConfirm(runId);
          }
        } else if (target === 'agent-chat') {
          await waitForMultiPaneHydration();
          const compose = queryValue(parsed.queryParams?.compose);
          const drainWidgetApproval = normalizeApprovalDecision(queryValue(parsed.queryParams?.drainWidgetApproval));
          const widgetFlow =
            queryValue(parsed.queryParams?.source) === 'widget' ||
            queryValue(parsed.queryParams?.drainWidgetPrompt) === '1' ||
            drainWidgetApproval !== null ||
            queryValue(parsed.queryParams?.returnHome) === '1';
          if (widgetFlow && (compose === '1' || compose === 'true' || drainWidgetApproval !== null)) {
            useAgentChatStore.getState().allowWidgetBindingForWidgetAction();
          }
          const opened = focusPaneByTab('agent-chat');
          if (!opened && widgetFlow) {
            if (drainWidgetApproval) {
              logInfo('DeepLink', 'Widget approval continuing without Agent Chat pane');
            } else {
              logInfo('DeepLink', 'Widget prompt continuing without Agent Chat pane');
            }
          } else if (!opened) {
            return;
          }
          if (compose === '1' || compose === 'true') {
            if (!agentChatResumeInFlight) {
              agentChatResumeInFlight = true;
              let widgetTarget: WidgetPromptTarget | null = null;
              if (widgetFlow && drainWidgetApproval) {
                widgetTarget = TerminalEmulator.getScouterWidgetPendingApprovalTarget
                  ? await TerminalEmulator.getScouterWidgetPendingApprovalTarget().catch((e) => {
                      logError('DeepLink', 'Widget approval target read failed', e);
                      return null;
                    })
                  : null;
              } else if (widgetFlow) {
                widgetTarget = TerminalEmulator.getScouterWidgetPendingPromptTarget
                  ? await TerminalEmulator.getScouterWidgetPendingPromptTarget().catch((e) => {
                      logError('DeepLink', 'Widget prompt target read failed', e);
                      return null;
                    })
                  : null;
              }
              void resumeLatestAgentChatSession(widgetTarget)
                .then(async (outcome) => {
                  if (!widgetFlow) return;
                  if (!outcome) {
                    if (drainWidgetApproval) {
                      await markWidgetApprovalFailed('Codex resume failed');
                      return;
                    }
                    // No resumable Codex session (fresh install / Codex never
                    // run). Cold-start a brand-new `codex` and deliver the
                    // queued widget prompt directly into it.
                    const coldStarted = await coldStartCodexAndDeliverWidgetPrompt({
                      addTerminalPane: (tab) => useMultiPaneStore.getState().addPane(tab),
                    }).catch(() => false);
                    if (!coldStarted) {
                      await TerminalEmulator.markScouterWidgetPromptFailed?.('Codex resume failed').catch(() => undefined);
                    }
                    return;
                  }
                  if (drainWidgetApproval) {
                    await drainWidgetApprovalForSession(outcome.resumedSession, drainWidgetApproval);
                  } else {
                    await drainWidgetPromptForSession(outcome.resumedSession);
                  }
                })
                .finally(() => {
                  agentChatResumeInFlight = false;
                  if (widgetFlow) {
                    returnHomeFromWidgetFlow();
                    return;
                  }
                  focusPaneByTab('agent-chat');
                  useAgentChatStore.getState().requestComposeFocus();
                });
            } else {
              logInfo('DeepLink', 'Agent Chat resume skipped: already in flight');
              if (!widgetFlow) {
                useAgentChatStore.getState().requestComposeFocus();
              } else {
                returnHomeFromWidgetFlow();
              }
            }
          } else if (widgetFlow) {
            returnHomeFromWidgetFlow();
          }
          logInfo('DeepLink', `Agent Chat ${opened ? 'opened' : 'open failed'}`);
        } else if (target === 'ai') {
          // shelly:///ai?widgetAgentCommand=1 — Scouter widget ASK dialog
          // handing an `@agent …` command to the REAL registration flow
          // (2026-07-29). The widget records the typed text natively
          // (ScouterStateStore.recordWidgetAgentCommandPending) and fires this
          // deep link; we consume it exactly once and seed the AI Pane's
          // dispatch with it (store/ai-pane-store.ts pendingExternalPrompt →
          // AIPane's claim effect → dispatch()), so the user sees the same
          // parse + confirm-card experience as typing it in the pane.
          // Registration keeps the in-app confirm step by default; the
          // 'widget-ask' source tag set below lets the OFF-by-default
          // AppSettings.widgetAgentRegistrationNoConfirm opt-in skip that
          // step for THIS surface only (see lib/widget-agent-registration.ts
          // — AI-Pane-typed `@agent` always still confirms). Either way this
          // branch never calls any registration API itself.
          const widgetAgentCommand = queryValue(parsed.queryParams?.widgetAgentCommand) === '1';
          if (widgetAgentCommand) {
            await waitForMultiPaneHydration();
            const command = TerminalEmulator.consumeScouterWidgetAgentCommand
              ? await TerminalEmulator.consumeScouterWidgetAgentCommand().catch((e) => {
                  logError('DeepLink', 'Widget agent command consume failed', e);
                  return null;
                })
              : null;
            if (typeof command === 'string' && command.trim().length > 0) {
              const opened = focusPaneByTab('ai');
              useAIPaneStore.getState().setPendingExternalPrompt(command, 'widget-ask');
              logInfo(
                'DeepLink',
                `Widget agent command queued for AI Pane (opened=${opened}, ${command.trim().length} chars)`,
              );
            } else {
              logInfo('DeepLink', 'Widget agent command deep link had no pending command (consumed/expired?)');
            }
          } else {
            focusPaneByTab('ai');
            logInfo('DeepLink', 'AI Pane opened');
          }
        } else if (target === 'x-oauth-callback') {
          // X (Twitter) OAuth 2.0 PKCE redirect_uri — see
          // lib/x-oauth-connect.ts for the attempt state/token-exchange/
          // connector-registration logic; this branch only extracts the
          // query params and reports the outcome. A denied/failed/expired
          // attempt is a normal, expected outcome (the user can just retry
          // "Connect X" in Settings), not a crash-worthy error.
          const result = await completeXOAuthCallback({
            code: queryValue(parsed.queryParams?.code),
            state: queryValue(parsed.queryParams?.state),
            error: queryValue(parsed.queryParams?.error),
          });
          logXOAuthResult(result);
        }
      } catch (e) {
        logError('DeepLink', 'parse failed', e);
      }
    };
    const linkSub = Linking.addEventListener('url', (event) => {
      void handleDeepLink(event.url);
    });
    // Cold-start case: app launched directly from the deep link (no prior
    // process to receive the 'url' event).
    Linking.getInitialURL().then((url) => {
      if (url) void handleDeepLink(url);
    }).catch(() => {});

    // bug #102 / #115 phase 1 (2026-05-08): file-queue poller for the
    // native xdg-open binary. `am start` from `untrusted_app` uid is
    // structurally rejected by ActivityManagerService on Galaxy Z Fold6
    // (and almost certainly any Knox-augmented Samsung device) — every
    // variant returned `Failure calling service activity: Failed
    // transaction (2147483646)` regardless of flags or scheme. So
    // shelly-xdg-open.c writes URLs to `$HOME/.shelly-deep-link-queue`
    // (one URL per line, append-mode atomic) and we poll-drain the
    // queue here. RN main thread runs in the activity context so calling
    // useBrowserStore.openUrl directly works fine; the binder restriction
    // only applies when starting an Intent via `am`, not when
    // dispatching to an already-running React component.
    //
    // 250 ms cadence balances responsiveness (OAuth flows feel
    // instantaneous) against battery / wakeups when idle. We could move
    // to a Kotlin-side FileObserver later if the poll cost becomes
    // measurable, but right now the file is checked-empty in <1 ms.
    //
    // FileSystem.documentDirectory points at `/data/data/<pkg>/files/`
    // with a `file://` prefix, and HomeInitializer.kt creates $HOME as
    // `${context.filesDir}/home`, so the queue path resolves correctly.
    const queuePath = `${FileSystem.documentDirectory}home/.shelly-deep-link-queue`;

    // Phase 1.2 (bug #102/#115): each queue line is either a plain URL
    // (legacy format used by shelly-xdg-open.c and shelly-codex-auth.js)
    // or a JSON object describing how the URL should be opened. The JSON
    // form supports OAuth flows that need a real browser process via
    // Custom Tabs because Chromium WebView can append headers that some
    // providers use to gate sign-in. JSON shape (all fields
    // optional except `url`):
    //
    //   {
    //     "type": "open-url",                  // reserved
    //     "url": "https://accounts.google.com/...",
    //     "provider": "google",                // diagnostic / future routing
    //     "authMode": "external-browser"       // "in-app" (default) | "external-browser"
    //   }
    //
    // authMode === "external-browser" → WebBrowser.openBrowserAsync(),
    // which on Android resolves to Chrome Custom Tabs (or whatever
    // Custom-Tabs-compatible browser the user has set as default). The
    // CLI's own loopback callback (http://127.0.0.1:<port>/...) receives
    // the redirect; Shelly does NOT touch the auth code or token
    // exchange — the CLI owns the OAuth flow entirely (RFC 8252 path,
    // per Codex 2026-05-08 design review for Phase 1.2).
    //
    // Default (no authMode, plain URL line, or "in-app") preserves the
    // existing Phase 1 behaviour: navigate Browser Pane in-app.
    const dispatchExternalBrowser = async (url: string, provider: string | null) => {
      // Trim provider to a short safe label for log lines.
      const providerTag = provider ? provider.slice(0, 32) : 'unknown';
      try {
        const result = await WebBrowser.openBrowserAsync(url, {
          // Slight tint so the Custom Tab header matches the Shelly
          // accent without competing with the OAuth provider's branding.
          toolbarColor: '#0D1117',
          showTitle: true,
          enableBarCollapsing: false,
        });
        logInfo('DeepLinkQueue', `external browser opened (provider=${providerTag}): result=${result.type}`);
        return;
      } catch (e) {
        // Codex review (PR #50, Phase 1.2 Stage 1): Custom Tabs binding
        // can fail for many reasons — no Custom-Tabs-capable default
        // browser, MDM-style policy, foreground race, etc. Before
        // collapsing to the in-app Browser Pane (which Google OAuth
        // would re-block via X-Requested-With), try a plain
        // Intent.ACTION_VIEW via Linking.openURL. That route still gets
        // a real Chrome process most of the time on consumer devices,
        // even when Custom Tabs failed to bind.
        logError('DeepLinkQueue', `Custom Tabs failed (provider=${providerTag}), trying Linking.openURL: ${e}`);
      }
      try {
        await Linking.openURL(url);
        logInfo('DeepLinkQueue', `Linking.openURL fallback opened (provider=${providerTag})`);
        return;
      } catch (e) {
        logError('DeepLinkQueue', `Linking.openURL also failed (provider=${providerTag}); collapsing to in-app: ${e}`);
      }
      // Last resort: open in-app. A visible failure is better than a
      // silent hang.
      ensureBrowserPane();
      useBrowserStore.getState().openUrl(url);
    };

    const dispatchInApp = (url: string) => {
      // Only call addPane('browser') if no Browser Pane is already
      // mounted. addPane unconditionally allocates a new slot, so
      // calling it when a Browser Pane already exists creates a
      // SECOND one — and even worse, the new pane misses the
      // openSignal because its lastOpenSeqRef captures the current
      // (post-openUrl) seq on mount and the useEffect skips the
      // navigation. The combined effect is the "Browser Pane
      // appears but the URL doesn't load" bug observed on Z Fold6.
      // BrowserPane's currentUrl initial state also reads
      // openSignal.url so a fresh pane picks up the URL on first
      // render; this guard just keeps us from spamming new panes
      // on every queued URL.
      ensureBrowserPane();
      useBrowserStore.getState().openUrl(url);
    };

    // Codex review (PR #50, Phase 1.2 Stage 1): the original
    // read-then-delete flow lost any line a concurrent emitter
    // (shelly-xdg-open.c, shelly-codex-auth.js, or another CLI bridge)
    // appended between the read and the delete. Append-mode atomic
    // writes survive a missing-file gap, so move-to-spool first then
    // consume the spool — anything written after the move lands in a
    // freshly-created queue and survives to the next poll.
    let isDraining = false;
    // Same URL at most once per 30 s, and a burst of more than 5 opens per
    // minute is dropped (logged). The spool below is deleted before any line
    // is dispatched, so a crash can never replay a line.
    const openGuard = createOpenGuard();
    // Claude Code glibc S2: sign-in prompt. The arm file is written by the
    // bashrc shelly-claude-glibc() function (pid + nonce) for the lifetime of
    // an interactive session and removed by its EXIT trap; tapping "Open"
    // consumes it (one sign-in per arming).
    const claudeLoginArmPath = `${FileSystem.documentDirectory}home/tmp/.shelly-claude-login.arm`;
    let signInPromptOpen = false;
    const promptClaudeSignIn = async (url: string, provider: string | null, host: string, guardKey: string) => {
      const arm = await FileSystem.getInfoAsync(claudeLoginArmPath).catch(() => ({ exists: false }));
      if (!arm.exists) {
        logError('DeepLinkQueue', `dropped Claude sign-in URL: no armed shelly-claude-glibc session (${host})`);
        openGuard.forget(guardKey);
        return;
      }
      if (signInPromptOpen) {
        logInfo('DeepLinkQueue', 'Claude sign-in prompt already showing; dropped duplicate request');
        return;
      }
      signInPromptOpen = true;
      Alert.alert(
        t('deeplink.claude_signin_title'),
        t('deeplink.claude_signin_body', { host }),
        [
          {
            text: t('deeplink.claude_signin_cancel'),
            style: 'cancel',
            onPress: () => {
              signInPromptOpen = false;
              // A deliberate retry (same URL re-rendered later) may prompt again.
              openGuard.forget(guardKey);
              logInfo('DeepLinkQueue', 'Claude sign-in prompt cancelled');
            },
          },
          {
            text: t('deeplink.claude_signin_open'),
            onPress: () => {
              signInPromptOpen = false;
              void FileSystem.deleteAsync(claudeLoginArmPath, { idempotent: true }).catch(() => {});
              void dispatchExternalBrowser(url, provider).then(() =>
                logInfo('DeepLinkQueue', `Claude sign-in opened on user tap (${host})`),
              );
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            signInPromptOpen = false;
            openGuard.forget(guardKey);
          },
        },
      );
    };
    const drainQueue = async () => {
      // Codex review: re-entry guard. drainQueue is async; if a
      // dispatchExternalBrowser await takes longer than the 250 ms
      // setInterval period (very plausible for Custom Tabs binding),
      // setInterval will fire a second drainQueue while the first is
      // still mid-loop. Two concurrent drains race on the same spool
      // path. The flag below collapses overlapping wakeups; nothing is
      // lost because the next setInterval tick will pick up a fresh
      // queue if there is one.
      if (isDraining) return;
      isDraining = true;
      try {
        const info = await FileSystem.getInfoAsync(queuePath);
        if (!info.exists) return;
        // Per-process unique spool name avoids collisions if two
        // RootLayout instances ever co-exist (HMR / fast refresh during
        // development). Date.now() + crypto-ish suffix keeps it readable
        // in adb logcat without needing a real RNG.
        const spoolPath = `${queuePath}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.spool`;
        try {
          await FileSystem.moveAsync({ from: queuePath, to: spoolPath });
        } catch {
          // The queue file may have been consumed by a sibling drain
          // between getInfoAsync and moveAsync. Not an error.
          return;
        }
        const content = await FileSystem.readAsStringAsync(spoolPath);
        await FileSystem.deleteAsync(spoolPath, { idempotent: true });
        const lines = content.split('\n').map((s) => s.trim()).filter(Boolean);
        for (const line of lines) {
          // Phase 1.2 routing policy lives in lib/deep-link-queue-policy.ts so
          // it is unit-testable (this drainQueue closure is not). It performs,
          // in order: shape parse → http(s) scheme allowlist → host parse →
          // DOWNGRADE an external-browser request whose host is not a Google
          // OAuth host → UPGRADE an in-app request whose host IS one.
          //
          // The downgrade is the 2026-07-28 fix: the host check used to run
          // only on the in-app branch, so it was an upgrade rule and never a
          // validation rule. shelly-xdg-open.c sets authMode with a *substring*
          // match (`strstr(url, "://accounts.google.com/")`), which also fires
          // on `https://evil.example/r?next=https://accounts.google.com/` — so
          // an arbitrary URL could be handed to the user's REAL browser
          // (real cookies, real sessions) instead of the sandboxed pane.
          //
          // Upgrading in the other direction is kept because Google hard-blocks
          // WebView sign-in via the `X-Requested-With` header Chromium injects
          // unconditionally (established 2026-05-08); an emitter that pushes a
          // bare/legacy line for an OAuth host would otherwise land in a
          // known-broken path. Only the two OAuth hosts are upgraded (NOT
          // *.google.com) so pasted YouTube / Drive / Maps URLs still open
          // in-app.
          const resolved = resolveQueueLine(line);
          if (!resolved.entry) {
            logError('DeepLinkQueue', `rejected line (${resolved.reason}): ${line.slice(0, 96)}`);
            continue;
          }
          const { url, provider, authMode, host, requiresConfirm } = resolved.entry;
          // Claude Code glibc S2: loop/burst safety for external opens only
          // (lib/deep-link-open-guard.ts). Keyed on provider + URL.
          const guardKey = openGuardKey(provider, url);
          if (authMode === 'external-browser') {
            const verdict = openGuard.check(guardKey);
            if (!verdict.ok) {
              logError('DeepLinkQueue', `dropped ${verdict.reason} external open (${host}): ${url.slice(0, 96)}`);
              if (verdict.reason === 'rate-limited') {
                try {
                  ToastAndroid.show(t('deeplink.open_rate_limited'), ToastAndroid.SHORT);
                } catch {
                  /* non-Android */
                }
              }
              continue;
            }
          }
          if (requiresConfirm) {
            // Claude Code sign-in URL. NEVER opened from output alone: any
            // program printing an OSC 8 link could otherwise put a genuine
            // Anthropic consent page with an attacker's PKCE challenge in
            // front of the user. Only while a shelly-claude-glibc session is
            // armed, and only on the user's tap; the tap disarms the session.
            await promptClaudeSignIn(url, provider, host, guardKey);
            continue;
          }
          if (resolved.note === 'downgraded-to-in-app') {
            logError(
              'DeepLinkQueue',
              `external-browser request for non-OAuth host ${host} downgraded to in-app: ${url.slice(0, 96)}`,
            );
          } else if (resolved.note === 'upgraded-to-external') {
            logInfo('DeepLinkQueue', `auto-upgraded Google OAuth URL to external-browser: ${url}`);
          }
          if (authMode === 'external-browser') {
            await dispatchExternalBrowser(url, provider);
            logInfo('DeepLinkQueue', `external dispatched (provider=${provider ?? 'unknown'}): ${url}`);
          } else {
            dispatchInApp(url);
            logInfo('DeepLinkQueue', `openUrl dispatched (queue): ${url}`);
          }
        }
      } catch (e) {
        logError('DeepLinkQueue', 'poll iteration failed', e);
      } finally {
        isDraining = false;
      }
    };
    const queueInterval = setInterval(drainQueue, 250);

    // 2026-08-07 on-device QA finding (docs/superpowers/DEFERRED.md):
    // `shelly config` typed into the real, native PTY terminal used to be a
    // silent no-op (exit 0, no UI reaction) — the native `$HOME/bin/shelly`
    // shim (HomeInitializer.kt, SHELLY_HELPER_SHIM) only recognized the
    // `scouter` subcommand; lib/pseudo-shell.ts's `config`/`workflow`/`voice`
    // handling is a separate JS-side implementation only reachable from the
    // legacy block-terminal's runCommand(), which the native PTY terminal
    // never calls. Same shell->RN bridge shape as the deep-link queue above:
    // the shim now appends "config" to this file, drained here.
    // 2026-08-25 on-device QA finding (docs/superpowers/DEFERRED.md): `shelly
    // install <pack>` (lib/optional-packs.ts's on-demand tool packs) has the
    // exact gap `config`'s own comment above already named as unsolved for
    // `workflow`/`voice` -- it needs a real RESULT printed back to the
    // terminal, not just a one-shot UI toggle. Same file-queue bridge as
    // `config`, but round-trip: the native $HOME/bin/shelly shim
    // (HomeInitializer.kt) appends `install:<reqId>:<packId>`, blocks
    // synchronously polling for `.shelly-install-results/<reqId>.json`, and
    // this handler is what actually writes that file once
    // installOptionalPack() (lib/optional-pack-installer.ts) resolves.
    // Fire-and-forget from the queue loop below -- a real download can take
    // a while, and must not block draining any OTHER queued lines.
    const installsInFlight = new Set<string>();
    const handleInstallRequest = async (reqId: string, packId: string) => {
      const resultDir = `${FileSystem.documentDirectory}home/.shelly-install-results`;
      const resultPath = `${resultDir}/${reqId}.json`;
      const writeResult = async (payload: { ok: boolean; lines?: string[]; error?: string }) => {
        try {
          await FileSystem.makeDirectoryAsync(resultDir, { intermediates: true }).catch(() => {});
          await FileSystem.writeAsStringAsync(resultPath, JSON.stringify(payload));
        } catch (e) {
          logError('CommandQueue', `install: failed to write result for ${reqId}`, e);
        }
      };
      try {
        const pack = getOptionalPack(packId);
        if (!pack) {
          await writeResult({ ok: false, error: `install: unknown pack '${packId}'` });
          return;
        }
        if (typeof TerminalEmulator.enqueuePackDownload !== 'function') {
          await writeResult({
            ok: false,
            error: 'install: pack downloads are not supported by this build of Shelly. Update Shelly and try again.',
          });
          return;
        }
        // Two concurrent installs of one pack would share a download path
        // (enqueuePackDownload replaces the file), so refuse the second.
        if (installsInFlight.has(pack.id)) {
          await writeResult({ ok: false, error: `install: pack '${pack.id}' is already being installed` });
          return;
        }
        installsInFlight.add(pack.id);
        let result: Awaited<ReturnType<typeof installOptionalPack>>;
        try {
          result = await installOptionalPack(pack, TerminalEmulator);
        } finally {
          installsInFlight.delete(pack.id);
        }
        await writeResult({
          ok: true,
          lines: [
            `Installed pack '${pack.id}': ${pack.tools.join(', ')}`,
            `Verified: sha256 ${String(pack.sha256).slice(0, 16)}… (${pack.approxSizeBytes} bytes)`,
            `Extracted to: ${result.libDir}`,
            'Installed tools are available immediately — just type the command (existing tabs included).',
          ],
        });
        logInfo('CommandQueue', `installed pack '${pack.id}' (shelly install)`);
      } catch (e: any) {
        await writeResult({ ok: false, error: `install: ${e?.message || String(e)}` });
        logError('CommandQueue', `install: pack '${packId}' failed`, e);
      }
    };

    const commandQueuePath = `${FileSystem.documentDirectory}home/.shelly-command-queue`;
    let isDrainingCommandQueue = false;
    const drainCommandQueue = async () => {
      if (isDrainingCommandQueue) return;
      isDrainingCommandQueue = true;
      try {
        const info = await FileSystem.getInfoAsync(commandQueuePath);
        if (!info.exists) return;
        const spoolPath = `${commandQueuePath}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.spool`;
        try {
          await FileSystem.moveAsync({ from: commandQueuePath, to: spoolPath });
        } catch {
          return;
        }
        const content = await FileSystem.readAsStringAsync(spoolPath);
        await FileSystem.deleteAsync(spoolPath, { idempotent: true });
        const lines = content.split('\n').map((s) => s.trim()).filter(Boolean);
        for (const line of lines) {
          if (line === 'config') {
            useSettingsStore.getState().setShowConfigTUI(true);
            logInfo('CommandQueue', 'opened ConfigTUI (shelly config)');
          } else if (line.startsWith('install:')) {
            const [, reqId, packId] = line.split(':');
            if (reqId && packId) {
              void handleInstallRequest(reqId, packId);
            } else {
              logError('CommandQueue', `malformed install command queue line: ${line.slice(0, 64)}`);
            }
          } else if (line.startsWith('teach:')) {
            // `shelly teach <start|stop|cancel|status>` — same round-trip
            // shape as install above; see lib/teach-controller.ts.
            void handleTeachQueueLine(line);
          } else if (line.startsWith(CLOSEPAW_QUEUE_PREFIX)) {
            // `shelly closepaw "<goal>"` is owned by NATIVE ClosePawHandoff.kt
            // (shim v9 writes $HOME/.shelly-closepaw-queue, drained even when
            // this JS poll is not running). A legacy line from a pre-v254 shim
            // that still lands here is forwarded to that single owner — RN
            // never fires it, so there is no double hand-off.
            void forwardLegacyClosePawLine(
              line,
              TerminalEmulator.handOffClosePawQueueLine
                ? (l) => TerminalEmulator.handOffClosePawQueueLine!(l)
                : null,
              (m) => logInfo('CommandQueue', m),
            ).catch((e) => logError('CommandQueue', 'closepaw: legacy forward failed', e));
          } else {
            logError('CommandQueue', `unrecognized command queue line: ${line.slice(0, 64)}`);
          }
        }
      } catch (e) {
        logError('CommandQueue', 'poll iteration failed', e);
      } finally {
        isDrainingCommandQueue = false;
      }
    };
    const commandQueueInterval = setInterval(drainCommandQueue, 250);

    // `shelly agent add "<NL>"` (lib/agent-add-queue.ts): the shim writes one
    // request file per request ($HOME/.shelly-agent-req-<reqId>); native
    // AgentAddHandoff.kt renames it to .shelly-agent-pending-<reqId> and posts
    // a "confirm new agent" notification when Shelly is in the background.
    // Either way the text only ever enters the app HERE, while Shelly is
    // active, as an `@agent <text>` seed for the normal AI-pane flow (origin
    // line + mandatory chat confirmation, see AIPane's claim effect).
    const homeDir = `${FileSystem.documentDirectory}home`;
    const agentAddState = createAgentAddDrainState();
    let isDrainingAgentAdd = false;
    const drainAgentAdd = async () => {
      if (isDrainingAgentAdd) return;
      isDrainingAgentAdd = true;
      try {
        // `shelly closepaw` awaiting a Shelly approval (trusted ClosePaw
        // variant): post each pending request once into the chat.
        if (AppState.currentState === 'active' && useMultiPaneStore.getState()._hasHydrated === true) {
          await syncClosePawShellApprovalsToChat().catch((e) => logError('ClosePawShell', 'chat sync failed', e));
        }
        await drainAgentAddRequests(
          {
            syncNativeMcpIngress,
            isActive: () => AppState.currentState === 'active' && useMultiPaneStore.getState()._hasHydrated === true,
            canAcceptPrompt: () => useAIPaneStore.getState().pendingExternalPrompt == null,
            listHome: () => FileSystem.readDirectoryAsync(homeDir),
            move: async (from, to) => {
              try {
                await FileSystem.moveAsync({ from: `${homeDir}/${from}`, to: `${homeDir}/${to}` });
                return true;
              } catch {
                return false;
              }
            },
            read: async (name) => {
              try {
                const info = await FileSystem.getInfoAsync(`${homeDir}/${name}`);
                if (!info.exists || (typeof info.size === 'number' && info.size > 64 * 1024)) return null;
                return await FileSystem.readAsStringAsync(`${homeDir}/${name}`);
              } catch {
                return null;
              }
            },
            remove: (name) => FileSystem.deleteAsync(`${homeDir}/${name}`, { idempotent: true }).catch(() => {}),
            writeResult: async (reqId, result) => {
              const target = `${homeDir}/${agentAddResultFileName(reqId)}`;
              try {
                await FileSystem.writeAsStringAsync(`${target}.tmp`, JSON.stringify(result));
                await FileSystem.moveAsync({ from: `${target}.tmp`, to: target });
              } catch (e) {
                logError('AgentAddQueue', `failed to write result for ${reqId}`, e);
              }
            },
            handOff: (prompt, reqId) => {
              const opened = focusPaneByTab('ai');
              useAIPaneStore.getState().setPendingExternalPrompt(prompt, 'terminal-request', reqId);
              return opened;
            },
            handleCtl: (ctl) => handleAgentCtl(ctl),
            writeCtlResult: async (ctlId, result) => {
              const target = `${homeDir}/${agentCtlResultFileName(ctlId)}`;
              try {
                await FileSystem.writeAsStringAsync(`${target}.tmp`, JSON.stringify(result));
                await FileSystem.moveAsync({ from: `${target}.tmp`, to: target });
              } catch (e) {
                logError('AgentAddQueue', `failed to write ctl result for ${ctlId}`, e);
              }
            },
            now: () => Date.now(),
            log: (m) => logInfo('AgentAddQueue', m),
          },
          agentAddState,
        );
      } catch (e) {
        logError('AgentAddQueue', 'poll iteration failed', e);
      } finally {
        isDrainingAgentAdd = false;
      }
    };
    const agentAddInterval = setInterval(drainAgentAdd, 1000);
    const agentAddAppStateSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void drainAgentAdd();
    });
    void sweepOrphanedTeachLog().catch(() => {});

    // X OAuth pending-token-update drain: dispatch_social_post's x) case
    // (lib/agent-executor.ts) rotates the refresh token on every dispatch and
    // cannot write to SecureStore itself (it's a detached bash/Node process),
    // so it drops a one-shot JSON file under $HOME/.shelly/
    // pending-connector-secret-updates/ instead — this poll picks those up
    // and persists them via settings-store's updateSocialConnectorSecret.
    // Same "background script writes a file, RN drains it" shape as the
    // deep-link queue above and the escalation-request drain below; a longer
    // 3s period is fine here (nothing waits on it — the NEXT agent dispatch
    // just needs the rotated token in place before it runs, which is at
    // minimum minutes away for any real schedule).
    const pendingConnectorSecretUpdatesDirUri = `${FileSystem.documentDirectory}home/.shelly/pending-connector-secret-updates`;
    let isDrainingConnectorSecretUpdates = false;
    const drainPendingConnectorSecretUpdates = async () => {
      if (isDrainingConnectorSecretUpdates) return;
      isDrainingConnectorSecretUpdates = true;
      try {
        const names = await FileSystem.readDirectoryAsync(pendingConnectorSecretUpdatesDirUri).catch(() => null);
        if (!names || names.length === 0) return;
        const { updateSocialConnectorSecret } = useSettingsStore.getState();
        for (const name of names) {
          if (!name.endsWith('.json')) continue;
          const fileUri = joinFileUri(pendingConnectorSecretUpdatesDirUri, name);
          try {
            const raw = JSON.parse(await FileSystem.readAsStringAsync(fileUri));
            const connectorId = typeof raw?.connectorId === 'string' ? raw.connectorId : '';
            const field = typeof raw?.field === 'string' ? raw.field : '';
            const value = typeof raw?.value === 'string' ? raw.value : '';
            if (connectorId && field && value) {
              await updateSocialConnectorSecret(connectorId, field, value);
              logInfo('XOAuth', `pending secret update applied: ${connectorId}.${field}`);
            } else {
              logError('XOAuth', `rejected malformed pending secret update: ${name}`);
            }
          } catch (e) {
            logError('XOAuth', `pending secret update read/apply failed: ${name}`, e);
          } finally {
            await FileSystem.deleteAsync(fileUri, { idempotent: true }).catch(() => {});
          }
        }
      } finally {
        isDrainingConnectorSecretUpdates = false;
      }
    };
    const connectorSecretUpdateInterval = setInterval(drainPendingConnectorSecretUpdates, 3000);

    const fallbackEscalationRequestDirUri = `${FileSystem.documentDirectory}home/.shelly/agents/escalations`;
    const notifiedEscalations = new Map<string, { runId: string; reqId: string; seenAt: number }>();
    const processedGrantSpends = new Map<string, { seenAt: number }>();
    let escalationRequestDirUri: string | null = null;
    let isDrainingEscalations = false;

    const trimFileUri = (uri: string) => uri.replace(/\/+$/, '');
    const joinFileUri = (dirUri: string, name: string) => `${trimFileUri(dirUri)}/${name}`;

    const parseEscalationRequest = (raw: unknown): AgentEscalationRequest | null => {
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
      if (!value) return null;
      const str = (field: string) => typeof value[field] === 'string' ? (value[field] as string).trim() : '';
      const runId = str('runId');
      const reqId = str('reqId');
      const command = str('command');
      if (!runId || !reqId || !command) return null;
      const signals = Array.isArray(value.signals)
        ? value.signals.map((item) => String(item).trim()).filter(Boolean)
        : [];
      return {
        runId,
        reqId,
        command,
        signals,
        agentId: str('agentId') || 'agent',
        commandSha256: str('commandSha256') || null,
        workspaceRoot: str('workspaceRoot') || null,
        cwd: str('cwd') || null,
        reason: str('reason') || null,
        level: str('level') || null,
        ts: str('ts') || null,
        state: str('state') || null,
        queuedAt: str('queuedAt') || null,
      };
    };

    const parseGrantSpendRequest = (raw: unknown): AgentGrantSpendRequest | null => {
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
      if (!value || value.type !== 'grant_spend_request') return null;
      const str = (field: string) => typeof value[field] === 'string' ? (value[field] as string).trim() : '';
      const grantId = str('grantId');
      const reqId = str('reqId');
      const requestSha256 = str('requestSha256');
      if (!grantId || !reqId || !/^[0-9a-f]{64}$/i.test(requestSha256)) return null;
      return {
        type: 'grant_spend_request',
        grantId,
        reqId,
        requestSha256: requestSha256.toLowerCase(),
        ts: str('ts') || null,
      };
    };

    const escalationKey = (request: AgentEscalationRequest) => JSON.stringify({
      runId: request.runId,
      reqId: request.reqId,
      agentId: request.agentId,
      command: request.command,
      commandSha256: request.commandSha256,
      workspaceRoot: request.workspaceRoot,
      cwd: request.cwd,
      reason: request.reason,
      signals: request.signals,
      level: request.level,
      ts: request.ts,
      state: request.state,
      queuedAt: request.queuedAt,
    });

    const getEscalationRequestDirUri = async () => {
      if (escalationRequestDirUri) return escalationRequestDirUri;
      if (TerminalEmulator.getAgentEscalationBridgePaths) {
        const paths = await TerminalEmulator.getAgentEscalationBridgePaths().catch((e) => {
          logError('AgentEscalation', 'bridge path lookup failed', e);
          return null;
        });
        if (paths?.requestDirUri) {
          escalationRequestDirUri = trimFileUri(paths.requestDirUri);
          logInfo('AgentEscalation', `watching ${paths.requestDirPath}`);
          return escalationRequestDirUri;
        }
      }
      escalationRequestDirUri = trimFileUri(fallbackEscalationRequestDirUri);
      return escalationRequestDirUri;
    };

    // Bug #6 (2026-10-31): no time-based pruning of an entry whose request is
    // still on disk — dropping it made the next poll call native notify again
    // and re-post the same ask. The stale sweep in the drain below already
    // removes every entry whose request is gone.
    const rememberEscalation = (key: string, request: AgentEscalationRequest) => {
      notifiedEscalations.set(key, { runId: request.runId, reqId: request.reqId, seenAt: Date.now() });
    };

    // "承認なしで実行": the flag is read ONLY from the Keystore-backed
    // SecureStore (never the agent JSON a run could rewrite), and the
    // eligibility rules run on the MINTED copy — the exact bytes the signed
    // reply is bound to — not the drained file.
    const autoApproveEscalation = async (parsed: AgentEscalationRequest): Promise<boolean> => {
      if (!TerminalEmulator.readAgentEscalationRequest || !TerminalEmulator.resolveAgentEscalationAutoApproval) return false;
      try {
        // Review M3: the flag is bound to a hash of the agent definition the
        // user enabled it for — a definition rewritten since reads as OFF.
        const agentFor = (agentId: string) => useAgentStore.getState().agents.find((a) => a.id === agentId) ?? null;
        const agent = agentFor(parsed.agentId);
        const enabled = await isRunWithoutApprovalEnabled(agent);
        // Review M1 (escalation side): only a run the user started from the
        // app (RN's own run registry) — never a notification-triggered /
        // tainted one — is answered without asking.
        const userStarted = registeredRunOrigin(parsed.agentId) === 'user';
        // Review H2: in-root writes are judged against the hash-verified
        // definition's workspace root (the driver's default when unset),
        // never the root named in the agent-writable request file alone.
        // 2026-11-01: the level ('standard' | 'all') comes from the same
        // Keystore entry; 'all' applies only to an attended run.
        const setting = await getRunWithoutApprovalSetting(agent);
        // MCP ingress taint Inc 5: a marked agent gets pure reads only (fails closed).
        const ingressTainted = await isIngressTaintedForApproval(parsed.agentId);
        const gateOpts = {
          trustedWorkspaceRoot: agent?.workspaceRoot?.trim() || defaultAgentWorkspace(getHomePath()),
          homePaths: [getHomePath(), '/data/user/0/dev.shelly.terminal/files/home', '/data/data/dev.shelly.terminal/files/home'],
          level: setting === 'all' ? ('all' as const) : ('standard' as const),
          attended: userStarted,
          ingressTainted,
        };
        const notApplied = (reason: string) => {
          logInfo('AgentEscalation', `run-without-approval not applied run=${parsed.runId} req=${parsed.reqId} reason=${reason}`);
          return false;
        };
        if (enabled && !userStarted) return notApplied('proactive');
        const first = escalationAutoApprovable(parsed, { enabled, policyBlocksAutoAccept: !userStarted, ...gateOpts });
        if (first.ok === false) return notApplied(first.reason);
        const minted = await TerminalEmulator.readAgentEscalationRequest(parsed.runId, parsed.reqId);
        const requestSha256 = minted?.requestSha256;
        const actionNonce = minted?.actionNonce;
        if (!minted || !requestSha256 || !actionNonce) return notApplied('minted-unreadable');
        if (minted.agentId !== parsed.agentId) return notApplied('minted-mismatch');
        // POLICY-001 user rules (deny / draft_only / ask) on the exact
        // command still win over the option.
        let policyBlocksAutoAccept = registeredRunOrigin(minted.agentId) !== 'user';
        if (useSettingsStore.getState().settings.agentPolicyEngine === true) {
          await ensureUserPolicyLoaded(policyShellRunner).catch(() => undefined);
          if (!getTrustAllowSeal()) await loadTrustAllowSeal();
          const policy = evaluateApprovalRequestPolicy(
            { runId: minted.runId, agentId: minted.agentId, actionType: 'cli', command: minted.command },
            getTrustAllowSeal(),
          );
          if (policy.decision === 'deny' || policy.decision === 'draft_only' || policy.decision === 'ask') policyBlocksAutoAccept = true;
        }
        // The level is re-read for the minted copy's agent (never raised by
        // anything in the request) and the attended check is re-made from
        // RN's own registry for that agent.
        const mintedSetting = await getRunWithoutApprovalSetting(agentFor(minted.agentId));
        const mintedAttended = registeredRunOrigin(minted.agentId) === 'user';
        const mintedOpts = {
          enabled: mintedSetting !== 'off',
          policyBlocksAutoAccept,
          ...gateOpts,
          level: mintedSetting === 'all' && setting === 'all' ? ('all' as const) : ('standard' as const),
          attended: mintedAttended && userStarted,
        };
        const verdict = escalationAutoApprovable(minted, mintedOpts);
        if (verdict.ok === false) {
          logInfo('AgentEscalation', `run-without-approval not applied run=${minted.runId} req=${minted.reqId} level=${mintedSetting} reason=${verdict.reason}`);
          return false;
        }
        // Both levels' checks are lexical, so every path a WRITING command
        // names is probed on disk for a symlink below its allowed root
        // (lib/agent-run-without-approval.ts autoApprovalLinkProbe; null for
        // a pure read). A link, or a probe that cannot run to the end, hands
        // the ask to the human.
        const probe = verdict.kind === 'read' ? null : autoApprovalLinkProbe(minted, mintedOpts);
        if (verdict.kind !== 'read') {
          let probeRefusal: string | null = null;
          if (!probe) {
            probeRefusal = 'link-probe-missing';
          } else if (probe.ok === false) {
            probeRefusal = probe.reason;
          } else {
            const probeResult = await execCommand(probe.command, 10_000).catch(() => null);
            if (!linkProbeIsClean(probeResult)) probeRefusal = 'link-in-path';
          }
          if (probeRefusal) {
            logInfo('AgentEscalation', `run-without-approval not applied run=${minted.runId} req=${minted.reqId} level=${mintedSetting} reason=${probeRefusal}`);
            return false;
          }
        }
        await TerminalEmulator.resolveAgentEscalationAutoApproval(minted.runId, minted.reqId, requestSha256, actionNonce);
        postRunWithoutApprovalAuditLine(
          minted.agentId,
          t(runWithoutApprovalAuditKey(mintedSetting), { command: auditCommandText(minted.command) }),
        );
        logInfo('AgentEscalation', `run-without-approval auto-approved run=${minted.runId} req=${minted.reqId} level=${mintedSetting} kind=${verdict.kind ?? 'standard'} signals=${(minted.signals ?? []).join(',')}`);
        return true;
      } catch (e) {
        logError('AgentEscalation', `run-without-approval auto-approve failed run=${parsed.runId}`, e);
        return false;
      }
    };

    // Master switch "Skip all approvals" (settings.approveAllWithoutAsking,
    // lib/approve-all-without-asking.ts): when the per-agent option did not
    // answer, an ATTENDED run's boundary ask is answered with the same
    // signed reply, unless a hard check refuses (ungrantable / unknown
    // signal, CRITICAL, trust-state or credential path, MCP taint, untrusted
    // input, POLICY-001, proactive origin). Judged on the drained AND the
    // minted copy; the switch is re-read right before answering.
    const autoApproveEscalationForApproveAll = async (parsed: AgentEscalationRequest): Promise<boolean> => {
      // The decision token (null = off / STOP-ALL); the answer goes only
      // through resolveApproveAllEscalation, which re-checks it natively.
      const token = await approveAllToken();
      if (token === null) return false;
      if (!TerminalEmulator.readAgentEscalationRequest) return false;
      try {
        const agentFor = (agentId: string) => useAgentStore.getState().agents.find((a) => a.id === agentId) ?? null;
        const attended = registeredRunOrigin(parsed.agentId) === 'user';
        const first = approveAllEscalationVerdict(parsed, {
          on: true,
          attended,
          ingressTainted: await isIngressTaintedForApproval(parsed.agentId),
          agent: agentFor(parsed.agentId),
        });
        if (first.ok === false) {
          logInfo('AgentEscalation', `approve-all not applied run=${parsed.runId} req=${parsed.reqId} reason=${first.reason}`);
          return false;
        }
        const minted = await TerminalEmulator.readAgentEscalationRequest(parsed.runId, parsed.reqId);
        const requestSha256 = minted?.requestSha256;
        const actionNonce = minted?.actionNonce;
        if (!minted || !requestSha256 || !actionNonce || minted.agentId !== parsed.agentId) {
          logInfo('AgentEscalation', `approve-all not applied run=${parsed.runId} req=${parsed.reqId} reason=minted-unreadable-or-mismatch`);
          return false;
        }
        // POLICY-001 user rules (deny / draft_only / ask) on the exact command.
        let policyBlocksAutoAccept = false;
        if (useSettingsStore.getState().settings.agentPolicyEngine === true) {
          await ensureUserPolicyLoaded(policyShellRunner).catch(() => undefined);
          if (!getTrustAllowSeal()) await loadTrustAllowSeal();
          const policy = evaluateApprovalRequestPolicy(
            { runId: minted.runId, agentId: minted.agentId, actionType: 'cli', command: minted.command },
            getTrustAllowSeal(),
          );
          policyBlocksAutoAccept = approveAllPolicyBlocks(policy);
        }
        const verdict = approveAllEscalationVerdict(minted, {
          on: await isApproveAllWithoutAskingOn(),
          attended: attended && registeredRunOrigin(minted.agentId) === 'user',
          ingressTainted: await isIngressTaintedForApproval(minted.agentId),
          agent: agentFor(minted.agentId),
          policyBlocksAutoAccept,
        });
        if (verdict.ok === false) {
          logInfo('AgentEscalation', `approve-all not applied run=${minted.runId} req=${minted.reqId} reason=${verdict.reason}`);
          return false;
        }
        if (!(await resolveApproveAllEscalation(minted.runId, minted.reqId, requestSha256, actionNonce, token))) {
          logInfo('AgentEscalation', `approve-all not applied run=${minted.runId} req=${minted.reqId} reason=token-stale`);
          return false;
        }
        postRunWithoutApprovalAuditLine(minted.agentId, t(APPROVE_ALL_AUDIT_KEY, { command: auditCommandText(minted.command) }));
        logInfo('AgentEscalation', `approve-all auto-approved run=${minted.runId} req=${minted.reqId} signals=${(minted.signals ?? []).join(',')}`);
        return true;
      } catch (e) {
        logError('AgentEscalation', `approve-all auto-approve failed run=${parsed.runId}`, e);
        return false;
      }
    };

    const drainAgentEscalationRequests = async () => {
      if (isDrainingEscalations || disposed || !TerminalEmulator.notifyAgentEscalationApprovalNeeded) return;
      isDrainingEscalations = true;
      try {
        const requestDirUri = await getEscalationRequestDirUri();
        const names = await FileSystem.readDirectoryAsync(requestDirUri).catch(() => null);
        if (!names) return;
        const activeKeys = new Set<string>();
        const activeAnchors = new Set<string>();
        const activeGrantSpendKeys = new Set<string>();
        for (const name of names) {
          const fileUri = joinFileUri(requestDirUri, name);
          if (/^grant-spend-[A-Za-z0-9_.=-]+-[A-Za-z0-9_.=-]+\.json$/.test(name)) {
            if (!TerminalEmulator.processAgentGrantSpendRequest) continue;
            let parsedSpend: AgentGrantSpendRequest | null = null;
            try {
              parsedSpend = parseGrantSpendRequest(JSON.parse(await FileSystem.readAsStringAsync(fileUri)));
            } catch (e) {
              logError('AgentEscalation', `rejected unreadable grant spend request ${name}`, e);
              continue;
            }
            if (!parsedSpend) {
              logError('AgentEscalation', `rejected invalid grant spend request ${name}`);
              continue;
            }
            const spendKey = `${parsedSpend.grantId}|${parsedSpend.reqId}|${parsedSpend.requestSha256}`;
            activeGrantSpendKeys.add(spendKey);
            if (!processedGrantSpends.has(spendKey)) {
              await TerminalEmulator.processAgentGrantSpendRequest(parsedSpend);
              processedGrantSpends.set(spendKey, { seenAt: Date.now() });
              logInfo('AgentEscalation', `grant spend processed grant=${parsedSpend.grantId} req=${parsedSpend.reqId}`);
            }
            continue;
          }
          if (!/^req-[A-Za-z0-9_.=-]+-[A-Za-z0-9_.=-]+\.json$/.test(name)) continue;
          let parsed: AgentEscalationRequest | null = null;
          try {
            parsed = parseEscalationRequest(JSON.parse(await FileSystem.readAsStringAsync(fileUri)));
          } catch (e) {
            logError('AgentEscalation', `rejected unreadable request ${name}`, e);
            continue;
          }
          if (!parsed) {
            logError('AgentEscalation', `rejected invalid request ${name}`);
            continue;
          }
          // 2026-11-01: a request of a deleted agent, an over-age one, or a
          // live-state one whose driver is long gone is dropped (file deleted,
          // notification cancelled) -- never answered, never re-asked.
          const staleReason = escalationStaleReason(parsed, {
            agentGone: await isApprovalAgentGone(requestDirUri, parsed.agentId),
            nowMs: Date.now(),
          });
          if (staleReason) {
            const stale = parsed;
            await dropStaleApprovalRequest(`run=${stale.runId} req=${stale.reqId}`, staleReason, {
              deleteRequestFile: () => FileSystem.deleteAsync(fileUri, { idempotent: true }),
              cancelNotification: async () => {
                await TerminalEmulator.cancelAgentEscalationApproval?.(stale.runId, stale.reqId);
              },
              noteGone: () => noteEscalationGone(stale.runId, stale.reqId, 'expired'),
              log: (line) => logInfo('AgentEscalation', line),
            });
            for (const [k, record] of notifiedEscalations) {
              if (record.runId === stale.runId && record.reqId === stale.reqId) notifiedEscalations.delete(k);
            }
            continue;
          }
          const key = escalationKey(parsed);
          activeKeys.add(key);
          activeAnchors.add(`${parsed.runId}|${parsed.reqId}`);
          if (notifiedEscalations.has(key)) continue;
          // "承認なしで実行" (lib/agent-run-without-approval.ts): a flagged
          // agent's routine boundary ask is answered here with the same
          // signed reply a notification tap writes. false ⇒ ask the human.
          if (await autoApproveEscalation(parsed)) {
            rememberEscalation(key, parsed);
            continue;
          }
          if (await autoApproveEscalationForApproveAll(parsed)) {
            rememberEscalation(key, parsed);
            continue;
          }
          // Native refreshes a "queued" request (the live wait timed out)
          // only while its notification is still showing, silently (bug #6).
          const notified = await TerminalEmulator.notifyAgentEscalationApprovalNeeded(parsed);
          rememberEscalation(key, parsed);
          // Review H1: what the chat / MONITOR line shows comes from the SAME
          // native read whose hash it binds (never `parsed`, this drain's own
          // JS read, which an agent can swap before native reads the file).
          const shown = notified && typeof notified === 'object' ? parseEscalationRequest(notified) : null;
          const shownSha256 = notified && typeof notified === 'object' && typeof notified.requestSha256 === 'string'
            ? notified.requestSha256
            : null;
          if (parsed.state === 'queued' || shown?.state === 'queued') {
            // The live run stopped waiting: no longer answerable from the
            // chat / MONITOR (only the notification, as a next-run grant).
            noteEscalationGone(parsed.runId, parsed.reqId, 'expired');
          } else {
            // Bug #3: the same ask, as plain text in the agent's own thread
            // (OPEN CHAT) and in MONITOR. Posting mints NO nonce; a typed OK /
            // NO later goes through the same native writeHumanReply as the
            // notification's Allow / Deny (lib/agent-action-chat-approval.ts).
            if (shown && shown.runId === parsed.runId && shown.reqId === parsed.reqId && !shown.state) {
              postEscalationAsk({
                runId: shown.runId,
                reqId: shown.reqId,
                agentId: shown.agentId,
                command: shown.command,
                cwd: shown.cwd,
                reason: shown.reason,
                requestSha256: shownSha256,
              });
            }
          }
          logInfo('AgentEscalation', `approval notification posted run=${parsed.runId} req=${parsed.reqId}`);
        }
        for (const [key, record] of processedGrantSpends) {
          if (activeGrantSpendKeys.has(key)) continue;
          if (Date.now() - record.seenAt > 10 * 60_000) processedGrantSpends.delete(key);
        }
        for (const [key, record] of notifiedEscalations) {
          if (activeKeys.has(key)) continue;
          if (activeAnchors.has(`${record.runId}|${record.reqId}`)) {
            notifiedEscalations.delete(key);
            continue;
          }
          await TerminalEmulator.cancelAgentEscalationApproval?.(record.runId, record.reqId).catch(() => undefined);
          notifiedEscalations.delete(key);
          // Answered anywhere / cleaned up by the driver: the chat line and
          // MONITOR stop offering OK / NO.
          noteEscalationGone(record.runId, record.reqId);
          logInfo('AgentEscalation', `stale approval notification cancelled run=${record.runId} req=${record.reqId}`);
        }
      } catch (e) {
        logError('AgentEscalation', 'poll iteration failed', e);
      } finally {
        isDrainingEscalations = false;
      }
    };
    const escalationInterval = setInterval(drainAgentEscalationRequests, 500);
    // Backgrounded attended run: timers stop on Samsung, the native keep-alive
    // tick drives the drain instead (lib/agent-keepalive.ts).
    const escalationTickOff = onAgentKeepAliveTick(() => { void drainAgentEscalationRequests(); });
    void drainAgentEscalationRequests();

    // Bug #6 (2026-10-31): no time-based pruning (see rememberEscalation) —
    // the stale sweep in the drain removes entries whose request is gone.
    const rememberActionApproval = (key: string, request: AgentActionApprovalRequest) => {
      notifiedActionApprovals.set(key, { runId: request.runId, agentId: request.agentId, seenAt: Date.now() });
    };

    // Project owner directive 2026-07-14: intent/dm-reply can ONLY ever fire
    // via RN (fireAgentIntent/sendPairedDmReply), and they stay attended-only
    // (the .sh/.js executors' hard unattended refusal for both is UNCHANGED
    // by this directive). So when the executor flags a request autoAccept
    // (the global/per-agent runtime-approval default resolved to 'auto'),
    // this resolves it itself — mints the same read-time nonce the human
    // Review flow uses (readAgentActionApprovalRequest), fires natively, then
    // accepts — instead of ever posting the Review notification. Deliberately
    // a STANDALONE function (not a refactor of resolvePendingAgentActionApproval)
    // to avoid any risk of regressing that already-hardened (nonce/requestSha256,
    // PR #125) human-tap flow. Returns true iff it fully handled the request
    // (whether by accepting or, on a fire failure, declining) — false means
    // the caller should fall back to the normal Review notification.
    // `shelly agent add` one-approval rule (lib/agent-closepaw-preapproval.ts):
    // a ClosePaw hand-off resolves without the per-run Review ONLY when the
    // registration approval sealed a pre-approval (Keystore-backed
    // SecureStore) for this exact agent definition + goal, re-checked against
    // the CURRENT agent definition on both the drained and the minted copy.
    // Review fix: the request FILE is forgeable by any same-uid process, so a
    // seal is honoured only while this process's AgentRuntime is actually
    // running that agent (NativeAgentRunRegistry, process memory) and at
    // most once per such run.
    // The once-per-run flag lives natively (NativeAgentRunRegistry) so a JS
    // reload cannot reset it.
    const closePawPreapprovedFor = async (request: AgentActionApprovalRequest): Promise<boolean> => {
      if (request.actionType !== 'intent' || request.intentMode !== 'closepaw') return false;
      const activeRunStartedAt = await TerminalEmulator.getActiveAgentRunStartedAt?.(request.agentId).catch(() => null);
      const handoffAvailable = await TerminalEmulator.isClosePawHandoffAvailable?.(request.agentId).catch(() => false);
      if (!closePawRunProvenanceOk({ activeRunStartedAt, handoffAvailable: handoffAvailable === true })) {
        return false;
      }
      // "Run ClosePaw without Shelly's approval" (ClosePawShellPreapproval.kt,
      // owner decision 2026-11-16): no per-run Review for any agent while it
      // is on. The provenance check above and the once-per-run claim still apply.
      if (await isClosePawShellPreapprovalOn()) return true;
      const agent = useAgentStore.getState().agents.find((a) => a.id === request.agentId);
      return isClosePawPreapproved(request, agent ?? null).catch(() => false);
    };
    const claimClosePawHandoffForRun = async (agentId: string): Promise<boolean> =>
      (await TerminalEmulator.claimClosePawHandoffForRun?.(agentId).catch(() => false)) === true;

    const autoResolveActionApproval = async (
      parsed: AgentActionApprovalRequest,
      opts?: {
        closePawPreapproved?: boolean;
        /** Master switch: the minted copy must pass this before anything fires. */
        verifyMinted?: (minted: AgentActionApprovalRequest) => boolean | Promise<boolean>;
        /** Called once, right after the signed accept was written. */
        onAccepted?: (minted: AgentActionApprovalRequest) => void;
        /** Master switch: its decision token. The side effect fires only while
         *  it is current, and the accept goes ONLY through resolveApproveAllAction. */
        approveAllToken?: string;
      },
    ): Promise<boolean> => {
      if (parsed.actionType !== 'intent' && parsed.actionType !== 'dm-reply') return false;
      // ClosePaw hand-off: never auto-accepted, always the human Review —
      // unless sealed by the registration approval (re-verified below on the
      // minted copy).
      if (parsed.actionType === 'intent' && intentRequiresHumanReview(parsed) && !opts?.closePawPreapproved) return false;
      if (!TerminalEmulator.resolveAgentActionApproval || !TerminalEmulator.readAgentActionApprovalRequest) return false;
      try {
        const minted = parseActionApprovalRequest(await TerminalEmulator.readAgentActionApprovalRequest(parsed.runId));
        const requestSha256 = minted?.requestSha256;
        const actionNonce = minted?.actionNonce;
        if (!minted || !requestSha256 || !actionNonce) return false;
        if (minted.expiresAt && minted.expiresAt < Date.now()) return false;
        if (opts?.verifyMinted && !(await opts.verifyMinted(minted))) return false;
        if (opts?.approveAllToken !== undefined && !(await checkApproveAllToken(opts.approveAllToken))) {
          logInfo('AgentActionApproval', `approve-all not applied run=${minted.runId} reason=token-stale`);
          return false;
        }
        if (minted.actionType === 'intent') {
          if (!TerminalEmulator.fireAgentIntent) return false;
          if (intentRequiresHumanReview(minted)) {
            if (!opts?.closePawPreapproved || minted.agentId !== parsed.agentId || !(await closePawPreapprovedFor(minted))) return false;
            // One hand-off per native run: claim (atomically, natively) BEFORE firing.
            if (!(await claimClosePawHandoffForRun(minted.agentId))) return false;
          }
          try {
            const outcome = await fireReviewedAgentIntent(minted, TerminalEmulator.fireAgentIntent);
            if (minted.intentMode === 'closepaw') {
              const key = closePawOutcomeKey(outcome);
              if (key) postClosePawChatLine(t(key));
            }
          } catch (e) {
            // Mirrors resolvePendingAgentActionApproval's own catch: log only
            // the error class/type (message may embed intent content), fail
            // closed (decline) rather than leaving the executor to time out.
            const errorKind = (e as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? 'UnknownError';
            logError('AgentActionApproval', `auto-accept fireAgentIntent failed: ${errorKind}`);
            const refusal = minted.intentMode === 'closepaw' ? closePawRefusalFromError(e) : null;
            if (refusal) postClosePawChatLine(t(closePawRefusalKey(refusal)));
            await TerminalEmulator.resolveAgentActionApproval(minted.runId, 'decline', requestSha256, actionNonce).catch(() => undefined);
            return true;
          }
        } else {
          let sent = false;
          try {
            sent = await TerminalEmulator.sendPairedDmReply(minted.dmPairingId ?? '', minted.dmReplyText ?? '');
          } catch (e) {
            logError('AgentActionApproval', 'auto-accept sendPairedDmReply failed', e);
          }
          if (!sent) {
            await TerminalEmulator.resolveAgentActionApproval(minted.runId, 'decline', requestSha256, actionNonce).catch(() => undefined);
            return true;
          }
        }
        if (opts?.approveAllToken !== undefined) {
          if (!(await resolveApproveAllAction(minted.runId, requestSha256, actionNonce, opts.approveAllToken))) {
            // Switched off / STOP-ALL in the moment after the side effect: the
            // run is declined rather than accepted on a stale decision.
            logInfo('AgentActionApproval', `approve-all accept refused after the side effect run=${minted.runId}; declining`);
            await TerminalEmulator.resolveAgentActionApproval(minted.runId, 'decline', requestSha256, actionNonce).catch(() => undefined);
            return true;
          }
        } else {
          await TerminalEmulator.resolveAgentActionApproval(minted.runId, 'accept', requestSha256, actionNonce);
        }
        logInfo('AgentActionApproval', `auto-accepted run=${minted.runId} action=${minted.actionType}`);
        opts?.onAccepted?.(minted);
        return true;
      } catch (e) {
        logError('AgentActionApproval', `auto-accept failed run=${parsed.runId}`, e);
        return false;
      }
    };

    // POLICY-001: resolve a request WITHOUT any side effect of its own (no
    // intent fire / DM send) — used only for a policy decline, or a
    // trust-ramp accept of a `cli` request, whose side effect the executor
    // performs after reading the accept. Same mint-nonce-then-resolve
    // sequence as autoResolveActionApproval. Returns false ⇒ fall back to
    // the normal notification.
    const policyResolveActionApproval = async (parsed: AgentActionApprovalRequest, decision: 'accept' | 'decline'): Promise<boolean> => {
      if (!TerminalEmulator.resolveAgentActionApproval || !TerminalEmulator.readAgentActionApprovalRequest) return false;
      try {
        const minted = parseActionApprovalRequest(await TerminalEmulator.readAgentActionApprovalRequest(parsed.runId));
        if (!minted || !minted.requestSha256 || !minted.actionNonce) return false;
        if (minted.expiresAt && minted.expiresAt < Date.now()) return false;
        // The minted copy is what native will bind the reply to — refuse if it
        // no longer describes the request we evaluated.
        if (minted.actionType !== parsed.actionType || (minted.command ?? '') !== (parsed.command ?? '')) return false;
        await TerminalEmulator.resolveAgentActionApproval(minted.runId, decision, minted.requestSha256, minted.actionNonce);
        return true;
      } catch (e) {
        logError('Policy', `policy ${decision} failed run=${parsed.runId}`, e);
        return false;
      }
    };

    // "承認なしで実行" (lib/agent-run-without-approval.ts): local-only action
    // types (draft / notify) of a flagged agent are accepted without the
    // per-run tap — side-effect free here (the executor performs the write
    // after reading the signed accept), same mint-then-resolve sequence as
    // policyResolveActionApproval. Review-required and outward-sending types
    // never qualify; a POLICY-001 ask / proactive origin blocks it.
    const autoApproveActionForFlaggedAgent = async (
      parsed: AgentActionApprovalRequest,
      policyBlocksAutoAccept: boolean,
    ): Promise<boolean> => {
      if (!TerminalEmulator.resolveAgentActionApproval || !TerminalEmulator.readAgentActionApprovalRequest) return false;
      try {
        // Review M3: bound to the hash of the current agent definition.
        const agent = useAgentStore.getState().agents.find((a) => a.id === parsed.agentId) ?? null;
        // Action approvals: identical at both levels (draft / notify only);
        // the level only changes the audit line's wording.
        const setting = await getRunWithoutApprovalSetting(agent);
        const enabled = setting !== 'off';
        // Origin re-checked on the minted copy too (review M1) — see
        // decideActionAutoApproval for the minted-origin source.
        const decision = await decideActionAutoApproval(parsed, {
          enabled,
          policyBlocksAutoAccept,
          originOf: trustedRequestOrigin,
          readMinted: async () => parseActionApprovalRequest(await TerminalEmulator.readAgentActionApprovalRequest!(parsed.runId)),
        });
        if (decision.ok === false) {
          logInfo('AgentActionApproval', `run-without-approval not applied run=${parsed.runId} action=${parsed.actionType} reason=${decision.reason}`);
          return false;
        }
        const minted = decision.minted;
        if (!minted.requestSha256 || !minted.actionNonce) return false;
        await TerminalEmulator.resolveAgentActionApproval(minted.runId, 'accept', minted.requestSha256, minted.actionNonce);
        const what = minted.preview ? `${minted.actionType}: ${auditCommandText(minted.preview, 120)}` : minted.actionType;
        postRunWithoutApprovalAuditLine(minted.agentId, t(runWithoutApprovalAuditKey(setting), { command: what }));
        logInfo('AgentActionApproval', `run-without-approval auto-accepted run=${minted.runId} action=${minted.actionType}`);
        return true;
      } catch (e) {
        logError('AgentActionApproval', `run-without-approval auto-accept failed run=${parsed.runId}`, e);
        return false;
      }
    };

    // Master switch "Skip all approvals" (lib/approve-all-without-asking.ts):
    // when nothing above answered, an attended run's action is accepted with
    // the same signed reply — accept-only types (draft, notify, webhook,
    // api-call, social-post, cli) by a plain accept, a non-ClosePaw intent
    // through autoResolveActionApproval (which fires it). MCP-tainted and
    // untrusted-input agents, proactive runs, POLICY-001 and a CRITICAL /
    // trust-state cli command keep asking.
    const autoApproveActionForApproveAll = async (
      parsed: AgentActionApprovalRequest,
      policyBlocksAutoAccept: boolean,
    ): Promise<boolean> => {
      // The decision token (null = off / STOP-ALL); the accept goes only
      // through resolveApproveAllAction, which re-checks it natively.
      const token = await approveAllToken();
      if (token === null) return false;
      if (!TerminalEmulator.resolveAgentActionApproval || !TerminalEmulator.readAgentActionApprovalRequest) return false;
      try {
        const ingressTainted = await isIngressTaintedForApproval(parsed.agentId);
        const baseOpts: ApproveAllActionOpts = {
          on: true,
          ingressTainted,
          policyBlocksAutoAccept,
          originOf: trustedRequestOrigin,
          agentFor: (agentId: string) => useAgentStore.getState().agents.find((a) => a.id === agentId) ?? null,
        };
        const auditAccepted = (m: AgentActionApprovalRequest) => {
          const what = m.preview ? `${m.actionType}: ${auditCommandText(m.preview, 120)}` : m.actionType;
          postRunWithoutApprovalAuditLine(m.agentId, t(APPROVE_ALL_AUDIT_KEY, { command: what }));
          logInfo('AgentActionApproval', `approve-all auto-accepted run=${m.runId} action=${m.actionType}`);
        };
        if (parsed.actionType === 'intent') {
          const first = approveAllActionVerdict(parsed, { ...baseOpts, allowRnFired: true });
          if (first.ok === false) {
            logInfo('AgentActionApproval', `approve-all not applied run=${parsed.runId} action=${parsed.actionType} reason=${first.reason}`);
            return false;
          }
          return await autoResolveActionApproval(parsed, {
            verifyMinted: async (minted) => {
              const refusal = approveAllMintedRefusal(parsed, minted, { ...baseOpts, on: await isApproveAllWithoutAskingOn(), allowRnFired: true });
              if (refusal) logInfo('AgentActionApproval', `approve-all not applied run=${parsed.runId} action=intent reason=${refusal}`);
              return refusal === null;
            },
            onAccepted: auditAccepted,
            approveAllToken: token,
          });
        }
        const decision = await decideApproveAllActionApproval(parsed, {
          ...baseOpts,
          isOn: isApproveAllWithoutAskingOn,
          readMinted: async () => parseActionApprovalRequest(await TerminalEmulator.readAgentActionApprovalRequest!(parsed.runId)),
        });
        if (decision.ok === false) {
          logInfo('AgentActionApproval', `approve-all not applied run=${parsed.runId} action=${parsed.actionType} reason=${decision.reason}`);
          return false;
        }
        const minted = decision.minted;
        if (!minted.requestSha256 || !minted.actionNonce) return false;
        if (!(await resolveApproveAllAction(minted.runId, minted.requestSha256, minted.actionNonce, token))) {
          logInfo('AgentActionApproval', `approve-all not applied run=${minted.runId} action=${minted.actionType} reason=token-stale`);
          return false;
        }
        auditAccepted(minted);
        return true;
      } catch (e) {
        logError('AgentActionApproval', `approve-all auto-accept failed run=${parsed.runId}`, e);
        return false;
      }
    };

    const drainAgentActionApprovalRequests = async () => {
      if (
        disposed ||
        !TerminalEmulator.notifyAgentActionApprovalNeeded
      ) {
        return;
      }
      // Shared with the headless drain (lib/agent-action-approval-headless.ts)
      // so a request is never minted by both.
      const drainLease = tryAcquireActionApprovalDrain();
      if (drainLease === null) return;
      try {
        const requestDirUri = await getActionApprovalRequestDirUri();
        const names = await FileSystem.readDirectoryAsync(requestDirUri).catch(() => null);
        if (!names) return;
        const activeKeys = new Set<string>();
        const activeRunIds = new Set<string>();
        for (const name of names) {
          if (!/^action-[A-Za-z0-9_.=-]+\.json$/.test(name)) continue;
          const fileUri = joinActionFileUri(requestDirUri, name);
          let parsed: AgentActionApprovalRequest | null = null;
          try {
            parsed = parseActionApprovalRequest(JSON.parse(await FileSystem.readAsStringAsync(fileUri)));
          } catch (e) {
            // 2026-08-05 on-device finding (DEFERRED.md 2026-08-05 QAスイープ
            // バグ6): benign TOCTOU race, not a rejected/malformed request —
            // readDirectoryAsync listed this file, but by the time
            // readAsStringAsync ran here, a concurrent
            // resolveAgentActionApproval() call (the user having just tapped
            // Allow/Deny on THIS same request) had already consumed and
            // deleted it. Skip silently instead of logging what reads as a
            // scary error for an outcome that is actually the success path.
            if (e instanceof Error && /FileNotFoundException|ENOENT|does not exist/i.test(e.message)) {
              continue;
            }
            logError('AgentActionApproval', `rejected unreadable request ${name}`, e);
            continue;
          }
          if (!parsed) {
            logError('AgentActionApproval', `rejected invalid request ${name}`);
            continue;
          }
          // 2026-11-01: same stale screening as the escalation drain -- drop
          // (delete + cancel), never resolve.
          const staleActionReason = actionApprovalStaleReason(parsed, {
            agentGone: await isApprovalAgentGone(requestDirUri, parsed.agentId),
            nowMs: Date.now(),
          });
          if (staleActionReason) {
            const stale = parsed;
            await dropStaleApprovalRequest(`run=${stale.runId} action=${stale.actionType}`, staleActionReason, {
              deleteRequestFile: () => FileSystem.deleteAsync(fileUri, { idempotent: true }),
              cancelNotification: async () => {
                await TerminalEmulator.cancelAgentActionApproval?.(stale.runId);
              },
              noteGone: () => {
                noteActionApprovalGone(stale.runId);
                noteAttendedApprovalResolved(stale.agentId);
              },
              log: (line) => logInfo('AgentActionApproval', line),
            });
            for (const [k, record] of notifiedActionApprovals) {
              if (record.runId === stale.runId) notifiedActionApprovals.delete(k);
            }
            continue;
          }
          if (parsed.expiresAt && parsed.expiresAt < Date.now()) {
            continue;
          }
          const key = actionApprovalKey(parsed);
          activeKeys.add(key);
          activeRunIds.add(parsed.runId);
          if (notifiedActionApprovals.has(key)) continue;
          // MCP ingress taint Inc 5 (DEFERRED.md P1 "MCP の入口"): an agent
          // created or changed through MCP never gets an action (draft save,
          // notification, webhook, post, DM …) — declined here with a logged
          // reason, before trust-ramp / run-without-approval / autoAccept /
          // ClosePaw pre-approval, and without asking (no new prompt). If the
          // decline cannot be written the request is left to time out.
          if (await isIngressTaintedForApproval(parsed.agentId)) {
            const declined = await policyResolveActionApproval(parsed, 'decline');
            // 'mcp' = this agent came in through MCP; store-* = the taint store
            // cannot be trusted, so every agent is treated as external.
            const taintReason = await ingressTaintReasonForApproval(parsed.agentId);
            logInfo('AgentActionApproval', `ingress-tainted: declined=${declined} run=${parsed.runId} agent=${parsed.agentId} action=${parsed.actionType} reason=${taintReason}`);
            postRunWithoutApprovalAuditLine(
              parsed.agentId,
              t(taintReason === 'terminal' ? 'agent_ingress_taint.action_declined_terminal' :
                taintReason === 'mcp' ? 'agent_ingress_taint.action_declined' : 'agent_ingress_taint.action_declined_store', { command: parsed.actionType }),
            );
            rememberActionApproval(key, parsed);
            continue;
          }
          // POLICY-001 (lib/agent-policy-approval.ts): fine-grained user
          // rules + proactive floor + trust-ramp allows, flag-gated OFF.
          let policyBlocksAutoAccept = false;
          // The master switch skips the owner's own "ask" rules too.
          let approveAllPolicyBlocked = false;
          if (useSettingsStore.getState().settings.agentPolicyEngine === true) {
            await ensureUserPolicyLoaded(policyShellRunner).catch(() => undefined);
            if (!getTrustAllowSeal()) await loadTrustAllowSeal();
            const verdict = evaluateApprovalRequestPolicy(parsed, getTrustAllowSeal());
            approveAllPolicyBlocked = approveAllPolicyBlocks(verdict);
            if (verdict.decision === 'deny' || verdict.decision === 'draft_only') {
              logInfo('Policy', `auto-declined run=${parsed.runId} action=${parsed.actionType} layer=${verdict.layer}`);
              // Review M2: a deny / draft_only blocks every auto-accept below
              // even when the decline itself could not be written (the
              // request then falls through to the human).
              policyBlocksAutoAccept = true;
              if (await policyResolveActionApproval(parsed, 'decline')) {
                rememberActionApproval(key, parsed);
                continue;
              }
            } else if (verdict.decision === 'allow' && parsed.actionType === 'cli') {
              logInfo('Policy', `trust-ramp auto-accepted run=${parsed.runId} rule=${verdict.ruleId ?? ''}`);
              if (await policyResolveActionApproval(parsed, 'accept')) {
                rememberActionApproval(key, parsed);
                continue;
              }
            }
            // M2: origin from RN's own run registry, never the request file.
            if (verdict.decision === 'ask' || isProactiveOrigin(trustedRequestOrigin(parsed))) policyBlocksAutoAccept = true;
          }
          // Review M1: "承認なしで実行" never answers a proactive-origin
          // (notification-triggered / tainted) run — origin from RN's own run
          // registry, computed whether or not the POLICY-001 engine is on.
          const proactiveRun = isProactiveOrigin(trustedRequestOrigin(parsed));
          if (await autoApproveActionForFlaggedAgent(parsed, policyBlocksAutoAccept || proactiveRun)) {
            rememberActionApproval(key, parsed);
            continue;
          }
          if (parsed.autoAccept && !policyBlocksAutoAccept && (await autoResolveActionApproval(parsed))) {
            rememberActionApproval(key, parsed);
            continue;
          }
          if (await autoApproveActionForApproveAll(parsed, approveAllPolicyBlocked || proactiveRun)) {
            rememberActionApproval(key, parsed);
            continue;
          }
          if (
            !policyBlocksAutoAccept &&
            (await closePawPreapprovedFor(parsed)) &&
            (await autoResolveActionApproval(parsed, { closePawPreapproved: true }))
          ) {
            rememberActionApproval(key, parsed);
            logInfo('AgentActionApproval', `ClosePaw hand-off resolved by registration pre-approval run=${parsed.runId}`);
            continue;
          }
          // MONITOR: an attended SERIAL chain of this agent now waits on the
          // human (no-op for executor runs, which write their own state).
          noteAttendedApprovalWaiting(parsed.agentId);
          const notifiedAction = await TerminalEmulator.notifyAgentActionApprovalNeeded(parsed);
          // Same ask, as plain text in the agent's own chat thread (the
          // MONITOR pane's OPEN CHAT lands there). Posting mints NO nonce;
          // a typed OK / NO later goes through the same native
          // read-then-resolve the review screen uses
          // (lib/agent-action-chat-approval.ts).
          // Review H1: built from native's read (fields + requestSha256 of
          // the same bytes), never from `parsed` (this drain's JS read).
          const shownAction = notifiedAction && typeof notifiedAction === 'object'
            ? parseActionApprovalRequest(notifiedAction)
            : null;
          if (shownAction && shownAction.runId === parsed.runId) postActionApprovalAsk(shownAction);
          rememberActionApproval(key, parsed);
          logInfo('AgentActionApproval', `approval notification posted run=${parsed.runId} action=${parsed.actionType}`);
        }
        for (const [key, record] of notifiedActionApprovals) {
          if (activeKeys.has(key)) continue;
          if (activeRunIds.has(record.runId)) {
            notifiedActionApprovals.delete(key);
            continue;
          }
          await TerminalEmulator.cancelAgentActionApproval?.(record.runId).catch(() => undefined);
          notifiedActionApprovals.delete(key);
          // MONITOR: no request of this run is pending any more — an attended
          // serial step that was WAITING_APPROVAL is RUNNING again.
          noteAttendedApprovalResolved(record.agentId);
          // Whichever side answered (notification / review / chat), the
          // chat ask line stops offering OK / NO.
          noteActionApprovalGone(record.runId);
          logInfo('AgentActionApproval', `stale approval notification cancelled run=${record.runId}`);
        }
      } catch (e) {
        logError('AgentActionApproval', 'poll iteration failed', e);
      } finally {
        releaseActionApprovalDrain(drainLease);
      }
    };
    const releaseForegroundActionDrain = markForegroundActionDrainMounted();
    const actionApprovalInterval = setInterval(drainAgentActionApprovalRequests, 500);
    const actionApprovalTickOff = onAgentKeepAliveTick(() => { void drainAgentActionApprovalRequests(); });
    void drainAgentActionApprovalRequests();
    // A chat "OK" on a review-required action type opens the SAME review
    // screen the notification's Review deep link opens — never a direct
    // accept (lib/agent-action-chat-approval.ts).
    const unsubscribeActionReview = subscribeActionReviewRequests((runId) => {
      void handleAgentActionConfirm(runId);
    });

    // Snapshot terminal state before the bridge can be paused or killed.
    const sub = AppState.addEventListener('change', (state) => {
      logInfo('RootLayout', `AppState changed: ${state}`);
      if (state === 'inactive' || state === 'background') {
        void useTerminalStore.getState().saveSessionState();
      }
      if (state === 'background') {
        unloadSounds();
      }
    });
    return () => {
      disposed = true;
      sub.remove();
      agentLogSub.remove();
      linkSub.remove();
      clearTimeout(agentLogStartTimer);
      clearTimeout(staleApkCleanupTimer);
      clearTimeout(managedCliUpdateTimer);
      clearInterval(queueInterval);
      clearInterval(commandQueueInterval);
      clearInterval(agentAddInterval);
      agentAddAppStateSub.remove();
      clearInterval(connectorSecretUpdateInterval);
      clearInterval(escalationInterval);
      escalationTickOff();
      clearInterval(actionApprovalInterval);
      actionApprovalTickOff();
      releaseForegroundActionDrain();
      unsubscribeActionReview();
      if (agentLogInterval) clearInterval(agentLogInterval);
    };
  }, [loadSettings]);

  // bug #62 (regression restore): Wave E added `<Stack key={locale}>` as the
  // emergency fix for "i18n language switch doesn't update UI strings" —
  // module-scope `t()` calls are evaluated at import time, so swapping EN/JA
  // at runtime leaves components rendering the old language until a full
  // refresh. Keying the Stack on the current locale forces a remount on
  // language change, which is ugly but reliable until the full
  // useTranslation() migration lands. The key got dropped in an unrelated
  // refactor; reinstate it so switching EN/JA in Settings actually takes
  // effect without relaunching the app.
  const locale = useI18n((s) => s.locale);

  // One line, once, after the migration turned off sample agents from an older
  // build. Waits for both stores, or the flag and the message could be lost to
  // their own hydration; the migration ran earlier, in loadAgentsFromDisk.
  const seededAgentsTurnedOff = useAgentStore((s) => hasTurnedOffSeededSample(s.agents));
  const aiPaneLoaded = useAIPaneStore((s) => s.isLoaded);
  useEffect(() => {
    if (!seededAgentsTurnedOff || !aiPaneLoaded || !baseSettingsLoaded) return;
    const settingsStore = useSettingsStore.getState();
    if (settingsStore.settings.seededAgentsNoticeShown) return;
    try {
      postSeededAgentsOffNotice(t('chat.seeded_agents_turned_off'));
      settingsStore.updateSettings({ seededAgentsNoticeShown: true });
    } catch (e) {
      logError('RootLayout', 'seeded agents notice failed', e);
    }
  }, [seededAgentsTurnedOff, aiPaneLoaded, baseSettingsLoaded, t]);

  // MONITOR home-screen widget: mirror the app language natively so the
  // widget's words and currency (yen / dollars) follow the app, not the
  // system language. Optional native method: absent on web / older builds.
  useEffect(() => {
    try {
      TerminalEmulator.setMonitorWidgetLocale?.(locale)?.catch(() => {});
    } catch {
      // best-effort only
    }
  }, [locale]);

  // MONITOR staff roster (lib/monitor-roster.ts): load the agent roles once a
  // few seconds after launch so the widget's idle tiles show them without the
  // user opening the chat first. Later role edits publish on their own.
  useEffect(() => {
    const id = setTimeout(() => {
      startMonitorRoster().catch(() => {});
    }, 4000);
    return () => clearTimeout(id);
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        {/* Boot theme gate: mount the tree only once the persisted preset is
            applied (splash stays up meanwhile), so first paint is in the
            user's theme — see lib/boot-theme-gate.ts. */}
        {bootThemeReady ? (
          <Stack key={locale} screenOptions={{ headerShown: false }}>
            <Stack.Screen name="index" />
          </Stack>
        ) : null}
        {pendingAgentActionApproval ? (
          <View style={actionApprovalStyles.backdrop}>
            <View style={actionApprovalStyles.panel}>
              <Text style={actionApprovalStyles.eyebrow}>
                {pendingAgentActionApproval.actionType === 'intent'
                  ? t('agent_action_confirm_title_intent')
                  : pendingAgentActionApproval.actionType === 'dm-reply'
                    ? t('agent_action_confirm_title_dmreply')
                  : pendingAgentActionApproval.actionType === 'browser-pane'
                    ? t('agent_action_confirm_title_browserpane')
                  : pendingAgentActionApproval.actionType === 'social-post'
                    ? t('agent_action_confirm_title_socialpost')
                  : t('agent_action_confirm_title')}
              </Text>
              <Text style={actionApprovalStyles.body}>
                {pendingAgentActionApproval.actionType === 'intent'
                  ? (pendingAgentActionApproval.intentMode === 'closepaw'
                    ? t('agent_action_confirm_body_closepaw')
                    : t('agent_action_confirm_body_intent'))
                  : pendingAgentActionApproval.actionType === 'dm-reply'
                    ? t('agent_action_confirm_body_dmreply')
                  : pendingAgentActionApproval.actionType === 'browser-pane'
                    ? t('agent_action_confirm_body_browserpane')
                  : pendingAgentActionApproval.actionType === 'social-post'
                    ? t('agent_action_confirm_body_socialpost')
                  : t('agent_action_confirm_body')}
              </Text>
              {pendingAgentActionApproval.actionType === 'intent' && pendingAgentActionApproval.intentMode === 'closepaw' ? (
                <>
                  {/* ClosePaw hand-off: one plain line, exactly the goal that
                      will be fired (closePawReviewLine renders the same
                      sanitizer fireReviewedAgentIntent fires). */}
                  <ScrollView style={actionApprovalStyles.commandBox}>
                    <Text selectable style={actionApprovalStyles.commandText}>
                      {closePawReviewLine(pendingAgentActionApproval, t)}
                    </Text>
                  </ScrollView>
                  <Text style={actionApprovalStyles.meta}>{t('agent_action_confirm_closepaw_note')}</Text>
                </>
              ) : pendingAgentActionApproval.actionType === 'intent' ? (
                <>
                  <Text style={actionApprovalStyles.label}>
                    {t('agent_action_confirm_intent_mode')}
                  </Text>
                  <Text style={actionApprovalStyles.meta}>
                    {pendingAgentActionApproval.intentMode || ''}
                  </Text>
                  <Text style={actionApprovalStyles.label}>
                    {t('agent_action_confirm_intent_target')}
                  </Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {pendingAgentActionApproval.intentTarget || ''}
                  </Text>
                  {pendingAgentActionApproval.intentMode === 'share' ? (
                    <>
                      <Text style={actionApprovalStyles.label}>
                        {t('agent_action_confirm_intent_share_text')}
                      </Text>
                      <ScrollView style={actionApprovalStyles.commandBox}>
                        <Text selectable style={actionApprovalStyles.commandText}>
                          {pendingAgentActionApproval.intentShareText || ''}
                        </Text>
                      </ScrollView>
                    </>
                  ) : null}
                </>
              ) : pendingAgentActionApproval.actionType === 'dm-reply' ? (
                <>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_dmreply_target')}</Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {pendingAgentActionApproval.dmPairingLabel || ''}
                  </Text>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_dmreply_text')}</Text>
                  <ScrollView style={actionApprovalStyles.commandBox}>
                    <Text selectable style={actionApprovalStyles.commandText}>
                      {pendingAgentActionApproval.dmReplyText || ''}
                    </Text>
                  </ScrollView>
                </>
              ) : pendingAgentActionApproval.actionType === 'webhook' ? (
                <>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_webhook_host')}</Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {pendingAgentActionApproval.destinationHost || ''}
                  </Text>
                  <Text style={actionApprovalStyles.meta}>
                    {t(pendingAgentActionApproval.destinationHostAllowlisted
                      ? 'agent_action_confirm_webhook_known_host'
                      : 'agent_action_confirm_webhook_new_host')}
                  </Text>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_webhook_preview')}</Text>
                  <ScrollView style={actionApprovalStyles.commandBox}>
                    <Text selectable style={actionApprovalStyles.commandText}>
                      {pendingAgentActionApproval.preview || ''}
                    </Text>
                  </ScrollView>
                </>
              ) : pendingAgentActionApproval.actionType === 'social-post' ? (
                <>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_socialpost_host')}</Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {pendingAgentActionApproval.destinationHost || ''}
                  </Text>
                  <Text style={actionApprovalStyles.meta}>
                    {t(pendingAgentActionApproval.destinationHostAllowlisted
                      ? 'agent_action_confirm_socialpost_known_host'
                      : 'agent_action_confirm_socialpost_new_host')}
                  </Text>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_socialpost_preview')}</Text>
                  <ScrollView style={actionApprovalStyles.commandBox}>
                    <Text selectable style={actionApprovalStyles.commandText}>
                      {pendingAgentActionApproval.preview || ''}
                    </Text>
                  </ScrollView>
                </>
              ) : pendingAgentActionApproval.actionType === 'browser-pane' ? (
                <>
                  <Text style={actionApprovalStyles.label}>
                    {t('agent_action_confirm_browserpane_action')}
                  </Text>
                  <Text style={actionApprovalStyles.meta}>
                    {pendingAgentActionApproval.browserPaneActionKind || ''}
                  </Text>
                  <Text style={actionApprovalStyles.label}>
                    {t('agent_action_confirm_browserpane_selector')}
                  </Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {pendingAgentActionApproval.browserPaneSelector || ''}
                  </Text>
                  {pendingAgentActionApproval.browserPaneActionKind === 'fill' ? (
                    <>
                      <Text style={actionApprovalStyles.label}>
                        {t('agent_action_confirm_browserpane_value')}
                      </Text>
                      <ScrollView style={actionApprovalStyles.commandBox}>
                        <Text selectable style={actionApprovalStyles.commandText}>
                          {pendingAgentActionApproval.browserPaneValue || ''}
                        </Text>
                      </ScrollView>
                    </>
                  ) : null}
                  <Text style={actionApprovalStyles.label}>
                    {t('agent_action_confirm_browserpane_allowlist')}
                  </Text>
                  <Text selectable style={actionApprovalStyles.commandText}>
                    {browserPaneUrlAllowlistPreviewText(pendingAgentActionApproval.browserPaneUrlAllowlist)}
                  </Text>
                </>
              ) : (
                <>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_safety')}</Text>
                  <Text style={actionApprovalStyles.meta}>
                    {(pendingAgentActionApproval.safetyLevel || 'UNKNOWN')}: {pendingAgentActionApproval.safetyReason || ''}
                  </Text>
                  <Text style={actionApprovalStyles.label}>{t('agent_action_confirm_command')}</Text>
                  <ScrollView style={actionApprovalStyles.commandBox}>
                    <Text selectable style={actionApprovalStyles.commandText}>
                      {pendingAgentActionApproval.command || ''}
                    </Text>
                  </ScrollView>
                </>
              )}
              <View style={actionApprovalStyles.actions}>
                <Pressable
                  disabled={agentActionResolving}
                  style={[actionApprovalStyles.button, actionApprovalStyles.declineButton]}
                  onPress={() => void resolvePendingAgentActionApproval('decline')}
                >
                  <Text style={actionApprovalStyles.buttonText}>
                    {t('agent_action_confirm_decline')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={agentActionResolving}
                  style={[actionApprovalStyles.button, actionApprovalStyles.allowButton]}
                  onPress={() => void resolvePendingAgentActionApproval('accept')}
                >
                  <Text style={actionApprovalStyles.buttonText}>
                    {t('agent_action_confirm_allow')}
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>
        ) : null}
        <StatusBar style="light" />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const actionApprovalStyles = createThemedStyles(() => ({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 5000,
    backgroundColor: 'rgba(0,0,0,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  panel: {
    width: '100%',
    maxWidth: 680,
    maxHeight: '86%',
    borderWidth: 1,
    borderColor: C.accent,
    backgroundColor: C.bgSurface,
    padding: 18,
    gap: 12,
  },
  eyebrow: {
    color: C.accent,
    fontFamily: 'JetBrainsMono_700Bold',
    fontSize: 16,
  },
  body: {
    color: C.text1,
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 13,
    lineHeight: 20,
  },
  label: {
    color: C.accent,
    fontFamily: 'JetBrainsMono_700Bold',
    fontSize: 12,
    textTransform: 'uppercase',
  },
  meta: {
    color: C.text2,
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 12,
    lineHeight: 18,
  },
  commandBox: {
    maxHeight: 260,
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bgDeep,
    padding: 12,
  },
  commandText: {
    color: C.text1,
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 12,
    lineHeight: 18,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 12,
  },
  button: {
    minWidth: 120,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    alignItems: 'center',
  },
  declineButton: {
    borderColor: C.errorText,
    backgroundColor: C.errorBg,
  },
  allowButton: {
    borderColor: C.accentGreen,
    backgroundColor: C.addBg,
  },
  buttonText: {
    color: C.text1,
    fontFamily: 'JetBrainsMono_700Bold',
    fontSize: 13,
  },
}));
