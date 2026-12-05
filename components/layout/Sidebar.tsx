// components/layout/Sidebar.tsx
import React, { useState, useEffect } from 'react';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import {
  View,
  Text,
  Pressable,
  ScrollView,
  TextInput,
  Modal,
  Alert,
  AppState,
  ToastAndroid,
  BackHandler,
  StyleSheet,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming, withSequence, Easing } from 'react-native-reanimated';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSidebarStore, resolveEffectiveSidebarMode } from '@/store/sidebar-store';
import { useDeviceLayout } from '@/hooks/use-device-layout';
import { useTerminalStore } from '@/store/terminal-store';
import { useSettingsStore } from '@/store/settings-store';
import { execCommand } from '@/hooks/use-native-exec';
import { normalizePath } from '@/lib/normalize-path';
import { readDirEntries } from '@/lib/fs-native';
import { validateRepoPath } from '@/lib/repo-path-validation';
import { logInfo } from '@/lib/debug-logger';
import { isUnattendedLocalOnlyActionType } from '@/lib/agent-action-types';
import { nextTriggerMs, isScheduleMissed, MISSED_RUN_GRACE_MS } from '@/lib/agent-scheduler';
import { useAgentStore } from '@/store/agent-store';
import type { Agent, ToolChoice } from '@/store/types';
import { deleteAgent, installAgent, registerLocalPlanAgent, runAgentNow, stopAgent, syncAgentRunLogsFromDisk, setAgentEnabled, haltAllAgents, resumeAllAgents } from '@/lib/agent-manager';
import { toolChoiceToLabel } from '@/lib/agent-tool-router';
import { isLocalPlanAgent } from '@/lib/agent-attended-route';
import { normalizeSteps, planParallelGroups } from '@/lib/agent-orchestration';
import { readMemoryNotes, type MemoryNote } from '@/lib/agent-memory';
import { MEMORY_ENABLED } from '@/lib/memory/wiring';
import { activateMemoryList } from '@/lib/memory/shadow';
import { openFile } from '@/lib/open-file';
import { agentRunOpenPath } from '@/lib/agent-run-output';
import {
  formatElapsedMs,
  runningDisplayElapsedMs,
  shouldPollRunningAgents as shouldPollRunningAgentsFn,
} from '@/lib/agent-running-format';
import { useMotion } from '@/hooks/use-motion';
import { parseNotificationTriggerPackages } from '@/lib/notification-trigger';
import { parseAuthorizedSenders } from '@/lib/notification-inbound';
import {
  deleteSkillRecipe,
  readSkillRecipes,
  type SkillRecipe,
} from '@/lib/agent-skills';
import { useSkillSaveOffer } from '@/hooks/use-skill-save-offer';
import { AgentCapabilitiesModal } from '@/components/layout/AgentCapabilitiesModal';
import {
  listQuarantinedSkills,
  listImportedSkills,
  importSkillToQuarantine,
  importSkillFromPickedFile,
  pickedSkillFileAsset,
  importSkillContentToQuarantine,
  promoteSkillFromQuarantine,
  rejectQuarantinedSkill,
  deleteImportedSkill,
  quarantineDir,
  importedDir,
  type QuarantinedSkill,
  type ImportedSkill,
  type RunCommand,
} from '@/lib/skill-import';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import {
  fetchSkillCatalogManifest,
  fetchCatalogSkillContent,
  type SkillCatalogEntry,
  type SkillCatalogManifest,
} from '@/lib/skill-catalog';
import { getHomePath } from '@/lib/home-path';
import { buildAgentPlanSpec } from '@/lib/agent-plan-spec';
import { SidebarSection } from './SidebarSection';
import { FileTree } from './FileTree';
import { ProfilesSection } from './ProfilesSection';
import { WorktreesSection } from './WorktreesSection';
import { ShellyModal } from './ShellyModal';
import { QuickLaunchSection } from './QuickLaunchSection';
import { AgentDetailModal, type AgentDetailData } from './AgentDetailModal';
import { CodexSessionsSection } from './CodexSessionsSection';
import { colors as C, fonts as F, sizes as S, padding as P, radii as R } from '@/theme.config';
import { withAlpha } from '@/lib/theme-utils';
import { createThemedStyles } from '@/lib/themed-stylesheet';
import { usePanelBackground } from '@/hooks/use-panel-background';
import { useTranslation } from '@/lib/i18n';
import { useMultiPaneStore, type SlotIndex } from '@/hooks/use-multi-pane';
import { usePaneStore } from '@/store/pane-store';
import { selectRunAgent } from '@/lib/agent-runs-selection';
import { openAgentChatThread } from '@/lib/agent-thread-open';
import { useAIPaneStore } from '@/store/ai-pane-store';
import { postAgentRunStartedNotice, postLatestAgentRunToCompanion } from '@/lib/agent-companion-notice';
import { agentToParsedAgentDraft } from '@/lib/agent-draft-patch';
import { summarizeAgentDraftAsText, hasDraftAssumptions, humanizeAgentSchedule } from '@/lib/agent-plan-summary';
import { oneShotState } from '@/lib/agent-oneshot';
import {
  forgetRunWithoutApproval,
  getRunWithoutApprovalSetting,
  postRunWithoutApprovalAuditLine,
  runWithoutApprovalAllAllowedFor,
  setRunWithoutApproval,
  type RunWithoutApprovalSetting,
} from '@/lib/agent-run-without-approval';

// Collapsed icon-rail width. 2026-10-06 Fold6 feedback: 48dp read as too
// wide next to the pane grid; 38dp still fits a 20dp icon with ~9dp side
// clearance, and each rail button stays >= 40dp tall (see SidebarSection
// iconBtn) so the Android 36dp+ touch target is preserved vertically.
export const WIDTH_ICONS = 38;
const WIDTH_HIDDEN = 0;
const TIMING_MS = 200;
const AGENT_RUNNING_POLL_START_DELAY_MS = 15_000;
const AGENT_RUNNING_POLL_INTERVAL_MS = 15_000;
const AGENT_RUNNING_BACKGROUND_POLL_INTERVAL_MS = 60_000;
// 2026-08-10 on-device QA finding (docs/superpowers/DEFERRED.md): the one-shot
// `@agent` chat flow's useSkillSaveOffer instance (hooks/use-ai-pane-dispatch.ts)
// lives in AIPane, a sibling component with its own React tree — it writes the
// new skill straight to disk via writeSkillRecipe but has no `onSaved` wired
// back into this Sidebar's `skills` state, so a skill saved from that flow
// never refreshed the SKILLS section until the next full remount. Fixing that
// properly means passing an onSaved callback across components, which needs a
// shared store or event bus outside this file's scope. Reload-while-visible
// polling below is the confined-to-Sidebar.tsx mitigation: cheap (a single
// directory read), and it converges within one interval of ANY skill write,
// regardless of which flow performed it.
const SKILLS_POLL_INTERVAL_MS = 8_000;

const QUICK_FOLDERS = [
  { label: '~',        path: '~/',                 icon: 'home' },
  // Agent outputs land under ~/.shelly/agents/<name>/output (+ optional Obsidian
  // Vault mirror). Surface the base so a draft result is one tap away (D).
  { label: 'AGENT',    path: '~/.shelly/agents',   icon: 'smart-toy' },
  { label: 'DCIM',     path: '/sdcard/DCIM',       icon: 'photo-camera' },
  { label: 'DOWNLOAD', path: '/sdcard/Download',   icon: 'download' },
  { label: 'DOCUMENT', path: '/sdcard/Documents',  icon: 'description' },
  { label: 'MUSIC',    path: '/sdcard/Music',      icon: 'music-note' },
] as const;

// Compact local timestamp for the agent reliability block (M/D HH:mm), with a
// relative hint for very recent runs so "did it just run?" is answerable at a glance.
function formatWhen(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const deltaMin = Math.round((Date.now() - ms) / 60000);
  if (deltaMin >= 0 && deltaMin < 60) return `${stamp} (${deltaMin}m ago)`;
  if (deltaMin < 0 && deltaMin > -60) return `${stamp} (in ${-deltaMin}m)`;
  return stamp;
}

function isUiAutonomousTool(tool: ToolChoice): boolean {
  return tool.type === 'cli' || tool.type === 'local';
}

// RUNNING sub-section (Fable5 UX consultation, 2026-07-21): live detail for
// each agent currently holding a lock file, gathered in the same batched poll
// as refreshRunningAgents' `kill -0` check — see that callback below for the
// shell command that populates this per agent.
interface RunningAgentDetail {
  /** Whole-chain acquisition time, ms since epoch. Unlike the per-attempt PID
   * lock below, this marker is written once and survives ladder retries. */
  chainStartedAtMs: number | null;
  /** Lock file mtime, ms since epoch — when the run was picked up. Null if
   *  `stat` failed (should not normally happen once the lock file exists). */
  lockMtimeMs: number | null;
  /** Parsed $LOG_DIR/current.json, only for the same-script Codex
   *  orchestration chain (lib/agent-executor.ts). Absent for the far more
   *  common JS-driven per-step orchestration path (agent-manager.ts's
   *  runAgentOrchestrated) — that is NOT an error, just no live step detail. */
  currentStep: { step: number; total: number; tool: string; startedAtMs: number } | null;
}

// Stall thresholds (proposed by the 2026-07-21 Fable5 UX consultation): a row
// with a live current.json step marker uses the marker's OWN startedAt (a
// single step rarely runs this long even though the overall lock may be
// older across several steps); a row with no marker falls back to the lock's
// own age, which is the only signal available for the JS-driven orchestrated
// path or a single-step run.
const RUNNING_STALL_THRESHOLD_NO_MARKER_MS = 8 * 60_000;
const RUNNING_STALL_THRESHOLD_WITH_MARKER_MS = 10 * 60_000;


// SKILL-001 row preview length — matches the ~60-80 char range other sidebar
// meta lines use (e.g. showAgentDetail's step/instruction slices).
const IMPORTED_SKILL_DESC_TRUNCATE = 72;

// SKILL-002: prefix stamped onto a catalog-sourced quarantine entry's
// sourcePath metadata, so showImportedSkillDetail's "Source" line reads
// "catalog:<name>" instead of a local filesystem path — makes the
// provenance visible during the mandatory human review step.
const SKILL_CATALOG_SOURCE_PREFIX = 'catalog:';

function truncateSkillDescription(description: string): string {
  const trimmed = (description || '').trim();
  return trimmed.length > IMPORTED_SKILL_DESC_TRUNCATE
    ? `${trimmed.slice(0, IMPORTED_SKILL_DESC_TRUNCATE)}…`
    : trimmed;
}

