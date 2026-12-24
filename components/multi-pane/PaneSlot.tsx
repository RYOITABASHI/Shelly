import React, { useState, useMemo, createContext, useEffect, useRef, useCallback } from 'react';
import { View, Text, Pressable, StyleSheet, Platform, Animated, Easing } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { PANE_REGISTRY, resolvePaneTitle } from './pane-registry';
import { PaneSelector } from './PaneSelector';
import PaneCliTabs from './PaneCliTabs';
import {
  useMultiPaneStore,
  getSwappableSlotIndices,
  type PaneTab,
  type PresetId,
  type SlotIndex,
} from '@/hooks/use-multi-pane';
import { PaneSwapPicker } from './PaneSwapPicker';
import { usePaneStore, getAgentColor } from '@/store/pane-store';
import { useSettingsStore } from '@/store/settings-store';
import { useTerminalStore } from '@/store/terminal-store';
import { useFocusStore } from '@/store/focus-store';
import { onCommandComplete } from '@/lib/cli-notification';
import { useSidebarStore } from '@/store/sidebar-store';
import { useBrowserStore } from '@/store/browser-store';
import { colors as C, fonts as F, sizes as S, padding as P, radii as R } from '@/theme.config';
import { createThemedStyles } from '@/lib/themed-stylesheet';
import { withAlpha } from '@/lib/theme-utils';
import { usePanelBackground } from '@/hooks/use-panel-background';
import { resolveCompanionBrain } from '@/lib/companion-brain';
import { getAiPaneAgentMeta, getEnabledAiPaneAgents, isAiPaneAgent } from '@/lib/ai-pane-agents';
import { useTranslation } from '@/lib/i18n';
import { getThreadAgentId, subscribeThreadAgent } from '@/lib/agent-thread-selection';
import { useAgentStore } from '@/store/agent-store';

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
/** Context to let child screens know their pane width/height */
export const MultiPaneContext = createContext<{ paneWidth: number; paneHeight: number } | null>(null);

/** Context to let child pane components know their leaf ID */
export const PaneIdContext = React.createContext<string>('');

type Props = {
  leafId: string;
  tab: PaneTab;
  onChangeTab: (tab: PaneTab) => void;
  onRemove: () => void;
  onSplitH: (tab: PaneTab) => void;
  onSplitV: (tab: PaneTab) => void;
  canSplit: boolean;
  /** Preset actually laid out on screen, or null when this pane is the only
   *  one visible (maximized / compact width). Drives "Swap with…". */
  swapPreset?: PresetId | null;
};

// Case File only: a slow breathing pulse instead of the flat static dot —
// reads like an old modem/instrument indicator light, even though the
// underlying agent-connection state it represents hasn't changed at all.
function PulsingDot({ color, style }: { color: string; style: object }) {
  const pulse = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.35, duration: 900, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 900, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);
  return <Animated.View style={[style, { backgroundColor: color, opacity: pulse }]} />;
}

/** Derive display title for pane header matching mock style. */
function getPaneTitle(tab: PaneTab, translate: (key: string) => string): string {
  return resolvePaneTitle(tab, translate, 'header').toUpperCase();
}

