/**
 * lib/open-file.ts routing against the REAL multi-pane store (unit project:
 * the jest-expo component project can't instantiate use-multi-pane's persist
 * store, so the MarkdownPane mount/pending-load half lives in
 * __tests__/MarkdownPane-pending-open.test.tsx).
 *
 * Bug: openFile('x.md') used to call openMarkdownFile directly, which
 * returned silently when no MarkdownPane was mounted — "Open x.md" links
 * did nothing unless a Markdown pane was already open.
 */
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
}));
jest.mock('react-native', () => ({ ToastAndroid: { show: jest.fn(), SHORT: 0 } }));
jest.mock('@/components/panes/MarkdownPane', () => ({ openMarkdownFile: jest.fn(async () => {}) }));

import { ToastAndroid } from 'react-native';
import { openMarkdownFile } from '@/components/panes/MarkdownPane';
import { resolveSinglePaneSlot, useMultiPaneStore, type Slot } from '@/hooks/use-multi-pane';
import { usePreviewStore } from '@/store/preview-store';
import { usePaneStore } from '@/store/pane-store';
import { openFile } from '@/lib/open-file';
import { noteScreenWidth } from '@/lib/pane-focus';

const ratios = { mainH: 0.5, mainV: 0.5, rightV: 0.5, leftV: 0.5, bottomH: 0.5, topH: 0.5 };

function setLayout(
  preset: 'p1' | 'p2h' | 'p4',
  slots: [Slot, Slot, Slot, Slot],
  focusedSlot: 0 | 1 | 2 | 3,
) {
  useMultiPaneStore.setState({ preset, slots, focusedSlot, ratios, maximizedSlot: null, _hasHydrated: true });
}

beforeEach(() => {
  noteScreenWidth(800);
  jest.useFakeTimers();
  jest.clearAllMocks();
  usePreviewStore.setState({
    isOpen: false, activeTab: 'files', activeCodeFile: null,
  });
});
afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

describe('openFile — markdown', () => {
  it('adds and focuses a Markdown pane when none exists, then hands the path to it', async () => {
    setLayout('p1', [{ id: 'pane-ai', tab: 'ai' }, null, null, null], 0);
    await openFile('/home/out/first.md');

    const { slots, focusedSlot, preset } = useMultiPaneStore.getState();
    expect(slots[focusedSlot]?.tab).toBe('markdown');
    expect(preset).toBe('p2h');
    expect(usePaneStore.getState().focusedPaneId).toBe(slots[focusedSlot]?.id);
    expect(openMarkdownFile).toHaveBeenCalledWith('/home/out/first.md');
  });

  it('reuses an existing Markdown pane instead of adding another', async () => {
    setLayout('p2h', [{ id: 'pane-ai', tab: 'ai' }, { id: 'pane-md', tab: 'markdown' }, null, null], 0);
    await openFile('/home/out/second.md');

    const { slots, focusedSlot } = useMultiPaneStore.getState();
    expect(slots.filter((s) => s?.tab === 'markdown')).toHaveLength(1);
    expect(slots[focusedSlot]?.id).toBe('pane-md');
    expect(openMarkdownFile).toHaveBeenCalledWith('/home/out/second.md');
  });

  it('switches the visible pane to Markdown on a compact (single-pane) layout', async () => {
    // p1 preset with the markdown pane hidden behind the AI pane.
    setLayout('p1', [{ id: 'pane-ai', tab: 'ai' }, { id: 'pane-md', tab: 'markdown' }, null, null], 0);
    await openFile('/home/out/first.md');

    const { slots, focusedSlot } = useMultiPaneStore.getState();
    // MultiPaneContainer renders only resolveSinglePaneSlot() on compact.
    expect(slots[resolveSinglePaneSlot(slots, focusedSlot)]?.id).toBe('pane-md');
  });

  it('takes over from a maximized pane so the Markdown pane is actually visible', async () => {
    setLayout('p2h', [{ id: 'pane-ai', tab: 'ai' }, { id: 'pane-md', tab: 'markdown' }, null, null], 0);
    useMultiPaneStore.setState({ maximizedSlot: 0 });
    await openFile('/home/out/first.md');
    expect(useMultiPaneStore.getState().maximizedSlot).toBe(1);
    expect(useMultiPaneStore.getState().focusedSlot).toBe(1);
  });

  it('repurposes a non-terminal, non-chat slot when the 4-pane grid is full', async () => {
    setLayout('p4', [
      { id: 't1', tab: 'terminal', sessionId: 's1' },
      { id: 'pane-ai', tab: 'ai' },
      { id: 'pane-browser', tab: 'browser' },
      { id: 't2', tab: 'terminal', sessionId: 's2' },
    ], 0);
    await openFile('/home/out/first.md');

    const { slots, focusedSlot } = useMultiPaneStore.getState();
    expect(slots[2]).toEqual({ id: 'pane-browser', tab: 'markdown', returnTab: 'browser' });
    expect(focusedSlot).toBe(2);
    expect(slots[0]?.tab).toBe('terminal');
    expect(slots[1]?.tab).toBe('ai');
    expect(slots[3]?.tab).toBe('terminal');
    expect(openMarkdownFile).toHaveBeenCalled();
  });

  it('toasts instead of silently no-oping when no pane can be shown', async () => {
    setLayout('p4', [
      { id: 't1', tab: 'terminal', sessionId: 's1' },
      { id: 't2', tab: 'terminal', sessionId: 's2' },
      { id: 't3', tab: 'terminal', sessionId: 's3' },
      { id: 't4', tab: 'terminal', sessionId: 's4' },
    ], 0);
    await openFile('/home/out/first.md');

    expect(ToastAndroid.show).toHaveBeenCalledWith(expect.stringContaining('first.md'), 0);
    expect(openMarkdownFile).not.toHaveBeenCalled();
  });
});

