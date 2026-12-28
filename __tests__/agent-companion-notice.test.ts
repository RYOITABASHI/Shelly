import {
  AgentRunLogNoticeTracker,
  agentRunLogIdentity,
  postAgentCompanionNotice,
  postAgentRunStartedNotice,
  postLatestAgentRunToCompanion,
  postSeededAgentsOffNotice,
  runResultFallbackKey,
} from '@/lib/agent-companion-notice';
import { COMPANION_CONVERSATION_KEY, carryForwardOnThreadSwitch, isPromptHistoryEligible, useAIPaneStore } from '@/store/ai-pane-store';
import { useAgentStore } from '@/store/agent-store';
import type { AgentRunLog } from '@/store/types';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

function runLog(agentId: string, timestamp: number, status: AgentRunLog['status'], outputPreview = ''): AgentRunLog {
  return { agentId, timestamp, status, outputPreview, durationMs: 10, toolUsed: 'test' };
}

beforeEach(() => {
  jest.clearAllMocks();
  useAIPaneStore.setState({ conversations: {}, isLoaded: true });
  useAgentStore.setState({ agents: [], runHistory: {} });
});

describe('attended Sidebar run completion', () => {
  it('posts a distinct starting notice before the Sidebar runAgentNow call', () => {
    postAgentRunStartedNotice('agent-a', 'Morning Brief', 'Running');

    const messages = useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual(expect.objectContaining({
      role: 'assistant',
      content: 'Morning Brief: ⏳ Running',
    }));
    expect(messages[0].agentRunLogId).toBeUndefined();
    // The model must never see it, nor a copy saved by a build without the marker.
    expect(isPromptHistoryEligible(messages[0])).toBe(false);
    expect(isPromptHistoryEligible({ ...messages[0], flowTurn: undefined })).toBe(false);
    expect(isPromptHistoryEligible({ ...messages[0], id: 'carry-1', carriedFromId: messages[0].id, flowTurn: undefined })).toBe(false);
    expect(carryForwardOnThreadSwitch(COMPANION_CONVERSATION_KEY, 'agent:other')).toBe(false);
    expect(isPromptHistoryEligible({ ...messages[0], id: 'reply-1', flowTurn: undefined })).toBe(true);

    const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'layout', 'Sidebar.tsx'), 'utf8');
    const handler = source.slice(
      source.indexOf('const handleRunScheduledAgent'),
      source.indexOf('// Task B STOP button'),
    );
    expect(handler).toMatch(/postAgentRunStartedNotice\(agentId, agentName, t\('agentplan\.run_now_running'\)\);\s*await runAgentNow\(agentId, runCommandForAgentSync\);/);
  });

  it('is wired immediately after the Sidebar runAgentNow success point', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'layout', 'Sidebar.tsx'), 'utf8');
    const handler = source.slice(
      source.indexOf('const handleRunScheduledAgent'),
      source.indexOf('// Task B STOP button'),
    );
    expect(handler).toMatch(/await runAgentNow\(agentId, runCommandForAgentSync\);\s*postLatestAgentRunToCompanion\(/);
  });

  it.each([
    ['error', '❌'],
    ['skipped', '⏭️'],
    ['success', '✅'],
    ['unavailable', '✅'],
  ] as const)('posts the latest %s result to the shared companion thread', (status, icon) => {
    const log = runLog('agent-a', 101, status, status === 'success' ? '' : 'result preview');
    useAgentStore.setState({ runHistory: { 'agent-a': [log] } });

    expect(postLatestAgentRunToCompanion('agent-a', 'Morning Brief', 'Done.')).toBe(true);

    const messages = useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual(expect.objectContaining({
      role: 'assistant',
      content: status === 'success' ? 'Morning Brief: ✅ Done.' : `Morning Brief: ${icon} result preview`,
      agentRunLogId: agentRunLogIdentity(log),
    }));
  });
});

describe('failure reason', () => {
  it('shows the logged error when a failed run left no preview', () => {
    const log = { ...runLog('agent-a', 102, 'error'), errorMessage: 'HTTP 429' };
    expect(postAgentCompanionNotice(log, 'Morning Brief', 'Failed.')).toBe(true);
    expect(useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages[0].content)
      .toBe('Morning Brief: ❌ HTTP 429');
  });
});

