import AsyncStorage from '@react-native-async-storage/async-storage';
import { logWarn } from '@/lib/debug-logger';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';

/**
 * Deletes the data of the removed message-reply feature: the stored pairings,
 * their disk copy, the reply switches and the test notification channel.
 * Runs at every start and does nothing once the data is gone. Agents are not
 * touched, and neither is the notification-trigger switch.
 */
export async function clearRemovedDmReplyData(): Promise<void> {
  const results = await Promise.allSettled([
    AsyncStorage.removeItem('shelly_dm_pairings'),
    TerminalEmulator.clearRemovedDmReplyData?.(),
  ]);
  for (const r of results) {
    if (r.status === 'rejected') logWarn('RemovedDmReply', 'cleanup failed; retried at the next start', r.reason);
  }
}
