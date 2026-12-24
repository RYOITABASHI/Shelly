import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  CommandBlock,
  TabSession,
  OutputLine,
  ConnectionMode,
} from './types';
import { useSettingsStore } from './settings-store';
import { logInfo, logError } from '@/lib/debug-logger';
import { getHomePath } from '@/lib/home-path';
import {
  getReservedNativeSessionIds,
  reserveNativeSessionIdIfCreating,
} from '@/lib/terminal-native-session-reservations';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';

// ─── Multi-session pool ────────────────────────────────────────────────

const MAX_SESSIONS = 4;
const SESSION_NAMES = ['shelly-1', 'shelly-2', 'shelly-3', 'shelly-4'];

export type PendingCommand =
  | string
  | {
      id: string;
      command: string;
      sessionId?: string | null;
      durable?: boolean;
      createdAt?: number;
      expiresAt?: number;
    };

type InsertCommandOptions = {
  durable?: boolean;
  ttlMs?: number;
};

function allocateSessionName(sessions: TabSession[]): string | null {
  const used = new Set<string>();
  for (const session of sessions) {
    used.add(session.nativeSessionId);
    if (session.tmuxSession) used.add(session.tmuxSession);
  }
  for (const id of getReservedNativeSessionIds()) used.add(id);
  for (const name of SESSION_NAMES) {
    if (!used.has(name)) return name;
  }
  return null;
}

function createSession(id: string, name: string, sessionName: string = SESSION_NAMES[0]): TabSession {
  return {
    id,
    name,
    currentDir: getHomePath(),
    blocks: [],
    entries: [],
    commandHistory: [],
    historyIndex: -1,
    activeCli: null,
    tmuxSession: sessionName,
    nativeSessionId: sessionName,
    sessionStatus: 'starting',
    isAlive: false,
  };
}

function serializeDurablePendingCommand(pendingCommand: PendingCommand | null): PendingCommand | null {
  if (!pendingCommand || typeof pendingCommand === 'string') return null;
  if (pendingCommand.durable !== true) return null;
  if (typeof pendingCommand.expiresAt === 'number' && pendingCommand.expiresAt <= Date.now()) return null;
  return pendingCommand;
}

function parseDurablePendingCommand(value: unknown): PendingCommand | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<Extract<PendingCommand, object>>;
  if (candidate.durable !== true) return null;
  if (typeof candidate.id !== 'string' || typeof candidate.command !== 'string') return null;
  if (typeof candidate.expiresAt === 'number' && candidate.expiresAt <= Date.now()) return null;
  return {
    id: candidate.id,
    command: candidate.command,
    sessionId: typeof candidate.sessionId === 'string' ? candidate.sessionId : null,
    durable: true,
    createdAt: typeof candidate.createdAt === 'number' ? candidate.createdAt : Date.now(),
    expiresAt: typeof candidate.expiresAt === 'number' ? candidate.expiresAt : Date.now() + 30 * 60 * 1000,
  };
}

// ─── Store type ───────────────────────────────────────────────────────────────

type TerminalState = {
  sessions: TabSession[];
  activeSessionId: string;

  // Connection mode (always 'native' — JNI forkpty, no Termux bridge)
  connectionMode: ConnectionMode;

  /**
   * Snippet / quick-launch command staged for TerminalPane to write to a PTY.
   * Quick-launch callers can scope this to a newly created session to avoid
   * every mounted terminal racing to consume the same global command.
   */
  pendingCommand: PendingCommand | null;

  /** Last input mode: 'shell' for commands, 'natural' for natural language */
  lastInputMode: 'shell' | 'natural';

  /** Active agent session — when set, all natural language input routes to this agent. Cleared by "ログアウト" / "/exit". */
  activeCliSession: string | null;
  setActiveCliSession: (session: string | null) => void;
  /** Set the active CLI for the current session (for recovery) */
  setActiveCli: (cli: TabSession['activeCli']) => void;

  // Actions — sessions
  addSession: () => string | undefined;
  removeSession: (id: string) => void;
  setActiveSession: (id: string) => void;
  clearSession: (sessionId?: string) => void;
  navigateHistory: (direction: 'up' | 'down') => string;

  // Actions — settings
  loadSettings: () => Promise<void>;

  // Actions — connection
  setConnectionMode: (mode: ConnectionMode) => void;

  // Actions — pending command (Creator / Snippet insert)
  /** Write a command into a terminal; optionally scope it to one session. */
  insertCommand: (command: string, sessionId?: string | null, options?: InsertCommandOptions) => void;
  /** Clear the pending command after it has been consumed */
  clearPendingCommand: (id?: string) => void;

  /** Session ID pending reset (consumed by terminal.tsx) */
  pendingResetSessionId: string | null;
  requestResetSession: (sessionId: string) => void;
  clearPendingReset: () => void;

  // Actions — input mode
  setLastInputMode: (mode: 'shell' | 'natural') => void;

  // Actions — session persistence
  saveSessionState: () => Promise<void>;
  loadSessionState: () => Promise<void>;

  // Actions — completed command blocks
  /** Add a CommandBlock to entries (mirrors blocks for unified display) */
  addEntryBlock: (block: CommandBlock) => void;
};

