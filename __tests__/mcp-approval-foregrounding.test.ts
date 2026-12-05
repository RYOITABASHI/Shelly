import * as Notifications from 'expo-notifications';
import { AppState, type AppStateStatus } from 'react-native';

import { startMcpApprovalForegrounding } from '@/lib/mcp-approval-foregrounding';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { useMcpApprovalStore, type McpApprovalRequest } from '@/store/mcp-approval-store';

jest.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 4 },
  AndroidNotificationPriority: { HIGH: 'high' },
  getPermissionsAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  scheduleNotificationAsync: jest.fn(),
}));

jest.mock('react-native', () => {
  const { EventEmitter } = jest.requireActual<typeof import('node:events')>('node:events');
  const events = new EventEmitter();
  return {
    AppState: {
      currentState: 'active',
      addEventListener: (event: string, listener: (state: AppStateStatus) => void) => {
        events.on(event, listener);
        return { remove: () => events.off(event, listener) };
      },
      emit: (event: string, state: AppStateStatus) => events.emit(event, state),
    },
    Platform: { OS: 'android' },
  };
});

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en' }],
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn() },
}));

jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: { bringMcpApprovalToForeground: jest.fn() },
}));

jest.mock('@/lib/debug-logger', () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
  logWarn: jest.fn(),
}));

const bringToForeground = jest.mocked(TerminalEmulator.bringMcpApprovalToForeground);
const schedule = jest.mocked(Notifications.scheduleNotificationAsync);
const { enqueue, respond } = useMcpApprovalStore.getState();

function request(id: string, expiresAt = Date.now() + 300_000) {
  return {
    id,
    kind: 'run_command',
    summary: 'List project files',
    detail: 'ls',
    expiresAt,
    resolve: jest.fn(),
  } satisfies McpApprovalRequest;
}

function changeAppState(state: AppStateStatus) {
  AppState.currentState = state;
  const appState = AppState as typeof AppState & {
    emit: (event: string, state: AppStateStatus) => void;
  };
  appState.emit('change', state);
}

const flushPresentation = () => new Promise<void>((resolve) => setImmediate(resolve));

let stop: () => void;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  changeAppState('background');
  useMcpApprovalStore.setState({ current: null, queue: [] });
  bringToForeground.mockResolvedValue('started');
  const permission = { status: 'granted', granted: true, canAskAgain: true, expires: 'never' };
  jest.mocked(Notifications.getPermissionsAsync)
    .mockResolvedValue(permission as Notifications.NotificationPermissionsStatus);
  stop = startMcpApprovalForegrounding();
});

afterEach(() => {
  stop?.();
  jest.restoreAllMocks();
});

it('brings Shelly forward only once for the current background approval', async () => {
  const approval = request('first');
  enqueue(approval);
  await flushPresentation();

  changeAppState('active');
  changeAppState('background');
  useMcpApprovalStore.setState({ current: { ...approval } });
  await flushPresentation();

  expect(bringToForeground).toHaveBeenCalledTimes(1);
  expect(bringToForeground).toHaveBeenCalledWith(1_002_000);
  expect(schedule).not.toHaveBeenCalled();
});

it('ignores a previously presented id if it returns as current', async () => {
  const approval = request('first');
  enqueue(approval);
  await flushPresentation();
  respond(approval.id, 'deny');

  const next = request('second', 1_001_000);
  enqueue(next);
  await flushPresentation();
  respond(next.id, 'deny');

  enqueue({ ...approval, resolve: jest.fn() });
  await flushPresentation();

  expect(bringToForeground.mock.calls).toEqual([[1_002_000], [1_001_000]]);
});

it('leaves an approval that became current while active in place after backgrounding', async () => {
  changeAppState('active');
  const approval = request('first');
  enqueue(approval);

  changeAppState('background');
  useMcpApprovalStore.setState({ current: { ...approval } });
  await flushPresentation();

  expect(bringToForeground).not.toHaveBeenCalled();
  expect(schedule).not.toHaveBeenCalled();
});

it('checks whether the app is active at queue promotion', async () => {
  changeAppState('active');
  const first = request('first');
  const second = request('second', 1_001_000);
  enqueue(first);

  changeAppState('background');
  enqueue(second);
  await flushPresentation();
  expect(bringToForeground).not.toHaveBeenCalled();

  respond(first.id, 'deny');
  await flushPresentation();

  expect(first.resolve).toHaveBeenCalledWith('deny');
  expect(bringToForeground).toHaveBeenCalledTimes(1);
  expect(bringToForeground).toHaveBeenCalledWith(second.expiresAt);
});

it.each(['locked', 'no_overlay', 'failed', 'rejected'] as const)(
  'posts one high-priority notification with the summary when foregrounding is %s',
  async (outcome) => {
    if (outcome === 'rejected') {
      bringToForeground.mockRejectedValueOnce(new Error('Native module unavailable'));
    } else {
      bringToForeground.mockResolvedValueOnce(outcome);
    }
    const approval = request('first');
    enqueue(approval);
    useMcpApprovalStore.setState({ current: { ...approval } });
    await flushPresentation();

    expect(bringToForeground).toHaveBeenCalledTimes(1);
    expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ importance: Notifications.AndroidImportance.HIGH }),
    );
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.objectContaining({
        title: 'MCP approval waiting',
        body: approval.summary,
        priority: Notifications.AndroidNotificationPriority.HIGH,
      }),
      trigger: expect.objectContaining({
        channelId: jest.mocked(Notifications.setNotificationChannelAsync).mock.calls[0][0],
      }),
    }));
  },
);

it('leaves launcher notification and foregrounding to its native presenter', async () => {
  enqueue({
    ...request('launcher'),
    kind: 'submit_instruction',
    launcher: { submissionId: 'launcher', sentAt: Date.now(), expiresAt: Date.now() + 300_000, untrusted: false },
  });
  await flushPresentation();

  expect(bringToForeground).not.toHaveBeenCalled();
  expect(schedule).not.toHaveBeenCalled();
});

it('suppresses fallback when the approval is settled before native foregrounding fails', async () => {
  let finishForegrounding: (outcome: 'locked') => void = () => {};
  bringToForeground.mockReturnValueOnce(
    new Promise((resolve) => { finishForegrounding = resolve; }),
  );
  const approval = request('first');
  enqueue(approval);
  await flushPresentation();

  respond(approval.id, 'deny');
  finishForegrounding('locked');
  await flushPresentation();

  expect(bringToForeground).toHaveBeenCalledTimes(1);
  expect(schedule).not.toHaveBeenCalled();
});
