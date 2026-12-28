/**
 * lib/pane-focus.ts
 *
 * Focus (or open) the single mounted pane for a given tab, promoting the
 * multi-pane preset if needed so the pane is actually visible rather than
 * merely present-but-hidden behind the current preset's capacity.
 *
 * Extracted from app/_layout.tsx's deep-link handler (2026-07-29 widget ASK
 * handoff: `shelly:///ai?widgetAgentCommand=1` focuses the AI Pane before
 * seeding `useAIPaneStore.getState().setPendingExternalPrompt(...)`, so the
 * AIPane component that claims the prompt is guaranteed to already be
 * mounted) so other call sites can reuse the identical "make the pane
 * visible before queuing a hand-off" sequence instead of re-deriving it.
 * components/panes/TerminalPane.tsx's terminal `@agent` mention intercept
 * (bug: terminal `@agent` registration used to skip the mandatory confirm
 * flow entirely — see that file's onBlockCompleted) is the second caller.
 */
import { logInfo } from '@/lib/debug-logger';
import { PRESET_CAPACITY, resolveSinglePaneSlot, useMultiPaneStore, type PaneTab, type PresetId } from '@/hooks/use-multi-pane';
import { usePaneStore } from '@/store/pane-store';

function visiblePresetForSlot(currentPreset: PresetId, slotIndex: number): PresetId {
  const currentCapacity = PRESET_CAPACITY[currentPreset] ?? 1;
  if (slotIndex < currentCapacity) return currentPreset;
  if (slotIndex <= 1) return 'p2h';
  if (slotIndex === 2) return 'p3l';
  return 'p4';
}

type FocusableTab = 'agent-chat' | 'ai' | 'markdown' | 'preview' | 'monitor';

function focusExistingSlot(index: number): void {
  const multiPane = useMultiPaneStore.getState();
  const slot = multiPane.slots[index];
  multiPane.maximizeSlot(null);
  const visiblePreset = visiblePresetForSlot(multiPane.preset, index);
  if (visiblePreset !== multiPane.preset) {
    multiPane.setPreset(visiblePreset);
  }
  // setPreset compacts slots, so re-resolve the index by id afterwards.
  const after = useMultiPaneStore.getState();
  const finalIndex = slot ? after.slots.findIndex((s) => s?.id === slot.id) : index;
  const target = finalIndex >= 0 ? finalIndex : index;
  after.focusSlot(target as 0 | 1 | 2 | 3);
  if (slot) usePaneStore.getState().setFocusedPane(slot.id);
}

/**
 * Focus the existing pane for `tab`, or add one if none exists yet.
 * Returns true once a pane for `tab` is focused (pre-existing or newly
 * added), false if adding a new pane failed (layout at capacity).
 */
export function focusPaneByTab(tab: FocusableTab): boolean {
  const multiPane = useMultiPaneStore.getState();
  const existingIndex = multiPane.slots.findIndex((slot) => slot?.tab === tab);
  if (existingIndex >= 0) {
    focusExistingSlot(existingIndex);
    return true;
  }

  const result = multiPane.addPane(tab);
  if (result) {
    logInfo('PaneFocus', `could not add ${tab} pane: ${result}`);
    return false;
  }
  return true;
}

/** Slot operations on the live multi-pane store, for the MONITOR widget's
 *  "no free slot" fallback (lib/monitor-widget-link.ts swapSlotToMonitor /
 *  restoreFromMonitor). setSlotTab keeps the slot id and terminal session. */
export function multiPaneSlotOps() {
  return {
    getSlots: () => useMultiPaneStore.getState().slots,
    getFocusedSlot: () => useMultiPaneStore.getState().focusedSlot,
    setSlotTab: (index: number, tab: string, returnTab?: string | null) =>
      useMultiPaneStore
        .getState()
        .setSlotTab(index as 0 | 1 | 2 | 3, tab as PaneTab, (returnTab ?? null) as PaneTab | null),
    focusSlot: (index: number) => focusExistingSlot(index),
  };
}

/** Tabs we'd rather not evict when the 4-slot grid is full. */
const PRESERVE_ON_REPLACE = new Set<string>(['terminal', 'ai', 'agent-chat']);

/**
 * Like focusPaneByTab, but when the layout is full (4 panes) it repurposes
 * an existing non-terminal slot instead of failing. Preference order: a
 * non-focused slot whose tab isn't a terminal/chat, then any non-focused
 * non-terminal slot, then the focused non-terminal slot. Terminal slots are
 * never repurposed (they own a live PTY session). Returns false only when
 * no pane could be made visible at all. A file viewer remembers what it
 * replaced, so closing it brings that pane back.
 */
export function ensurePaneByTab(tab: FocusableTab): boolean {
  if (focusPaneByTab(tab)) return true;
  const { slots, focusedSlot, setSlotTab } = useMultiPaneStore.getState();
  const indices = [0, 1, 2, 3].filter((i) => slots[i] && slots[i]!.tab !== 'terminal');
  const pick =
    indices.find((i) => i !== focusedSlot && !PRESERVE_ON_REPLACE.has(slots[i]!.tab)) ??
    indices.find((i) => i !== focusedSlot) ??
    indices.find((i) => i === focusedSlot);
  if (pick === undefined) {
    logInfo('PaneFocus', `no replaceable slot for ${tab}`);
    return false;
  }
  logInfo('PaneFocus', `layout full — repurposing slot ${pick} (${slots[pick]!.tab}) as ${tab}`);
  const replaced = slots[pick]!;
  const isViewer = tab === 'preview' || tab === 'markdown';
  setSlotTab(pick as 0 | 1 | 2 | 3, tab, isViewer ? replaced.returnTab ?? replaced.tab : null);
  focusExistingSlot(pick);
  return true;
}

/** Below this width (dp) one pane at a time fills the screen (use-device-layout's "wide"). */
const WIDE_DP = 600;
/** ShellLayout's measured width. Dimensions keeps the old value after a fold. */
let screenWidth = Infinity;

export function noteScreenWidth(width: number): void {
  if (width > 0) screenWidth = width;
}

/**
 * ensurePaneByTab for a file viewer. When one pane fills the screen (maximized,
 * or the one-pane preset on a phone), the viewer fills it too, and closing the
 * viewer brings that pane back.
 */
export function ensureViewerPane(tab: 'markdown' | 'preview'): boolean {
  const { slots, focusedSlot, maximizedSlot, preset } = useMultiPaneStore.getState();
  const maximized = maximizedSlot === null ? null : slots[maximizedSlot];
  const viaPreset = preset === 'p1' && screenWidth < WIDE_DP;
  const covered = maximized ?? (viaPreset ? slots[resolveSinglePaneSlot(slots, focusedSlot)] : null);
  if (!ensurePaneByTab(tab)) return false;
  if (!covered) return true;
  const after = useMultiPaneStore.getState();
  const viewer = after.focusedSlot;
  const opened = after.slots[viewer]!;
  let returnFullId: string | undefined = covered.id;
  if (covered.tab === tab) {
    returnFullId = covered.returnFullId; // the viewer itself was on screen
  } else if (covered.tab === 'preview' || covered.tab === 'markdown') {
    // One viewer over the other. Never let the two point at each other, or the
    // pane under both is lost.
    const pointsBack = covered.id === opened.id || covered.returnFullId === opened.id;
    returnFullId = opened.returnFullId ?? (pointsBack ? covered.returnFullId : covered.id);
  }
  after.showViewerFull(viewer, returnFullId, viaPreset);
  return true;
}
