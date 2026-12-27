import { AppState, Platform } from 'react-native';

import { logWarn } from '@/lib/debug-logger';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { useMcpApprovalStore, type McpApprovalRequest } from '@/store/mcp-approval-store';

const OVERLAY_WAIT_MS = 2_000;
/** Lifetime of the notification for a request that carries no deadline. */
const DEFAULT_WAIT_MS = 90_000;

function isWaitingInBackground({ id, expiresAt }: McpApprovalRequest): boolean {
  return AppState.currentState !== 'active'
    && useMcpApprovalStore.getState().current?.id === id
    && (expiresAt === undefined || expiresAt > Date.now());
}

/**
 * Makes a waiting MCP approval noticeable while Shelly is not on screen:
 * - it arrives in the background: bring Shelly forward, else notify;
 * - the owner leaves (or locks the phone) with the dialog open: notify, never
 *   pull Shelly back over what they went to do.
 * One notification per departure (the native side keeps repeats within 30s
 * silent). Android removes it at the deadline, because JS timers do not run
 * while Shelly is in the background.
 */
export function startMcpApprovalForegrounding(): () => void {
  if (Platform.OS !== 'android') return () => {};

  const shownIds = new Set<string>();
  let notifiedId: string | null = null;

  const notify = async (request: McpApprovalRequest) => {
    if (!isWaitingInBackground(request) || notifiedId === request.id) return;
    notifiedId = request.id;
    try {
      const posted = await TerminalEmulator.postMcpApprovalNotification(
        request.kind, request.expiresAt ?? Date.now() + DEFAULT_WAIT_MS,
      );
      if (!posted) logWarn('McpApprovalForeground', 'The approval notification cannot be shown');
    } catch {
      logWarn('McpApprovalForeground', 'Could not post the approval notification');
    }
  };

  const clearNotification = () => {
    notifiedId = null;
    TerminalEmulator.cancelMcpApprovalNotification().catch(() => {
      logWarn('McpApprovalForeground', 'Could not remove the approval notification');
    });
  };

  const present = async (request: McpApprovalRequest) => {
    const overlayDeadline = Math.min(request.expiresAt ?? Infinity, Date.now() + OVERLAY_WAIT_MS);
    try {
      if (await TerminalEmulator.bringMcpApprovalToForeground(overlayDeadline) === 'started') return;
    } catch {
      // A failed native call still gets the notification fallback.
    }
    await notify(request);
  };

  // Left over from a process that died with a request waiting.
  clearNotification();

  const unsubscribe = useMcpApprovalStore.subscribe(({ current }) => {
    if (notifiedId !== null && current?.id !== notifiedId) clearNotification();
    // Launcher submissions have their own native presenter.
    if (!current || current.launcher || shownIds.has(current.id)) return;
    shownIds.add(current.id);
    if (isWaitingInBackground(current)) void present(current);
  });

  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      if (notifiedId !== null) clearNotification();
      return;
    }
    const { current } = useMcpApprovalStore.getState();
    if (current && !current.launcher) void notify(current);
  });

  return () => {
    unsubscribe();
    appState.remove();
  };
}
