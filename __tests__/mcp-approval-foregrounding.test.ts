import { AppState, type AppStateStatus } from 'react-native';

import { startMcpApprovalForegrounding } from '@/lib/mcp-approval-foregrounding';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { useMcpApprovalStore, type McpApprovalRequest } from '@/store/mcp-approval-store';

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

jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: {
    bringMcpApprovalToForeground: jest.fn(),
    postMcpApprovalNotification: jest.fn(),
    cancelMcpApprovalNotification: jest.fn(),
  },
}));

jest.mock('@/lib/debug-logger', () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
  logWarn: jest.fn(),
}));

const bringToForeground = jest.mocked(TerminalEmulator.bringMcpApprovalToForeground);
const post = jest.mocked(TerminalEmulator.postMcpApprovalNotification);
const cancel = jest.mocked(TerminalEmulator.cancelMcpApprovalNotification);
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
  post.mockResolvedValue(true);
  cancel.mockResolvedValue(undefined);
  stop = startMcpApprovalForegrounding();
  // Startup removes a notification left by a dead process.
  expect(cancel).toHaveBeenCalledTimes(1);
  cancel.mockClear();
});

afterEach(() => {
  stop?.();
  jest.restoreAllMocks();
});

it('brings Shelly forward only once for the current background approval', async () => {
  const approval = request('first');
  enqueue(approval);
  await flushPresentation();

  expect(post).not.toHaveBeenCalled();
  changeAppState('active');
  changeAppState('background');
  useMcpApprovalStore.setState({ current: { ...approval } });
  await flushPresentation();

  expect(bringToForeground).toHaveBeenCalledTimes(1);
  expect(bringToForeground).toHaveBeenCalledWith(1_002_000);
  // Leaving the dialog open after that notifies instead of pulling Shelly back.
  expect(post).toHaveBeenCalledTimes(1);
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

it('notifies once per departure, without pulling Shelly back, when the owner leaves with the dialog open', async () => {
  changeAppState('active');
  const approval = request('first');
  enqueue(approval);
  await flushPresentation();
  expect(post).not.toHaveBeenCalled();

  changeAppState('background');
  useMcpApprovalStore.setState({ current: { ...approval } });
  await flushPresentation();
  expect(bringToForeground).not.toHaveBeenCalled();
  expect(post.mock.calls).toEqual([['run_command', approval.expiresAt]]);
  expect(cancel).not.toHaveBeenCalled();

  changeAppState('active');
  expect(cancel).toHaveBeenCalledTimes(1);
  changeAppState('background');
  await flushPresentation();
  expect(post).toHaveBeenCalledTimes(2);
});

it('removes the notification when the request is answered elsewhere or times out', async () => {
  changeAppState('active');
  enqueue(request('first'));
  changeAppState('background');
  await flushPresentation();

  respond('first', 'deny');
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each([['no request', null], ['an expired one', 999_999]] as const)('stays quiet when leaving with %s', async (_label, expiresAt) => {
  changeAppState('active');
  if (expiresAt !== null) enqueue(request('first', expiresAt));
  changeAppState('background');
  await flushPresentation();

  expect(post).not.toHaveBeenCalled();
  changeAppState('active');
  expect(cancel).not.toHaveBeenCalled();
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
  'posts one notification without the request content when foregrounding is %s',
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
    expect(post.mock.calls).toEqual([['run_command', approval.expiresAt]]);
  },
);

it('leaves launcher notification and foregrounding to its native presenter', async () => {
  enqueue({
    ...request('launcher'),
    kind: 'submit_instruction',
    launcher: { submissionId: 'launcher', sentAt: Date.now(), expiresAt: Date.now() + 300_000, untrusted: false },
  });
  await flushPresentation();
  changeAppState('active');
  changeAppState('background');
  await flushPresentation();

  expect(bringToForeground).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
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
  expect(post).not.toHaveBeenCalled();
});