// Local single-quote POSIX shell escaping — same pattern each file that shells
// out defines locally (lib/agent-skills.ts, components/layout/FileTree.tsx).
function shellQuoteSidebar(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// Bug fix (2026-08-10 on-device QA, docs/superpowers/DEFERRED.md): pure
// predicate behind the SKILLS-section reload effect below — a skill saved
// via the AIPane one-shot `@agent` chat flow (hooks/use-ai-pane-dispatch.ts)
// has no `onSaved` wired back into this component (different React tree), so
// re-opening the SKILLS section is one of the few reliable local signals this
// file can react to. Exported (and kept free of React/store state) so the
// "reload fires exactly on a closed→open transition, not on every render or
// on open→open" invariant is unit-testable without mounting Sidebar.
export function skillsSectionBecameVisible(prevOpen: boolean, nextOpen: boolean): boolean {
  return nextOpen && !prevOpen;
}

// Bug fix (2026-08-10 code-audit finding, docs/superpowers/DEFERRED.md): the
// overflow-menu button spec for an agent row's "⋯" action (showAgentActionsMenu
// below). Pulled out as a pure builder — no Alert.alert, no t(), no store
// reads — so "every relocated action (history/memory/AUTO) is still reachable,
// history is present only when there IS history, and the list never exceeds
// Android's 3-button AlertDialog cap" is testable without React Native.
export interface AgentOverflowMenuActionSpec {
  key: 'history' | 'memory' | 'autonomous';
  textKey: string;
}
export function buildAgentOverflowMenuActions(params: {
  hasHistory: boolean;
  autonomous: boolean;
  allowAutonomous?: boolean;
}): AgentOverflowMenuActionSpec[] {
  const actions: AgentOverflowMenuActionSpec[] = [];
  if (params.hasHistory) {
    actions.push({ key: 'history', textKey: 'sidebar.agent_view_runs' });
  }
  actions.push({ key: 'memory', textKey: 'sidebar.agent_memory_view' });
  if (params.allowAutonomous !== false) {
    actions.push({
      key: 'autonomous',
      textKey: params.autonomous ? 'sidebar.autonomous_toggle_menu_off' : 'sidebar.autonomous_toggle_menu_on',
    });
  }
  return actions;
}

export function Sidebar() {
  const { t, locale } = useTranslation();
  const {
    mode: storedMode, drawerOpen, setDrawerOpen,
    openSections, toggleSection, activeRepoPath, repoPaths, setActiveRepo, setMode, addRepo, removeRepo,
  } = useSidebarStore();
  // Non-wide layouts (< 600dp) have no docked rail: the sidebar is an
  // overlay drawer driven by the transient drawerOpen flag. The persisted
  // `storedMode` is only the wide-layout preference and is never mutated
  // here on non-wide layouts.
  const deviceLayout = useDeviceLayout();
  const isWideLayout = deviceLayout.isWide;
  const isDrawer = !isWideLayout;
  const mode = resolveEffectiveSidebarMode(storedMode, isWideLayout, drawerOpen);
  const agents = useAgentStore((s) => s.agents);
  const agentsHalted = useAgentStore((s) => s.halted);
  // Read only to decide whether an agent row gets the "run history" affordance —
  // the full list lives in the Agent Runs pane, not here.
  const agentRunHistory = useAgentStore((s) => s.runHistory);
  // Surface the configured Obsidian vault (where collection agents write their dated
  // output folders) as a one-tap DEVICE shortcut, so generated results are easy to
  // open. Falls back to the runtime default when no custom vault path is set.
  const agentVaultPath = useSettingsStore((s) => s.settings.agentVaultPath);
  // Fable5 review 2026-08-25 reversed the 2026-07-14 directive this comment
  // used to cite: runtime per-action approval now defaults to ON (manual
  // tap required); an agent must opt OUT to skip it. Either way, this label
  // must keep showing which mode an agent will actually run under — see the
  // agentApprovalLabel() row/detail-popup usage below.
  const defaultRequireActionApproval = useSettingsStore((s) => s.settings.defaultRequireActionApproval === true);
  const agentApprovalLabel = React.useCallback(
    (agent: Agent) => {
      if (!(agent.requireActionApproval ?? defaultRequireActionApproval)) return t('sidebar.agent_approval_auto');
      // Owner decision 2026-10-09 (option A): unattended (scheduled /
      // notification-triggered) draft/notify runs skip the manual tap — say so
      // instead of implying the scheduled run will wait for approval.
      const actionTypes = agent.actions && agent.actions.length >= 2
        ? agent.actions.map((a) => a.type)
        : [agent.action?.type ?? 'draft'];
      const firesUnattended = !!agent.schedule || (agent.notificationTrigger?.packageNames?.length ?? 0) > 0;
      if (firesUnattended && actionTypes.every((type) => isUnattendedLocalOnlyActionType(type))) {
        return t('sidebar.agent_approval_manual_local_unattended');
      }
      return t('sidebar.agent_approval_manual');
    },
    [t, defaultRequireActionApproval],
  );
  const deviceFolders = React.useMemo(() => {
    const obsidian = {
      label: 'OBSIDIAN',
      path: (agentVaultPath && agentVaultPath.trim()) || '/sdcard/Documents/ObsidianVault',
      icon: 'menu-book',
    };
    const out: { label: string; path: string; icon: string }[] = [];
    for (const f of QUICK_FOLDERS) {
      out.push(f);
      if (f.label === 'AGENT') out.push(obsidian); // group the two agent-output shortcuts
    }
    return out;
  }, [agentVaultPath]);
  const [runningAgentIds, setRunningAgentIds] = useState<Set<string>>(new Set());
  const [runningAgentDetails, setRunningAgentDetails] = useState<Record<string, RunningAgentDetail>>({});
  const [pendingAgentIds, setPendingAgentIds] = useState<Set<string>>(new Set());
  const mountedAtRef = React.useRef(Date.now());
  const wasAgentsSectionOpenRef = React.useRef(mode === 'expanded' && openSections.tasks);
  // Task D: TASKS is always the first ScrollView child, so "scroll it into
  // view" is a plain scroll-to-top — no per-section y-offset tracking needed.
  const scrollRef = React.useRef<ScrollView>(null);
  const { reduceMotion: runningHighlightReduceMotion } = useMotion();
  const runningHighlightOpacity = useSharedValue(0);
  const runningHighlightStyle = useAnimatedStyle(() => ({ opacity: runningHighlightOpacity.value }));
  const [addRepoVisible, setAddRepoVisible] = useState(false);
  // bug #175: forced-remount key. If the modal's native Android window is
  // ever torn down out-of-band (see ShellyModal's bug #112 header comment —
  // any effect that forces native TerminalView.requestFocus() while this
  // Dialog-backed Modal is open is a plausible culprit) while addRepoVisible
  // stays true in JS, toggling visible true->true again is a no-op prop diff
  // and RN never recreates the window — the button becomes permanently dead
  // until app restart. Bumping this key on every open forces React to fully
  // unmount+remount the ShellyModal instance, which guarantees a fresh
  // native window regardless of whatever state the previous one was left in.
  const [addRepoOpenKey, setAddRepoOpenKey] = useState(0);
  const [repoInput, setRepoInput] = useState('');
  const [notifTriggerAgent, setNotifTriggerAgent] = useState<Agent | null>(null);
  const [notifTriggerDraft, setNotifTriggerDraft] = useState('');
  // NOTIFY-001 Increment 3: exact-match sender allowlist editor (see
  // store/types.ts's notificationTrigger doc comment).
  const [notifSendersDraft, setNotifSendersDraft] = useState('');
  const [localPlanOpen, setLocalPlanOpen] = useState(false);
  const [localPlanName, setLocalPlanName] = useState('');
  const [localPlanTask, setLocalPlanTask] = useState('');
  const [localPlanSaving, setLocalPlanSaving] = useState(false);
  const localPlanSubmitting = React.useRef(false);
  const [agentCapabilitiesVisible, setAgentCapabilitiesVisible] = useState(false);
  // Agent contract view (Fable5 + Codex, 2026-08-29): replaces the old
  // showAgentDetail Alert.alert with a scrollable modal — see
  // AgentDetailModal.tsx's module doc comment for why.
  const [agentDetailData, setAgentDetailData] = useState<AgentDetailData | null>(null);

  /**
   * bug #73: validate a repo path before adding it. Previously the UI
   * accepted any string and stored it, leading to ghost entries that just
   * showed empty file trees and 0 git dirty counts. The validation itself
   * lives in lib/repo-path-validation.ts (see its header comment for why the
   * naive parent-only probe used to fail open on any read error, and why a
   * `.git` entry check is required) so it has direct unit coverage.
   */
  const tryAddRepo = async (rawPath: string): Promise<void> => {
    const path = rawPath.trim();
    if (!path) return;
    const normalized = normalizePath(path);
    logInfo('Sidebar', `tryAddRepo raw="${path}" normalized="${normalized}"`);
    const result = await validateRepoPath(normalized, readDirEntries);
    logInfo('Sidebar', `tryAddRepo normalized="${normalized}" result=${JSON.stringify(result)}`);
    if (result.ok === false) {
      if (result.reason === 'not_git') {
        Alert.alert(
          t('sidebar.directory_not_git_title'),
          t('sidebar.directory_not_git_body', { path }),
        );
      } else {
        Alert.alert(
          t('sidebar.directory_not_found_title'),
          t('sidebar.directory_not_found_body', { path }),
        );
      }
      return;
    }
    addRepo(path);
    setActiveRepo(path);
    setRepoInput('');
    setAddRepoVisible(false);
  };

  const agentsSectionOpen = mode === 'expanded' && openSections.tasks;
  const pendingAgentCount = pendingAgentIds.size;
  const shouldPollRunningAgents = shouldPollRunningAgentsFn({
    agentCount: agents.length,
    pendingAgentCount,
    runningAgentCount: runningAgentIds.size,
  });

  // The FILE TREE section is the only consumer of activeRepoPath; if it is
  // collapsed, selecting a folder (REPOSITORIES or DEVICE shortcut) silently
  // does nothing — "押しても開けない". Expand it on select so the tapped
  // folder's contents actually appear.
  const openFolderInTree = React.useCallback((path: string) => {
    setActiveRepo(path);
    if (!useSidebarStore.getState().openSections.files) {
      toggleSection('files');
    }
  }, [setActiveRepo, toggleSection]);

  // Git dirty-count polling removed 2026-04-21. The count was run against
  // `$HOME` which is not a sane repo context — CLI bg updates, install
  // logs, npm caches, and agent state all counted as "dirty", surfacing
  // alarming 3-digit numbers that did not track any real work in progress.
  // If this returns it should be scoped to a real repo path (a row in
  // REPOSITORIES) and use git's own per-file metadata rather than a
  // porcelain line count.

  // Derive latest completed task per agent from run history. Also batches in
  // (Task B) the lock file's mtime (`stat -c %Y`, same pattern already used
  // by lib/agent-executor.ts for its own staleness checks) and — best-effort —
  // the per-agent $LOG_DIR/current.json live step marker, so the RUNNING
  // sub-section never needs a second round-trip per agent. One tab-separated
  // line per running agent:
  // `<id>\t<lockMtimeEpochSec>\t<chainStartedEpochSec>\t<current.json line>`.
  const refreshRunningAgents = React.useCallback(async () => {
    const result = await TerminalEmulator.execCommand(
      `for f in "$HOME"/.shelly/agents/locks/*.pid; do ` +
        `[ -f "$f" ] || continue; ` +
        // <id>.fanout.pid: a PlanSpec executor's 2nd concurrent CLI branch
        // (scripts/shelly-plan-executor.js writeFanoutLock), not an agent.
        `case "$f" in *.fanout.pid) continue;; esac; ` +
        `pid="$(cat "$f" 2>/dev/null || true)"; ` +
        `[ -n "$pid" ] || continue; ` +
        `if kill -0 "$pid" 2>/dev/null; then ` +
          `id="$(basename "$f" .pid)"; ` +
          `mtime="$(stat -c %Y "$f" 2>/dev/null || echo 0)"; ` +
          `chainstart="$(cat "$HOME/.shelly/agents/locks/$id.chain.lock/acquired-at" 2>/dev/null || echo 0)"; ` +
          `cur="$HOME/.shelly/agents/logs/$id/current.json"; ` +
          `curline=""; ` +
          `[ -f "$cur" ] && curline="$(tr -d '\\n' < "$cur" 2>/dev/null)"; ` +
          `printf '%s\\t%s\\t%s\\t%s\\n' "$id" "$mtime" "$chainstart" "$curline"; ` +
        `fi; ` +
      `done`,
      10_000,
    ).catch(() => null);
    const stdout = result?.exitCode === 0 ? result.stdout : '';
    const ids: string[] = [];
    const details: Record<string, RunningAgentDetail> = {};
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line) continue;
      const tab1 = line.indexOf('\t');
      const tab2 = tab1 >= 0 ? line.indexOf('\t', tab1 + 1) : -1;
      const tab3 = tab2 >= 0 ? line.indexOf('\t', tab2 + 1) : -1;
      const id = tab1 >= 0 ? line.slice(0, tab1) : line;
      if (!id) continue;
      const mtimeStr = tab1 >= 0 ? line.slice(tab1 + 1, tab2 >= 0 ? tab2 : undefined) : '';
      const chainStartedStr = tab2 >= 0 ? line.slice(tab2 + 1, tab3 >= 0 ? tab3 : undefined) : '';
      const curJson = tab3 >= 0 ? line.slice(tab3 + 1) : '';
      ids.push(id);
      const mtimeSec = Number(mtimeStr);
      const lockMtimeMs = Number.isFinite(mtimeSec) && mtimeSec > 0 ? mtimeSec * 1000 : null;
      const chainStartedSec = Number(chainStartedStr);
      const chainStartedAtMs = Number.isFinite(chainStartedSec) && chainStartedSec > 0
        ? chainStartedSec * 1000
        : null;
      let currentStep: RunningAgentDetail['currentStep'] = null;
      if (curJson) {
        try {
          const parsed = JSON.parse(curJson);
          if (
            parsed && typeof parsed.step === 'number' && typeof parsed.total === 'number' &&
            typeof parsed.tool === 'string' && typeof parsed.startedAt === 'number'
          ) {
            currentStep = { step: parsed.step, total: parsed.total, tool: parsed.tool, startedAtMs: parsed.startedAt * 1000 };
          }
        } catch {
          // Malformed/partial current.json (e.g. read mid-write, or an older
          // script version) — best-effort only, never blocks the row.
        }
      }
      details[id] = { chainStartedAtMs, lockMtimeMs, currentStep };
    }
    setRunningAgentIds(new Set(ids));
    setRunningAgentDetails(details);
    // Task A: mirror into agent-store so AgentBar's RunningAgentsChip (and any
    // other future consumer) observes run state without its own poll.
    useAgentStore.getState().setRunningAgentIds(ids);
  }, []);

  const runCommandForAgentSync = React.useCallback(async (cmd: string) => {
    const result = await execCommand(cmd, 30_000);
    if (result.exitCode !== 0) throw new Error(result.stderr || `exit ${result.exitCode}`);
    return result.stdout;
  }, []);

  const closeLocalPlan = () => {
    if (localPlanSubmitting.current) return;
    setLocalPlanOpen(false);
    setLocalPlanName('');
    setLocalPlanTask('');
  };
  const saveLocalPlan = async () => {
    if (localPlanSubmitting.current || !localPlanName.trim() || !localPlanTask.trim()) return;
    localPlanSubmitting.current = true;
    setLocalPlanSaving(true);
    try {
      await registerLocalPlanAgent(localPlanName, localPlanTask, runCommandForAgentSync);
      setLocalPlanOpen(false);
      setLocalPlanName('');
      setLocalPlanTask('');
    } catch (error) {
      Alert.alert(t('common.error'), error instanceof Error ? error.message : t('agents.local_plan_create_failed'));
    } finally {
      localPlanSubmitting.current = false;
      setLocalPlanSaving(false);
    }
  };

  // Phase 2a skill registry: list of saved skills (loaded from disk).
  const [skills, setSkills] = React.useState<SkillRecipe[]>([]);
  const loadSkills = React.useCallback(async () => {
    try {
      setSkills(await readSkillRecipes());
    } catch {
      setSkills([]);
    }
  }, []);
  React.useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  // Bug fix (2026-08-10 on-device QA, docs/superpowers/DEFERRED.md): reload
  // the SKILLS list whenever the section is (re)opened, and keep polling
  // while it's open/app is active — see SKILLS_POLL_INTERVAL_MS's comment for
  // why this is needed in addition to the mount-time load above (a skill
  // saved via the AIPane one-shot chat flow has no direct signal into this
  // component). Mirrors the TASKS section's agentsSectionOpen polling effect
  // below (open-triggers-reload + poll-while-open + AppState resume), the
  // established pattern in this file for "keep a disk-backed list fresh
  // without a shared store."
  const skillsSectionOpen = mode === 'expanded' && (openSections.skills ?? true);
  const wasSkillsSectionOpenRef = React.useRef(skillsSectionOpen);
  React.useEffect(() => {
    let cancelled = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    const becameVisible = skillsSectionBecameVisible(wasSkillsSectionOpenRef.current, skillsSectionOpen);
    wasSkillsSectionOpenRef.current = skillsSectionOpen;
    const stopPolling = () => {
      if (interval) { clearInterval(interval); interval = null; }
    };
    const startPolling = () => {
      if (!skillsSectionOpen || interval) return;
      interval = setInterval(() => { if (!cancelled) void loadSkills(); }, SKILLS_POLL_INTERVAL_MS);
    };
    if (becameVisible) void loadSkills();
    startPolling();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void loadSkills();
        startPolling();
      } else {
        stopPolling();
      }
    });
    return () => {
      cancelled = true;
      stopPolling();
      sub.remove();
    };
  }, [skillsSectionOpen, loadSkills]);

  // Gated skill creation: after a successful run, offer to distill it into a
  // reusable skill (user-visible — never silent). Shared with the one-shot
  // @agent chat flow (use-ai-pane-dispatch.ts) via hooks/use-skill-save-offer.
  const { offerSkillSave: offerSkillSaveForRun, offerSkillImprovement } = useSkillSaveOffer({
    runCommand: runCommandForAgentSync,
    onSaved: loadSkills,
  });
  // Agent-id shaped wrapper for call sites here — resolves the agent + its
  // latest run log from the store (still-registered scheduled agent), then
  // defers to the shared gate (skipped for agents already reusing a skill).
  const offerSkillSave = React.useCallback((agentId: string) => {
    const agent = useAgentStore.getState().agents.find((a) => a.id === agentId);
    if (!agent) return;
    const latest = useAgentStore.getState().getRunHistory(agentId).at(-1);
    void offerSkillSaveForRun({
      name: agent.name,
      prompt: agent.prompt,
      routeDecision: latest?.routeDecision,
      timestamp: latest?.timestamp,
      status: latest?.status,
      steps: latest?.steps,
      plannedStepCount: agent.orchestration?.steps?.length,
      outputPreview: latest?.outputPreview,
      actionResults: latest?.actionResults,
      agentId: agent.id,
      durationMs: latest?.durationMs,
      alreadySkillId: agent.skillId,
      planSpec: latest?.steps && latest.steps.length >= 2
        ? buildAgentPlanSpec(agent)
        : undefined,
    });
  }, [offerSkillSaveForRun]);

  const handleDeleteSkill = React.useCallback(async (skillId: string) => {
    try {
      await deleteSkillRecipe(runCommandForAgentSync, skillId);
      await loadSkills();
    } catch (error) {
      Alert.alert(t('sidebar.skill_save_failed_title'), String((error as Error)?.message || error));
    }
  }, [runCommandForAgentSync, loadSkills, t]);

  const showSkillDetail = React.useCallback((skill: SkillRecipe) => {
    Alert.alert(
      skill.name,
      [
        t('sidebar.skill_uses', { count: skill.successCount }),
        `${skill.route} · ${skill.toolLabel}`,
        '',
        skill.prompt.slice(0, 400),
      ].join('\n'),
      [
        { text: t('sidebar.skill_delete'), style: 'destructive', onPress: () => void handleDeleteSkill(skill.id) },
        { text: t('common.close'), style: 'cancel' },
      ]
    );
  }, [t, handleDeleteSkill]);

  // SKILL-001: locally-imported SKILL.md skills (agentskills.io-style), distinct
  // from the G3 distilled recipes above. Two-stage lifecycle: quarantine (parsed,
  // not yet trusted) → approved (promoted, usable). Both lists are read fresh
  // from disk via lib/skill-import.ts — no separate persisted store.
  const [quarantinedSkills, setQuarantinedSkills] = React.useState<QuarantinedSkill[]>([]);
  const [importedSkills, setImportedSkills] = React.useState<ImportedSkill[]>([]);

  // Shaped exactly like RunCommand — pass straight through to skill-import.ts's
  // mutating calls rather than runCommandForAgentSync, whose string-returning /
  // throw-on-failure shape doesn't match {stdout, stderr, exitCode}.
  const runSkillImportCommand = React.useCallback<RunCommand>(
    (cmd: string) => TerminalEmulator.execCommand(cmd, 30_000),
    [],
  );

  const loadImportedSkills = React.useCallback(async () => {
    const home = getHomePath();
    try {
      const [quarantined, imported] = await Promise.all([
        listQuarantinedSkills(home),
        listImportedSkills(home),
      ]);
      setQuarantinedSkills(quarantined);
      setImportedSkills(imported);
    } catch {
      setQuarantinedSkills([]);
      setImportedSkills([]);
    }
  }, []);
  React.useEffect(() => {
    void loadImportedSkills();
  }, [loadImportedSkills]);

  // Inline "+ IMPORT SKILL" form (SKILL-001 import trigger). The user types a
  // path to a SKILL.md folder (the terminal-first flow: git clone / curl it
  // into place first, then paste the path here) — no native file picker.
  // Same expand/collapse + saving-flag shape as SettingsDropdown's
  // CustomAuthRefsSection, adapted to Sidebar's narrower rows.
  const [skillImportOpen, setSkillImportOpen] = React.useState(false);
  const [skillImportPath, setSkillImportPath] = React.useState('');
  const [skillImporting, setSkillImporting] = React.useState(false);

  const handleImportSkill = React.useCallback(async () => {
    const path = skillImportPath.trim();
    if (!path) return;
    setSkillImporting(true);
    try {
      // Path-shape validation (absolute or ~) lives in importSkillToQuarantine
      // itself — its errors are surfaced below, not duplicated here.
      const result = await importSkillToQuarantine(path, runSkillImportCommand);
      if (result.ok) {
        setSkillImportPath('');
        setSkillImportOpen(false);
        ToastAndroid.show(
          t('sidebar.skill_import_success', { name: result.name ?? path }),
          ToastAndroid.SHORT,
        );
        await loadImportedSkills();
      } else {
        // Keep the form open (input intact) so the user can fix and retry.
        const lines = [...result.errors, ...result.warnings.map((w) => `⚠ ${w}`)];
        Alert.alert(
          t('sidebar.skill_action_failed_title'),
          lines.join('\n') || t('sidebar.skill_action_failed_generic'),
        );
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    } finally {
      setSkillImporting(false);
    }
  }, [skillImportPath, runSkillImportCommand, loadImportedSkills, t]);

  // SAF alternative to the path-paste flow above: a user who has NOT granted
  // MANAGE_EXTERNAL_STORAGE (first-launch-setup.ts's broad, all-files
  // permission — see bug #92) can still import a single SKILL.md this way,
  // because expo-document-picker's system picker grants a scoped, per-file
  // content:// URI read permission that needs no special permission at all.
  // Mirrors SettingsDropdown.tsx's importPets (Scouter pet-ZIP import), the
  // other SAF-based import flow in this app. Both paths land in the exact
  // same quarantine → approve/reject lifecycle; only the source-read side
  // differs (shell `cat` on a pasted path vs. a picker-granted URI read
  // here).
  const handlePickSkillFile = React.useCallback(async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['text/markdown', 'text/plain', 'application/octet-stream', '*/*'],
        copyToCacheDirectory: true,
      });
      const asset = pickedSkillFileAsset(result);
      if (!asset) return;
      setSkillImporting(true);
      try {
        const raw = await FileSystem.readAsStringAsync(asset.uri);
        const importResult = await importSkillFromPickedFile(raw, runSkillImportCommand);
        if (importResult.ok) {
          setSkillImportPath('');
          setSkillImportOpen(false);
          ToastAndroid.show(
            t('sidebar.skill_import_success', { name: importResult.name ?? asset.name }),
            ToastAndroid.SHORT,
          );
          await loadImportedSkills();
        } else {
          const lines = [...importResult.errors, ...importResult.warnings.map((w) => `⚠ ${w}`)];
          Alert.alert(
            t('sidebar.skill_action_failed_title'),
            lines.join('\n') || t('sidebar.skill_action_failed_generic'),
          );
        }
      } finally {
        setSkillImporting(false);
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    }
  }, [runSkillImportCommand, loadImportedSkills, t]);

  // "Browse catalog" (curated first-party skill catalog, sibling to the
  // path-based import above). Fetched lazily on open, mirroring
  // BuildsModal.tsx's on-visible refresh pattern rather than eagerly polling
  // GitHub on every Sidebar mount. Adding an entry routes through the exact
  // same importSkillContentToQuarantine → quarantine → approve/reject review
  // as a manually-dropped SKILL.md — see lib/skill-catalog.ts's module doc.
  const [catalogModalVisible, setCatalogModalVisible] = React.useState(false);
  const [catalogLoading, setCatalogLoading] = React.useState(false);
  const [catalogError, setCatalogError] = React.useState<string | null>(null);
  const [catalogManifest, setCatalogManifest] = React.useState<SkillCatalogManifest | null>(null);
  const [catalogAddingName, setCatalogAddingName] = React.useState<string | null>(null);

  const loadCatalog = React.useCallback(async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const manifest = await fetchSkillCatalogManifest();
      if (!manifest) {
        setCatalogManifest(null);
        setCatalogError(t('sidebar.skill_catalog_unavailable'));
      } else {
        setCatalogManifest(manifest);
      }
    } catch (error) {
      setCatalogManifest(null);
      setCatalogError(String((error as Error)?.message || error));
    } finally {
      setCatalogLoading(false);
    }
  }, [t]);

  const openCatalogModal = React.useCallback(() => {
    setCatalogModalVisible(true);
    if (!catalogManifest && !catalogLoading) void loadCatalog();
  }, [catalogManifest, catalogLoading, loadCatalog]);

  const handleAddCatalogSkill = React.useCallback(async (entry: SkillCatalogEntry) => {
    setCatalogAddingName(entry.name);
    try {
      const downloaded = await fetchCatalogSkillContent(entry);
      if (!downloaded.ok || !downloaded.content) {
        Alert.alert(
          t('sidebar.skill_action_failed_title'),
          downloaded.error || t('sidebar.skill_action_failed_generic'),
        );
        return;
      }
      // sourceLabel identifies this as catalog-sourced (not a local path) in
      // the quarantine review dialog's "Source" line — same
      // showImportedSkillDetail rendering the path-based flow uses.
      const result = await importSkillContentToQuarantine(
        downloaded.content,
        entry.name,
        `${SKILL_CATALOG_SOURCE_PREFIX}${entry.name}`,
        runSkillImportCommand,
      );
      if (result.ok) {
        ToastAndroid.show(
          t('sidebar.skill_import_success', { name: result.name ?? entry.name }),
          ToastAndroid.SHORT,
        );
        await loadImportedSkills();
      } else {
        const lines = [...result.errors, ...result.warnings.map((w) => `⚠ ${w}`)];
        Alert.alert(
          t('sidebar.skill_action_failed_title'),
          lines.join('\n') || t('sidebar.skill_action_failed_generic'),
        );
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    } finally {
      setCatalogAddingName(null);
    }
  }, [runSkillImportCommand, loadImportedSkills, t]);

  const handleApproveImportedSkill = React.useCallback(async (name: string) => {
    try {
      const result = await promoteSkillFromQuarantine(name, getHomePath(), runSkillImportCommand);
      if (result.ok) {
        ToastAndroid.show(t('sidebar.skill_approved_toast'), ToastAndroid.SHORT);
        await loadImportedSkills();
      } else {
        Alert.alert(t('sidebar.skill_action_failed_title'), result.error || t('sidebar.skill_action_failed_generic'));
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    }
  }, [runSkillImportCommand, loadImportedSkills, t]);

  const handleRejectImportedSkill = React.useCallback(async (name: string) => {
    try {
      const result = await rejectQuarantinedSkill(name, getHomePath(), runSkillImportCommand);
      if (result.ok) {
        await loadImportedSkills();
      } else {
        Alert.alert(t('sidebar.skill_action_failed_title'), result.error || t('sidebar.skill_action_failed_generic'));
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    }
  }, [runSkillImportCommand, loadImportedSkills, t]);

  const handleRemoveImportedSkill = React.useCallback(async (name: string) => {
    try {
      const result = await deleteImportedSkill(name, getHomePath(), runSkillImportCommand);
      if (result.ok) {
        await loadImportedSkills();
      } else {
        Alert.alert(t('sidebar.skill_action_failed_title'), result.error || t('sidebar.skill_action_failed_generic'));
      }
    } catch (error) {
      Alert.alert(t('sidebar.skill_action_failed_title'), String((error as Error)?.message || error));
    }
  }, [runSkillImportCommand, loadImportedSkills, t]);

  // Tap a row → review dialog. Reads the on-disk bundle's file listing
  // (filenames only, never contents — a bundled scripts/ dir is purely
  // informational here, this UI never offers to run it) so the human can see
  // what ships alongside SKILL.md before approving.
  const showImportedSkillDetail = React.useCallback(async (
    skill: QuarantinedSkill | ImportedSkill,
    status: 'quarantined' | 'approved',
  ) => {
    const home = getHomePath();
    // The skill's own on-disk copy — quarantineDir/importedDir (from
    // lib/skill-import.ts) are where the copy actually lives, NOT
    // QuarantinedSkill.sourcePath (that's the original external path it was
    // imported from, shown separately below as metadata).
    const dirPath = status === 'quarantined'
      ? `${quarantineDir(home)}/${skill.name}`
      : `${importedDir(home)}/${skill.name}`;
    let files: string[] = [];
    try {
      const result = await runSkillImportCommand(`ls -1 ${shellQuoteSidebar(dirPath)} 2>/dev/null`);
      if (result.exitCode === 0) {
        files = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      }
    } catch {
      files = [];
    }

    const lines: string[] = [skill.description];
    if (status === 'quarantined') {
      const q = skill as QuarantinedSkill;
      lines.push('', `${t('sidebar.imported_skill_source')}: ${q.sourcePath}`);
      if (q.warnings.length > 0) {
        lines.push('', `${t('sidebar.imported_skill_warnings')}:`, ...q.warnings.map((w) => `⚠ ${w}`));
      }
    } else {
      const im = skill as ImportedSkill;
      lines.push('', im.body.slice(0, 400));
    }
    lines.push(
      '',
      `${t('sidebar.imported_skill_files')}: ${files.length ? files.join(', ') : t('sidebar.imported_skill_files_none')}`,
    );

    const body = lines.join('\n');

    if (status === 'quarantined') {
      Alert.alert(skill.name, body, [
        { text: t('sidebar.skill_approve'), onPress: () => void handleApproveImportedSkill(skill.name) },
        { text: t('sidebar.skill_reject'), style: 'destructive', onPress: () => void handleRejectImportedSkill(skill.name) },
        { text: t('common.close'), style: 'cancel' },
      ]);
    } else {
      Alert.alert(skill.name, body, [
        { text: t('sidebar.skill_remove'), style: 'destructive', onPress: () => void handleRemoveImportedSkill(skill.name) },
        { text: t('common.close'), style: 'cancel' },
      ]);
    }
  }, [t, runSkillImportCommand, handleApproveImportedSkill, handleRejectImportedSkill, handleRemoveImportedSkill]);

  // Auto-open the quarantine review dialog when a pseudo-shell command (or
  // similar) requests it via settings-store. Single-shot: cleared right after
  // firing (or when no longer found — e.g. already approved/rejected by the
  // time this fires) so re-opening the Sidebar never re-triggers it.
  const pendingSkillApprovalName = useSettingsStore((s) => s.pendingSkillApprovalName);
  React.useEffect(() => {
    if (!pendingSkillApprovalName) return;
    const name = pendingSkillApprovalName;
    (async () => {
      let match = quarantinedSkills.find((s) => s.name === name);
      if (!match) {
        // quarantinedSkills may not have loaded yet (e.g. right after mount/
        // foreground, before loadImportedSkills' async effect resolves) — do
        // one fresh, awaited read before giving up, so a `shelly skill
        // approve <name>` issued right after app resume doesn't silently
        // fail to open the review dialog.
        const fresh = await listQuarantinedSkills(getHomePath());
        match = fresh.find((s) => s.name === name);
      }
      if (match) {
        await showImportedSkillDetail(match, 'quarantined');
      }
      useSettingsStore.getState().setPendingSkillApprovalName(null);
    })();
  }, [pendingSkillApprovalName, quarantinedSkills, showImportedSkillDetail]);

  const handleRunScheduledAgent = React.useCallback(async (agentId: string, agentName: string) => {
    // Concurrency-race investigation (2026-07-17/18, agent-mrorpolq): this is
    // the single choke point BOTH RUN NOW triggers (the agent row's play-arrow
    // Pressable and the detail-popup Alert's "Run Now" button) call — neither
    // had a guard, so a double-tap/ghost-tap could fire two overlapping runs
    // for the same agent before the first one's own materialize/run-log
    // writes landed. `pendingAgentIds`/`runningAgentIds` were already tracked
    // for the "running agents" list display but never read here to block a
    // re-entrant press. lib/agent-manager.ts's runAgentNow now also dedupes
    // concurrent calls for the same agentId at the JS level (a second call
    // joins the in-flight one instead of starting its own), so this is
    // defense in depth — it also avoids a silently-wasted duplicate press.
    if (pendingAgentIds.has(agentId) || runningAgentIds.has(agentId)) {
      // Unresolved-B(b) (docs/superpowers/DEFERRED.md): this guard used to
      // return silently, so a RUN NOW tap landing inside the ephemeral
      // one-shot auto-run window (or the 30s post-run cooldown) looked like
      // an unresponsive button with zero feedback. A short toast is enough
      // to tell the user the tap registered but was intentionally deduped.
      ToastAndroid.show(t('sidebar.agent_already_running_toast', { name: agentName }), ToastAndroid.SHORT);
      return;
    }
    setPendingAgentIds((prev) => new Set(prev).add(agentId));
    try {
      postAgentRunStartedNotice(agentId, agentName);
      await runAgentNow(agentId, runCommandForAgentSync);
      postLatestAgentRunToCompanion(agentId, agentName, t('agentplan.run_now_done'));
      offerSkillSave(agentId);
      // Complementary to the save offer (which is skipped for agents already
      // reusing a skill): a skill-reusing run may have staged a body-learning
      // proposal — no-op otherwise.
      offerSkillImprovement?.(agentId);
      setTimeout(() => void refreshRunningAgents(), 1_000);
      setTimeout(() => void refreshRunningAgents(), 5_000);
      setTimeout(() => {
        void syncAgentRunLogsFromDisk(runCommandForAgentSync, agentId).catch(() => {});
      }, 8_000);
      setTimeout(() => {
        setPendingAgentIds((prev) => {
          const next = new Set(prev);
          next.delete(agentId);
          return next;
        });
      }, 30_000);
    } catch {
      setPendingAgentIds((prev) => {
        const next = new Set(prev);
        next.delete(agentId);
        return next;
      });
      Alert.alert(t('sidebar.agent_failed_title'), t('sidebar.agent_failed_body', { name: agentName }));
    }
  }, [refreshRunningAgents, runCommandForAgentSync, offerSkillSave, offerSkillImprovement, t, pendingAgentIds, runningAgentIds]);

  // Task B STOP button: reuses lib/agent-executor.ts's generateStopCommand
  // (via agent-manager's stopAgent wrapper) — the same kill+lock-cleanup
  // logic lib/agent-manager.ts's stopAgent() already exposes for a different
  // call site, rather than hand-rolling a new kill command here. Re-polls
  // immediately afterward so the row disappears without waiting out the next
  // scheduled 15s/60s poll tick.
  const handleStopRunningAgent = React.useCallback(async (agentId: string, agentName: string) => {
    try {
      await stopAgent(agentId, runCommandForAgentSync);
    } catch {
      Alert.alert(t('sidebar.agent_stop_failed_title'), t('sidebar.agent_stop_failed_body', { name: agentName }));
    } finally {
      void refreshRunningAgents();
    }
  }, [runCommandForAgentSync, refreshRunningAgents, t]);

  const handleTogglePause = React.useCallback(async (agent: Agent) => {
    try {
      await setAgentEnabled(agent.id, !agent.enabled, runCommandForAgentSync);
    } catch (error) {
      Alert.alert(t('sidebar.agent_update_failed_title'), String((error as Error)?.message || error));
    }
  }, [runCommandForAgentSync, t]);

  const handleToggleHalt = React.useCallback(async () => {
    const halted = useAgentStore.getState().halted;
    try {
      if (halted) {
        await resumeAllAgents(runCommandForAgentSync);
      } else {
        await haltAllAgents(runCommandForAgentSync);
      }
    } catch (error) {
      Alert.alert(t('sidebar.agent_update_failed_title'), String((error as Error)?.message || error));
    }
  }, [runCommandForAgentSync, t]);

  // Memory button target: open (or focus) the Memory Workbench pane for the
  // agent — replaces the old truncated showMemoryList Alert (20 notes / 160
  // chars, no edit/delete/search). Mirrors the Edit button's addPane+focusSlot
  // pattern below; the agent target flows through agent-store's transient
  // memoryWorkbenchAgentId, which MemoryWorkbenchPane subscribes to.
  const openMemoryWorkbench = React.useCallback((agent: Agent) => {
    useAgentStore.getState().setMemoryWorkbenchAgentId(agent.id);
    const multiPane = useMultiPaneStore.getState();
    let slot = multiPane.slots.find((s) => s?.tab === 'memory-workbench') ?? null;
    if (slot) {
      const slotIndex = multiPane.slots.findIndex((s) => s?.id === slot!.id);
      if (slotIndex >= 0) multiPane.focusSlot(slotIndex as SlotIndex);
      usePaneStore.getState().setFocusedPane(slot.id);
      return;
    }
    if (multiPane.addPane('memory-workbench') !== null) return;
    const next = useMultiPaneStore.getState();
    slot = next.slots[next.focusedSlot];
    if (slot) usePaneStore.getState().setFocusedPane(slot.id);
  }, []);

  // "Grok Bot"-style named-teammate threads (2026-09-20): open (or focus, if
  // already open) an AI pane pinned to this agent's OWN persistent chat
  // thread — distinct from the "edit" button's plain, unscoped 'ai' pane
  // above, which is why this does NOT reuse "any ai pane" the way that one
  // does. The agent id travels through lib/agent-thread-selection.ts (a
  // per-leafId map, unlike agent-runs-selection.ts's single global
  // selection, since more than one agent thread can be open at once), set
  // BEFORE addPane so a pane that mounts immediately still reads the right
  // agent — same ordering reasoning as openAgentRunsPane below.
  // Shared with the MONITOR pane's approval strip (lib/agent-thread-open.ts).
  const openAgentThread = React.useCallback((agent: Agent) => {
    openAgentChatThread(agent.id);
  }, []);

  // Open the Agent Runs pane scoped to one agent. Mirrors the Edit button's
  // reuse-or-add-then-focus pattern below, but for the 'agent-runs' tab.
  // The agent id travels through lib/agent-runs-selection.ts rather than the
  // slot itself, because hooks/use-multi-pane.ts's Slot carries no general
  // per-pane metadata (only `sessionId`, terminal-only) — see that module's
  // own doc comment. The selection is set BEFORE addPane so a pane that
  // mounts immediately still reads the right agent.
  const openAgentRunsPane = React.useCallback((agentId: string) => {
    selectRunAgent(agentId);
    const multiPane = useMultiPaneStore.getState();
    let runsSlot = multiPane.slots.find((slot) => slot?.tab === 'agent-runs') ?? null;
    if (runsSlot) {
      const slotIndex = multiPane.slots.findIndex((slot) => slot?.id === runsSlot!.id);
      if (slotIndex >= 0) multiPane.focusSlot(slotIndex as SlotIndex);
      usePaneStore.getState().setFocusedPane(runsSlot.id);
      return;
    }
    if (multiPane.addPane('agent-runs') !== null) return;
    const next = useMultiPaneStore.getState();
    runsSlot = next.slots[next.focusedSlot];
    if (runsSlot) usePaneStore.getState().setFocusedPane(runsSlot.id);
  }, []);

  // Tap an agent row → full detail popup (the row only has room for the name).
  const showAgentDetail = React.useCallback(async (agent: Agent) => {
    const runHistory = useAgentStore.getState().getRunHistory(agent.id);
    // 'off' | 'standard' | 'all' — read from the Keystore entry only.
    const runWithoutApproval: RunWithoutApprovalSetting = await getRunWithoutApprovalSetting(agent).catch(() => 'off' as const);
    const lastLog = runHistory.at(-1);
    // Foreground escalation writes one log per attempt. If Gemini fails and
    // Codex succeeds seconds later, looking only at `lastLog` hides the exact
    // Gemini HTTP diagnosis this popup is meant to expose. Restrict this to a
    // five-minute window before the final attempt so an unrelated old failure
    // is never presented as part of today's successful run.
    const recentPriorFailure = lastLog
      ? runHistory
          .slice(0, -1)
          .reverse()
          .find((log) =>
            (log.status === 'error' || log.status === 'unavailable') &&
            Boolean(log.errorMessage) &&
            lastLog.timestamp >= log.timestamp &&
            lastLog.timestamp - log.timestamp <= 5 * 60 * 1000)
      : undefined;
    const routeDecision = lastLog?.routeDecision;
    const routeDetail = routeDecision
      ? [
          `${t('sidebar.agent_route')}: ${routeDecision.route} / ${routeDecision.toolLabel}`,
          `${t('sidebar.agent_route_guard')}: ${routeDecision.guard}`,
          routeDecision.keyword ? `${t('sidebar.agent_route_keyword')}: ${routeDecision.keyword}` : null,
          routeDecision.secretKinds?.length
            ? `${t('sidebar.agent_route_secret')}: ${routeDecision.secretKinds.join(', ')}`
            : null,
          routeDecision.noCloudFallback ? t('sidebar.agent_route_no_cloud') : null,
          routeDecision.score
            ? `${t('sidebar.agent_route_score', { confidence: Math.round(routeDecision.score.confidence * 100) })}: ${routeDecision.score.candidates.map((c) => `${c.toolType} ${c.score}`).join(', ')}`
            : null,
          `${t('sidebar.agent_route_why')}: ${routeDecision.why}`,
        ].filter(Boolean).join('\n')
      : '';
    // Memory is best-effort: a read failure must not block the detail popup.
    // MEMORY-001 Step 5 (strangler, flag-gated): once MEMORY_ENABLED, agent
    // facts/results are written into the MemoryStore (agent-manager's Step 4),
    // not new G2 .md files — reading G2 here would show a list that stops
    // growing. activateMemoryList returns null (not []) on internal failure,
    // so a genuine "no memory yet" and "the store errored" are distinguished:
    // only the latter falls back to G2.
    let memoryNotes: MemoryNote[] = [];
    try {
      if (MEMORY_ENABLED) {
        const activated = await activateMemoryList(agent.id);
        memoryNotes = activated ?? (await readMemoryNotes(agent.id));
      } else {
        memoryNotes = await readMemoryNotes(agent.id);
      }
    } catch {
      memoryNotes = [];
    }
    // One-shot lifecycle (lib/agent-oneshot.ts): pending / done / missed.
    // Done & missed one-shots are retired (enabled=false), so the "next run"
    // and "missed run" lines below naturally skip them; a still-pending one
    // shows its single fire time as "next run".
    const oneShot = oneShotState(agent, Date.now());
    const meta = [
      humanizeAgentSchedule(agent, locale) ?? t('sidebar.agent_manual'),
      agent.action?.type ?? 'draft',
      toolChoiceToLabel(agent.tool),
      agent.autonomous ? t('sidebar.agent_autonomous') : null,
      agent.enabled || oneShot === 'done' || oneShot === 'missed' ? null : t('sidebar.agent_paused'),
      agentApprovalLabel(agent),
      // The per-agent "承認なしで実行" option changes what "approval
      // required" means for this agent — say which state it is in.
      t(runWithoutApproval === 'all'
        ? 'sidebar.agent_run_without_approval_state_all'
        : runWithoutApproval === 'standard'
          ? 'sidebar.agent_run_without_approval_state_on'
          : 'sidebar.agent_run_without_approval_state_off'),
    ].filter(Boolean).join(' · ');
    // Phase 4: when the agent is multi-step, show the planned chain; and if the
    // last run was orchestrated, show each step's status. Phase 5: a step may
    // pin a concrete tool — normalizeSteps handles both the legacy plain-string
    // shape and the { instruction, tool? } shape, and surfacing the pinned
    // tool's label here is the transparency a later "no per-run approval by
    // default" policy needs (the user can see up front which steps skip
    // auto-routing and which backend they'll actually use).
    const plannedSteps = normalizeSteps(agent.orchestration);
    // Fan-out subtasks (2026-08-13): a branch of a parallel group is marked
    // with a language-neutral "∥<group>" suffix (planned steps use
    // planParallelGroups so only EFFECTIVE branches are marked — a marker
    // severed by the final-step/cap/singleton rules shows nothing, matching
    // what will actually run; run-log steps carry the effective group the
    // executor recorded). Deliberately minimal — no new i18n keys.
    const plannedGroups = planParallelGroups(plannedSteps);
    const stepDetail = lastLog?.steps?.length
      ? `${t('sidebar.agent_steps', { count: lastLog.steps.length })}\n${lastLog.steps
          .map((s) => `  ${s.index + 1}. [${s.status}] ${s.instruction.slice(0, 60)}${s.parallelGroup ? ` ∥${s.parallelGroup}` : ''}`)
          .join('\n')}`
      : plannedSteps.length >= 2
      ? `${t('sidebar.agent_steps', { count: plannedSteps.length })}\n${plannedSteps
          .map((s, i) => `  ${i + 1}. ${s.instruction.slice(0, 60)}${s.tool ? ` (${toolChoiceToLabel(s.tool)})` : ''}${plannedGroups.group[i] ? ` ∥${plannedGroups.group[i]}` : ''}`)
          .join('\n')}`
      : '';
    // Reliability block (proof-of-execution): next scheduled run, last run (time ·
    // status · duration · error), and a MISSED-RUN warning when a scheduled fire was
    // due but never recorded a run — the trust signal that surfaces OEM/Doze kills
    // ("it silently didn't fire") instead of letting them pass unnoticed.
    const relLines: string[] = [];
    // Task C: hoisted out of the `if (lastLog)` block below so the buttons
    // array (which closes over it, outside that block's narrowing) gets a
    // plain `string | undefined` instead of re-deriving it unsafely.
    // agentRunOpenPath: shared with the completion notices; for a multi-step
    // run the aggregate log now carries the final step's savedPath too.
    const savedPath: string | undefined = agentRunOpenPath(lastLog);
    if (agent.schedule && agent.enabled && (oneShot === null || oneShot === 'pending')) {
      relLines.push(`${t('sidebar.agent_next_run')}: ${formatWhen(nextTriggerMs(agent.schedule, agent.startNotBefore))}`);
    }
    if (lastLog) {
      const dur = lastLog.durationMs ? ` · ${Math.round(lastLog.durationMs / 1000)}s` : '';
      relLines.push(`${t('sidebar.agent_last_run')}: ${formatWhen(lastLog.timestamp)} · ${lastLog.status}${dur}`);
      if ((lastLog.status === 'error' || lastLog.status === 'unavailable') && lastLog.errorMessage) {
        relLines.push(`${t('sidebar.agent_last_error')}: ${lastLog.errorMessage.slice(0, 160)}`);
      } else if (lastLog.outputPreview) {
        relLines.push(`— ${lastLog.outputPreview.slice(0, 120)}`);
      }
      if (recentPriorFailure?.errorMessage) {
        relLines.push(
          `${t('sidebar.agent_last_error')} (${recentPriorFailure.toolUsed}): ${recentPriorFailure.errorMessage.slice(0, 160)}`,
        );
      }
      // Task C (Fable5 UX consultation, 2026-07-21): agent-executor.ts now
      // records the resolved primary destination for a successful draft
      // save into the run log — surface it here so "where did it go" is
      // answerable from the detail popup, not just the completion toast.
      if (lastLog.savedPath) {
        relLines.push(t('sidebar.agent_saved_path', { path: lastLog.savedPath }));
      }
    } else {
      relLines.push(t('sidebar.agent_never_run'));
    }
    if (agent.schedule && agent.enabled) {
      const lastActual = agent.lastRun ?? lastLog?.timestamp ?? agent.createdAt;
      const { missed, expectedAt } = isScheduleMissed(agent.schedule, lastActual, agent.createdAt, Date.now(), MISSED_RUN_GRACE_MS, agent.startNotBefore);
      if (missed && expectedAt != null) {
        relLines.push(`⚠ ${t('sidebar.agent_missed_run', { when: formatWhen(expectedAt) })}`);
      }
    }
    // P1-B (2026-07-15 scheduling-reliability audit): exact-alarm special
    // access can be revoked at any time AFTER registration (the user backs
    // out of the grant in Settings, or an OEM resets it) — surface a LATER
    // revocation here too, not just the one-time registration-time nudge, so
    // a silent downgrade to a drifting inexact alarm is never invisible.
    // Best-effort: a native round-trip failure must not block the popup.
    if (agent.schedule && agent.enabled) {
      try {
        const exactAlarmGranted = await TerminalEmulator.canScheduleExactAlarms();
        if (!exactAlarmGranted) {
          relLines.push(`⚠ ${t('sidebar.agent_exact_alarm_missing')}`);
        }
      } catch {
        // ignore — health indicator only, never blocks the detail popup
      }
    }
    const reliability = relLines.join('\n');
    // Agent contract view (Fable5 + Codex, 2026-08-29): this used to be a
    // single Alert.alert body string plus a button array Android's native
    // AlertDialog silently truncates to 3 (see the long comment trail that
    // used to live here, most recently 2026-07-23 — preserved in git
    // history). Both reviewers independently flagged the same gap: an
    // agent's task/authority/reliability/steps/routing should read as
    // labeled sections on one screen, and every action (Run Now / Pause /
    // Edit / Runs / Memory / Open path) should be reachable, not just
    // whichever three RN happens to keep on Android. All of the DATA
    // collection above this point (run history, memory notes, route
    // decision, missed-run detection, exact-alarm health) is UNCHANGED —
    // only the display target changed, from Alert.alert to AgentDetailModal.
    const sections: AgentDetailData['sections'] = [
      { key: 'task', titleKey: 'agent_detail.task', text: (agent.prompt || agent.description || '').trim() },
      { key: 'contract', titleKey: 'agent_detail.contract', text: meta },
      { key: 'reliability', titleKey: 'agent_detail.reliability', text: reliability },
      { key: 'memory', titleKey: 'agent_detail.memory', text: t('sidebar.agent_memory_title', { count: memoryNotes.length }) },
      { key: 'steps', titleKey: 'agent_detail.steps', text: stepDetail },
      { key: 'routing', titleKey: 'agent_detail.routing', text: routeDetail },
      // "承認なしで実行" — Keystore-backed SecureStore only (never the agent
      // JSON a run could rewrite); see lib/agent-run-without-approval.ts.
      {
        key: 'run-without-approval',
        titleKey: 'agent_detail.run_without_approval',
        text: [
          t(runWithoutApproval === 'all'
            ? 'agent_detail.run_without_approval_all'
            : runWithoutApproval === 'standard'
              ? 'agent_detail.run_without_approval_on'
              : 'agent_detail.run_without_approval_off'),
          runWithoutApprovalAllAllowedFor(agent) ? null : t('agent_detail.run_without_approval_all_unavailable'),
        ].filter(Boolean).join('\n'),
      },
    ];
    // One button per level the agent is NOT at (OFF / 標準 / すべて): the popup
    // closes on a press, so a single cycling toggle would hide the choice.
    const runWithoutApprovalLevels: Array<{ level: RunWithoutApprovalSetting; labelKey: string; lineKey: string }> = [
      { level: 'off', labelKey: 'sidebar.agent_run_without_approval_disable', lineKey: 'agent_run_without_approval.disabled_line' },
      { level: 'standard', labelKey: 'sidebar.agent_run_without_approval_enable', lineKey: 'agent_run_without_approval.enabled_line' },
      { level: 'all', labelKey: 'sidebar.agent_run_without_approval_enable_all', lineKey: 'agent_run_without_approval.enabled_all_line' },
    ];
    // Security review H2: an agent that reads web / untrusted input never
    // gets the "all" level (the writer and the runtime refuse it too).
    const allLevelAllowed = runWithoutApprovalAllAllowedFor(agent);
    const runWithoutApprovalButtons: AgentDetailData['buttons'] = runWithoutApprovalLevels
      .filter((option) => option.level !== runWithoutApproval && (option.level !== 'all' || allLevelAllowed))
      .map((option) => ({
        key: `run-without-approval-${option.level}`,
        labelKey: option.labelKey,
        onPress: () => {
          void setRunWithoutApproval(agent, option.level, 'detail')
            .then(() => postRunWithoutApprovalAuditLine(agent.id, t(option.lineKey)))
            .catch((error) => Alert.alert(t('sidebar.agent_update_failed_title'), error instanceof Error ? error.message : String(error)));
        },
      }));
    const buttons: AgentDetailData['buttons'] = [
      { key: 'run', labelKey: 'sidebar.agent_run_now', onPress: () => void handleRunScheduledAgent(agent.id, agent.name) },
      { key: 'pause', labelKey: agent.enabled ? 'sidebar.agent_pause' : 'sidebar.agent_resume', onPress: () => void handleTogglePause(agent) },
      { key: 'edit', labelKey: 'common.edit', onPress: () => {
        const multiPane = useMultiPaneStore.getState();
        let aiSlot = multiPane.slots.find((slot) => slot?.tab === 'ai') ?? null;
        if (aiSlot) {
          const slotIndex = multiPane.slots.findIndex((slot) => slot?.id === aiSlot!.id);
          if (slotIndex >= 0) multiPane.focusSlot(slotIndex as SlotIndex);
          usePaneStore.getState().setFocusedPane(aiSlot.id);
        } else {
          if (multiPane.addPane('ai') !== null) return;
          const next = useMultiPaneStore.getState();
          aiSlot = next.slots[next.focusedSlot];
        }
        if (!aiSlot) return;
        const draft = agentToParsedAgentDraft(agent);
        const now = Date.now();
        const messageId = `agent-edit-${now.toString(36)}`;
        const chatStore = useAIPaneStore.getState();
        chatStore.addMessage(aiSlot.id, {
          id: messageId,
          role: 'assistant',
          content: summarizeAgentDraftAsText(draft, undefined, true, { cloudConsent: useSettingsStore.getState().settings.autonomousCloudConsent ?? false }),
          timestamp: now,
          agentDraft: draft,
          agentChatConfirm: true,
          // bug #157 fix: carry editingAgentId on the message itself too (not
          // just the pendingAgentSession below), so a later, unrelated
          // presentDraftForConfirmation call that overwrites this pane's
          // single-slot pendingAgentSession can never strip this bubble's own
          // edit-vs-create identity — see ChatMessage.editingAgentId's doc
          // comment (store/types.ts).
          editingAgentId: agent.id,
        });
        chatStore.setPendingAgentSession(aiSlot.id, {
          draft,
          editingAgentId: agent.id,
          phase: 'await-confirm',
          attemptCounts: {},
          hasAssumptions: hasDraftAssumptions(draft),
          createdAt: now,
          messageId,
        });
      } },
      { key: 'chat', labelKey: 'sidebar.agent_chat', onPress: () => openAgentThread(agent) },
      ...runWithoutApprovalButtons,
      ...(runHistory.length
        ? [{ key: 'runs', labelKey: 'sidebar.agent_view_runs', onPress: () => openAgentRunsPane(agent.id) }]
        : []),
      ...(memoryNotes.length
        ? [{ key: 'memory-view', labelKey: 'sidebar.agent_memory_view', onPress: () => openMemoryWorkbench(agent) }]
        : []),
      ...(savedPath
        ? [{ key: 'open-path', labelKey: 'sidebar.agent_saved_path_open', onPress: () => void openFile(savedPath) }]
        : []),
    ];
    setAgentDetailData({ agentName: agent.name, sections, buttons });
  }, [t, locale, handleRunScheduledAgent, handleTogglePause, openMemoryWorkbench, agentApprovalLabel, openAgentRunsPane, openAgentThread]);

  const persistAgentUpdate = React.useCallback(async (agent: Agent, partial: Partial<Agent>) => {
    const updated = { ...agent, ...partial };
    useAgentStore.getState().updateAgent(agent.id, partial);
    try {
      await installAgent(updated, runCommandForAgentSync);
    } catch (error) {
      const rollback: Partial<Agent> = {};
      for (const key of Object.keys(partial) as (keyof Agent)[]) {
        (rollback as any)[key] = agent[key];
      }
      useAgentStore.getState().updateAgent(agent.id, rollback);
      Alert.alert(t('sidebar.agent_update_failed_title'), error instanceof Error ? error.message : String(error));
    }
  }, [runCommandForAgentSync, t]);

  const applyAutonomousMode = React.useCallback(async (agent: Agent, enabled: boolean, forceCodex = false) => {
    const nextTool: ToolChoice = forceCodex ? { type: 'cli', cli: 'codex' } : agent.tool;
    await persistAgentUpdate(agent, {
      autonomous: enabled || undefined,
      autonomyLevel: enabled ? (agent.autonomyLevel ?? 'L2') : undefined,
      tool: nextTool,
    });
  }, [persistAgentUpdate]);

  const handleToggleAutonomous = React.useCallback((agent: Agent) => {
    const enabled = !agent.autonomous;
    if (!enabled) {
      void applyAutonomousMode(agent, false);
      return;
    }

    if (isUiAutonomousTool(agent.tool)) {
      void applyAutonomousMode(agent, true);
      return;
    }

    Alert.alert(
      t('sidebar.autonomous_tool_restricted_title'),
      t('sidebar.autonomous_tool_restricted_body', { tool: toolChoiceToLabel(agent.tool) }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('sidebar.autonomous_use_codex'),
          onPress: () => void applyAutonomousMode(agent, true, true),
        },
      ],
    );
  }, [applyAutonomousMode, t]);

  // Bug fix (2026-08-10 code-audit finding, docs/superpowers/DEFERRED.md): a
  // full agent row (history/memory/run/pause/AUTO/delete, 6 Pressables) left
  // taskInfo — the ONLY entry point to showAgentDetail — with ~0px of visible
  // width on a narrow device, collapsing its accessibility node. The previous
  // session's hitSlop widening (taskInfo + its neighbors) only expanded the
  // TOUCHABLE area, not the underlying layout, so it didn't fix this. Real
  // fix: keep only the highest-frequency actions (run / pause / delete)
  // inline, and move the two auxiliary, less-frequent actions (history,
  // memory) plus the AUTO toggle behind a single "⋯" overflow button —
  // shrinking the row from 6 action Pressables to 4 (3 inline + 1 overflow)
  // recovers real width for taskInfo. No action is removed, only relocated;
  // every accessibilityLabel below is carried over unchanged from the row.
  //
  // Alert.alert is the existing app-wide pattern for this kind of simple
  // action menu (showAgentDetail / showSkillDetail above already use it), and
  // Android's native AlertDialog only ever renders 3 buttons (see the
  // slice(0, 3) comment in showAgentDetail) — this menu is deliberately
  // capped at exactly 3 entries (history is conditional on run history
  // existing; memory + the AUTO toggle are always present), so unlike
  // showAgentDetail it never needs truncation.
  const showAgentActionsMenu = React.useCallback((agent: Agent) => {
    const actionHandlers: Record<AgentOverflowMenuActionSpec['key'], () => void> = {
      history: () => openAgentRunsPane(agent.id),
      memory: () => openMemoryWorkbench(agent),
      autonomous: () => handleToggleAutonomous(agent),
    };
    const buttons = buildAgentOverflowMenuActions({
      hasHistory: (agentRunHistory[agent.id]?.length ?? 0) > 0,
      autonomous: !!agent.autonomous,
      allowAutonomous: !isLocalPlanAgent(agent),
    }).map((spec) => ({ text: t(spec.textKey), onPress: actionHandlers[spec.key] }));
    Alert.alert(
      agent.name,
      t('sidebar.agent_more_actions_subtitle'),
      buttons,
      // Same rationale as showAgentDetail below: omit an explicit Close
      // button (Android's 3-slot AlertDialog cap would just push it off
      // anyway) and rely on cancelable:true for tap-outside/Back dismissal —
      // RN defaults Android Alert.alert to non-dismissible unless this is
      // passed explicitly.
      { cancelable: true },
    );
  }, [agentRunHistory, t, openAgentRunsPane, openMemoryWorkbench, handleToggleAutonomous]);

  useEffect(() => {
    let cancelled = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    let startTimer: ReturnType<typeof setTimeout> | null = null;
    const becameVisible = agentsSectionOpen && !wasAgentsSectionOpenRef.current;
    wasAgentsSectionOpenRef.current = agentsSectionOpen;
    const pollIntervalMs = agentsSectionOpen
      ? AGENT_RUNNING_POLL_INTERVAL_MS
      : AGENT_RUNNING_BACKGROUND_POLL_INTERVAL_MS;
    const refreshIfMounted = async () => {
      if (!cancelled) await refreshRunningAgents();
    };
    const stopPolling = () => {
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      if (interval) { clearInterval(interval); interval = null; }
    };
    const startPolling = (immediate: boolean) => {
      if (!shouldPollRunningAgents) return;
      if (startTimer || interval) return;
      const remainingDelay = Math.max(
        0,
        AGENT_RUNNING_POLL_START_DELAY_MS - (Date.now() - mountedAtRef.current),
      );
      startTimer = setTimeout(() => {
        startTimer = null;
        if (cancelled || AppState.currentState !== 'active') return;
        void refreshIfMounted();
        interval = setInterval(refreshIfMounted, pollIntervalMs);
      }, immediate ? 0 : remainingDelay);
    };

    startPolling(becameVisible || pendingAgentCount > 0);
    const sub = AppState.addEventListener('change', (state) => {
      // A foreground transition supersedes any pending mount delay.
      stopPolling();
      if (state === 'active') startPolling(true);
    });
    return () => {
      cancelled = true;
      stopPolling();
      sub.remove();
    };
  }, [agents.length, agentsSectionOpen, pendingAgentCount, refreshRunningAgents, shouldPollRunningAgents]);

  // Task D: react to AgentBar's RunningAgentsChip tap (sidebar-store's
  // requestFocusRunningAgents() already force-opens TASKS and bumps this
  // counter — the store action's own doc comment names this exact effect as
  // its intended, previously-missing consumer). Skip the value present at
  // mount so opening the app never triggers a spurious scroll/flash.
  const focusRunningAgentsRequestId = useSidebarStore((s) => s.focusRunningAgentsRequestId);
  const focusRunningAgentsMountedRef = React.useRef(false);
  React.useEffect(() => {
    if (!focusRunningAgentsMountedRef.current) {
      focusRunningAgentsMountedRef.current = true;
      return;
    }
    scrollRef.current?.scrollTo({ y: 0, animated: !runningHighlightReduceMotion });
    if (runningHighlightReduceMotion) return; // static — no flash, matches AgentBar's chip dot
    runningHighlightOpacity.value = withSequence(
      withTiming(0.35, { duration: 180, easing: Easing.out(Easing.cubic) }),
      withTiming(0, { duration: 700, easing: Easing.in(Easing.cubic) }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRunningAgentsRequestId]);

  const runningAgents = agents.filter((a) => runningAgentIds.has(a.id) || pendingAgentIds.has(a.id));

  // Task B: RUNNING sub-section rows — only agents confirmed live via the
  // `kill -0` lock check (not merely pending/optimistic), each paired with
  // its batched detail from refreshRunningAgents. Recomputed every render
  // (cheap: at most a handful of agents), so it stays in sync with both the
  // poll tick and the 15s/60s interval without extra memoization machinery.
  const runningSectionRows = Array.from(runningAgentIds).map((id) => {
    const agent = agents.find((a) => a.id === id);
    const detail = runningAgentDetails[id];
    const now = Date.now();
    const lockElapsedMs = detail?.lockMtimeMs != null ? Math.max(0, now - detail.lockMtimeMs) : null;
    const currentStep = detail?.currentStep ?? null;
    const stepElapsedMs = currentStep ? Math.max(0, now - currentStep.startedAtMs) : null;
    const stallReferenceMs = stepElapsedMs ?? lockElapsedMs ?? 0;
    const stallThresholdMs = currentStep
      ? RUNNING_STALL_THRESHOLD_WITH_MARKER_MS
      : RUNNING_STALL_THRESHOLD_NO_MARKER_MS;
    const stalled = stallReferenceMs > stallThresholdMs;
    const displayElapsedMs = runningDisplayElapsedMs(
      now,
      detail?.chainStartedAtMs ?? null,
      detail?.lockMtimeMs ?? null,
      currentStep?.startedAtMs ?? null,
    );
    return { id, agent, currentStep, displayElapsedMs, stalled };
  });

  // Drawer is a bit wider than the docked 156dp column (it overlays the
  // panes instead of squeezing them), capped to leave a tap-outside strip.
  const drawerWidth = Math.round(Math.max(S.sidebarWidth, Math.min(260, deviceLayout.width * 0.78)));
  const targetWidth = isDrawer
    ? (mode === 'expanded' ? drawerWidth : WIDTH_HIDDEN)
    : mode === 'expanded' ? S.sidebarWidth : mode === 'icons' ? WIDTH_ICONS : WIDTH_HIDDEN;

  const animatedStyle = useAnimatedStyle(() => ({
    width: withTiming(targetWidth, { duration: TIMING_MS }),
    overflow: 'hidden',
  }));

  const iconsOnly = mode === 'icons';

  function handleToggle() {
    if (isDrawer) {
      setDrawerOpen(false);
      return;
    }
    if (mode === 'expanded') setMode('icons');
    else setMode('expanded');
  }

  const drawerVisible = isDrawer && drawerOpen;

  // Leaving the non-wide layout (unfold) drops any open drawer so it can't
  // resurrect the next time the device folds.
  useEffect(() => {
    if (!isDrawer && drawerOpen) setDrawerOpen(false);
  }, [isDrawer, drawerOpen, setDrawerOpen]);

  // Drawer: hardware back closes it.
  useEffect(() => {
    if (!drawerVisible) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setDrawerOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [drawerVisible, setDrawerOpen]);

  // Drawer: close once the user has picked something — a pane switch /
  // add / file open (multi-pane slots or focus), a session switch, or a
  // repository selection. Accordion toggles don't touch these, so browsing
  // the drawer keeps it open.
  useEffect(() => {
    if (!drawerVisible) return;
    const close = () => useSidebarStore.getState().setDrawerOpen(false);
    const unsubPanes = useMultiPaneStore.subscribe((s, prev) => {
      if (s.slots !== prev.slots || s.focusedSlot !== prev.focusedSlot || s.maximizedSlot !== prev.maximizedSlot) close();
    });
    const unsubTerm = useTerminalStore.subscribe((s, prev) => {
      if (s.activeSessionId !== prev.activeSessionId) close();
    });
    const unsubRepo = useSidebarStore.subscribe((s, prev) => {
      if (s.activeRepoPath !== prev.activeRepoPath) close();
    });
    return () => {
      unsubPanes();
      unsubTerm();
      unsubRepo();
    };
  }, [drawerVisible]);

  // usePanelBackground MUST be called before any early return to satisfy
  // Rules of Hooks. It picks up wallpaper state from cosmetic-store and
  // returns either the solid C.bgSidebar or a half-alpha variant when
  // the user has a wallpaper set.
  const sidebarBg = usePanelBackground(C.bgSidebar);

  if (mode === 'hidden') return null;

  const panel = (
    <Animated.View
      style={[
        styles.container,
        animatedStyle,
        drawerVisible && styles.drawerPanel,
        { backgroundColor: drawerVisible ? C.bgSidebar : sidebarBg, borderRightColor: C.border },
      ]}
    >
      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* TASKS */}
        <SidebarSection
          title={t('sidebar.tasks')}
          icon="task-alt"
          isOpen={openSections.tasks}
          onToggle={() => toggleSection('tasks')}
          badge={runningAgents.length}
          iconsOnly={iconsOnly}
        >
          <View style={styles.agentsSubheaderRow}>
            <Text style={styles.tasksSubheader}>{t('sidebar.agents')}</Text>
            <View style={styles.agentsSubheaderActions}>
              <Pressable
                onPress={() => setLocalPlanOpen(true)}
                hitSlop={6}
                style={styles.agentHelpBtn}
                accessibilityRole="button"
                accessibilityLabel={t('agents.local_plan_create')}
              >
                <MaterialIcons name="add" size={16} color={C.text1} />
              </Pressable>
              <Pressable
                onPress={() => setAgentCapabilitiesVisible(true)}
                hitSlop={8}
                style={styles.agentHelpBtn}
                accessibilityRole="button"
                accessibilityLabel={t('sidebar.agent_capabilities_a11y')}
              >
                <MaterialIcons name="help-outline" size={12} color={C.text2} />
              </Pressable>
              {/* 2026-07-24 on-device finding: this was gated on agents.length > 0
                  only, so once the global halt flag was set (e.g. from a prior
                  session) and every agent was later deleted, the RESUME control
                  vanished entirely — the halt sentinel (lib/agent-manager.ts's
                  haltSentinelPath) persists independently of the agent list, so
                  a halted-with-zero-agents state had NO way back through this
                  UI. Show the pill whenever there's something to stop OR
                  something to resume. */}
              {(agents.length > 0 || agentsHalted) && (
                <Pressable
                  onPress={() => void handleToggleHalt()}
                  hitSlop={8}
                  style={[styles.agentModePill, styles.agentHaltPillBase, agentsHalted && styles.agentHaltPillOn]}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: agentsHalted }}
                  accessibilityLabel={t(agentsHalted ? 'sidebar.resume_all_a11y' : 'sidebar.stop_all_a11y')}
                >
                  <MaterialIcons
                    name={agentsHalted ? 'play-arrow' : 'stop'}
                    size={11}
                    color={agentsHalted ? C.bgDeep : C.errorText}
                  />
                  <Text style={[styles.agentModeText, agentsHalted && styles.agentHaltTextOn]}>
                    {t(agentsHalted ? 'sidebar.resume_all' : 'sidebar.stop_all')}
                  </Text>
                </Pressable>
              )}
            </View>
          </View>

          {/* RUNNING — Task B (Fable5 UX consultation, 2026-07-21). Distinct
              sub-section above the full agent list, only when at least one
              agent currently holds a live lock. Wrapped in an Animated
              highlight overlay that Task D's focusRunningAgentsRequestId
              effect flashes when the AgentBar chip is tapped. */}
          {runningSectionRows.length > 0 && (
            <View style={styles.runningSectionWrap}>
              <Animated.View
                pointerEvents="none"
                style={[styles.runningSectionHighlightOverlay, runningHighlightStyle, { backgroundColor: C.accent }]}
              />
              <Text style={styles.tasksSubheader}>{t('sidebar.running')}</Text>
              {runningSectionRows.map(({ id, agent, currentStep, displayElapsedMs, stalled }) => {
                const name = (agent?.name || id).toUpperCase();
                const elapsed = formatElapsedMs(displayElapsedMs);
                const metaText = stalled
                  ? t('sidebar.agent_running_stalled', { elapsed })
                  : currentStep
                  ? t('sidebar.agent_running_step', { step: currentStep.step, total: currentStep.total, tool: currentStep.tool, elapsed })
                  : t('sidebar.agent_running_plain', { elapsed });
                return (
                  <View
                    key={`running-${id}`}
                    style={[styles.taskRow, styles.agentRow, styles.runningRow, stalled && styles.runningRowStalled]}
                  >
                    <View style={[styles.taskDot, { backgroundColor: stalled ? C.warning : C.accent }]} />
                    <View style={styles.taskInfo}>
                      <Text style={styles.taskName} numberOfLines={1}>{name}</Text>
                      <Text
                        style={[styles.taskMeta, stalled && styles.runningMetaStalled]}
                        numberOfLines={1}
                      >
                        {metaText}
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => void handleStopRunningAgent(id, agent?.name || id)}
                      hitSlop={8}
                      style={[styles.runningStopBtn, stalled && styles.runningStopBtnStalled]}
                      accessibilityRole="button"
                      accessibilityLabel={t('sidebar.agent_stop_a11y', { name: agent?.name || id })}
                    >
                      <MaterialIcons name="stop" size={11} color={stalled ? C.bgDeep : C.errorText} />
                      <Text style={[styles.runningStopBtnText, stalled && styles.runningStopBtnTextStalled]}>
                        {t('sidebar.agent_stop')}
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
              <View style={styles.tasksSeparator} />
            </View>
          )}

          {agents.length > 0 && (
            <>
              {agents.map((agent) => (
                <View
                  key={`agent-${agent.id}`}
                  style={[styles.taskRow, styles.agentRow, (!agent.enabled || agentsHalted) && styles.agentRowDisabled]}
                >
                  <View style={[styles.taskDot, { backgroundColor: agent.autonomous ? C.accent : C.text3 }]} />
                  <Pressable
                    style={styles.taskInfo}
                    onPress={() => void showAgentDetail(agent)}
                    onLongPress={isLocalPlanAgent(agent) ? undefined : () => {
                      setNotifTriggerAgent(agent);
                      setNotifTriggerDraft(agent.notificationTrigger?.packageNames.join('\n') ?? '');
                      setNotifSendersDraft(agent.notificationTrigger?.authorizedSenders?.join('\n') ?? '');
                    }}
                    // 2026-08-09 on-device QA finding (docs/superpowers/DEFERRED.md):
                    // this is the ONLY entry point to showAgentDetail (Run Now /
                    // Pause / Edit / Delete, plus the guard-skip toast), but its
                    // visual width shrinks to as little as ~29px on a row with a
                    // full set of action icons (history/memory/run/pause/AUTO/
                    // delete) — every sibling icon already gets hitSlop={8} while
                    // this one had none. Expanding the TOUCHABLE area (not the
                    // visual layout) matches that existing pattern and gives a
                    // real fingertip the same tolerance the icon buttons already
                    // have, without risking a layout change no on-device
                    // screenshot could verify.
                    hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.agent_detail_a11y', { name: agent.name })}
                  >
                    <Text style={styles.taskName} numberOfLines={1}>
                      {agent.name || ''}
                    </Text>
                    <Text style={styles.taskMeta} numberOfLines={1}>
                      {agent.autonomous ? '⛓ ' : ''}{humanizeAgentSchedule(agent, locale) ?? t('sidebar.agent_manual')} · {agent.action?.type ?? 'draft'} · {agentApprovalLabel(agent)}
                    </Text>
                  </Pressable>
                  {/* 2026-08-10 bug-2 fix (docs/superpowers/DEFERRED.md, code-audit
                      finding): a full 6-Pressable action row (history/memory/run/
                      pause/AUTO/delete) collapsed taskInfo's visible width to ~0px
                      on narrow devices — the prior session's hitSlop widening only
                      expanded the TOUCHABLE area, not this structural crowding.
                      History, memory, and the AUTO toggle (the lower-frequency /
                      already-duplicated-elsewhere actions — history+memory both
                      also live in showAgentDetail's Alert.alert, and history is
                      itself conditional on a run existing) now live behind this
                      single "⋯" overflow button instead of 3 separate row icons,
                      shrinking the row to run/pause/delete + overflow. Nothing is
                      removed — showAgentActionsMenu (above, in this file) opens
                      an Alert.alert exposing all three, each with its own
                      accessibilityLabel carried over unchanged from the icon it
                      replaces (agent_view_runs_a11y is still reachable via the
                      menu; only its ROW icon is gone). This button is the one
                      immediately right of taskInfo now, so it inherits that same
                      left-hitSlop-vs-gap capping the history/memory icons used to
                      use, to keep a tap near taskInfo's right edge resolving to
                      taskInfo, not here. */}
                  <Pressable
                    onPress={() => showAgentActionsMenu(agent)}
                    hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
                    style={styles.tasksAction}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.agent_more_actions_a11y', { name: agent.name })}
                  >
                    <MaterialIcons name="more-vert" size={12} color={C.text2} />
                  </Pressable>
                  <Pressable
                    onPress={() => void handleRunScheduledAgent(agent.id, agent.name)}
                    disabled={pendingAgentIds.has(agent.id) || runningAgentIds.has(agent.id)}
                    hitSlop={8}
                    style={styles.tasksAction}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.run_agent_now_a11y', { name: agent.name })}
                  >
                    <MaterialIcons
                      name="play-arrow"
                      size={12}
                      color={pendingAgentIds.has(agent.id) || runningAgentIds.has(agent.id) ? C.text3 : C.accent}
                    />
                  </Pressable>
                  <Pressable
                    onPress={() => void handleTogglePause(agent)}
                    hitSlop={8}
                    style={styles.tasksAction}
                    accessibilityRole="button"
                    accessibilityLabel={
                      agent.enabled
                        ? t('sidebar.agent_pause_a11y', { name: agent.name })
                        : t('sidebar.agent_resume_a11y', { name: agent.name })
                    }
                  >
                    <MaterialIcons
                      name={agent.enabled ? 'pause-circle-outline' : 'play-circle-outline'}
                      size={12}
                      color={agent.enabled ? C.text2 : C.warning}
                    />
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      Alert.alert(
                        t('sidebar.delete_agent_title'),
                        t('sidebar.delete_agent_body', { name: agent.name }),
                        [
                          { text: t('common.cancel'), style: 'cancel' },
                          {
                            text: t('common.delete'),
                            style: 'destructive',
                            onPress: async () => {
                              // deleteAgent removes the store entry only on a
                              // confirmed on-disk delete; surface failures instead
                              // of dropping the row while the json survives (which
                              // would reappear on restart).
                              try {
                                await deleteAgent(agent.id);
                                void forgetRunWithoutApproval(agent.id).catch(() => undefined);
                              } catch (e) {
                                Alert.alert(t('sidebar.delete_agent_failed'), String(e));
                              }
                            },
                          },
                        ],
                      );
                    }}
                    hitSlop={8}
                    style={styles.tasksAction}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.delete_agent_a11y', { name: agent.name })}
                  >
                    <MaterialIcons name="delete-outline" size={12} color={C.text2} />
                  </Pressable>
                </View>
              ))}
            </>
          )}
          {agents.length === 0 && (
            <Text style={styles.tasksEmpty}>
              {t('sidebar.tasks_empty')}
            </Text>
          )}
        </SidebarSection>

        {/* SKILLS (Phase 2a) — reusable recipes distilled from successful runs. */}
        <SidebarSection
          title={t('sidebar.skills')}
          icon="auto-awesome"
          isOpen={openSections.skills ?? true}
          onToggle={() => toggleSection('skills')}
          badge={skills.length}
          iconsOnly={iconsOnly}
        >
          {skills.length > 0 ? (
            skills.map((skill) => (
              <View key={`skill-${skill.id}`} style={[styles.taskRow, styles.agentRow]}>
                <View style={[styles.taskDot, { backgroundColor: C.accent }]} />
                <Pressable
                  style={styles.taskInfo}
                  onPress={() => showSkillDetail(skill)}
                  accessibilityRole="button"
                  accessibilityLabel={t('sidebar.skill_detail_a11y', { name: skill.name })}
                >
                  <Text style={styles.taskName} numberOfLines={1}>{(skill.name || '').toUpperCase()}</Text>
                  <Text style={styles.taskMeta} numberOfLines={1}>
                    {t('sidebar.skill_uses', { count: skill.successCount })} · {skill.toolLabel}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleDeleteSkill(skill.id)}
                  hitSlop={8}
                  style={styles.tasksAction}
                  accessibilityRole="button"
                  accessibilityLabel={t('sidebar.skill_delete_a11y', { name: skill.name })}
                >
                  <MaterialIcons name="delete-outline" size={12} color={C.text2} />
                </Pressable>
              </View>
            ))
          ) : (
            <Text style={styles.tasksEmpty}>{t('sidebar.skill_empty')}</Text>
          )}
        </SidebarSection>

        {/* IMPORTED SKILLS (SKILL-001) — SKILL.md skills imported from local
            sources, gated by human quarantine review before becoming usable.
            Sibling to SKILLS (G3 distilled recipes) above — deliberately not
            merged, different provenance and life-cycle. */}
        <SidebarSection
          title={t('sidebar.imported_skills_title')}
          icon="verified"
          isOpen={openSections.importedSkills ?? false}
          onToggle={() => toggleSection('importedSkills')}
          badge={quarantinedSkills.length + importedSkills.length}
          iconsOnly={iconsOnly}
        >
          {quarantinedSkills.length === 0 && importedSkills.length === 0 ? (
            <Text style={styles.tasksEmpty}>{t('sidebar.imported_skills_empty')}</Text>
          ) : (
            <>
              {quarantinedSkills.map((skill) => (
                <View key={`quarantined-skill-${skill.name}`} style={[styles.taskRow, styles.agentRow]}>
                  <View style={[styles.taskDot, { backgroundColor: C.warning }]} />
                  <Pressable
                    style={styles.taskInfo}
                    onPress={() => void showImportedSkillDetail(skill, 'quarantined')}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.imported_skill_detail_a11y', { name: skill.name })}
                  >
                    <Text style={styles.taskName} numberOfLines={1}>{(skill.name || '').toUpperCase()}</Text>
                    <Text style={styles.taskMeta} numberOfLines={1}>
                      {truncateSkillDescription(skill.description)}
                    </Text>
                  </Pressable>
                </View>
              ))}
              {importedSkills.map((skill) => (
                <View key={`imported-skill-${skill.name}`} style={[styles.taskRow, styles.agentRow]}>
                  <View style={[styles.taskDot, { backgroundColor: C.accentGreen }]} />
                  <Pressable
                    style={styles.taskInfo}
                    onPress={() => void showImportedSkillDetail(skill, 'approved')}
                    accessibilityRole="button"
                    accessibilityLabel={t('sidebar.imported_skill_detail_a11y', { name: skill.name })}
                  >
                    <Text style={styles.taskName} numberOfLines={1}>{(skill.name || '').toUpperCase()}</Text>
                    <Text style={styles.taskMeta} numberOfLines={1}>
                      {truncateSkillDescription(skill.description)}
                    </Text>
                  </Pressable>
                </View>
              ))}
            </>
          )}
          {/* Import trigger — always rendered (including the empty state, so a
              first-time user has an obvious way to get started). Expands into
              an inline path input; validation + quarantine copy happen in
              lib/skill-import.ts's importSkillToQuarantine. */}
          {!skillImportOpen ? (
            <Pressable
              style={styles.addRow}
              onPress={() => setSkillImportOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={t('sidebar.skill_import_button')}
            >
              <Text style={[styles.addRowText, { color: C.accent }]}>{t('sidebar.skill_import_button')}</Text>
            </Pressable>
          ) : (
            <View style={styles.skillImportForm}>
              <TextInput
                style={styles.skillImportInput}
                value={skillImportPath}
                onChangeText={setSkillImportPath}
                placeholder={t('sidebar.skill_import_placeholder')}
                placeholderTextColor={C.text3}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                autoFocus
                editable={!skillImporting}
                onSubmitEditing={() => void handleImportSkill()}
              />
              {/* SAF alternative — no MANAGE_EXTERNAL_STORAGE needed, see
                  handlePickSkillFile above. Only handles a lone SKILL.md
                  (no companion asset files); the path input above still
                  covers folder-shaped skill bundles. */}
              <Pressable
                style={styles.skillImportPickRow}
                onPress={() => void handlePickSkillFile()}
                disabled={skillImporting}
                accessibilityRole="button"
                accessibilityLabel={t('sidebar.skill_import_pick_file_a11y')}
              >
                <MaterialIcons name="folder-open" size={13} color={C.accent} />
                <Text style={styles.skillImportPickText}>{t('sidebar.skill_import_pick_file')}</Text>
              </Pressable>
              <View style={styles.skillImportBtns}>
                <Pressable
                  style={styles.modalCancelBtn}
                  onPress={() => { setSkillImportPath(''); setSkillImportOpen(false); }}
                  disabled={skillImporting}
                >
                  <Text style={styles.modalCancelText}>{t('common.cancel')}</Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.modalAddBtn,
                    { backgroundColor: C.accent },
                    skillImporting && styles.agentRowDisabled,
                  ]}
                  onPress={() => void handleImportSkill()}
                  disabled={skillImporting}
                >
                  <Text style={styles.modalAddText}>
                    {skillImporting ? '…' : t('sidebar.skill_import_confirm')}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}
          {/* SKILL-002: curated catalog browse trigger — sibling to the
              path-based import row above, same section, different source.
              Opens a modal that fetches lib/skill-catalog.ts's manifest;
              tapping an entry there still lands in quarantine, same as
              path-based import. */}
          <Pressable
            style={styles.addRow}
            onPress={openCatalogModal}
            accessibilityRole="button"
            accessibilityLabel={t('sidebar.skill_catalog_browse_button')}
          >
            <Text style={[styles.addRowText, { color: C.accent }]}>{t('sidebar.skill_catalog_browse_button')}</Text>
          </Pressable>
        </SidebarSection>

        {/* Non-collapsible visual divider (Fable5 design consult, "一人の
            相棒" Phase 3, G2-P2) — everything below this point (Quick
            Launch through Profiles) is a developer/IDE concern; everything
            above (Tasks, Skills, Imported Skills) is companion-relevant.
            Purely a grouping label, same visual weight as the MY AGENTS/
            RUNNING subheaders above — no section is merged, hidden, or
            made harder to reach; each keeps its own independent
            open/closed state exactly as before. Hidden in icons-only mode
            like every other section label, since there's no room for text. */}
        {!iconsOnly && (
          <Text style={styles.sectionGroupDivider}>{t('sidebar.group_developer')}</Text>
        )}

        {/* QUICK LAUNCH — one-tap CLI shortcuts
            into a fresh Terminal pane. Sits between TASKS and REPOSITORIES
            so the most-used "I just want a REPL right now" affordance is
            top of the sidebar, mirroring Apple Superset's CLI launch row. */}
        <QuickLaunchSection
          isOpen={openSections.quickLaunch ?? false}
          onToggle={() => toggleSection('quickLaunch')}
          iconsOnly={iconsOnly}
        />

        <CodexSessionsSection
          isOpen={openSections.codexSessions ?? false}
          onToggle={() => toggleSection('codexSessions')}
          iconsOnly={iconsOnly}
        />

        {/* REPOSITORIES */}
        <SidebarSection
          title={t('sidebar.repositories')}
          icon="folder"
          isOpen={openSections.repos}
          onToggle={() => toggleSection('repos')}
          iconsOnly={iconsOnly}
        >
          {repoPaths.length === 0 ? (
            <Text style={styles.emptyRepoHint}>
              {t('sidebar.no_repositories')}
            </Text>
          ) : (
            repoPaths.map((p) => {
              const isActive = p === activeRepoPath;
              const name = p.replace(/^.*\//, '') || p;
              return (
                <Pressable
                  key={p}
                  style={[
                    styles.repoRow,
                    isActive && styles.repoRowActive,
                    isActive && {
                      backgroundColor: withAlpha(C.accent, 0.08),
                      borderLeftColor: C.accent,
                    },
                  ]}
                  onPress={() => openFolderInTree(p)}
                  onLongPress={() => {
                    Alert.alert(
                      t('sidebar.remove_repository_title'),
                      t('sidebar.remove_repository_body', { name }),
                      [
                        { text: t('common.cancel'), style: 'cancel' },
                        { text: t('common.remove'), style: 'destructive', onPress: () => removeRepo(p) },
                      ],
                    );
                  }}
                  delayLongPress={350}
                >
                  <View style={[styles.repoIcon, { backgroundColor: isActive ? C.accent : C.btnSecondaryBg }]}>
                    <MaterialIcons
                      name="folder"
                      size={10}
                      color={isActive ? C.bgDeep : C.text2}
                    />
                  </View>
                  <Text
                    style={[styles.repoName, { color: isActive ? C.accent : C.text2 }]}
                    numberOfLines={1}
                  >
                    {name.toUpperCase()}
                  </Text>
                  {isActive && (
                    <Text style={[styles.repoVersion, { color: C.accent }]}>V9.2</Text>
                  )}
                </Pressable>
              );
            })
          )}
          <Pressable
            style={styles.addRow}
            onPress={() => {
              setAddRepoOpenKey((k) => k + 1);
              setAddRepoVisible(true);
            }}
          >
            <Text style={[styles.addRowText, { color: C.accent }]}>{t('sidebar.add_repository')}</Text>
          </Pressable>
        </SidebarSection>

        {/* WORKTREES — parallel agent branches for the active repo (Phase 1).
            Lives directly under REPOSITORIES because it's a child concept: a
            worktree is always anchored to a specific repo. */}
        <WorktreesSection
          isOpen={openSections.worktrees}
          onToggle={() => toggleSection('worktrees')}
          iconsOnly={iconsOnly}
        />

        {/* FILE TREE */}
        <SidebarSection
          title={t('sidebar.file_tree')}
          icon="description"
          isOpen={openSections.files}
          onToggle={() => toggleSection('files')}
          iconsOnly={iconsOnly}
        >
          <FileTree />
        </SidebarSection>

        {/* DEVICE */}
        <SidebarSection
          title={t('sidebar.device')}
          icon="stay-current-portrait"
          isOpen={openSections.device}
          onToggle={() => toggleSection('device')}
          iconsOnly={iconsOnly}
        >
          {deviceFolders.map(({ label, path, icon }) => (
            <Pressable
              key={path}
              style={styles.deviceRow}
              onPress={() => openFolderInTree(path)}
            >
              <MaterialIcons name={icon as any} size={13} color={C.text2} />
              <Text style={styles.deviceLabel} numberOfLines={1} ellipsizeMode="tail">
                {label}
              </Text>
            </Pressable>
          ))}
        </SidebarSection>

        {/* PROFILES */}
        <SidebarSection
          title={t('sidebar.profiles')}
          icon="person-outline"
          isOpen={openSections.profiles}
          onToggle={() => toggleSection('profiles')}
          iconsOnly={iconsOnly}
        >
          <ProfilesSection />
        </SidebarSection>
      </ScrollView>

      {/* Add repository modal. `key={addRepoOpenKey}` forces a full
          unmount+remount on every open (see the addRepoOpenKey comment
          above) so a desynced native window self-heals without an app
          restart. ShellyModal (not raw Modal) owns the bug #112 refocus
          call on its own true->false transition, so callers here don't
          need to call useFocusStore.requestTerminalRefocus() manually. */}
      <ShellyModal
        key={addRepoOpenKey}
        visible={addRepoVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setAddRepoVisible(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setAddRepoVisible(false)}>
          <Pressable style={styles.modalContent} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.modalTitle}>{t('sidebar.add_repo_title')}</Text>
            <TextInput
              style={styles.modalInput}
              value={repoInput}
              onChangeText={setRepoInput}
              placeholder="~/projects/my-repo"
              placeholderTextColor={C.text2}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              onSubmitEditing={() => void tryAddRepo(repoInput)}
            />
            <View style={styles.modalBtns}>
              <Pressable
                style={styles.modalCancelBtn}
                onPress={() => { setRepoInput(''); setAddRepoVisible(false); }}
              >
                <Text style={styles.modalCancelText}>{t('common.cancel')}</Text>
              </Pressable>
              <Pressable
                style={[styles.modalAddBtn, { backgroundColor: C.accent }]}
                onPress={() => void tryAddRepo(repoInput)}
              >
                <Text style={styles.modalAddText}>{t('common.add')}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </ShellyModal>

      <ShellyModal visible={localPlanOpen} transparent animationType="fade" onRequestClose={closeLocalPlan}>
        <Pressable style={styles.modalBackdrop} onPress={closeLocalPlan}>
          <Pressable style={styles.modalContent} onPress={(event) => event.stopPropagation()}>
            <Text style={styles.modalTitle}>{t('agents.local_plan_create')}</Text>
            <Text style={styles.modalHint}>{t('agents.local_plan_destination')}</Text>
            <TextInput
              style={styles.modalInput} value={localPlanName} onChangeText={setLocalPlanName}
              accessibilityLabel={t('agents.local_plan_name')} placeholder={t('agents.local_plan_name')}
              placeholderTextColor={C.text2} editable={!localPlanSaving} maxLength={80}
            />
            <TextInput
              style={[styles.modalInput, styles.localPlanTask]} value={localPlanTask} onChangeText={setLocalPlanTask}
              accessibilityLabel={t('agents.local_plan_task')} placeholder={t('agents.local_plan_task')}
              placeholderTextColor={C.text2} editable={!localPlanSaving} multiline maxLength={8000}
            />
            <View style={styles.modalBtns}>
              <Pressable style={styles.modalCancelBtn} accessibilityRole="button" onPress={closeLocalPlan} disabled={localPlanSaving}>
                <Text style={styles.modalCancelText}>{t('common.cancel')}</Text>
              </Pressable>
              <Pressable
                style={styles.modalAddBtn} accessibilityRole="button" onPress={() => void saveLocalPlan()}
                disabled={localPlanSaving || !localPlanName.trim() || !localPlanTask.trim()}
              >
                <Text style={styles.modalAddText}>{t('common.create')}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </ShellyModal>

      {/* Notification-trigger edit modal */}
      <Modal
        visible={!!notifTriggerAgent}
        transparent
        animationType="fade"
        onRequestClose={() => setNotifTriggerAgent(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setNotifTriggerAgent(null)}>
          <Pressable style={styles.modalContent} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.modalTitle}>
              {t('sidebar.agent_notification_trigger_modal_title', { name: notifTriggerAgent?.name ?? '' })}
            </Text>
            <TextInput
              style={styles.modalInput}
              value={notifTriggerDraft}
              onChangeText={setNotifTriggerDraft}
              placeholder={t('agentcard.notification_trigger_placeholder')}
              placeholderTextColor={C.text2}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
            />
            {(() => {
              const { valid, skippedCount } = parseNotificationTriggerPackages(notifTriggerDraft);
              if (valid.length === 0 && skippedCount === 0) return null;
              return (
                <Text style={styles.modalHint}>
                  {t('agentcard.notification_trigger_hint_count', { valid: valid.length, skipped: skippedCount })}
                </Text>
              );
            })()}
            {/* NOTIFY-001 Increment 3: exact-match sender allowlist (text channel). */}
            <TextInput
              style={styles.modalInput}
              value={notifSendersDraft}
              onChangeText={setNotifSendersDraft}
              placeholder={t('agentcard.notification_senders_placeholder')}
              placeholderTextColor={C.text2}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
            />
            {parseAuthorizedSenders(notifSendersDraft).valid.length > 0 ? (
              <Text style={styles.modalHint}>{t('agentcard.notification_senders_hint')}</Text>
            ) : (
              // Security-audit finding (2026-08-10) — same disclosure as
              // AgentConfirmCard.tsx's matching block: with no authorized
              // senders AND at least one configured package, ANY notification
              // from the listed package(s) fires this agent (arrival-only,
              // notification text is never read). Only meaningful once a
              // package is actually set — an empty-senders warning with no
              // package configured either would be noise, not a disclosure.
              // Mirrored here since this Sidebar long-press editor is the
              // OTHER surface that can leave authorizedSenders unset.
              parseNotificationTriggerPackages(notifTriggerDraft).valid.length > 0 && (
                <Text style={[styles.modalHint, { color: C.warning }]}>
                  {t('agentcard.notification_senders_unset_warning')}
                </Text>
              )
            )}
            <View style={styles.modalBtns}>
              <Pressable
                style={styles.modalCancelBtn}
                onPress={() => setNotifTriggerAgent(null)}
              >
                <Text style={styles.modalCancelText}>{t('common.cancel')}</Text>
              </Pressable>
              <Pressable
                style={[styles.modalAddBtn, { backgroundColor: C.accent }]}
                onPress={() => {
                  const agent = notifTriggerAgent;
                  if (!agent) return;
                  const { valid } = parseNotificationTriggerPackages(notifTriggerDraft);
                  const { valid: senders } = parseAuthorizedSenders(notifSendersDraft);
                  void persistAgentUpdate(agent, {
                    // Senders only ever narrow a package match (see
                    // store/types.ts) — dropped when no valid package remains.
                    notificationTrigger: valid.length
                      ? { packageNames: valid, ...(senders.length ? { authorizedSenders: senders } : {}) }
                      : null,
                  });
                  setNotifTriggerAgent(null);
                }}
              >
                <Text style={styles.modalAddText}>{t('common.save')}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* "What can agents do?" discovery surface */}
      <AgentCapabilitiesModal
        visible={agentCapabilitiesVisible}
        onClose={() => setAgentCapabilitiesVisible(false)}
      />

      {/* Agent contract view — replaces the old showAgentDetail Alert.alert,
          see AgentDetailModal.tsx's module doc comment. */}
      <AgentDetailModal
        data={agentDetailData}
        onClose={() => setAgentDetailData(null)}
      />

      {/* SKILL-002: curated skill catalog browse modal. Lists
          lib/skill-catalog.ts's fetched (sha256-verified) manifest entries;
          "Add" downloads + verifies the single entry, then hands it to
          importSkillContentToQuarantine — same quarantine pool, same
          approve/reject review, as a manually-imported skill. */}
      <Modal
        visible={catalogModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setCatalogModalVisible(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setCatalogModalVisible(false)}>
          <Pressable style={styles.catalogModalContent} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.modalTitle}>{t('sidebar.skill_catalog_title')}</Text>
            {catalogLoading ? (
              <Text style={styles.catalogStatusText}>{t('sidebar.skill_catalog_loading')}</Text>
            ) : catalogError ? (
              <>
                <Text style={styles.catalogStatusText}>{catalogError}</Text>
                <Pressable style={styles.catalogRetryBtn} onPress={() => void loadCatalog()}>
                  <Text style={styles.modalCancelText}>{t('sidebar.skill_catalog_retry')}</Text>
                </Pressable>
              </>
            ) : catalogManifest && catalogManifest.skills.length > 0 ? (
              <ScrollView style={styles.catalogList}>
                {catalogManifest.skills.map((entry) => {
                  const alreadyKnown =
                    quarantinedSkills.some((s) => s.name === entry.name) ||
                    importedSkills.some((s) => s.name === entry.name);
                  const adding = catalogAddingName === entry.name;
                  return (
                    <View key={`catalog-skill-${entry.name}`} style={styles.catalogRow}>
                      <View style={styles.catalogInfo}>
                        <Text style={styles.taskName} numberOfLines={1}>{entry.name.toUpperCase()}</Text>
                        <Text style={styles.taskMeta} numberOfLines={2}>{entry.description}</Text>
                      </View>
                      <Pressable
                        style={[
                          styles.catalogAddBtn,
                          { backgroundColor: alreadyKnown ? C.btnSecondaryBg : C.accent },
                          (adding || catalogAddingName != null) && styles.agentRowDisabled,
                        ]}
                        onPress={() => void handleAddCatalogSkill(entry)}
                        disabled={adding || catalogAddingName != null}
                        accessibilityRole="button"
                        accessibilityLabel={t('sidebar.skill_catalog_add_a11y', { name: entry.name })}
                      >
                        <Text style={[styles.catalogAddText, alreadyKnown && { color: C.btnSecondaryText }]}>
                          {adding
                            ? '…'
                            : alreadyKnown
                              ? t('sidebar.skill_catalog_added')
                              : t('sidebar.skill_catalog_add')}
                        </Text>
                      </Pressable>
                    </View>
                  );
                })}
              </ScrollView>
            ) : (
              <Text style={styles.catalogStatusText}>{t('sidebar.skill_catalog_empty')}</Text>
            )}
            <View style={styles.modalBtns}>
              <Pressable style={styles.modalCancelBtn} onPress={() => setCatalogModalVisible(false)}>
                <Text style={styles.modalCancelText}>{t('common.close')}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Collapse toggle */}
      <Pressable
        style={[styles.toggleBtn, { borderTopColor: C.border }]}
        onPress={handleToggle}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={mode === 'expanded' ? t('sidebar.collapse') : t('sidebar.expand')}
      >
        <MaterialIcons
          name={mode === 'expanded' ? 'chevron-left' : 'chevron-right'}
          size={20}
          color={C.text2}
        />
        {!iconsOnly && (
          <Text style={styles.toggleLabel}>{t('sidebar.collapse')}</Text>
        )}
      </Pressable>
    </Animated.View>
  );

  if (!drawerVisible) return panel;

  // Overlay drawer (non-wide layouts): floats above the panes without
  // taking row width; tapping the scrim closes it.
  return (
    <View style={styles.drawerRoot} testID="sidebar-drawer">
      {panel}
      <Pressable
        style={styles.drawerScrim}
        onPress={() => setDrawerOpen(false)}
        accessibilityRole="button"
        accessibilityLabel={t('sidebar.collapse')}
        testID="sidebar-drawer-scrim"
      />
    </View>
  );
}

