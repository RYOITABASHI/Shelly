jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { PANE_REGISTRY } from '@/components/multi-pane/pane-registry';
import { resolveSinglePaneSlot, useMultiPaneStore } from '@/hooks/use-multi-pane';
import {
  COMPANION_CONVERSATION_KEY,
  useAIPaneStore,
} from '@/store/ai-pane-store';
import { usePaneStore } from '@/store/pane-store';

const ratios = {
  mainH: 0.5,
  mainV: 0.5,
  rightV: 0.5,
  leftV: 0.5,
  bottomH: 0.5,
  topH: 0.5,
};

describe('multi-pane single-pane switching', () => {
  beforeEach(() => {
    useMultiPaneStore.setState({
      preset: 'p4',
      slots: [
        { id: 'pane-terminal', tab: 'terminal', sessionId: 'term-a' },
        { id: 'pane-agent-chat', tab: 'agent-chat' },
        { id: 'pane-ai', tab: 'ai' },
        null,
      ],
      focusedSlot: 1,
      ratios,
      maximizedSlot: null,
      _hasHydrated: true,
    });
  });

  it('keeps the focused pane visible when collapsing to Single', () => {
    useMultiPaneStore.getState().setPreset('p1');

    const state = useMultiPaneStore.getState();
    expect(state.preset).toBe('p1');
    expect(state.focusedSlot).toBe(1);
    expect(resolveSinglePaneSlot(state.slots, state.focusedSlot)).toBe(1);
  });

  it('falls back to the first open pane if focused slot is empty', () => {
    const state = useMultiPaneStore.getState();

    expect(resolveSinglePaneSlot(state.slots, 3)).toBe(0);
  });

  it('promotes through hidden occupied panes until addPane finds a free slot', () => {
    useMultiPaneStore.setState({
      preset: 'p1',
      slots: [
        { id: 'pane-terminal', tab: 'terminal', sessionId: 'term-a' },
        { id: 'pane-agent-chat', tab: 'agent-chat' },
        null,
        null,
      ],
      focusedSlot: 0,
      ratios,
      maximizedSlot: null,
      _hasHydrated: true,
    });

    const result = useMultiPaneStore.getState().addPane('ai');
    const state = useMultiPaneStore.getState();

    expect(result).toBeNull();
    expect(state.preset).toBe('p3l');
    expect(state.slots[2]?.tab).toBe('ai');
    expect(state.focusedSlot).toBe(2);
  });
});

describe('multi-pane AI conversation cleanup', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    useAIPaneStore.setState({ conversations: {}, isLoaded: true });
    usePaneStore.setState({ paneAgents: {} } as any);
    useMultiPaneStore.setState({
      preset: 'p2h',
      slots: [
        { id: 'pane-terminal', tab: 'terminal' },
        { id: 'pane-ai', tab: 'ai' },
        null,
        null,
      ],
      focusedSlot: 1,
      ratios,
      maximizedSlot: null,
      _hasHydrated: true,
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('clears a removed explicit-provider pane private thread', () => {
    usePaneStore.setState({ paneAgents: { 'pane-ai': 'gemini' } } as any);
    useAIPaneStore.getState().addMessage('pane-ai', {
      id: 'private', role: 'user', content: 'private message', timestamp: 1,
    });

    useMultiPaneStore.getState().removePane('pane-ai');

    expect(useAIPaneStore.getState().conversations['pane-ai'].messages).toEqual([]);
  });

  it('preserves the shared companion thread when its AI pane is removed', () => {
    usePaneStore.setState({ paneAgents: { 'pane-ai': 'local' } } as any);
    useAIPaneStore.getState().addMessage(COMPANION_CONVERSATION_KEY, {
      id: 'shared', role: 'user', content: 'keep shared history', timestamp: 1,
    });

    useMultiPaneStore.getState().removePane('pane-ai');

    expect(useAIPaneStore.getState().conversations[COMPANION_CONVERSATION_KEY].messages)
      .toEqual([expect.objectContaining({ id: 'shared' })]);
  });

  it('does not clear an AI conversation when a non-AI pane is removed', () => {
    useMultiPaneStore.setState({
      slots: [
        { id: 'pane-ai', tab: 'browser' },
        { id: 'pane-terminal', tab: 'terminal' },
        null,
        null,
      ],
    });
    usePaneStore.setState({ paneAgents: { 'pane-ai': 'gemini' } } as any);
    useAIPaneStore.getState().addMessage('pane-ai', {
      id: 'private', role: 'user', content: 'keep private history', timestamp: 1,
    });

    useMultiPaneStore.getState().removePane('pane-ai');

    expect(useAIPaneStore.getState().conversations['pane-ai'].messages)
      .toEqual([expect.objectContaining({ id: 'private' })]);
  });
});

describe('restoring a saved layout', () => {
  it('turns a slot of a removed pane type into an AI pane and keeps the rest', async () => {
    const saved = {
      preset: 'p3l',
      slots: [
        { id: 'pane-a-1', tab: 'terminal', sessionId: 'term-a' },
        { id: 'pane-b-2', tab: 'ask' },
        { id: 'pane-c-3', tab: 'monitor', returnTab: 'ask' },
        null,
      ],
      focusedSlot: 1,
      ratios,
      maximizedSlot: null,
    };
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(JSON.stringify({ state: saved, version: 2 }));

    await useMultiPaneStore.persist.rehydrate();

    const state = useMultiPaneStore.getState();
    expect(state.preset).toBe('p3l');
    expect(state.focusedSlot).toBe(1);
    expect(state.slots).toEqual([
      { id: 'pane-a-1', tab: 'terminal', sessionId: 'term-a' },
      { id: 'pane-b-2', tab: 'ai' },
      { id: 'pane-c-3', tab: 'monitor' },
      null,
    ]);
    for (const slot of state.slots) {
      if (slot) expect(PANE_REGISTRY[slot.tab]?.icon).toBeTruthy();
    }
  });
});