describe('openFile — over a full-screen pane', () => {
  const four = (): [Slot, Slot, Slot, Slot] => [
    { id: 't1', tab: 'terminal', sessionId: 's1' },
    { id: 'ai1', tab: 'ai' },
    { id: 't2', tab: 'terminal', sessionId: 's2' },
    { id: 'ai2', tab: 'ai' },
  ];
  const state = () => useMultiPaneStore.getState();

  it('fills the screen over a maximized chat, and closing brings that chat back', async () => {
    setLayout('p4', four(), 1);
    useMultiPaneStore.setState({ maximizedSlot: 1 });
    await openFile('/home/hello/cafe.html');
    expect(state().slots[3]?.tab).toBe('preview');
    expect(state().maximizedSlot).toBe(3);

    // A second file in the same viewer still remembers the chat.
    await openFile('/home/hello/flower.html');
    expect(state().maximizedSlot).toBe(3);

    state().removePane('ai2');
    expect(state().slots).toEqual(four());
    expect(state().maximizedSlot).toBe(1);
    expect(state().focusedSlot).toBe(1);
    expect(usePaneStore.getState().focusedPaneId).toBe('ai1');
  });

  it('gives a borrowed chat back full screen when it was the only one to borrow', async () => {
    const slots: [Slot, Slot, Slot, Slot] = [
      { id: 't1', tab: 'terminal' }, { id: 'ai1', tab: 'ai' }, { id: 't2', tab: 'terminal' }, { id: 't3', tab: 'terminal' },
    ];
    setLayout('p4', slots, 1);
    useMultiPaneStore.setState({ maximizedSlot: 1 });
    await openFile('/home/hello/cafe.html');
    expect(state().maximizedSlot).toBe(1);
    state().removePane('ai1');
    expect(state().slots).toEqual(slots);
    expect(state().maximizedSlot).toBe(1);
  });

  it('keeps the one-pane preset on a phone', async () => {
    noteScreenWidth(393);
    setLayout('p1', four(), 1);
    await openFile('/home/hello/cafe.html');
    expect(state()).toMatchObject({ preset: 'p1', focusedSlot: 3, maximizedSlot: null });
    state().removePane('ai2');
    expect(state()).toMatchObject({ preset: 'p1', focusedSlot: 1, maximizedSlot: null });
    expect(state().slots).toEqual(four());
  });

  it('works from a single chat on a phone', async () => {
    noteScreenWidth(393);
    setLayout('p1', [{ id: 'ai1', tab: 'ai' }, null, null, null], 0);
    await openFile('/home/hello/notes.md');
    expect(state().slots[state().focusedSlot]?.tab).toBe('markdown');
    expect(state().preset).toBe('p1');
    state().removePane(state().slots[1]!.id);
    expect(state().slots).toEqual([{ id: 'ai1', tab: 'ai' }, null, null, null]);
    expect(state()).toMatchObject({ preset: 'p1', focusedSlot: 0, maximizedSlot: null });
  });

  it('keeps the one-pane preset when other panes are hidden behind it', async () => {
    noteScreenWidth(393);
    const slots: [Slot, Slot, Slot, Slot] = [{ id: 'ai1', tab: 'ai' }, { id: 't1', tab: 'terminal' }, null, null];
    setLayout('p1', slots, 0);
    // Tapping a hidden pane's tab leaves p1 with a maximized slot.
    for (const maximizedSlot of [null, 0] as const) {
      useMultiPaneStore.setState({ maximizedSlot });
      await openFile('/home/hello/cafe.html');
      const viewer = state().slots.find((s) => s?.tab === 'preview')!;
      state().removePane(viewer.id);
      expect(state()).toMatchObject({ preset: 'p1', focusedSlot: 0, maximizedSlot: null });
      expect(state().slots).toEqual(slots);
    }
  });

  it.each([['full grid', four()], ['free slots', [four()[0], four()[1], null, null] as [Slot, Slot, Slot, Slot]]])(
    'returns to the chat after html, md, html and closing what is on screen (%s)',
    async (_name, slots) => {
      setLayout(slots[3] ? 'p4' : 'p2h', slots, 1);
      useMultiPaneStore.setState({ maximizedSlot: 1 });
      await openFile('/home/a.html');
      await openFile('/home/b.md');
      await openFile('/home/c.html');
      const onScreen = () => state().slots[state().maximizedSlot!]!;
      for (let i = 0; i < 2 && onScreen().tab !== 'ai'; i++) state().removePane(onScreen().id);
      expect(state().slots[state().maximizedSlot!]?.id).toBe('ai1');
      if (slots[3]) state().slots.forEach((s) => expect(s?.returnFullId).toBeUndefined());
    },
  );

  it('returns to the chat when the lower viewer is closed first', async () => {
    setLayout('p2h', [four()[0], four()[1], null, null], 1);
    useMultiPaneStore.setState({ maximizedSlot: 1 });
    await openFile('/home/a.html');
    await openFile('/home/b.md');
    for (const tab of ['preview', 'markdown']) state().removePane(state().slots.find((s) => s?.tab === tab)!.id);
    expect(state().slots[state().maximizedSlot!]?.id).toBe('ai1');
  });

  it('stays in the grid when the viewer was shrunk before closing', async () => {
    setLayout('p4', four(), 1);
    useMultiPaneStore.setState({ maximizedSlot: 1 });
    await openFile('/home/hello/cafe.html');
    state().toggleMaximize('ai2');
    state().removePane('ai2');
    expect(state().maximizedSlot).toBeNull();
  });
});

