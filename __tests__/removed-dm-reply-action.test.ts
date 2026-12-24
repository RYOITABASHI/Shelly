/** The removed message-reply action: old agents are kept, skipped, and never send. */
jest.mock('@/lib/home-path', () => ({ getHomePath: () => '/home/shelly-test' }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-notifications', () => ({ scheduleNotificationAsync: jest.fn(async () => 'n') }));
jest.mock('expo-file-system/legacy', () => ({}));
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: {
    cancelAgent: jest.fn(async () => undefined),
    scheduleAgent: jest.fn(async () => undefined),
    execCommand: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
    runAgent: jest.fn(async () => undefined),
    clearRemovedDmReplyData: jest.fn(async () => undefined),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateRunScript } from '@/lib/agent-executor';
import { hasOnlyRemovedAction, isAutoResolvableActionType, REMOVED_ACTION_MESSAGE } from '@/lib/agent-action-types';
import { loadAgentsFromDisk, runAgentNow } from '@/lib/agent-manager';
import { clearRemovedDmReplyData } from '@/lib/removed-dm-reply-cleanup';
import { useAgentStore } from '@/store/agent-store';
import type { Agent, AgentAction } from '@/store/types';

const native = jest.requireMock('@/modules/terminal-emulator/src/TerminalEmulatorModule').default;
const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const dm: AgentAction = { type: 'dm-reply', dmPairingId: 'pair-1', dmReplyText: 'Reply: {{result}}' };

function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: 'dm-test', name: 'DM Test', description: '', prompt: 'hello', schedule: null,
    tool: { type: 'local' }, outputPath: '~/out', outputTemplate: null, enabled: true,
    lastRun: null, lastResult: null, createdAt: 1, version: 1, action: dm, ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  useAgentStore.getState().setAgents([]);
});

it('classifies agents whose every action was removed', () => {
  expect(hasOnlyRemovedAction(agent())).toBe(true);
  expect(hasOnlyRemovedAction(agent({ action: { type: 'draft' }, actions: [dm, dm] }))).toBe(true);
  expect(hasOnlyRemovedAction(agent({ actions: [dm, { type: 'notify' }] }))).toBe(false);
  expect(hasOnlyRemovedAction(agent({ action: undefined }))).toBe(false);
});

describe('generated script', () => {
  const EARLY = '# Removed action (v82)';
  const caseOf = (s: string) => s.slice(s.indexOf('\n    dm-reply)'), s.indexOf(';;', s.indexOf('\n    dm-reply)')));

  it('stops before the lock and the model call, as skipped', () => {
    const s = generateRunScript(agent());
    const early = s.slice(s.indexOf(EARLY), s.indexOf('# Global concurrency check.'));
    expect(early).toContain('"status":"skipped"');
    expect(early).toContain(`write_native_notification_request "skipped" "${REMOVED_ACTION_MESSAGE}"`);
    expect(early.trimEnd().endsWith('exit 0')).toBe(true);
    expect(s).not.toMatch(/dm-pairings|pair-1|DM_PAIRING|DM_REPLY/);
  });

  it('keeps running a fan-out that has another action, and skips only this one', () => {
    const s = generateRunScript(agent({ action: { type: 'draft' }, actions: [dm, { type: 'notify' }] }));
    expect(s).not.toContain(EARLY);
    expect(caseOf(s)).toContain('ACTION_DISPATCH_STATUS="skipped"');
    expect(caseOf(s)).toContain('return 1');
    expect(caseOf(s)).not.toMatch(/request_and_wait_approval|cap_workspace_exec|http_post_json/);
  });

  it('emits parseable bash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-removed-'));
    for (const a of [agent(), agent({ actions: [dm, { type: 'notify' }] })]) {
      const file = path.join(dir, 'run.sh');
      fs.writeFileSync(file, generateRunScript(a));
      expect(() => execFileSync('bash', ['-n', file])).not.toThrow();
    }
  });
});