describe('unattended run-log sync deduplication', () => {
  it('does not treat history present before the first sync as new', () => {
    const existing = runLog('agent-a', 100, 'success', 'old');
    const tracker = new AgentRunLogNoticeTracker();
    tracker.beginSync({ 'agent-a': [existing] });
    expect(tracker.completeSync({ 'agent-a': [existing] })).toEqual([]);
  });

  it('does not backfill disk history when the RN store is empty on the first sync', () => {
    const existingOnDisk = runLog('agent-a', 100, 'success', 'old');
    const tracker = new AgentRunLogNoticeTracker();
    tracker.beginSync({});
    expect(tracker.completeSync({ 'agent-a': [existingOnDisk] })).toEqual([]);
  });

  it('returns only logs introduced by the disk sync and only once', () => {
    const existing = runLog('agent-a', 100, 'success', 'old');
    const fresh = runLog('agent-a', 200, 'error', 'new');
    const tracker = new AgentRunLogNoticeTracker();
    tracker.beginSync({ 'agent-a': [existing] });
    expect(tracker.completeSync({ 'agent-a': [existing] })).toEqual([]);
    tracker.beginSync({ 'agent-a': [existing] });
    expect(tracker.completeSync({ 'agent-a': [existing, fresh] })).toEqual([fresh]);
    tracker.beginSync({ 'agent-a': [existing, fresh] });
    expect(tracker.completeSync({ 'agent-a': [existing, fresh] })).toEqual([]);
  });

  it('does not double-post a run already surfaced by the attended path', () => {
    const log = runLog('agent-a', 300, 'success', 'attended result');
    expect(postAgentCompanionNotice(log, 'Agent A', 'Done.')).toBe(true);

    const tracker = new AgentRunLogNoticeTracker();
    tracker.beginSync({});
    tracker.completeSync({});
    tracker.beginSync({});
    const [fresh] = tracker.completeSync({ 'agent-a': [log] });
    expect(postAgentCompanionNotice(fresh, 'Agent A', 'Done.')).toBe(false);
    expect(useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages).toHaveLength(1);
  });
});

describe('seeded agents notice', () => {
  it('posts one plain line and never a second', () => {
    expect(postSeededAgentsOffNotice('first call')).toBe(true);
    expect(postSeededAgentsOffNotice('second call')).toBe(false);

    const messages = useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual(expect.objectContaining({ role: 'assistant', content: 'first call' }));
  });
});

describe('agent completion notice preview strips markdown', () => {
  it('flattens headings/emphasis/bullets into one readable line', () => {
    const { buildAgentCompanionNotice } = require('@/lib/agent-companion-notice');
    const msg = buildAgentCompanionNotice(
      {
        agentId: 'news',
        timestamp: 1,
        status: 'success',
        outputPreview: '# On-Device AI News Briefing\n\n### 1. **Gemma** ships\n- *fast* `code` [link](https://x.y)\n',
        durationMs: 1,
        toolUsed: 'test',
      },
      'News',
      'Done.',
    );
    expect(msg.content).toBe('News: ✅ On-Device AI News Briefing 1. Gemma ships fast code link');
    expect(msg.content).not.toMatch(/[#*`]/);
  });
});

describe('offerMadeFile', () => {
  it('adds the link to the notice already posted for that run', async () => {
    const { offerMadeFile } = require('@/lib/agent-companion-notice');
    const page = `/data/user/0/dev.shelly.terminal/files/home/hello/cafe.html`;
    const log = { agentId: 'maker', timestamp: 1_000_000_000, status: 'success', outputPreview: 'ok', durationMs: 60_000, toolUsed: 'codex' } as const;
    useAgentStore.setState({
      agents: [{ id: 'maker', name: 'Maker', prompt: '~/hello/cafe.html', workspaceRoot: `/data/user/0/dev.shelly.terminal/files/home/hello` }] as never,
    });
    expect(postAgentCompanionNotice(log, 'Maker', 'Done.')).toBe(true);
    await offerMadeFile(log, '/data/user/0/dev.shelly.terminal/files/home', async () => `999990 ${page}\n`);
    const { messages } = useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY];
    expect(messages.at(-1)?.openFileOffer).toEqual({ path: page });
  });
});

describe('runResultFallbackKey', () => {
  it.each([
    ['error', 'agentplan.run_now_error'],
    ['skipped', 'agentplan.run_now_skipped'],
    ['success', 'agentplan.run_now_done'],
  ] as const)('%s without a preview reads as %s', (status, key) => {
    expect(runResultFallbackKey(status)).toBe(key);
  });
});
