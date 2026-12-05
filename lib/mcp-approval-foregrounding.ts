import * as Notifications from 'expo-notifications';
import { AppState, Platform } from 'react-native';

import { logWarn } from '@/lib/debug-logger';
import { t } from '@/lib/i18n';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { useMcpApprovalStore, type McpApprovalRequest } from '@/store/mcp-approval-store';

const CHANNEL_ID = 'mcp-approval';
const OVERLAY_WAIT_MS = 2_000;

function isWaitingInBackground({ id, expiresAt }: McpApprovalRequest): boolean {
  return AppState.currentState !== 'active'
    && useMcpApprovalStore.getState().current?.id === id
    && (expiresAt === undefined || expiresAt > Date.now());
}

async function presentApproval(request: McpApprovalRequest): Promise<void> {
  const overlayDeadline = Math.min(request.expiresAt ?? Infinity, Date.now() + OVERLAY_WAIT_MS);
  try {
    const outcome = await TerminalEmulator.bringMcpApprovalToForeground(overlayDeadline);
    if (outcome === 'started') return;
  } catch {
    // A failed native call still gets the notification fallback.
  }

  try {
    if (!isWaitingInBackground(request)) return;
    const permission = await Notifications.getPermissionsAsync();
    if (!permission.granted || !isWaitingInBackground(request)) return;

    const title = t('mcp.approval_waiting');
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: title,
      importance: Notifications.AndroidImportance.HIGH,
      sound: 'default',
    });
    if (!isWaitingInBackground(request)) return;

    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body: request.summary,
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.HIGH,
        data: { mcpApproval: true },
      },
      trigger: { channelId: CHANNEL_ID },
    });
  } catch {
    logWarn('McpApprovalForeground', 'Could not post the approval notification');
  }
}

export function startMcpApprovalForegrounding(): () => void {
  if (Platform.OS !== 'android') return () => {};

  const shownIds = new Set<string>();
  return useMcpApprovalStore.subscribe(({ current }, previous) => {
    if (!current || current.id === previous.current?.id || current.launcher || shownIds.has(current.id)) return;
    shownIds.add(current.id);
    if (isWaitingInBackground(current)) void presentApproval(current);
  });
}