const styles = createThemedStyles(() => ({
  container: {
    flexDirection: 'column',
    borderRightWidth: S.borderWidth,
  },
  drawerRoot: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: 'row',
    // Above pane headers (elevation 10) and the pane content.
    zIndex: 200,
    elevation: 24,
  },
  drawerPanel: {
    height: '100%',
  },
  drawerScrim: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 8,
  },
  // Tasks
  taskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: P.sidebarItem.px,
    height: S.sidebarItemHeight,
    // 2026-08-10 on-device QA finding (docs/superpowers/DEFERRED.md): an
    // agent row with a full action-icon set (history/memory/run/pause/AUTO/
    // delete) pushed the delete icon to the sidebar's right edge with only
    // ~14px still visible. Trimmed from 5 to 4 here (and tasksAction's
    // paddingHorizontal below) to reclaim a few px across every icon gap —
    // applies to all taskRow rows (agents/skills), not just the worst case.
    gap: 4,
  },
  taskRowPressed: {
    backgroundColor: withAlpha(C.accent, 0.08),
  },
  agentRow: {
    minHeight: 34,
    height: 'auto',
    paddingVertical: 4,
  },
  tasksSeparator: {
    height: 1,
    backgroundColor: C.border,
    marginHorizontal: P.sidebarItem.px,
    marginVertical: 2,
  },
  tasksSubheader: {
    fontFamily: F.family,
    fontSize: 7,
    color: C.text3,
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 2,
    letterSpacing: 0.5,
  },
  // Fable5 design consult (2026-08-24), "一人の相棒" Phase 3, G2-P2 — same
  // visual weight as tasksSubheader (this file's existing non-collapsible
  // group-label pattern), plus a top border to read as a section BOUNDARY
  // rather than a label belonging to the section above it.
  sectionGroupDivider: {
    fontFamily: F.family,
    fontSize: 7,
    color: C.text3,
    paddingHorizontal: P.sidebarItem.px,
    paddingTop: 8,
    paddingBottom: 2,
    letterSpacing: 0.5,
    borderTopWidth: 1,
    borderTopColor: C.border,
    marginTop: 4,
  },
  tasksAction: {
    paddingHorizontal: 2,
  },
  tasksEmpty: {
    fontFamily: F.family,
    fontSize: 8,
    color: C.text3,
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 4,
    letterSpacing: 0.3,
  },
  taskDot: {
    width: S.agentDotSize,
    height: S.agentDotSize,
    borderRadius: S.agentDotSize / 2,
  },
  // RUNNING sub-section (Task B) — a self-contained wrapper so the highlight
  // overlay (Task D) can sit absolutely behind just these rows, not the
  // whole TASKS section.
  runningSectionWrap: {
    position: 'relative',
  },
  runningSectionHighlightOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  runningRow: {
    borderLeftWidth: 2,
    borderLeftColor: C.accent,
  },
  runningRowStalled: {
    borderLeftColor: C.warning,
    backgroundColor: withAlpha(C.warning, 0.1),
  },
  runningMetaStalled: {
    color: C.warning,
  },
  runningStopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: R.badge,
    borderWidth: S.borderWidth,
    borderColor: C.errorText,
    backgroundColor: C.errorBg,
  },
  runningStopBtnStalled: {
    borderColor: C.warning,
    backgroundColor: C.warning,
  },
  runningStopBtnText: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: '700',
    color: C.errorText,
    letterSpacing: 0.3,
  },
  runningStopBtnTextStalled: {
    color: C.bgDeep,
  },
  // Imported-skills inline import form (SKILL-001) — a slimmer sibling of the
  // add-repo modal's input, sized for the narrow sidebar column.
  skillImportForm: {
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 4,
    gap: 6,
  },
  skillImportInput: {
    height: 28,
    backgroundColor: C.bgDeep,
    borderRadius: 6,
    borderWidth: S.borderWidth,
    borderColor: C.border,
    paddingHorizontal: 8,
    paddingVertical: 0,
    fontFamily: F.family,
    fontSize: F.sidebarItem.size,
    color: C.text1,
  },
  skillImportBtns: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 6,
  },
  skillImportPickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
  },
  skillImportPickText: {
    fontFamily: F.family,
    fontSize: F.badge.size,
    color: C.accent,
  },
  taskInfo: {
    flex: 1,
  },
  taskAge: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text2,
    letterSpacing: 0.3,
  },
  taskLogBadge: {
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: R.badge,
    backgroundColor: withAlpha(C.errorText, 0.18),
  },
  taskLogBadgeText: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.badge.weight,
    color: C.errorText,
    letterSpacing: 0.5,
  },
  taskName: {
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text1,
    letterSpacing: 0.3,
  },
  taskMeta: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text3,
    letterSpacing: 0.2,
    marginTop: 1,
  },
  agentModePill: {
    minWidth: 28,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: R.badge,
    borderWidth: S.borderWidth,
    borderColor: C.border,
    backgroundColor: 'transparent',
  },
  agentModePillOn: {
    borderColor: C.accent,
    backgroundColor: withAlpha(C.accent, 0.18),
  },
  agentsSubheaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  agentsSubheaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  agentHelpBtn: {
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  agentHaltPillBase: {
    flexDirection: 'row',
    gap: 3,
    paddingHorizontal: 6,
  },
  agentHaltPillOn: {
    borderColor: C.errorText,
    backgroundColor: withAlpha(C.errorText, 0.85),
  },
  agentHaltTextOn: {
    color: C.bgDeep,
  },
  agentRowDisabled: {
    opacity: 0.5,
  },
  agentModeText: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: '700',
    color: C.text3,
    letterSpacing: 0.3,
  },
  agentModeTextOn: {
    color: C.accent,
  },
  statusBadge: {
    paddingHorizontal: P.statusBadge.px,
    paddingVertical: P.statusBadge.py,
    borderRadius: R.badge,
    backgroundColor: withAlpha(C.text2, 0.12),
  },
  statusBadgeText: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.badge.weight,
    letterSpacing: 0.5,
    color: C.text2,
  },
  // Repos
  repoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: P.sidebarItem.px,
    height: S.sidebarItemHeight,
    borderRadius: R.badge,
    // Always reserve 2px on the left so toggling isActive does not shift
    // the row horizontally — the only thing that changes is the colour.
    borderLeftWidth: 2,
    borderLeftColor: 'transparent',
  },
  repoRowActive: {
    backgroundColor: withAlpha(C.text1, 0.08),
    borderLeftColor: C.text2,
  },
  repoIcon: {
    width: 14,
    height: 14,
    borderRadius: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  repoName: {
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: '700',
    letterSpacing: 0.5,
    flex: 1,
  },
  repoVersion: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text3,
  },
  emptyRepoHint: {
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    color: C.text2,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontStyle: 'italic',
    lineHeight: 14,
  },
  addRow: {
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: P.sidebarItem.py,
  },
  addRowText: {
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text2,
    letterSpacing: 0.3,
  },
  // Device
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: P.sidebarItem.px,
    height: S.sidebarItemHeight,
  },
  deviceLabel: {
    flex: 1,
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: F.sidebarItem.weight,
    color: C.text2,
    letterSpacing: 0.3,
  },
  // (cloudSpacer was reused here historically; inline flex:1 View now.)
  // Toggle
  toggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 36,
    paddingVertical: 8,
    borderTopWidth: S.borderWidth,
    gap: 4,
  },
  toggleLabel: {
    fontSize: F.badge.size,
    fontFamily: F.family,
    color: C.text2,
  },
  // Modal
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalContent: {
    width: 280,
    maxWidth: '92%',
    backgroundColor: C.bgSurface,
    borderRadius: 10,
    padding: 16,
    borderWidth: S.borderWidth,
    borderColor: C.border,
  },
  modalTitle: {
    color: C.text2,
    fontSize: F.contextBar.size,
    fontFamily: F.family,
    fontWeight: '700',
    letterSpacing: 1,
    marginBottom: 12,
  },
  modalInput: {
    height: 36,
    backgroundColor: C.bgDeep,
    borderRadius: 6,
    borderWidth: S.borderWidth,
    borderColor: C.border,
    paddingHorizontal: 10,
    fontFamily: F.family,
    fontSize: 12,
    color: C.text1,
    marginBottom: 12,
  },
  localPlanTask: { height: 80, textAlignVertical: 'top' },
  modalHint: {
    color: C.text2,
    fontSize: F.badge.size,
    fontFamily: F.family,
    marginBottom: 12,
  },
  modalBtns: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  modalCancelBtn: {
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 6,
    borderRadius: R.agentTab,
    backgroundColor: C.btnSecondaryBg,
  },
  modalCancelText: {
    color: C.btnSecondaryText,
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: '700',
  },
  modalAddBtn: {
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 6,
    borderRadius: R.agentTab,
    backgroundColor: C.text1,
  },
  modalAddText: {
    color: C.bgDeep,
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: '700',
  },
  // SKILL-002 catalog browse modal — wider than the generic modalContent
  // (280) since each row needs room for a name + two-line description.
  catalogModalContent: {
    width: 320,
    // Z Fold6 cover is ~333dp wide; keep a visible margin on both sides.
    maxWidth: '92%',
    maxHeight: '80%',
    backgroundColor: C.bgSurface,
    borderRadius: 10,
    padding: 16,
    borderWidth: S.borderWidth,
    borderColor: C.border,
  },
  catalogStatusText: {
    color: C.text2,
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    marginBottom: 12,
  },
  catalogRetryBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 6,
    borderRadius: R.agentTab,
    backgroundColor: C.btnSecondaryBg,
    marginBottom: 12,
  },
  catalogList: {
    maxHeight: 320,
    marginBottom: 12,
  },
  catalogRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: S.borderWidth,
    borderBottomColor: C.border,
    gap: 8,
  },
  catalogInfo: {
    flex: 1,
  },
  catalogAddBtn: {
    paddingHorizontal: P.sidebarItem.px,
    paddingVertical: 6,
    borderRadius: R.agentTab,
  },
  catalogAddText: {
    color: C.bgDeep,
    fontSize: F.sidebarItem.size,
    fontFamily: F.family,
    fontWeight: '700',
  },
}));