// ─── Store ────────────────────────────────────────────────────────────────────

const initialSession = createSession('session-1', 'Terminal 1');

export const useTerminalStore = create<TerminalState>((set, get) => ({
  sessions: [initialSession],
  activeSessionId: 'session-1',

  // Native terminal (Plan B: JNI forkpty + linker64)
  connectionMode: 'native',
  pendingCommand: null,
  lastInputMode: 'shell',
  activeCliSession: null,
  setActiveCliSession: (session) => set({ activeCliSession: session }),

  setActiveCli: (cli) => {
    const { sessions, activeSessionId } = get();
    const prev = sessions.find((s) => s.id === activeSessionId)?.activeCli;
    console.log('[ActiveCli] change:', prev, '→', cli, 'session=', activeSessionId);
    set({
      sessions: sessions.map((s) =>
        s.id === activeSessionId ? { ...s, activeCli: cli } : s
      ),
    });
    get().saveSessionState();
  },

  // ── Session management ──────────────────────────────────────────────────────

  addSession: (): string | undefined => {
    const { sessions } = get();
    if (sessions.length >= MAX_SESSIONS) return undefined;
    const sessionName = allocateSessionName(sessions);
    if (!sessionName) return undefined;
    const id = `session-${Date.now()}`;
    const name = `Terminal ${sessions.length + 1}`;
    logInfo('TerminalStore', 'Session added: ' + id + ' (' + name + ')');
    set((state) => ({
      sessions: [...state.sessions, createSession(id, name, sessionName)],
      activeSessionId: id,
    }));
    get().saveSessionState();
    return id;
  },

  removeSession: (id: string) => {
    const { sessions, activeSessionId } = get();
    if (sessions.length <= 1) return;
    const removedSession = sessions.find((s) => s.id === id);
    if (removedSession) {
      reserveNativeSessionIdIfCreating(removedSession.id, removedSession.nativeSessionId);
    }
    logInfo('TerminalStore', 'Session removed: ' + id);
    const newSessions = sessions.filter((s) => s.id !== id);
    const newActive = activeSessionId === id ? newSessions[0].id : activeSessionId;
    set({ sessions: newSessions, activeSessionId: newActive });
    get().saveSessionState();
  },

  setActiveSession: (id: string) => {
    set({ activeSessionId: id });
    // bug #50: persist active tab across lmkd kills
    get().saveSessionState();
  },

  clearSession: (sessionId?: string) => {
    const targetId = sessionId ?? get().activeSessionId;
    const session = get().sessions.find((s) => s.id === targetId);
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === targetId ? { ...s, blocks: [], entries: [], commandHistory: [], currentDir: getHomePath(), activeCli: null, sessionStatus: 'starting' as const, isAlive: false } : s
      ),
    }));
    // Also clear the execution log buffers so stale output doesn't reappear
    try {
      const { useExecutionLogStore } = require('@/store/execution-log-store');
      useExecutionLogStore.getState().clearTerminalOutput();
    } catch {}
    get().saveSessionState();
  },

  navigateHistory: (direction: 'up' | 'down') => {
    const { sessions, activeSessionId } = get();
    const session = sessions.find((s) => s.id === activeSessionId);
    if (!session || session.commandHistory.length === 0) return '';

    let newIndex = session.historyIndex;
    if (direction === 'up') {
      newIndex = Math.min(newIndex + 1, session.commandHistory.length - 1);
    } else {
      newIndex = Math.max(newIndex - 1, -1);
    }

    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === activeSessionId ? { ...s, historyIndex: newIndex } : s
      ),
    }));

    return newIndex === -1 ? '' : session.commandHistory[newIndex];
  },

  loadSettings: async () => {
    await useSettingsStore.getState().loadSettings();
    // Restore terminal sessions
    await get().loadSessionState();
  },

  // ── Connection ──────────────────────────────────────────────────────────────

  setConnectionMode: (mode: ConnectionMode) => {
    set({ connectionMode: mode });
  },

  // ── Pending command (Creator / Snippet insert) ─────────────────────────────────────────

  insertCommand: (command: string, sessionId?: string | null, options?: InsertCommandOptions) => {
    const now = Date.now();
    set({
      pendingCommand: {
        id: `pending-${now}-${Math.random().toString(36).slice(2)}`,
        command,
        sessionId: sessionId ?? null,
        durable: options?.durable === true,
        createdAt: now,
        expiresAt: options?.durable === true ? now + (options.ttlMs ?? 30 * 60 * 1000) : undefined,
      },
    });
    if (options?.durable === true) {
      void get().saveSessionState();
    }
  },

  clearPendingCommand: (id?: string) => {
    let shouldPersist = false;
    set((state) => {
      if (!id) {
        shouldPersist = typeof state.pendingCommand === 'object' && state.pendingCommand?.durable === true;
        return { pendingCommand: null };
      }
      const pending = state.pendingCommand;
      if (!pending || typeof pending === 'string' || pending.id === id) {
        shouldPersist = typeof pending === 'object' && pending?.durable === true;
        return { pendingCommand: null };
      }
      return {};
    });
    if (shouldPersist) {
      void get().saveSessionState();
    }
  },

  // ── Session reset (consumed by terminal.tsx) ────────────────────────────────
  pendingResetSessionId: null,
  requestResetSession: (sessionId) => set({ pendingResetSessionId: sessionId }),
  clearPendingReset: () => set({ pendingResetSessionId: null }),

  // ── Input mode ─────────────────────────────────────────────────────────────

  setLastInputMode: (mode: 'shell' | 'natural') => {
    set({ lastInputMode: mode });
  },

  // ── Session persistence ─────────────────────────────────────────────────────

  saveSessionState: async () => {
    try {
      const { sessions, activeSessionId, pendingCommand } = get();
      const durablePendingCommand = serializeDurablePendingCommand(pendingCommand);
      // bug #65: capture transcript snapshots from every live native session
      // so that on next launch we can replay the visible history into the
      // freshly-forked emulator (pseudo-immortal, Case C).
      const transcriptSnapshots: Record<string, string> = {};
      await Promise.all(
        sessions.map(async (s) => {
          try {
            const hasEmu = await TerminalEmulator.hasEmulator(s.nativeSessionId).catch(() => false);
            if (!hasEmu) return;
            const txt: string = await TerminalEmulator.getTranscriptText(s.nativeSessionId, 500);
            if (txt && txt.length > 0) {
              // Trim to a reasonable size to keep AsyncStorage small (~64 KB per session max)
              transcriptSnapshots[s.id] = txt.length > 65536 ? txt.slice(-65536) : txt;
            }
          } catch (_) {
            /* ignore — snapshot is best-effort */
          }
        })
      );
      // Serialize sessions: keep last 50 blocks per session, strip running state
      const serializable = sessions.map((s) => ({
        id: s.id,
        name: s.name,
        currentDir: s.currentDir,
        commandHistory: s.commandHistory.slice(0, 100),
        blocks: s.blocks
          .filter((b) => !b.isRunning) // skip running blocks
          .slice(-50) // keep last 50
          .map((b) => ({
            ...b,
            isRunning: false,
            blockStatus: b.exitCode === 0 ? 'done' : b.exitCode !== null ? 'error' : undefined,
          })),
        entries: s.entries.slice(-50),
        activeCli: null,
        tmuxSession: s.tmuxSession ?? 'shelly-1',
        nativeSessionId: s.nativeSessionId ?? s.tmuxSession ?? 'shelly-1',
        sessionStatus: 'starting',
        isAlive: false,
        transcriptSnapshot: transcriptSnapshots[s.id] ?? s.transcriptSnapshot ?? undefined,
      }));
      await AsyncStorage.setItem('shelly_terminal_sessions', JSON.stringify({
        sessions: serializable,
        activeSessionId,
        pendingCommand: durablePendingCommand,
      }));
    } catch (e) {
      console.warn('[SessionPersist] save failed:', e);
    }
  },

  loadSessionState: async () => {
    try {
      const raw = await AsyncStorage.getItem('shelly_terminal_sessions');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed.sessions || !Array.isArray(parsed.sessions) || parsed.sessions.length === 0) return;

      // Migration: detect old format by presence of ttyUrl field
      if (parsed.sessions[0]?.ttyUrl !== undefined) {
        parsed.sessions = parsed.sessions.map((s: any) => {
          const { port, ttyUrl, connectionStatus, ...rest } = s;
          return {
            ...rest,
            nativeSessionId: rest.tmuxSession || 'shelly-1',
            sessionStatus: 'starting' as const,
            isAlive: false,
          };
        });
      }

      // Restore sessions with defaults for missing fields
      const restored: TabSession[] = parsed.sessions.map((s: any, index: number) => ({
        ...createSession(s.id, s.name, s.tmuxSession || SESSION_NAMES[index] || 'shelly-1'),
        currentDir: s.currentDir || getHomePath(),
        commandHistory: s.commandHistory || [],
        blocks: (s.blocks || []).map((b: any) => ({ ...b, isRunning: false })),
        // Older builds also stored AI and setup blocks (tagged `blockType`);
        // nothing renders those any more, so drop them on load.
        entries: (s.entries || []).filter((e: any) => !!e && e.blockType === undefined),
        activeCli: null,
        tmuxSession: s.tmuxSession || SESSION_NAMES[index] || 'shelly-1',
        nativeSessionId: s.nativeSessionId || s.tmuxSession || SESSION_NAMES[index] || 'shelly-1',
        sessionStatus: 'starting' as const,
        isAlive: false,
        transcriptSnapshot: typeof s.transcriptSnapshot === 'string' ? s.transcriptSnapshot : undefined,
      }));
      const activeId = parsed.activeSessionId && restored.some((s: TabSession) => s.id === parsed.activeSessionId)
        ? parsed.activeSessionId
        : restored[0].id;
      set({
        sessions: restored,
        activeSessionId: activeId,
        pendingCommand: parseDurablePendingCommand(parsed.pendingCommand),
      });
    } catch (e) {
      console.warn('[SessionPersist] load failed:', e);
    }
  },

  addEntryBlock: (block: CommandBlock) => {
    // bug (Block History always empty): this used to route by the
    // GLOBAL `activeSessionId` unconditionally, ignoring `block.sessionId`
    // entirely. In multi-pane usage the pane that actually produced the
    // block (per-pane bound session, see TerminalPane.tsx's
    // `activeSessionRecordId`) is not always the same session as the
    // last-focused pane's global `activeSessionId` — e.g. right after a
    // cold start where terminal-store's persisted activeSessionId and
    // multi-pane-store's persisted per-slot sessionId were hydrated
    // independently, or after PaneCliTabs rebinds a pane's session via
    // `setSlotSessionId` without touching the global active session by
    // design. Blocks landed on the (invisible) globally-active session
    // while BlockList read from the pane's own bound session, so the
    // overlay always looked empty. Honor the caller-supplied
    // `block.sessionId` (the session the block actually belongs to) when
    // it names a real session; fall back to the global activeSessionId
    // only for callers that don't resolve a specific session.
    const { activeSessionId, sessions } = get();
    const targetSessionId =
      block.sessionId && sessions.some((s) => s.id === block.sessionId)
        ? block.sessionId
        : activeSessionId;
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === targetSessionId
          ? { ...s, entries: [...s.entries, block] }
          : s
      ),
    }));
  },
}));

// ─── Selectors ────────────────────────────────────────────────────────────────

export const useActiveSession = () =>
  useTerminalStore(
    (s) => s.sessions.find((sess) => sess.id === s.activeSessionId) ?? s.sessions[0],
  );