describe('openFile — non-markdown', () => {
  it('borrows the other chat pane when all four are in use, and closing gives it back', async () => {
    const before: [Slot, Slot, Slot, Slot] = [
      { id: 't1', tab: 'terminal', sessionId: 's1' },
      { id: 'ai1', tab: 'ai' },
      { id: 't2', tab: 'terminal', sessionId: 's2' },
      { id: 'ai2', tab: 'ai' },
    ];
    setLayout('p4', before, 1);
    await openFile('/home/hello/cafe.html');
    expect(useMultiPaneStore.getState().slots[3]).toEqual({ id: 'ai2', tab: 'preview', returnTab: 'ai' });
    await openFile('/home/hello/notes.md');
    expect(useMultiPaneStore.getState().slots[3]?.tab).toBe('preview');

    useMultiPaneStore.setState({ maximizedSlot: 3 });
    useMultiPaneStore.getState().removePane('ai2');
    expect(useMultiPaneStore.getState().maximizedSlot).toBeNull();
    expect(useMultiPaneStore.getState().slots[3]).toEqual({ id: 'ai2', tab: 'ai' });
  });

  it('removes a viewer whose slot was changed by hand', () => {
    setLayout('p2h', [{ id: 'a', tab: 'ai' }, { id: 'b', tab: 'preview', returnTab: 'ai' }, null, null], 0);
    useMultiPaneStore.getState().setLeafTab('b', 'markdown');
    useMultiPaneStore.getState().removePane('b');
    expect(useMultiPaneStore.getState().slots.filter(Boolean)).toHaveLength(1);
  });

  it('adds a Preview pane on the Code tab when no preview pane / focused terminal exists', async () => {
    setLayout('p1', [{ id: 'pane-ai', tab: 'ai' }, null, null, null], 0);
    await openFile('/home/src/app.ts');

    const { slots, focusedSlot } = useMultiPaneStore.getState();
    expect(slots[focusedSlot]?.tab).toBe('preview');
    const preview = usePreviewStore.getState();
    expect(preview.activeTab).toBe('code');
    expect(preview.activeCodeFile).toBe('/home/src/app.ts');
  });

  it('focuses an existing Preview pane', async () => {
    setLayout('p2h', [{ id: 'pane-ai', tab: 'ai' }, { id: 'pane-pv', tab: 'preview' }, null, null], 0);
    await openFile('/home/src/app.ts');
    expect(useMultiPaneStore.getState().focusedSlot).toBe(1);
    expect(useMultiPaneStore.getState().slots.filter(Boolean)).toHaveLength(2);
  });

  it('opens the inline preview in a focused terminal pane without adding a pane, on the Code tab', async () => {
    setLayout('p1', [{ id: 't1', tab: 'terminal', sessionId: 's1' }, null, null, null], 0);
    await openFile('/home/src/app.ts');

    expect(useMultiPaneStore.getState().slots.filter(Boolean)).toHaveLength(1);
    const preview = usePreviewStore.getState();
    expect(preview.isOpen).toBe(true);
    expect(preview.activeTab).toBe('code');
  });
});