const PaneSlotInner = ({ leafId, tab, onChangeTab, onRemove, onSplitH, onSplitV, canSplit, swapPreset = null }: Props) => {
  const { t } = useTranslation();
  const [swapPickerVisible, setSwapPickerVisible] = useState(false);
  // Leaf ids of the other panes on screen, joined so the selector returns a
  // primitive (stable across unrelated slot updates).
  const swapPeerKey = useMultiPaneStore((s) =>
    getSwappableSlotIndices(s.slots, swapPreset)
      .map((i) => s.slots[i]!.id)
      .filter((id) => id !== leafId)
      .join('|'),
  );
  const swapPeers = swapPeerKey ? swapPeerKey.split('|') : [];
  const handleSwapPress = useCallback(() => {
    if (swapPeers.length === 1) {
      useMultiPaneStore.getState().swapPanes(leafId, swapPeers[0]);
      return;
    }
    setSwapPickerVisible(true);
  }, [leafId, swapPeerKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const isCaseFile = useSettingsStore((s) => s.settings.uiFont === 'case-file');
  const [selectorVisible, setSelectorVisible] = useState(false);
  const [splitMenuVisible, setSplitMenuVisible] = useState(false);
  const [agentMenuVisible, setAgentMenuVisible] = useState(false);
  const [paneWidth, setPaneWidth] = useState(0);
  const [paneHeight, setPaneHeight] = useState(0);
  const [notification, setNotification] = useState<{ status: 'done' | 'error' } | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasBrowserRef = useRef(tab === 'browser');
  const isMaximized = useMultiPaneStore((s) => s.maximizedPaneId === leafId);
  const entry = PANE_REGISTRY[tab];
  const agentColor = usePaneStore((s) => getAgentColor(s.paneAgents, leafId));
  const boundAgent = usePaneStore((s) => s.paneAgents[leafId] ?? null);
  const aiPaneAgent = isAiPaneAgent(boundAgent) ? boundAgent : null;
  const aiPaneAgentMeta = aiPaneAgent ? getAiPaneAgentMeta(aiPaneAgent) : null;
  const aiPaneAgentColor = aiPaneAgentMeta?.color ?? C.text2;
  // "Local" alone promises the phone answers, so say so when a cloud key does.
  const localUsesCloud = useSettingsStore((s) => resolveCompanionBrain(s.settings) !== 'local');
  const aiPaneAgentLabel = aiPaneAgent === 'local' && localUsesCloud
    ? 'Local+Cloud'
    : aiPaneAgentMeta?.label ?? 'Agent';
  // "Grok Bot"-style named-teammate threads (2026-09-20): a pane pinned to a
  // background Agent's own chat thread shows that agent's name instead of the
  // provider switcher, and tapping the badge does nothing — this pane's
  // identity is fixed, not a menu of interchangeable providers.
  const [threadAgentId, setThreadAgentId] = useState<string | null>(() => getThreadAgentId(leafId));
  useEffect(() => {
    setThreadAgentId(getThreadAgentId(leafId));
    return subscribeThreadAgent((id, agentId) => {
      if (id === leafId) setThreadAgentId(agentId);
    });
  }, [leafId]);
  const threadAgentName = useAgentStore((s) => (threadAgentId ? s.agents.find((a) => a.id === threadAgentId)?.name ?? null : null));
  const { bindAgent } = usePaneStore();
  const focusedPaneId = usePaneStore((s) => s.focusedPaneId);
  const { setFocusedPane } = usePaneStore();
  const isFocusedPane = focusedPaneId === leafId;
  // Pane's own terminal session id. Read from the MultiPane slot matching
  // `leafId`, NOT from `useTerminalStore.activeSessionId` (which is global
  // and cross-contaminates when another pane is focused).
  const paneSessionId = useMultiPaneStore((s) => {
    for (const slot of s.slots) {
      if (slot && slot.id === leafId && slot.tab === 'terminal') return slot.sessionId ?? null;
    }
    return null;
  });
  const teamMembers = useSettingsStore((s) => s.settings.teamMembers);
  const activeRepoPath = useSidebarStore((s) => s.activeRepoPath);
  const Component = useMemo(() => entry.getComponent(), [entry]);
  const BrowserComponent = useMemo(() => PANE_REGISTRY['browser'].getComponent(), []);
  const ctxValue = useMemo(() => ({ paneWidth, paneHeight }), [paneWidth, paneHeight]);

  useEffect(() => {
    if (tab === 'browser') {
      wasBrowserRef.current = true;
    }
  }, [tab]);

  useEffect(() => {
    const unsub = onCommandComplete((event) => {
      if (event.paneId !== leafId) return;
      if (focusedPaneId === leafId) return;
      setNotification({ status: event.exitCode === 0 ? 'done' : 'error' });
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = setTimeout(() => setNotification(null), 5000);
    });
    return () => {
      unsub();
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    };
  }, [leafId, focusedPaneId]);

  // Multi-layer focus handoff when the user taps a pane. Four stores need to
  // agree on which pane owns keyboard input:
  //   1. `usePaneStore.focusedPaneId`       — per-pane chrome (green ring, bind dropdown)
  //   2. `useMultiPaneStore.focusedSlot`    — layout-level focus (tracked per slot index)
  //   3. `useTerminalStore.activeSessionId` — which PTY session is "active" globally
  //   4. native TerminalView focus          — which Android view receives commitText
  // Without this handoff, tapping a different terminal pane leaves the IME
  // writing to whichever pane was last tapped, because nothing consumes
  // `focusedPaneId` to move native view focus or switch the active session.
  // Triggering `requestTerminalRefocus()` fires the existing refocus effect
  // in TerminalPane so the right native view gets `requestFocus()` +
  // `showSoftInput()`.
  const handleFocusPane = useCallback(() => {
    setFocusedPane(leafId);
    const mps = useMultiPaneStore.getState();
    const slotIdx = mps.slots.findIndex((s) => s?.id === leafId);
    if (slotIdx >= 0 && slotIdx < 4) {
      mps.focusSlot(slotIdx as SlotIndex);
      const slot = mps.slots[slotIdx];
      if (slot && slot.tab === 'terminal' && slot.sessionId) {
        useTerminalStore.getState().setActiveSession(slot.sessionId);
      }
    }
    useFocusStore.getState().requestTerminalRefocus();
  }, [leafId, setFocusedPane]);

  const paneTitle = getPaneTitle(tab, t);
  const cwdDisplay = activeRepoPath
    ? `— ${activeRepoPath.replace(/^\/data\/data\/com\.termux\/files\/home/, '~')}`
    : '';
  // Pane-width-aware density. Grid layouts (2×2 etc) drop each pane below
  // ~350dp which is where the mock-faithful header starts overflowing: the
  // cwd path, token badge, and full pane-title label all compete for the
  // same row. Hide them progressively so the action icons at the right
  // edge always stay tappable.
  const isNarrow = paneWidth > 0 && paneWidth < 360;
  const isVeryNarrow = paneWidth > 0 && paneWidth < 260;
  const terminalTabsWidth =
    paneWidth <= 0 ? 180
      : paneWidth >= 720 ? 260
        : paneWidth >= 520 ? 220
          : paneWidth >= 380 ? 160
            : 96;

  // Phase B: pane body + header honour wallpaper transparency. The body
  // uses bgDeep (which is the root BackgroundLayer colour), so when a
  // wallpaper is set we take it to transparent so the image shows. The
  // header keeps its bgSurface tint so pane chrome is always legible.
  const panelPaneBg = usePanelBackground(C.bgDeep);
  const headerBg = usePanelBackground(C.bgSurface);

  return (
    <View
      style={[
        styles.pane,
        {
          backgroundColor: panelPaneBg,
          borderColor: isFocusedPane ? C.accent : C.border,
          // shadowColor/shadowOpacity/shadowRadius are iOS-only under RN's
          // legacy (Paper) renderer, but this project runs the New
          // Architecture (Fabric), whose cross-platform box-shadow layer
          // DOES paint these on Android too. The previous fix here only
          // removed the legacy Android `elevation` prop on the (incorrect,
          // pre-Fabric) assumption that shadowColor/Opacity/Radius were
          // iOS-only and therefore harmless to leave — against a
          // transparent wallpaper-through pane (Terminal) that Fabric
          // shadow reads as a hazy white wash over the focused pane. Gate
          // it to iOS only; the border-color change above already carries
          // the focus cue on Android.
          ...(Platform.OS === 'ios'
            ? {
                shadowColor: isFocusedPane ? C.accent : 'transparent',
                shadowOpacity: isFocusedPane ? 0.42 : 0,
                shadowRadius: isFocusedPane ? 10 : 0,
              }
            : null),
        },
      ]}
      onTouchStart={handleFocusPane}
      onLayout={(e) => {
        setPaneWidth(e.nativeEvent.layout.width);
        setPaneHeight(e.nativeEvent.layout.height);
      }}
    >
      {/* Pane header */}
      <View
        style={[
          styles.header,
          {
            borderTopColor: isFocusedPane ? C.accent : agentColor,
            borderBottomColor: isFocusedPane ? withAlpha(C.accent, 0.75) : C.border,
            backgroundColor: isFocusedPane && tab !== 'terminal'
              ? withAlpha(C.accent, 0.14)
              : headerBg,
          },
        ]}
      >
        {isFocusedPane && <View style={[styles.focusRail, { backgroundColor: C.accent }]} />}
        {/* Pane-type pill — tap to switch this pane between Terminal / AI /
            Browser / Markdown. The dropdown chevron makes it obvious that
            this is interactive. */}
        <Pressable
          style={[
            styles.paneTypePill,
            {
              borderColor: withAlpha(C.accent, isFocusedPane ? 0.8 : 0.34),
              backgroundColor: withAlpha(C.accent, isFocusedPane ? 0.18 : 0.07),
            },
            Platform.OS === 'ios' && isFocusedPane && {
              shadowColor: C.accent,
              shadowOpacity: 0.3,
              shadowRadius: 5,
            },
          ]}
          onPress={() => setSelectorVisible(true)}
          hitSlop={6}
          accessibilityLabel={t('pane.change_type_a11y')}
        >
          <MaterialIcons name={entry.icon as any} size={11} color={C.accent} />
          {!isVeryNarrow && (
            <Text
              style={[
                styles.paneTypeLabel,
                { color: isFocusedPane ? C.accent : C.text1 },
              ]}
              numberOfLines={1}
            >
              {paneTitle}
            </Text>
          )}
          <MaterialIcons name="arrow-drop-down" size={12} color={C.text2} />
        </Pressable>
        {cwdDisplay && !isNarrow && tab !== 'terminal' ? (
          <Text style={[styles.headerPath, { color: C.text2 }]} numberOfLines={1}>
            {cwdDisplay}
          </Text>
        ) : null}

        {tab === 'browser' ? (
          <View style={styles.browserNav}>
            <Pressable style={styles.navMiniBtn} hitSlop={4} onPress={() => useBrowserStore.getState().triggerNav('back')}>
              <MaterialIcons name="arrow-back" size={12} color={C.text2} />
            </Pressable>
            <Pressable style={styles.navMiniBtn} hitSlop={4} onPress={() => useBrowserStore.getState().triggerNav('forward')}>
              <MaterialIcons name="arrow-forward" size={12} color={C.text2} />
            </Pressable>
            <Pressable style={styles.navMiniBtn} hitSlop={4} onPress={() => useBrowserStore.getState().triggerNav('reload')}>
              <MaterialIcons name="refresh" size={12} color={C.text2} />
            </Pressable>
          </View>
        ) : tab === 'ai' && threadAgentId ? (
          <View
            style={[styles.agentBadge, { borderColor: C.accent + '66', backgroundColor: C.accent + '14' }]}
            accessibilityLabel={threadAgentName ?? t('pane.agent_thread_a11y')}
          >
            <MaterialIcons name="smart-toy" size={12} color={C.accent} style={styles.agentBadgeDot} />
            <Text style={[styles.agentBadgeLabel, { color: C.text1 }]} numberOfLines={1}>
              {(threadAgentName ?? t('pane.agent_thread_a11y')).toUpperCase()}
            </Text>
          </View>
        ) : tab === 'ai' ? (
          <Pressable
            style={[styles.agentBadge, { borderColor: aiPaneAgentColor + '66', backgroundColor: aiPaneAgentColor + '14' }]}
            onPress={() => setAgentMenuVisible(true)}
            hitSlop={6}
            accessibilityLabel={t('pane.switch_agent_a11y')}
          >
            {isCaseFile ? (
              <PulsingDot color={aiPaneAgentColor} style={styles.agentBadgeDot} />
            ) : (
              <View style={[styles.agentBadgeDot, { backgroundColor: aiPaneAgentColor }]} />
            )}
            <Text style={[styles.agentBadgeLabel, { color: C.text1 }]} numberOfLines={1}>
              {aiPaneAgent ? aiPaneAgentLabel.toUpperCase() : 'AGENT'}
            </Text>
            <MaterialIcons name="arrow-drop-down" size={12} color={C.text2} />
          </Pressable>
        ) : tab === 'terminal' ? (
          <View style={[styles.terminalTabsHost, { width: terminalTabsWidth }]}>
            <PaneCliTabs paneSessionId={paneSessionId} leafId={leafId} />
          </View>
        ) : null}

        {notification && (
          <View style={[
            styles.notificationBadge,
            {
              backgroundColor: notification.status === 'done'
                ? C.badgeRunningBg
                : C.errorBg,
            },
          ]}>
            <Text style={[styles.notifText, { color: C.text1 }]}>
              {notification.status === 'done' ? t('common.done') : t('common.error')}
            </Text>
          </View>
        )}

        <View style={styles.headerSpacer} />

        <View style={styles.headerActions}>
          {swapPeers.length > 0 && (
            <Pressable
              style={styles.actionBtn}
              onPress={handleSwapPress}
              hitSlop={6}
              testID="pane-swap-button"
              accessibilityLabel={t('pane.swap_a11y')}
            >
              <MaterialIcons name="swap-horiz" size={14} color={C.text2} />
            </Pressable>
          )}
          {canSplit && !isVeryNarrow && (
            <Pressable
              style={styles.actionBtn}
              onPress={() => setSplitMenuVisible(true)}
              hitSlop={6}
              accessibilityLabel={t('pane.split_a11y')}
            >
              <MaterialIcons name="call-split" size={13} color={C.text2} />
            </Pressable>
          )}
          <Pressable
            style={styles.actionBtn}
            onPress={() => useMultiPaneStore.getState().toggleMaximize(leafId)}
            hitSlop={6}
            accessibilityLabel={t('pane.maximize_a11y')}
          >
            <MaterialIcons
              name={isMaximized ? 'fullscreen-exit' : 'fullscreen'}
              size={14}
              color={isMaximized ? C.accent : C.text2}
            />
          </Pressable>
          <Pressable
            style={styles.actionBtn}
            onPress={onRemove}
            hitSlop={6}
            accessibilityLabel={t('pane.close_a11y')}
          >
            <MaterialIcons name="close" size={13} color={C.text2} />
          </Pressable>
        </View>
      </View>

      <View
        style={styles.content}
      >
        <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
          <MultiPaneContext.Provider value={ctxValue}>
            <PaneIdContext.Provider value={leafId}>
              {tab !== 'browser' && <Component />}
              {(tab === 'browser' || wasBrowserRef.current) && (
                <View style={tab === 'browser' ? styles.fill : styles.hidden}>
                  {React.createElement(BrowserComponent as any, { visible: tab === 'browser' })}
                </View>
              )}
            </PaneIdContext.Provider>
          </MultiPaneContext.Provider>
        </SafeAreaInsetsContext.Provider>
      </View>


      <PaneSelector
        visible={selectorVisible}
        currentTab={tab}
        onSelect={(newTab) => onChangeTab(newTab)}
        onClose={() => setSelectorVisible(false)}
      />

      <SplitMenu
        visible={splitMenuVisible}
        onClose={() => setSplitMenuVisible(false)}
        onSplitH={onSplitH}
        onSplitV={onSplitV}
        currentTab={tab}
      />

      <PaneSwapPicker
        visible={swapPickerVisible && swapPeers.length > 1}
        sourceLeafId={leafId}
        layoutPreset={swapPreset}
        onClose={() => setSwapPickerVisible(false)}
      />

      {tab === 'ai' && (
        <AgentMenu
          visible={agentMenuVisible}
          onClose={() => setAgentMenuVisible(false)}
          teamMembers={teamMembers}
          boundAgent={aiPaneAgent}
          onSelect={(key) => {
            bindAgent(leafId, key);
            setAgentMenuVisible(false);
          }}
        />
      )}
    </View>
  );
};

export const PaneSlot = React.memo(PaneSlotInner);

// ─── Split Direction Menu ────────────────────────────────────────────────────

function SplitMenu({
  visible,
  onClose,
  onSplitH,
  onSplitV,
  currentTab,
}: {
  visible: boolean;
  onClose: () => void;
  onSplitH: (tab: PaneTab) => void;
  onSplitV: (tab: PaneTab) => void;
  currentTab: PaneTab;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<'direction' | 'tab'>('direction');
  const [direction, setDirection] = useState<'h' | 'v'>('h');

  if (!visible) return null;

  const handleDirection = (dir: 'h' | 'v') => {
    setDirection(dir);
    setStep('tab');
  };

  const handleTabSelect = (tab: PaneTab) => {
    if (direction === 'h') onSplitH(tab);
    else onSplitV(tab);
    setStep('direction');
    onClose();
  };

  const handleClose = () => {
    setStep('direction');
    onClose();
  };

  const suggestedTab: PaneTab = (['terminal', 'ai', 'agent-chat', 'browser', 'markdown', 'ask'] as PaneTab[])
    .find((t) => t !== currentTab) ?? 'terminal';

  return (
    <Pressable style={menuStyles.backdrop} onPress={handleClose}>
      <Pressable
        style={[
          menuStyles.menu,
          {
            backgroundColor: C.bgSurface,
            borderColor: C.border,
            shadowColor: C.accent,
            shadowOpacity: 0.28,
            shadowRadius: 9,
            shadowOffset: { width: 0, height: 0 },
            elevation: 8,
          },
        ]}
        onPress={(e) => e.stopPropagation()}
      >
        {step === 'direction' ? (
          <>
            <Text style={[menuStyles.title, { color: C.text2 }]}>{t('pane.split_pane')}</Text>
            <Pressable style={menuStyles.option} onPress={() => handleDirection('h')}>
              <MaterialIcons name="view-column" size={18} color={C.accent} />
              <Text style={[menuStyles.optionText, { color: C.text1 }]}>{t('pane.split_right')}</Text>
            </Pressable>
            <Pressable style={menuStyles.option} onPress={() => handleDirection('v')}>
              <MaterialIcons name="view-stream" size={18} color={C.accent} />
              <Text style={[menuStyles.optionText, { color: C.text1 }]}>{t('pane.split_down')}</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={[menuStyles.title, { color: C.text2 }]}>{t('pane.open_in_new')}</Text>
            {(['terminal', 'ai', 'agent-chat', 'browser', 'markdown', 'ask'] as PaneTab[]).map((tabOption) => (
              <Pressable
                key={tabOption}
                style={[
                  menuStyles.option,
                  tabOption === suggestedTab && { backgroundColor: withAlpha(C.accent, 0.13) },
                ]}
                onPress={() => handleTabSelect(tabOption)}
              >
                <MaterialIcons name={PANE_REGISTRY[tabOption].icon as any} size={16} color={tabOption === suggestedTab ? C.accent : C.text2} />
                <Text style={[menuStyles.optionText, { color: tabOption === suggestedTab ? C.accent : C.text1 }]}>
                  {resolvePaneTitle(tabOption, t)}
                </Text>
              </Pressable>
            ))}
          </>
        )}
      </Pressable>
    </Pressable>
  );
}

// ─── Agent Menu ──────────────────────────────────────────────────────────────

function AgentMenu({
  visible,
  onClose,
  teamMembers,
  boundAgent,
  onSelect,
}: {
  visible: boolean;
  onClose: () => void;
  teamMembers: Record<string, boolean>;
  boundAgent: string | null;
  onSelect: (key: string) => void;
}) {
  const { t } = useTranslation();
  if (!visible) return null;

  const agents = getEnabledAiPaneAgents(teamMembers);

  return (
    <Pressable style={menuStyles.backdrop} onPress={onClose}>
      <Pressable
        style={[
          agentStyles.menu,
          {
            backgroundColor: C.bgSurface,
            borderColor: C.border,
            shadowColor: C.accent,
            shadowOpacity: 0.28,
            shadowRadius: 9,
            shadowOffset: { width: 0, height: 0 },
            elevation: 8,
          },
        ]}
        onPress={(e) => e.stopPropagation()}
      >
        <Text style={[menuStyles.title, { color: C.text2 }]}>{t('pane.switch_agent')}</Text>
        {agents.map((key) => {
          const meta = getAiPaneAgentMeta(key);
          const color = meta.color;
          const isActive = key === boundAgent;
          return (
            <Pressable
              key={key}
              style={[
                agentStyles.row,
                isActive && { backgroundColor: withAlpha(C.accent, 0.13) },
              ]}
              onPress={() => onSelect(key)}
            >
              <View style={[agentStyles.dot, { backgroundColor: color }]} />
              <Text style={[agentStyles.label, { color: isActive ? C.accent : C.text1 }]}>
                {meta.label}
              </Text>
              {isActive && (
                <MaterialIcons name="check" size={12} color={C.accent} style={{ marginLeft: 'auto' }} />
              )}
            </Pressable>
          );
        })}
      </Pressable>
    </Pressable>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const styles = createThemedStyles(() => ({
  pane: {
    flex: 1,
    backgroundColor: C.bgDeep,
    borderWidth: 1,
    borderColor: C.border,
    overflow: 'hidden',
  },
  header: {
    height: S.paneHeaderHeight,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: P.paneHeader.px,
    backgroundColor: C.bgSurface,
    borderBottomWidth: S.borderWidth,
    borderBottomColor: C.border,
    borderTopWidth: 2,
    borderRadius: R.paneHeader,
    gap: 4,
    zIndex: 10,
    elevation: 10,
  },
  focusRail: {
    alignSelf: 'stretch',
    width: 3,
    borderRadius: 2,
    marginRight: 2,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  paneTypePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    flexShrink: 0,
  },
  agentBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    marginLeft: 6,
    // Long agent / thread names must ellipsize instead of pushing the
    // maximize/close actions past the pane's right edge on narrow panes
    // (Z Fold6 cover: ~293dp pane).
    flexShrink: 1,
    minWidth: 0,
  },
  agentBadgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  agentBadgeLabel: {
    flexShrink: 1,
    color: C.text1,
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.badge.weight,
    letterSpacing: 0.5,
  },
  paneTypeLabel: {
    color: C.text1,
    fontSize: F.paneHeader.size,
    fontFamily: F.family,
    fontWeight: F.paneHeader.weight,
    letterSpacing: 0.5,
  },
  headerTitle: {
    color: C.text1,
    fontSize: F.paneHeader.size,
    fontFamily: F.family,
    fontWeight: F.paneHeader.weight,
    letterSpacing: 0.5,
  },
  headerPath: {
    color: C.text2,
    fontSize: F.paneHeader.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    flexShrink: 1,
  },
  terminalTabsHost: {
    height: 22,
    minWidth: 72,
    maxWidth: 260,
    flexGrow: 0,
    flexShrink: 1,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  headerCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginLeft: 8,
  },
  tokenText: {
    color: C.text2,
    fontSize: F.contextBar.size,
    fontFamily: F.family,
    fontWeight: F.contextBar.weight,
  },
  headerMiniBtn: {
    padding: 2,
    borderRadius: 2,
    marginLeft: 2,
  },
  browserNav: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    marginLeft: 6,
  },
  navMiniBtn: {
    padding: 2,
    borderRadius: R.actionButton,
  },
  headerSpacer: {
    flex: 1,
  },
  headerActions: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  notificationBadge: {
    paddingHorizontal: P.statusBadge.px,
    paddingVertical: P.statusBadge.py,
    borderRadius: R.badge,
    marginLeft: 4,
  },
  notifText: {
    color: C.text1,
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.badge.weight,
    textTransform: 'uppercase',
  },
  actionBtn: {
    padding: 3,
    borderRadius: R.actionButton,
  },
  content: {
    flex: 1,
    zIndex: 0,
  },
  fill: {
    flex: 1,
  },
  hidden: {
    display: 'none',
  },
  fabContainer: {
    position: 'absolute',
    bottom: 12,
    right: 12,
    flexDirection: 'row',
    gap: 8,
    zIndex: 50,
  },
  fab: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: C.accent,
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
  },
}));

const menuStyles = createThemedStyles(() => ({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 100,
  },
  menu: {
    width: 220,
    backgroundColor: C.bgSurface,
    borderRadius: 10,
    padding: 10,
    borderWidth: S.borderWidth,
    borderColor: C.border,
  },
  title: {
    color: C.text2,
    fontSize: F.contextBar.size,
    fontFamily: F.family,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 6,
    paddingHorizontal: 8,
    fontWeight: F.paneHeader.weight,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  optionText: {
    color: C.text1,
    fontSize: 12,
    fontFamily: F.family,
  },
}));

const agentStyles = createThemedStyles(() => ({
  menu: {
    width: 180,
    backgroundColor: C.bgSurface,
    borderRadius: 10,
    padding: 8,
    borderWidth: S.borderWidth,
    borderColor: C.border,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  label: {
    color: C.text1,
    fontSize: 11,
    fontFamily: F.family,
  },
}));