it('keeps the agent and its action as saved when it is loaded, and Run now refuses before anything runs', async () => {
  const saved = agent();
  const runCommand = jest.fn(async (command: string) => (command.startsWith('d=') ? `${JSON.stringify(saved)}\n---SEPARATOR---\n` : ''));
  await loadAgentsFromDisk(runCommand, { syncLogs: false, repairSchedules: false });
  expect(useAgentStore.getState().agents).toEqual([expect.objectContaining({ id: 'dm-test', enabled: true, action: dm })]);

  await expect(runAgentNow('dm-test', runCommand)).rejects.toThrow(/removed|廃止/);
  expect(native.runAgent).not.toHaveBeenCalled();
  expect(useAgentStore.getState().agents[0]!.action).toEqual(dm);
});

it('auto-approval accepts only the type RN fires itself', () => {
  expect(isAutoResolvableActionType('intent')).toBe(true);
  for (const type of ['dm-reply', 'draft', 'webhook', 'browser-pane', 'something-new', '', null, undefined]) {
    expect(isAutoResolvableActionType(type)).toBe(false);
  }
  // Both the drained request and the minted copy are checked before any accept.
  const layout = read('app/_layout.tsx');
  const body = layout.slice(layout.indexOf('const autoResolveActionApproval = async ('));
  const accept = body.indexOf("'accept'");
  for (const guard of ['if (!isAutoResolvableActionType(parsed.actionType)) return false;', 'if (!isAutoResolvableActionType(minted.actionType)) return false;']) {
    expect(body.indexOf(guard)).toBeGreaterThan(-1);
    expect(body.indexOf(guard)).toBeLessThan(accept);
  }
});

describe('native', () => {
  const runtime = read('modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/AgentRuntime.kt');

  it('skips an old agent without counting a failure, before the unsupported-action error', () => {
    const start = runtime.indexOf('private fun skipRemovedAction(');
    const helper = runtime.slice(start, runtime.indexOf('\n    }', start));
    expect(helper).toContain('writeReceiverLog(homeDir, agentId, "skipped", message)');
    expect(helper).toContain('notifyAgentResult(agentId, "skipped", message, agentName)');
    expect(helper).not.toMatch(/recordNative/);
    const planGuard = runtime.indexOf('if (hasOnlyRemovedAction(definition))');
    expect(planGuard).toBeGreaterThan(-1);
    expect(planGuard).toBeLessThan(runtime.indexOf('"unsupported PlanSpec action: '));
    expect(runtime.indexOf('if (hasOnlyRemovedAction(agentJson))')).toBeLessThan(runtime.indexOf('"stale script: '));
  });

  it('has the notice in both languages', () => {
    const res = 'modules/terminal-emulator/android/src/main/res';
    expect(read(`${res}/values/scouter_strings.xml`)).toContain(`>${REMOVED_ACTION_MESSAGE}</string>`);
    expect(read(`${res}/values-ja/scouter_strings.xml`)).toContain('>メッセージ返信は廃止されました。このエージェントを編集して別の動作を選んでください。</string>');
  });

  it('cleans only the reply keys and leaves the trigger switch', () => {
    const module = read('modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/TerminalEmulatorModule.kt');
    const start = module.indexOf('AsyncFunction("clearRemovedDmReplyData")');
    const body = module.slice(start, module.indexOf('\n        }\n', start));
    expect([...body.matchAll(/\.remove\("([^"]+)"\)/g)].map((m) => m[1])).toEqual([
      'reply_enabled', 'dm_reply_test_received_text', 'dm_reply_test_received_at_ms',
    ]);
    expect(body).not.toContain('.clear()');
  });
});

it('the start-up cleanup drops the stored pairings, keeps other keys, and can run again', async () => {
  await AsyncStorage.setItem('shelly_dm_pairings', '[{"id":"p1"}]');
  await AsyncStorage.setItem('shelly_settings', '{}');
  await clearRemovedDmReplyData();
  native.clearRemovedDmReplyData.mockRejectedValueOnce(new Error('bridge not ready'));
  await expect(clearRemovedDmReplyData()).resolves.toBeUndefined();
  expect(await AsyncStorage.getItem('shelly_dm_pairings')).toBeNull();
  expect(await AsyncStorage.getItem('shelly_settings')).toBe('{}');
  expect(native.clearRemovedDmReplyData).toHaveBeenCalledTimes(2);
});
