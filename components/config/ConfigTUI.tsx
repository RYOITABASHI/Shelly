/**
 * components/config/ConfigTUI.tsx
 *
 * Settings TUI overlay triggered by `shelly config` in the pseudo-shell.
 * Renders a scrollable list of key-value rows grouped into sections.
 * Tap a row to edit inline: TextInput for strings, toggle for booleans,
 * picker sheet for enums.
 */

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { colors as C } from '@/theme.config';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Modal,
  Pressable,
  Switch,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Share,
  ToastAndroid,
  Dimensions,
} from 'react-native';
import Animated, { SlideInDown, SlideOutDown } from 'react-native-reanimated';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSettingsStore } from '@/store/settings-store';
import { useCosmeticStore, SoundProfile, FontFamily } from '@/store/cosmetic-store';
import { getAllThemes, useThemeStore } from '@/lib/theme-engine';
import { TERMINAL_THEME_NAMES } from '@/lib/terminal-theme';
import { useI18n, useTranslation, AVAILABLE_LOCALES } from '@/lib/i18n';
import { useDotfilesStore } from '@/lib/dotfiles-sync';
import { saveCustomContext, loadCustomContext } from '@/lib/shelly-system-prompt';
import { useTerminalStore } from '@/store/terminal-store';
import { buildRecentTerminalLogsText } from '@/lib/terminal-logs';
import { logInfo, logError, logLifecycle } from '@/lib/debug-logger';
import { setMcpSkipApprovalFromToggle, syncMcpSkipApprovalFromNative } from '@/lib/mcp-skip-approval';
import { setApproveAllFromToggle, syncApproveAllFromNative } from '@/lib/approve-all-without-asking';
import { flushAutonomousCloudEnvSync, flushPendingAgentEnvSync } from '@/lib/agent-env-sync';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { resetSetup, runFirstLaunchSetup } from '@/lib/first-launch-setup';
import { deleteProfileFact, loadUserProfile, resetUserProfile } from '@/lib/user-profile';
import * as Clipboard from 'expo-clipboard';
import { getOrCreateMCPToken, regenerateMCPToken } from '@/hooks/use-mcp-server-bridge';
import { createThemedStyles } from '@/lib/themed-stylesheet';
import { TailcatTransferSheet } from './TailcatTransferSheet';

// ─── Constants ────────────────────────────────────────────────────────────────


// Palette tokens are read live from C (theme.config) so this sheet follows
// the active preset — module-level constants froze the load-time palette.

// ─── Setting descriptor types ─────────────────────────────────────────────────

type SettingType = 'boolean' | 'string' | 'number' | 'enum' | 'secret' | 'action';

interface SettingDef {
  key: string;
  label: string;
  labelKey?: string;
  type: SettingType;
  options?: string[];          // for enum
  min?: number; max?: number;  // for number
  source: 'settings' | 'cosmetic' | 'custom';
  description?: string;
  descriptionKey?: string;
  actionLabel?: string;        // for 'action' type
  actionLabelKey?: string;     // for 'action' type
  dangerAction?: boolean;      // red styling for destructive actions
}

// ─── Section definitions ──────────────────────────────────────────────────────

const ALL_THEMES = getAllThemes().map((t) => t.id);

const SECTIONS: { title: string; titleKey?: string; icon: string; items: SettingDef[] }[] = [
  {
    title: 'File transfer', titleKey: 'tailcat.title', icon: 'swap-horiz',
    items: [{ key: 'tailcatTransfer', label: 'Tailcat', labelKey: 'tailcat.title', type: 'action', source: 'custom', actionLabel: 'Open', actionLabelKey: 'tailcat.open', descriptionKey: 'tailcat.description' }],
  },
  {
    title: 'Terminal',
    titleKey: 'settings.section_terminal',
    icon: 'terminal',
    items: [
      { key: 'fontSize',       label: 'Font Size', labelKey: 'settings.font_size',        type: 'number', min: 8, max: 32, source: 'settings' },
      { key: 'lineHeight',     label: 'Line Height', labelKey: 'settings.line_height',      type: 'number', min: 1.0, max: 2.5, source: 'settings', description: 'e.g. 1.4' },
      { key: 'cursorShape',    label: 'Cursor Shape', labelKey: 'settings.cursor_shape',     type: 'enum',   options: ['block', 'underline', 'bar'], source: 'settings' },
      { key: 'autoScroll',     label: 'Auto Scroll', labelKey: 'settings.auto_scroll',      type: 'boolean', source: 'settings' },
      { key: 'syntaxHighlight',label: 'Syntax Highlight', labelKey: 'settings.syntax_highlight_label', type: 'boolean', source: 'settings' },
    ],
  },
  {
    title: 'Display',
    titleKey: 'settings.section_display',
    icon: 'palette',
    items: [
      { key: 'themeEngine',    label: 'Color Theme', labelKey: 'settings.color_theme_label',      type: 'enum', options: ALL_THEMES, source: 'custom', description: 'WezTerm-style themes' },
      { key: 'terminalTheme',  label: 'Terminal Theme', labelKey: 'settings.terminal_theme_ansi_label',   type: 'enum', options: TERMINAL_THEME_NAMES, source: 'settings' },
      { key: 'fontFamily',     label: 'Font Family', labelKey: 'settings.font_family_label',      type: 'enum', options: ['jetbrains-mono', 'fira-code', 'source-code-pro', 'ibm-plex-mono', 'pixel-mplus', 'press-start-2p', 'silkscreen', 'dotgothic16'], source: 'cosmetic' },
      { key: 'gpuRendering',   label: 'GPU Rendering', labelKey: 'settings.gpu_rendering_label',    type: 'boolean', source: 'settings' },
      { key: 'sttProvider', label: 'Speech-to-text', labelKey: 'settings.stt_provider_label', type: 'enum', options: ['auto', 'groq', 'ondevice'], source: 'settings', description: 'auto: Groq Whisper when a Groq key is set, otherwise free on-device recognition (no key, audio stays on the phone). groq / ondevice force one route.', descriptionKey: 'settings.stt_provider_desc' },
      { key: 'realtimeVoiceEnabled', label: 'Realtime Voice (Gemini Live)', labelKey: 'settings.realtime_voice_label', type: 'boolean', source: 'settings', description: 'Full-duplex voice (you can talk over the model) via the Gemini Live API instead of the default record/transcribe/speak flow. Uses your Gemini API key. Audio is billed per-token even on a free-tier key (unlike the default free flow) — off by default.', descriptionKey: 'settings.realtime_voice_desc' },
    ],
  },
  {
    title: 'AI / LLM',
    titleKey: 'settings.section_ai_llm',
    icon: 'auto-awesome',
    items: [
      { key: 'localLlmEnabled', label: 'Local LLM', labelKey: 'settings.local_llm_label',       type: 'boolean', source: 'settings' },
      { key: 'localLlmUrl',     label: 'Local LLM URL', labelKey: 'settings.local_llm_url_label',   type: 'string',  source: 'settings', description: 'e.g. http://127.0.0.1:8080' },
      { key: 'localLlmModel',   label: 'Local LLM Model', labelKey: 'settings.local_llm_model_label', type: 'string',  source: 'settings' },
      { key: 'groqApiKey',      label: 'Groq API Key', labelKey: 'settings.groq_api_key_label',    type: 'secret',  source: 'settings' },
      { key: 'groqModel',       label: 'Groq Model', labelKey: 'settings.groq_model_label',      type: 'string',  source: 'settings', description: 'e.g. openai/gpt-oss-120b' },
      { key: 'cerebrasApiKey',  label: 'Cerebras API Key', labelKey: 'settings.cerebras_key', type: 'secret', source: 'settings' },
      { key: 'openrouterApiKey', label: 'OpenRouter API Key', labelKey: 'settings.openrouter_key', type: 'secret', source: 'settings' },
      { key: 'anthropicApiKey', label: 'Anthropic API Key', labelKey: 'settings.anthropic_api_key_label', type: 'secret', source: 'settings', description: 'Claude Code agent runs only. Preferred over your claude.ai subscription when set.' },
      { key: 'perplexityApiKey',label: 'Perplexity API Key', labelKey: 'settings.perplexity_api_key_label', type: 'secret', source: 'settings' },
      { key: 'geminiApiKey',    label: 'Gemini API Key', labelKey: 'settings.gemini_api_key_label',   type: 'secret',  source: 'settings' },
      { key: 'geminiModel',     label: 'Gemini Model', labelKey: 'settings.gemini_model_label',     type: 'string',  source: 'settings', description: 'default gemini-2.5-flash (free tier + grounding)' },
    ],
  },
  {
    // 2026-08-02: split out of 'AI / LLM' — that section had grown to 15
    // items mixing provider credentials/models with agent BEHAVIOR toggles,
    // making the behavior toggles (the ones people actually need to find
    // and flip while testing) hard to locate under 10 API-key rows. This
    // section is exclusively "how agents register/run", never a provider
    // setting; new agent-behavior toggles belong here, not in 'AI / LLM'.
    title: 'Agents',
    titleKey: 'settings.section_agents',
    icon: 'smart-toy',
    items: [
      { key: 'autonomousCloudConsent', label: 'Autonomous Cloud', labelKey: 'settings.autonomous_cloud_label', type: 'boolean', source: 'settings', description: 'Let autonomous agents use your Gemini/Perplexity key UNATTENDED for web tasks (news/research). The key never reaches the model; it consumes your quota without asking. Default off.' },
      { key: 'claudeSubscriptionUnattended', label: 'Claude subscription for unattended runs', labelKey: 'settings.claude_subscription_unattended_label', type: 'boolean', source: 'settings', description: 'Without an Anthropic API key, scheduled (unattended) Claude Code agent runs use your logged-in claude.ai subscription / setup-token. Turn off to refuse them instead. Run now always may. Default on.' },
      { key: 'autonomousCloudOnExhaustion', label: 'On Quota Exhausted', labelKey: 'settings.autonomous_cloud_exhaustion_label', type: 'enum', options: ['escalate', 'stop'], source: 'settings', description: 'When the cloud free tier hits 429: escalate to Codex, or stop and retry next schedule.' },
      // Scoped EXACTLY to what lib/agent-action-reversibility.ts allows: a
      // `draft` write into the local $HOME/agent-output workspace. 2026-08-04:
      // the undo route is wired (hooks/use-ai-pane-dispatch.ts passes a
      // savepointRunner, components/panes/AIPane.tsx renders the "Undo"
      // button on an eligible run's result bubble) — the previous "no Undo
      // button / no run takes this path today" caveat was dropped in the
      // SAME commit, per this comment's own original instruction.
      { key: 'agentOptimisticWorkspaceWrites', label: 'Optimistic Workspace Writes', labelKey: 'settings.optimistic_writes_label', type: 'boolean', source: 'settings', description: 'Runs whose only action saves a draft into the LOCAL agent-output folder execute immediately behind an automatic git savepoint, instead of waiting for an approval tap — the result bubble gets an "Undo" button. Nothing else changes: cli / notify / webhook / social-post / dm-reply, and any Obsidian or custom output, still require approval. Undo only lasts for the current app session (does not survive a restart). Default off.' },
      // Widget-ASK-only registration confirm bypass — scoped EXACTLY to what
      // lib/widget-agent-registration.ts implements (see that module's doc):
      // widget-ASK-originated `@agent` commands only; AI-Pane `@agent` and
      // every hard content gate (unclear schedule / assumed values /
      // external-posting action types) are unchanged.
      { key: 'agentApproveFromChatGpt', label: 'Approve Agents from ChatGPT', labelKey: 'settings.approve_from_chatgpt_label', type: 'boolean', source: 'settings', description: 'Allow an agent requested with `shelly agent add` (e.g. from the ChatGPT app via Codex remote control) to be approved from that conversation with `shelly agent confirm <requestId> <hash>`. The AI on the other side could run that command itself, so every such approval posts a notification with a one-tap Disable and is recorded in the chat. Off = approve only in Shelly or from its notification. Default on.' },
      { key: 'widgetAgentRegistrationNoConfirm', label: 'Widget No-Confirm Register', labelKey: 'settings.widget_no_confirm_label', type: 'boolean', source: 'settings', description: 'An "@agent …" command typed (or dictated) into the home-screen widget\'s ASK dialog registers immediately without the in-app confirmation step, and a notification reports what got registered. ONLY the widget ASK path is affected: "@agent" typed in the AI Pane still confirms. Commands with an unclear schedule, assumed values, or external-posting actions still open the normal in-app flow. Default off.' },
      // Master switch "Skip all approvals" (lib/approve-all-without-asking.ts).
      // The ONLY place it can be turned on (lib/ui-only-settings.ts).
      { key: 'approveAllWithoutAsking', label: 'Skip all approvals (dangerous)', labelKey: 'settings.approve_all_without_asking_label', type: 'boolean', source: 'settings', description: 'Answers every agent and MCP approval prompt with Allow, without showing it: CLI-step asks on runs you start from the app, per-run actions (draft, notify, webhook, API call, social post, CLI command, app intent), @agent registration typed in the AI Pane or widget, and MCP run_command / write_file / run_agent. Each one leaves a log line and an "All approvals skipped" line in the agent\'s chat. Still blocked or still asked: anything the safety gate refuses (CRITICAL commands, agent definitions and the policy file, your own deny / draft-only / ask rules), commands that read secrets, are destructive or name Shelly\'s own settings and keys, agents created or changed over MCP, agents that read web pages, URLs, notifications, the screen or DMs (prompt injection), notification-triggered and scheduled runs, `shelly agent add` requests, ClosePaw / DM / browser actions, and stale requests. Any mistake or injected instruction in an agent you start runs without you seeing it first. Only Settings can turn this on. Default off.', descriptionKey: 'settings.approve_all_without_asking_desc' },
      // POLICY-001 strangler flag (lib/agent-action-policy.ts). Tighten-only.
      { key: 'agentPolicyEngine', label: 'Agent Safety Rules (beta)', labelKey: 'settings.agent_policy_label', type: 'boolean', source: 'settings', description: 'Automatic runs (schedule / notification / boot) may only read, summarize, draft and notify — anything else needs your approval or is refused. Lets you add your own rules in chat ("お金が絡む操作は必ず聞いて"), and offers in chat to stop asking for an action you have approved 3 times. Rules can only make agents MORE careful. Default off.', descriptionKey: 'settings.agent_policy_desc' },
      { key: 'a2aServerEnabled', label: 'A2A Server', labelKey: 'settings.a2a_server_label', type: 'boolean', source: 'settings', description: 'Exposes a read-only "list_agents" skill to A2A (Agent2Agent) protocol clients on the same network (Wi-Fi/VPN) — lets a PC-side agent ask what Shelly agents exist. Opens a real HTTP listener while the app is running. No run-triggering skill yet. Default off.', descriptionKey: 'settings.a2a_server_desc' },
      { key: 'mcpServerEnabled', label: 'MCP Server', labelKey: 'settings.mcp_server_label', type: 'boolean', source: 'settings', description: 'Exposes read-only tools (git status, agent list, repo list) to MCP clients (Claude Code, Claude Desktop) on the same network (Wi-Fi/VPN). Terminal output and exec/write are separate switches below. Requires the bearer token below in the client\'s MCP config. Default off.', descriptionKey: 'settings.mcp_server_desc' },
      { key: 'copyMcpToken', label: 'Copy MCP Token', labelKey: 'settings.mcp_token_copy_label', type: 'action', source: 'custom', actionLabel: 'Copy', actionLabelKey: 'settings.mcp_token_copy_action', description: 'Copies the bearer token an MCP client needs to authenticate — generates one on first use.', descriptionKey: 'settings.mcp_token_copy_desc' },
      { key: 'regenerateMcpToken', label: 'Regenerate MCP Token', labelKey: 'settings.mcp_token_regenerate_label', type: 'action', source: 'custom', actionLabel: 'Regenerate', actionLabelKey: 'settings.mcp_token_regenerate_action', description: 'Replaces the bearer token with a new one. Use this if the token may have leaked: the old token stops working immediately.', descriptionKey: 'settings.mcp_token_regenerate_desc' },
      { key: 'mcpReadTerminalEnabled', label: 'MCP: Allow reading terminal output', labelKey: 'settings.mcp_read_terminal_label', type: 'boolean', source: 'settings', description: 'Adds the read_terminal_output MCP tool, which returns recent text from a terminal tab. The terminal can show tokens, passwords you typed in plain sight, or secrets you pasted, so this is off by default and separate from the other read tools. No effect unless MCP Server is also on. Turning it on or off restarts the MCP server.', descriptionKey: 'settings.mcp_read_terminal_desc' },
      { key: 'mcpDiagnosticsEnabled', label: 'MCP: Allow diagnostics (logs, settings)', labelKey: 'settings.mcp_diagnostics_label', type: 'boolean', source: 'settings', description: 'Adds two read-only MCP tools: read_logs, which returns Shelly\'s own recent log lines (secrets redacted), and get_settings, which returns these settings with every setting whose name mentions a token, key, secret, password or credential left out. Logs can still mention file paths, agent names or commands you ran, so this is off by default. Settings can never be changed over MCP. No effect unless MCP Server is also on. Turning it on or off restarts the MCP server.', descriptionKey: 'settings.mcp_diagnostics_desc' },
      { key: 'mcpTypedOpsEnabled', label: 'MCP: Allow typed operations (run agents)', labelKey: 'settings.mcp_typed_ops_label', type: 'boolean', source: 'settings', description: 'Adds two MCP tools: run_agent, which starts one run of an agent you registered, and get_run_result, which returns that run\'s state and output (secrets redacted). Every run_agent call needs an approval tap on the phone, unless you tapped "Always allow" for that agent and client; editing the agent, revoking the rule in Settings or regenerating the MCP token brings the tap back. A run started this way is treated as external input: it may read and call models, but its file writes, sends and actions are refused. Agents created or changed over MCP are never started, nor is anything while all agents are stopped. Separate from exec/write. No effect unless MCP Server is also on. Default off.', descriptionKey: 'settings.mcp_typed_ops_desc' },
      { key: 'mcpExecEnabled', label: 'MCP: Allow exec/write (dangerous)', labelKey: 'settings.mcp_exec_label', type: 'boolean', source: 'settings', description: 'Adds two more MCP tools — run_command and write_file — so an MCP client (Claude Code, Codex) can execute commands and write files on this device, not just read from it. Each call is first checked by the same safety gate as agent CLI steps: anything it refuses (CRITICAL risk, changes to agent definitions or the policy file, your own deny rules) is refused without asking, and everything else still blocks on an in-app approval popup on the phone. This is real remote-code-execution surface protected only by the bearer token above and your own approval taps. Only turn this on if you specifically want that. No effect unless MCP Server is also on. Default off.', descriptionKey: 'settings.mcp_exec_desc' },
      { key: 'mcpSkipApproval', label: 'MCP: Run without approval', labelKey: 'settings.mcp_skip_approval_label', type: 'boolean', source: 'settings', description: 'MCP run_command and write_file run without the approval popup on the phone — also while Shelly is in the background or the screen is locked (Shelly runs them itself, without the app UI). The safety gate still refuses what it refuses (CRITICAL risk, agent definitions, the policy file, your own deny rules), and refuses everything while your safety rules cannot be verified. Anyone holding the MCP token can then run commands and write files on this device without you seeing it. Stop all agents or regenerating the MCP token turns this off. No effect unless MCP: Allow exec/write is also on. Default off.', descriptionKey: 'settings.mcp_skip_approval_desc' },
      // Tier 3 (2026-08-02, docs/superpowers/specs/2026-08-02-agent-conversational-registration-plan.md):
      // when the deterministic parser is unsure, the LLM drives a multi-turn
      // clarification dialogue in its own words instead of Shelly's fixed
      // slot-fill questions. Phase 1.5 (2026-08-02, same day): tries
      // Cerebras -> Groq -> local, in that order (see
      // runConversationalRegistrationTurn's own doc comment) — the on-device
      // model is now an offline floor rather than the only option, after
      // real-device testing showed Qwen3.5-2B repeating itself and ignoring
      // formatting instructions. Falls back to the existing narrow LLM
      // extraction / Tier 2 slot-fill on any failure, timeout, or
      // unparseable turn regardless of which provider answered. The human
      // confirm tap is unaffected either way. Default ON since 2026-08-03
      // (on-device-verified) — see AppSettings.agentConversationalRegistrationEnabled
      // in store/settings-store.ts for why the fallback isn't a regression.
      { key: 'agentConversationalRegistrationEnabled', label: 'LLM-Led Agent Registration', labelKey: 'settings.llm_led_registration_label', type: 'boolean', source: 'settings', description: 'When an "@agent …" request is ambiguous, let an LLM ask its own follow-up questions across multiple turns (Hermes-style) instead of Shelly\'s fixed one-field-at-a-time prompts. Uses your configured Cerebras/Groq API key if present (faster, more capable), otherwise the Local LLM; falls back to the existing behavior if nothing is reachable. The final registration always still needs your confirmation. Default ON.' },
      { key: 'agentConversationalHighRiskActionsEnabled', label: 'LLM-Proposed Webhook/CLI (High Risk)', labelKey: 'settings.llm_high_risk_label', type: 'boolean', source: 'settings', description: 'Only when LLM-led registration is enabled, allow the LLM to propose webhook/CLI actions using URLs or commands the user actually wrote verbatim in the conversation. URLs or commands the user did not provide are always rejected. Existing runtime host allowlists and command safety checks still apply unchanged. Default off.' },
      { key: 'profileLearningEnabled', label: 'Profile Learning', labelKey: 'settings.profile_learning_label', type: 'boolean', source: 'settings', description: 'Learn command, project, and AI usage patterns locally for personalization.', descriptionKey: 'settings.profile_learning_desc' },
      { key: 'viewProfileFacts', label: 'View/Edit Facts', labelKey: 'settings.profile_facts_label', type: 'action', source: 'custom', actionLabel: 'View', actionLabelKey: 'settings.profile_facts_action', description: 'View learned facts and delete individual entries.', descriptionKey: 'settings.profile_facts_desc' },
      { key: 'resetUserProfile', label: 'Reset Profile', labelKey: 'settings.profile_reset_label', type: 'action', source: 'custom', actionLabel: 'Reset', actionLabelKey: 'settings.profile_reset_action', description: 'Delete learned local profile facts and usage patterns.', descriptionKey: 'settings.profile_reset_desc', dangerAction: true },
    ],
  },
  {
    title: 'Telegram Gateway',
    titleKey: 'settings.section_telegram',
    icon: 'send',
    items: [
      { key: 'telegramInboundEnabled',  label: 'Enable Inbound', labelKey: 'settings.telegram_inbound_label',   type: 'boolean', source: 'settings', description: 'Accept @agent messages from one authorized Telegram chat. Each message still opens a confirm card.' },
      { key: 'telegramBotToken',        label: 'Bot Token', labelKey: 'settings.telegram_bot_token_label',        type: 'secret',  source: 'settings', description: 'From @BotFather (stored encrypted)' },
      { key: 'telegramAuthorizedChatId', label: 'Authorized Chat ID', labelKey: 'settings.telegram_chat_id_label', type: 'string', source: 'settings', description: 'Single chat id; messages from any other chat are dropped' },
    ],
  },
  {
    title: 'Team',
    titleKey: 'settings.section_team',
    icon: 'groups',
    items: [
      { key: 'teamMembers.gemini',     label: 'Gemini API', labelKey: 'settings.team_gemini_label',   type: 'boolean', source: 'custom', description: 'Enable Gemini API in AI Pane' },
      { key: 'teamMembers.cerebras',   label: 'Cerebras', labelKey: 'settings.team_cerebras_label',     type: 'boolean', source: 'custom', description: 'Enable Cerebras in AI Pane' },
      { key: 'teamMembers.groq',       label: 'Groq', labelKey: 'settings.team_groq_label',         type: 'boolean', source: 'custom', description: 'Enable Groq in AI Pane' },
      { key: 'teamMembers.perplexity', label: 'Perplexity', labelKey: 'settings.team_perplexity_label',   type: 'boolean', source: 'custom', description: 'Enable Perplexity in AI Pane' },
      { key: 'teamMembers.local',      label: 'Local LLM', labelKey: 'settings.team_local_label',    type: 'boolean', source: 'custom', description: 'Enable local LLM in AI Pane' },
      { key: 'defaultAgent',           label: 'Default Agent', labelKey: 'settings.default_agent_label', type: 'enum', options: ['codex'], source: 'settings' },
      { key: 'experienceMode',         label: 'Experience Mode', labelKey: 'settings.experience_mode_label', type: 'enum', options: ['learning', 'standard', 'power'], source: 'settings' },
      { key: 'autoApproveLevel',       label: 'CLI Approval Level', labelKey: 'settings.cli_approval_level_label', type: 'enum', options: ['safe', 'moderate', 'yolo'], source: 'settings', description: 'How much to auto-approve' },
    ],
  },
  {
    title: 'Sound',
    titleKey: 'settings.section_sound',
    icon: 'volume-up',
    items: [
      { key: 'soundEffects',  label: 'Sound Effects', labelKey: 'settings.sound_effects_label', type: 'boolean', source: 'settings' },
      { key: 'soundVolume',   label: 'Volume', labelKey: 'settings.volume_label',        type: 'number', min: 0, max: 1.0, source: 'settings', description: '0.0 – 1.0' },
      { key: 'soundProfile',  label: 'Sound Profile', labelKey: 'settings.sound_profile_label', type: 'enum', options: ['modern', 'retro', 'silent'], source: 'cosmetic' },
      { key: 'hapticFeedback', label: 'Haptic Feedback', labelKey: 'settings.haptic', type: 'boolean', source: 'settings' },
    ],
  },
  {
    title: 'Language',
    titleKey: 'settings.section_language',
    icon: 'language',
    items: [
      { key: 'locale', label: 'Language', labelKey: 'settings.language', type: 'enum', options: AVAILABLE_LOCALES.map(l => l.code), source: 'custom', description: 'App language' },
    ],
  },
  {
    title: 'Context',
    titleKey: 'settings.section_context',
    icon: 'psychology',
    items: [
      { key: 'customContext', label: 'Custom System Prompt', labelKey: 'settings.custom_context_label', type: 'string', source: 'custom', description: 'Injected into AI context' },
      { key: 'llmInterpreterEnabled', label: 'LLM Interpreter', labelKey: 'settings.llm_interpreter_label', type: 'boolean', source: 'settings' },
      { key: 'realtimeTranslateEnabled', label: 'Realtime Translate', labelKey: 'settings.realtime_translate_label', type: 'boolean', source: 'settings' },
      { key: 'nacreBridgeEnabled', label: 'Nacre Bridge', labelKey: 'settings.nacre_bridge_label', type: 'boolean', source: 'settings', description: 'While Shelly is in the foreground, share your current directory, git branch, and safe recent command terms (never raw commands or secrets) with the Nacre IME to improve its conversion suggestions. Default on.', descriptionKey: 'settings.nacre_bridge_desc' },
    ],
  },
  {
    title: 'Safety',
    titleKey: 'settings.section_safety',
    icon: 'shield',
    items: [
      { key: 'enableCommandSafety',  label: 'Command Safety', labelKey: 'settings.enable_safety',    type: 'boolean', source: 'settings' },
      { key: 'highContrastOutput',   label: 'High Contrast', labelKey: 'settings.high_contrast',     type: 'boolean', source: 'settings' },
      { key: 'notificationTriggerEnabled', label: 'Notification Triggers', labelKey: 'settings.notification_trigger_label', type: 'boolean', source: 'custom', description: 'Let agents fire when a notification arrives from a chosen app. Requires OS notification access (see below).' },
      { key: 'notificationOsAccess', label: 'Notification Access (OS)', labelKey: 'settings.notification_os_access_label', type: 'action', source: 'custom', actionLabel: 'Check / Grant' },
    ],
  },
  {
    title: 'Scouter',
    titleKey: 'settings.section_scouter',
    icon: 'radar',
    items: [
      { key: 'scouterEnabled', label: 'Scouter Service', labelKey: 'settings.scouter_enabled_label', type: 'boolean', source: 'custom', description: 'Enables the local widget, hook server, and JSONL watcher.' },
      { key: 'scouterDebugInfo', label: 'Scouter Debug Info', labelKey: 'settings.scouter_debug_label', type: 'action', source: 'custom', actionLabel: 'Show' },
      { key: 'scouterHookTemplate', label: 'Scouter Hook Template', labelKey: 'settings.scouter_hook_label', type: 'action', source: 'custom', actionLabel: 'Show' },
    ],
  },
  {
    title: 'Data',
    titleKey: 'settings.section_data',
    icon: 'storage',
    items: [
      { key: 'rerunSetup',       label: 'Re-run Setup Wizard', labelKey: 'settings.rerun_setup_label', type: 'action', source: 'custom', actionLabel: 'Run', description: 'Run initial setup again' },
      { key: 'exportLogs',        label: 'Export Logs', labelKey: 'settings.export_logs_label',    type: 'action', source: 'custom', actionLabel: 'Share as text' },
      { key: 'deleteHistory',     label: 'Delete All History', labelKey: 'settings.delete_history_label', type: 'action', source: 'custom', actionLabel: 'Delete', dangerAction: true },
    ],
  },
  // bug recovery (2026-04-27): user-facing escape hatch for the
  // freeze-on-launch failure mode where a corrupted ~/.shelly-cli.staging
  // tree (chmod a-w residue / partial cp clones / stale lockfile)
  // survives Android's task-kill from the recents list. Force-recover
  // wipes the persistent broken state so the next launch starts clean.
  {
    title: 'Recovery',
    titleKey: 'settings.section_recovery',
    icon: 'healing',
    items: [
      {
        key: 'forceRecoverFromFrozenState',
        label: 'Force-recover from frozen state', labelKey: 'settings.force_recover_label',
        type: 'action',
        source: 'custom',
        actionLabel: 'Recover',
        dangerAction: true,
        description: 'Clears ~/.shelly-cli.staging and stale update lockfile. Use if Shelly freezes on launch and task-kill alone does not help. Restart Shelly after.',
      },
    ],
  },
  {
    title: 'Sync',
    titleKey: 'settings.section_sync',
    icon: 'cloud',
    items: [
      { key: 'dotfilesPat',  label: 'GitHub PAT', labelKey: 'settings.dotfiles_pat_label',      type: 'secret', source: 'custom', description: 'For dotfiles gist sync' },
      { key: 'includeAgentData', label: 'Include Agents/Skills/Memory', labelKey: 'settings.include_agent_data_label', type: 'boolean', source: 'custom', description: 'Also back up agent definitions, skill recipes, and memory notes to the same Gist. Off by default — memory notes and agent prompts may contain personal facts.' },
      { key: 'syncToGist',   label: 'Sync to Gist', labelKey: 'settings.sync_to_gist_label',    type: 'action', source: 'custom', actionLabel: 'Upload' },
      { key: 'syncFromGist', label: 'Sync from Gist', labelKey: 'settings.sync_from_gist_label',  type: 'action', source: 'custom', actionLabel: 'Download' },
    ],
  },
];

// ─── Value helpers ────────────────────────────────────────────────────────────

function getValue(
  key: string,
  source: 'settings' | 'cosmetic' | 'custom',
  settings: ReturnType<typeof useSettingsStore.getState>['settings'],
  cosmetics: ReturnType<typeof useCosmeticStore.getState>,
  customValues: Record<string, unknown>,
): unknown {
  if (source === 'custom') return customValues[key];
  if (source === 'cosmetic') {
    return (cosmetics as unknown as Record<string, unknown>)[key];
  }
  // Handle nested keys like 'teamMembers.local'
  if (key.includes('.')) {
    const [parent, child] = key.split('.');
    const obj = (settings as Record<string, unknown>)[parent];
    return obj && typeof obj === 'object' ? (obj as Record<string, unknown>)[child] : undefined;
  }
  return (settings as Record<string, unknown>)[key];
}

function formatValue(value: unknown, type: SettingType): string {
  if (value === undefined || value === null) return '—';
  if (type === 'boolean') return value ? 'on' : 'off';
  if (type === 'number') return String(value);
  if (type === 'secret') return value ? '••••••••' : '(not set)';
  if (type === 'action') return '';
  return String(value);
}

// ─── EnumPickerSheet ──────────────────────────────────────────────────────────

interface EnumPickerProps {
  visible: boolean;
  label: string;
  options: string[];
  current: string;
  onSelect: (v: string) => void;
  onClose: () => void;
}

function EnumPickerSheet({ visible, label, options, current, onSelect, onClose }: EnumPickerProps) {
  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <Pressable style={styles.pickerBackdrop} onPress={onClose} />
      <Animated.View entering={SlideInDown.duration(200)} exiting={SlideOutDown.duration(150)} style={styles.pickerSheet}>
        <View style={styles.pickerHeader}>
          <Text style={styles.pickerTitle}>{label}</Text>
          <TouchableOpacity onPress={onClose}>
            <MaterialIcons name="close" size={20} color={C.text3} />
          </TouchableOpacity>
        </View>
        {options.map((opt) => (
          <TouchableOpacity
            key={opt}
            style={styles.pickerOption}
            onPress={() => { onSelect(opt); onClose(); }}
            activeOpacity={0.7}
          >
            <Text style={[styles.pickerOptionText, opt === current && styles.pickerOptionActive]}>
              {opt}
            </Text>
            {opt === current && (
              <MaterialIcons name="check" size={16} color={C.accent} />
            )}
          </TouchableOpacity>
        ))}
      </Animated.View>
    </Modal>
  );
}

interface ProfileFactsSheetProps {
  facts: string[];
  onDelete: (fact: string) => void;
  onClose: () => void;
}

function ProfileFactsSheet({ facts, onDelete, onClose }: ProfileFactsSheetProps) {
  const { t } = useTranslation();

  const confirmDeleteFact = useCallback((fact: string) => {
    Alert.alert(
      t('settings.profile_fact_delete_title'),
      t('settings.profile_fact_delete_body'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'),
          style: 'destructive',
          onPress: () => onDelete(fact),
        },
      ],
    );
  }, [onDelete, t]);

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose}>
      <Pressable style={styles.pickerBackdrop} onPress={onClose} />
      <Animated.View entering={SlideInDown.duration(200)} exiting={SlideOutDown.duration(150)} style={styles.factsSheet}>
        <View style={styles.pickerHeader}>
          <Text style={styles.pickerTitle}>{t('settings.profile_facts_title')}</Text>
          <TouchableOpacity onPress={onClose}>
            <MaterialIcons name="close" size={20} color={C.text3} />
          </TouchableOpacity>
        </View>
        <ScrollView style={styles.factsScroll} contentContainerStyle={styles.factsContent}>
          {facts.length === 0 ? (
            <Text style={styles.factsEmpty}>{t('settings.profile_facts_empty')}</Text>
          ) : facts.map((fact, index) => (
            <TouchableOpacity
              key={`${fact}-${index}`}
              style={styles.factRow}
              activeOpacity={1}
              onLongPress={() => confirmDeleteFact(fact)}
              delayLongPress={350}
            >
              <Text style={styles.factText}>{fact}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
        {facts.length > 0 && <Text style={styles.factsHint}>{t('settings.profile_facts_delete_hint')}</Text>}
      </Animated.View>
    </Modal>
  );
}

// ─── SettingRow ───────────────────────────────────────────────────────────────

interface SettingRowProps {
  def: SettingDef;
  value: unknown;
  onToggle: (def: SettingDef) => void;
  onStringEdit: (def: SettingDef, v: string) => void;
  onEnumOpen: (def: SettingDef) => void;
  onAction?: (def: SettingDef) => void;
  disabled?: boolean;
}

// Perf: memoized so a row only re-renders when ITS OWN value/disabled prop
// actually changes. This only pays off because the parent now hands every
// row the same stable top-level handler references (see ConfigTUI) instead
// of a fresh inline arrow per row per render — otherwise the memo would be
// defeated by the onToggle/onStringEdit/onEnumOpen/onAction props changing
// identity on every keystroke/store update elsewhere in the app.
const SettingRow = React.memo(function SettingRow({ def, value, onToggle, onStringEdit, onEnumOpen, onAction, disabled = false }: SettingRowProps) {
  // The parent already resolves labelKey/descriptionKey → t(...) before
  // spreading `def` down here (see the `<SettingRow def={{...def, label:
  // def.labelKey ? t(def.labelKey) : def.label, ...}}>` call site below),
  // so `def.label`/`def.description` arrive already localized — no need
  // to re-resolve them a second time here.
  const label = def.label;
  const description = def.description;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const startEdit = useCallback(() => {
    setDraft(String(value ?? ''));
    setEditing(true);
  }, [value]);

  const commitEdit = useCallback(() => {
    setEditing(false);
    if (def.type === 'number') {
      const n = parseFloat(draft);
      if (!isNaN(n)) {
        const clamped = def.min !== undefined && def.max !== undefined
          ? Math.max(def.min, Math.min(def.max, n))
          : n;
        onStringEdit(def, String(clamped));
      }
    } else {
      onStringEdit(def, draft);
    }
  }, [def, draft, onStringEdit]);

  const displayValue = formatValue(value, def.type);

  if (def.type === 'boolean') {
    return (
      <View style={styles.row}>
        <View style={styles.rowLeft}>
          <Text style={styles.rowKey}>{label}</Text>
          {description && <Text style={styles.rowDesc}>{description}</Text>}
        </View>
        <Switch
          value={Boolean(value)}
          onValueChange={() => onToggle(def)}
          disabled={disabled}
          trackColor={{ false: C.border, true: C.accent + '66' }}
          thumbColor={value ? C.accent : C.text3}
        />
      </View>
    );
  }

  if (def.type === 'enum') {
    return (
      <TouchableOpacity style={[styles.row, disabled && { opacity: 0.5 }]} onPress={() => onEnumOpen(def)} activeOpacity={0.7} disabled={disabled}>
        <View style={styles.rowLeft}>
          <Text style={styles.rowKey}>{label}</Text>
          {description && <Text style={styles.rowDesc}>{description}</Text>}
        </View>
        <View style={styles.rowRight}>
          <Text style={styles.rowValue}>{displayValue}</Text>
          <MaterialIcons name="chevron-right" size={16} color={C.text3} />
        </View>
      </TouchableOpacity>
    );
  }

  // action
  if (def.type === 'action') {
    return (
      <TouchableOpacity style={styles.row} onPress={() => onAction?.(def)} activeOpacity={0.7}>
        <View style={styles.rowLeft}>
          <Text style={[styles.rowKey, def.dangerAction && { color: C.errorText }]}>{label}</Text>
          {description && <Text style={styles.rowDesc}>{description}</Text>}
        </View>
        <View style={styles.rowRight}>
          <Text style={[styles.rowValue, def.dangerAction && { color: C.errorText }]}>{def.actionLabel ?? 'Run'}</Text>
          <MaterialIcons name="chevron-right" size={16} color={def.dangerAction ? C.errorText : C.text3} />
        </View>
      </TouchableOpacity>
    );
  }

  // secret (API key with masked display)
  if (def.type === 'secret') {
    if (editing) {
      return (
        <View style={styles.rowEditing}>
          <Text style={styles.rowKey}>{label}</Text>
          <TextInput
            style={styles.rowInput}
            value={draft}
            onChangeText={setDraft}
            onBlur={commitEdit}
            onSubmitEditing={commitEdit}
            autoFocus
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            selectionColor={C.accent}
            placeholderTextColor={C.text3}
            placeholder="Enter API key..."
          />
        </View>
      );
    }
    return (
      <TouchableOpacity style={styles.row} onPress={startEdit} activeOpacity={0.7}>
        <View style={styles.rowLeft}>
          <Text style={styles.rowKey}>{label}</Text>
          {description && <Text style={styles.rowDesc}>{description}</Text>}
        </View>
        <View style={styles.rowRight}>
          <Text style={[styles.rowValue, !value && { color: C.text3 }]}>{value ? '••••••••' : '(not set)'}</Text>
          <MaterialIcons name="edit" size={14} color={C.text3} />
        </View>
      </TouchableOpacity>
    );
  }

  // string / number
  if (editing) {
    return (
      <View style={styles.rowEditing}>
        <Text style={styles.rowKey}>{label}</Text>
        <TextInput
          style={styles.rowInput}
          value={draft}
          onChangeText={setDraft}
          onBlur={commitEdit}
          onSubmitEditing={commitEdit}
          autoFocus
          keyboardType={def.type === 'number' ? 'numeric' : 'default'}
          returnKeyType="done"
          selectionColor={C.accent}
          placeholderTextColor={C.text3}
        />
      </View>
    );
  }

  return (
    <TouchableOpacity style={styles.row} onPress={startEdit} activeOpacity={0.7}>
      <View style={styles.rowLeft}>
        <Text style={styles.rowKey}>{label}</Text>
        {description && <Text style={styles.rowDesc}>{description}</Text>}
      </View>
      <View style={styles.rowRight}>
        <Text style={styles.rowValue}>{displayValue}</Text>
        <MaterialIcons name="edit" size={14} color={C.text3} />
      </View>
    </TouchableOpacity>
  );
});

// ─── Main ConfigTUI ───────────────────────────────────────────────────────────

interface ConfigTUIProps {
  visible: boolean;
  onClose: () => void;
}

export function ConfigTUI({ visible, onClose }: ConfigTUIProps) {
  const { settings, updateSettings } = useSettingsStore();
  const { t } = useTranslation();
  const cosmetics = useCosmeticStore();
  const dotfiles = useDotfilesStore();
  const themeStore = useThemeStore();
  const i18n = useI18n();

  // Perf: these stores are read whole-store (SECTIONS references ~40
  // dynamic setting keys by string, so a tight per-field selector isn't
  // practical here). That means THIS component still re-renders on every
  // settings/cosmetic/theme/dotfiles/i18n mutation anywhere in the app —
  // but the ~40 SettingRow children below don't have to, as long as the
  // callbacks handed to them never change identity. Refs let getVal/
  // applyValue/handleAction stay referentially stable across renders while
  // still reading the latest state (refs are updated on every render, and
  // by the time a callback actually fires — from a user tap — the ref is
  // already current).
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const cosmeticsRef = useRef(cosmetics);
  cosmeticsRef.current = cosmetics;
  const dotfilesRef = useRef(dotfiles);
  dotfilesRef.current = dotfiles;
  const themeStoreRef = useRef(themeStore);
  themeStoreRef.current = themeStore;
  const i18nRef = useRef(i18n);
  i18nRef.current = i18n;

  const [picker, setPicker] = useState<{
    def: SettingDef;
    current: string;
  } | null>(null);

  // Custom context (loaded async)
  const [customContextText, setCustomContextText] = useState('');
  const [scouterEnabled, setScouterEnabled] = useState(false);
  const [notificationTriggerEnabled, setNotificationTriggerEnabled] = useState(false);
  const [cloudSyncBusy, setCloudSyncBusy] = useState(false);
  const [tailcatVisible, setTailcatVisible] = useState(false);
  const [profileFacts, setProfileFacts] = useState<string[] | null>(null);
  const cloudSyncBusyRef = useRef(false);
  useEffect(() => {
    if (visible) {
      logLifecycle('ConfigTUI', 'opened');
      loadCustomContext().then(setCustomContextText).catch((e) => {
        logError('ConfigTUI', 'Failed to load custom context', e);
      });
      TerminalEmulator.getScouterDebugInfo()
        .then((raw: string) => {
          const parsed = JSON.parse(raw);
          setScouterEnabled(Boolean(parsed?.enabled));
        })
        .catch((e: unknown) => {
          logError('ConfigTUI', 'Failed to load Scouter debug info', e);
        });
      TerminalEmulator.getNotificationTriggerEnabled()
        .then(setNotificationTriggerEnabled)
        .catch((e: unknown) => {
          logError('ConfigTUI', 'Failed to load notification-trigger flag', e);
        });
      // Native switches win (STOP-ALL / token regeneration may have turned them off).
      syncMcpSkipApprovalFromNative().catch((e: unknown) => {
        logError('ConfigTUI', 'Failed to read MCP run-without-approval', e);
      });
      syncApproveAllFromNative().catch((e: unknown) => {
        logError('ConfigTUI', 'Failed to read Skip all approvals', e);
      });
    }
  }, [visible]);

  // Build custom values map for 'custom' source items
  const customValues: Record<string, unknown> = useMemo(() => ({
    themeEngine: themeStore.currentThemeId,
    locale: i18n.locale,
    'teamMembers.gemini': settings.teamMembers?.gemini,
    'teamMembers.cerebras': settings.teamMembers?.cerebras,
    'teamMembers.groq': settings.teamMembers?.groq,
    'teamMembers.perplexity': settings.teamMembers?.perplexity,
    'teamMembers.local': settings.teamMembers?.local,
    customContext: customContextText,
    dotfilesPat: dotfiles.pat,
    includeAgentData: dotfiles.includeAgentData,
    scouterEnabled,
    notificationTriggerEnabled,
  }), [
    customContextText,
    dotfiles.pat,
    dotfiles.includeAgentData,
    i18n.locale,
    scouterEnabled,
    notificationTriggerEnabled,
    settings.teamMembers?.gemini,
    settings.teamMembers?.cerebras,
    settings.teamMembers?.groq,
    settings.teamMembers?.local,
    settings.teamMembers?.perplexity,
    themeStore.currentThemeId,
  ]);
  const customValuesRef = useRef(customValues);
  customValuesRef.current = customValues;

  // Perf: fully stable identity (empty dep array) — reads via refs above so
  // it never goes stale. This is what lets React.memo(SettingRow) actually
  // skip re-rendering rows whose value hasn't changed.
  const getVal = useCallback(
    (def: SettingDef) => getValue(def.key, def.source, settingsRef.current, cosmeticsRef.current, customValuesRef.current),
    [],
  );

  const applyValue = useCallback(
    async (def: SettingDef, rawValue: unknown) => {
      const settings = settingsRef.current;
      const cosmetics = cosmeticsRef.current;
      const themeStore = themeStoreRef.current;
      const i18n = i18nRef.current;
      const dotfiles = dotfilesRef.current;
      const isCloudSyncSetting =
        def.key === 'autonomousCloudConsent' ||
        def.key === 'autonomousCloudOnExhaustion';
      if (isCloudSyncSetting && cloudSyncBusyRef.current) return;
      if (isCloudSyncSetting) {
        cloudSyncBusyRef.current = true;
        setCloudSyncBusy(true);
      }
      try {
      const displayValue = def.type === 'secret' ? (rawValue ? 'set' : 'empty') : String(rawValue);
      logInfo('ConfigTUI', 'Setting ' + def.key + ' = ' + displayValue);
      // N1: enabling autonomous cloud needs informed consent — an unattended
      // agent will spend your cloud quota/cost without asking each time.
      if (def.key === 'autonomousCloudConsent' && rawValue === true) {
        const ok = await new Promise<boolean>((resolve) => {
          Alert.alert(
            'Autonomous cloud access',
            'Autonomous agents will use your configured cloud API keys (Gemini / Perplexity) UNATTENDED for web tasks.\n\n• Your key authenticates the request and is NEVER sent to the model.\n• A scheduled agent will consume your quota/cost without asking each time (Gemini free tier; Perplexity is paid).\n• Secrets are still always kept on-device; sending/running still needs your approval.\n\nEnable?',
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Enable', style: 'destructive', onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });
        if (!ok) return; // leave the toggle OFF
      }
      // Claude glibc S4: unattended use of a consumer subscription is a terms
      // question the user must decide knowingly; default OFF.
      if (def.key === 'claudeSubscriptionUnattended' && rawValue === true) {
        const ok = await new Promise<boolean>((resolve) => {
          Alert.alert(
            'Claude subscription for unattended runs',
            'Scheduled Claude Code agent runs will use your logged-in claude.ai subscription when no Anthropic API key is set.\n\n• Anthropic’s Consumer Terms limit automated access to a subscription; an API key is the supported way to run unattended.\n• Run now (you are present) can use the subscription without this setting.\n\nEnable?',
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Enable', style: 'destructive', onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });
        if (!ok) return; // leave the toggle OFF
      }
      // Same informed-consent shape as Autonomous Cloud above: this opt-in
      // removes a per-run human tap, so it states its own (narrow) blast
      // radius before it can be turned on.
      if (def.key === 'agentOptimisticWorkspaceWrites' && rawValue === true) {
        const ok = await new Promise<boolean>((resolve) => {
          Alert.alert(
            'Run workspace drafts without approval',
            'This covers ONE thing: a run whose only action saves a draft into the local agent-output folder.\n\n• Shelly takes an automatic git savepoint first, then runs immediately with no approval tap.\n• cli / notify / webhook / social-post / dm-reply — and any Obsidian or custom output — are NOT covered and still require approval.\n• Agent registration confirm, command-safety and the secret scan are unchanged.\n• The "Undo" affordance is not built yet, so no run actually takes this path today; this setting is here ahead of it.\n\nEnable?',
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Enable', style: 'destructive', onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });
        if (!ok) return; // leave the toggle OFF
      }
      // Same informed-consent shape as the two opt-ins above: enabling this
      // removes the interactive registration-confirm step for widget-ASK
      // `@agent` commands, so it states its own (narrow) blast radius first.
      // (2026-07-24 context: registration confirm-by-default is a deliberate
      // product-owner reversal — this opt-in never changes that default, it
      // only adds a widget-scoped, explicitly-enabled bypass.)
      if (def.key === 'widgetAgentRegistrationNoConfirm' && rawValue === true) {
        const ok = await new Promise<boolean>((resolve) => {
          Alert.alert(
            'Register widget agents without confirmation',
            'This covers ONE thing: an "@agent …" command entered in the home-screen widget\'s ASK dialog.\n\n• It registers immediately — the normal in-app confirmation bubble is skipped.\n• A notification reports each registration (name + schedule) right away.\n• "@agent" typed in the AI Pane is NOT affected and still confirms.\n• Commands with an unclear schedule, assumed values, or external-posting actions (social-post) still open the normal in-app flow.\n• Per-run action approval, command-safety and the secret scan are unchanged.\n\nEnable?',
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Enable', style: 'destructive', onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });
        if (!ok) return; // leave the toggle OFF
      }
      try {
      // Custom source handling
      if (def.source === 'custom') {
        switch (def.key) {
          case 'themeEngine':
            themeStore.setTheme(String(rawValue));
            break;
          case 'locale':
            i18n.setLocale(String(rawValue) as any);
            break;
          case 'customContext':
            setCustomContextText(String(rawValue));
            saveCustomContext(String(rawValue));
            break;
          case 'scouterEnabled': {
            const enabled = Boolean(rawValue);
            TerminalEmulator.setScouterEnabled(enabled)
              .then(() => {
                setScouterEnabled(enabled);
                ToastAndroid.show(enabled ? 'Scouter enabled' : 'Scouter disabled', ToastAndroid.SHORT);
              })
              .catch((e: unknown) => {
                logError('ConfigTUI', 'Failed to toggle Scouter', e);
                Alert.alert('Scouter failed', String((e as any)?.message || e));
              });
            break;
          }
          case 'notificationTriggerEnabled': {
            const enabled = Boolean(rawValue);
            TerminalEmulator.setNotificationTriggerEnabled(enabled)
              .then(() => {
                setNotificationTriggerEnabled(enabled);
                ToastAndroid.show(enabled ? 'Notification triggers enabled' : 'Notification triggers disabled', ToastAndroid.SHORT);
              })
              .catch((e: unknown) => {
                logError('ConfigTUI', 'Failed to toggle notification triggers', e);
                Alert.alert('Notification triggers failed', String((e as any)?.message || e));
              });
            break;
          }
          case 'dotfilesPat':
            dotfiles.setPat(String(rawValue));
            break;
          case 'includeAgentData':
            dotfiles.setIncludeAgentData(Boolean(rawValue));
            break;
          default:
            // teamMembers.xxx
            if (def.key.startsWith('teamMembers.')) {
              const member = def.key.split('.')[1];
              updateSettings({
                teamMembers: { ...settings.teamMembers, [member]: Boolean(rawValue) },
              } as any);
            }
            break;
        }
        return;
      }
      if (def.source === 'settings' && def.key === 'mcpSkipApproval') {
        // The native Keystore-HMAC'd switch is the truth; this toggle is the
        // ONLY place that may turn it on (lib/mcp-skip-approval.ts).
        await setMcpSkipApprovalFromToggle(rawValue === true);
        return;
      }
      if (def.source === 'settings' && def.key === 'approveAllWithoutAsking') {
        // The native Keystore-HMAC'd switch is the truth (lib/approve-all-without-asking.ts);
        // this toggle is the ONLY place that may turn it on. "Skip all
        // approvals" covers MCP run_command / write_file too, which are decided
        // natively (headless): turn that native switch on from this same tap.
        // Turning the master switch off leaves "MCP: Run without approval" as
        // it is (it has its own row).
        const on = await setApproveAllFromToggle(rawValue === true);
        if (on) await setMcpSkipApprovalFromToggle(true);
        return;
      }
      if (def.source === 'settings') {
        // Handle nested keys
        if (def.key.includes('.')) {
          const [parent, child] = def.key.split('.');
          const current = (settings as Record<string, unknown>)[parent] ?? {};
          updateSettings({ [parent]: { ...(current as object), [child]: rawValue } } as any);
        } else {
          updateSettings({ [def.key]: rawValue } as any);
          if (
            def.key === 'autonomousCloudConsent' ||
            def.key === 'autonomousCloudOnExhaustion'
          ) {
            // Consent flush also re-bakes autonomous agents' on-disk scripts so
            // a scheduled fire picks up the toggle immediately (N1 follow-up).
            await flushAutonomousCloudEnvSync(def.label);
          } else if (def.type === 'secret' || def.key === 'geminiModel' || def.key === 'claudeSubscriptionUnattended') {
            await flushPendingAgentEnvSync(def.label);
          } else if (def.key === 'localLlmUrl' || def.key === 'localLlmModel') {
            await flushPendingAgentEnvSync(def.label, 'setting');
          }
        }
      } else {
        // cosmetic store
        switch (def.key) {
          case 'crtEnabled':    cosmetics.setCrt(Boolean(rawValue)); break;
          case 'crtIntensity':  cosmetics.setCrtIntensity(Number(rawValue)); break;
          case 'soundProfile':  cosmetics.setSoundProfile(rawValue as SoundProfile); break;
          case 'fontFamily':    cosmetics.setFontFamily(rawValue as FontFamily); break;
          case 'hapticEnabled': cosmetics.setHapticEnabled(Boolean(rawValue)); break;
          default: break;
        }
      }
      } catch (e) {
        logError('ConfigTUI', 'Failed to apply ' + def.key, e);
      }
      } finally {
        if (isCloudSyncSetting) {
          cloudSyncBusyRef.current = false;
          setCloudSyncBusy(false);
        }
      }
    },
    // updateSettings is a stable zustand action reference; everything else
    // is read from refs above, so this callback never needs to be recreated.
    [updateSettings],
  );

  // Action handlers
  const handleAction = useCallback((def: SettingDef) => {
    const dotfiles = dotfilesRef.current;
    logInfo('ConfigTUI', 'Action: ' + def.key);
    switch (def.key) {
      case 'tailcatTransfer': setTailcatVisible(true); break;
      case 'rerunSetup': {
        resetSetup().then(() => {
          const session = useTerminalStore.getState().sessions[0];
          if (session?.nativeSessionId) {
            runFirstLaunchSetup(session.nativeSessionId);
          }
        });
        onClose();
        break;
      }
      case 'exportLogs': {
        const text = buildRecentTerminalLogsText(500);
        Share.share({ message: text, title: 'Shelly Terminal Logs' });
        break;
      }
      case 'copyMcpToken': {
        getOrCreateMCPToken()
          .then((token) => Clipboard.setStringAsync(token))
          .then(() => ToastAndroid.show(t('settings.mcp_token_copied_toast'), ToastAndroid.SHORT))
          .catch((e: unknown) => Alert.alert(t('settings.mcp_token_copy_failed_title'), String((e as any)?.message || e)));
        break;
      }
      case 'regenerateMcpToken': {
        Alert.alert(t('settings.mcp_token_regenerate_confirm_title'), t('settings.mcp_token_regenerate_confirm_body'), [
          { text: t('common.cancel'), style: 'cancel' },
          {
            text: t('settings.mcp_token_regenerate_confirm_ok'),
            style: 'destructive',
            onPress: () => {
              regenerateMCPToken()
                .then((result) => {
                  if (result.check === 'restart_failed') {
                    Alert.alert(t('settings.mcp_token_regenerate_failed_title'), t('settings.mcp_token_regenerate_restart_failed'));
                  } else if (result.check === 'failed_server_off') {
                    Alert.alert(
                      t('settings.mcp_token_regenerate_failed_title'),
                      t('settings.mcp_token_regenerate_save_failed') + (result.error ? `\n\n${result.error}` : ''),
                    );
                  } else {
                    ToastAndroid.show(
                      t(result.wasRunning ? 'settings.mcp_token_regenerated_restarted_toast' : 'settings.mcp_token_regenerated_toast'),
                      ToastAndroid.SHORT,
                    );
                  }
                })
                .catch((e: unknown) => Alert.alert(t('settings.mcp_token_regenerate_failed_title'), String((e as any)?.message || e)));
            },
          },
        ]);
        break;
      }
      case 'deleteHistory':
        Alert.alert('Delete All History', 'This cannot be undone.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Delete', style: 'destructive', onPress: () => {
            useTerminalStore.getState().sessions.forEach(s => useTerminalStore.getState().clearSession(s.id));
            ToastAndroid.show('History deleted', ToastAndroid.SHORT);
          }},
        ]);
        break;
      case 'resetUserProfile':
        Alert.alert(t('settings.profile_reset_confirm_title'), t('settings.profile_reset_confirm_body'), [
          { text: t('common.cancel'), style: 'cancel' },
          {
            text: t('settings.profile_reset_action'),
            style: 'destructive',
            onPress: () => {
              resetUserProfile()
                .then(() => ToastAndroid.show(t('settings.profile_reset_done_toast'), ToastAndroid.SHORT))
                .catch((e: unknown) => Alert.alert(t('settings.profile_reset_failed_title'), String((e as any)?.message || e)));
            },
          },
        ]);
        break;
      case 'viewProfileFacts':
        loadUserProfile()
          .then((profile) => setProfileFacts([...profile.facts]))
          .catch((e: unknown) => Alert.alert(t('settings.profile_facts_load_failed_title'), String((e as any)?.message || e)));
        break;
      case 'syncToGist':
        dotfiles.syncToGist();
        ToastAndroid.show('Syncing to Gist...', ToastAndroid.SHORT);
        break;
      case 'syncFromGist':
        dotfiles.syncFromGist();
        ToastAndroid.show('Syncing from Gist...', ToastAndroid.SHORT);
        break;
      case 'forceRecoverFromFrozenState':
        Alert.alert(
          'Force-recover Shelly?',
          'Wipes ~/.shelly-cli.staging and the stale update lockfile. ' +
          'Live install (~/.shelly-cli) is preserved — your CLIs keep working. ' +
          'Use this only if Shelly freezes on launch and task-kill from the ' +
          'recents list does not recover.\n\n' +
          'After recovery, fully close Shelly (recents → swipe up) and ' +
          'relaunch. The next launch will refresh from upstream automatically.',
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Recover',
              style: 'destructive',
              onPress: async () => {
                try {
                  const result = await TerminalEmulator.forceRecoverFromFrozenState();
                  const cleanedCount = Array.isArray(result?.cleaned) ? result.cleaned.length : 0;
                  const errorCount = Array.isArray(result?.errors) ? result.errors.length : 0;
                  if (errorCount > 0) {
                    Alert.alert(
                      'Recovery completed with warnings',
                      `Cleaned ${cleanedCount} item(s). ${errorCount} could not be removed:\n\n` +
                      (result.errors as string[]).slice(0, 5).join('\n') +
                      (errorCount > 5 ? `\n…+${errorCount - 5} more` : ''),
                    );
                  } else {
                    Alert.alert(
                      'Recovery complete',
                      `Cleaned ${cleanedCount} item(s). Force-stop Shelly and relaunch.`,
                    );
                  }
                  logInfo('ConfigTUI', 'forceRecoverFromFrozenState ok=' + result?.ok + ' cleaned=' + cleanedCount + ' errors=' + errorCount);
                } catch (e: any) {
                  logError('ConfigTUI', 'forceRecoverFromFrozenState failed', e);
                  Alert.alert('Recovery failed', String(e?.message || e));
                }
              },
            },
          ],
        );
        break;
      case 'scouterDebugInfo':
        (async () => {
          try {
            const info = await TerminalEmulator.getScouterDebugInfo();
            Alert.alert('Scouter Debug', info.slice(0, 3500));
          } catch (e: any) {
            Alert.alert('Scouter Debug failed', String(e?.message || e));
          }
        })();
        break;
      case 'scouterHookTemplate':
        (async () => {
          try {
            const codex = await TerminalEmulator.getScouterHookTemplate('codex');
            const local = await TerminalEmulator.getScouterHookTemplate('local');
            Alert.alert('Scouter Hooks', `Codex:\n${codex}\n\nLocal LLM:\n${local}`.slice(0, 3500));
          } catch (e: any) {
            Alert.alert('Scouter Hooks failed', String(e?.message || e));
          }
        })();
        break;
      case 'notificationOsAccess':
        (async () => {
          try {
            const granted = await TerminalEmulator.hasNotificationListenerAccess();
            if (granted) {
              Alert.alert('Notification access', 'Already granted — Shelly can read notifications for the trigger feature.');
            } else {
              Alert.alert(
                'Notification access',
                'Not granted yet. Opening Android Settings — enable "Shelly" under Notification access, then return here.',
                [{ text: 'OK', onPress: () => TerminalEmulator.requestNotificationListenerAccess() }],
              );
            }
          } catch (e: any) {
            Alert.alert('Notification access check failed', String(e?.message || e));
          }
        })();
        break;
    }
    // dotfiles is read from a ref above; onClose is the ShellLayout-provided
    // closeConfig callback (useCallback([]) there), so this stays stable too.
  }, [onClose, t]);

  const handleToggle = useCallback(
    (def: SettingDef) => applyValue(def, !getVal(def)),
    [applyValue, getVal],
  );

  const handleStringEdit = useCallback(
    (def: SettingDef, raw: string) => {
      const coerced = def.type === 'number' ? parseFloat(raw) : raw;
      applyValue(def, isNaN(coerced as number) ? raw : coerced);
    },
    [applyValue],
  );

  const handleEnumOpen = useCallback((def: SettingDef) => {
    setPicker({ def, current: String(getVal(def) ?? '') });
  }, [getVal]);

  const handleDeleteProfileFact = useCallback((fact: string) => {
    deleteProfileFact(fact)
      .then(() => setProfileFacts((current) => current?.filter((entry) => entry !== fact) ?? null))
      .catch((e: unknown) => Alert.alert(t('settings.profile_fact_delete_failed_title'), String((e as any)?.message || e)));
  }, [t]);

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <Pressable style={styles.backdrop} onPress={onClose} />

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.container}
        pointerEvents="box-none"
      >
        <Animated.View entering={SlideInDown.duration(220)} exiting={SlideOutDown.duration(180)} style={styles.panel}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <MaterialIcons name="tune" size={18} color={C.accent} />
              <Text style={styles.headerTitle}>shelly config</Text>
            </View>
            <TouchableOpacity onPress={onClose} hitSlop={8}>
              <MaterialIcons name="close" size={20} color={C.text3} />
            </TouchableOpacity>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {SECTIONS.map((section, si) => (
              <View key={section.title} style={si > 0 ? styles.section : styles.sectionFirst}>
                {/* Section header */}
                <View style={styles.sectionHeader}>
                  <MaterialIcons name={section.icon as any} size={13} color={C.accent} />
                  <Text style={styles.sectionTitle}>{(section.titleKey ? t(section.titleKey) : section.title).toUpperCase()}</Text>
                </View>

                {/* Rows */}
                <View style={styles.card}>
                  {section.items.map((def, ri) => (
                    <View key={def.key}>
                      {ri > 0 && <View style={styles.divider} />}
                      <SettingRow
                        def={{
                          ...def,
                          label: def.labelKey ? t(def.labelKey) : def.label,
                          description: def.descriptionKey ? t(def.descriptionKey) : def.description,
                          actionLabel: def.actionLabelKey ? t(def.actionLabelKey) : def.actionLabel,
                        }}
                        value={getVal(def)}
                        onToggle={handleToggle}
                        onStringEdit={handleStringEdit}
                        onEnumOpen={handleEnumOpen}
                        onAction={handleAction}
                        disabled={cloudSyncBusy && (
                          def.key === 'autonomousCloudConsent' ||
                          def.key === 'autonomousCloudOnExhaustion'
                        )}
                      />
                    </View>
                  ))}
                </View>
              </View>
            ))}

            {/* Footer hint */}
            <Text style={styles.footer}>
              {'shelly config set <key> <value>  ·  shelly config get <key>'}
            </Text>
            {settings.uiFont === 'case-file' && (
              // Pure flavor text — no real model/hardware behind it, just
              // the "wolf in sheep's clothing" bit leaning a little further
              // into the fake-vintage-hardware disguise.
              <Text style={styles.footer}>{'MODEL: SHELLY-CF98  ·  SER: 0001'}</Text>
            )}
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>

      {tailcatVisible && <TailcatTransferSheet onClose={() => setTailcatVisible(false)} />}
      {/* Enum picker sheet */}
      {picker && (
        <EnumPickerSheet
          visible
          label={picker.def.label}
          options={picker.def.options ?? []}
          current={picker.current}
          onSelect={(v) => applyValue(picker.def, v)}
          onClose={() => setPicker(null)}
        />
      )}
      {profileFacts && (
        <ProfileFactsSheet
          facts={profileFacts}
          onDelete={handleDeleteProfileFact}
          onClose={() => setProfileFacts(null)}
        />
      )}
    </Modal>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

// 2026-08-30: see the identical constant + comment in SettingsDropdown.tsx.
// `maxHeight: '85%'` is a Yoga percentage resolved against this modal's
// flexbox-positioned container (not a plain `height` number), which is
// exactly the class of layout this screen's ScrollView has repeatedly hit a
// touch/scroll-offset desync bug on (see the `scroll` style's own bug #138
// comment below). Computing an absolute pixel cap up front avoids the
// percentage-resolution ambiguity entirely.
const PANEL_MAX_HEIGHT = Math.round(Dimensions.get('window').height * 0.85);

const styles = createThemedStyles(() => ({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
  },
  container: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  panel: {
    backgroundColor: C.bgDeep,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: PANEL_MAX_HEIGHT,
    // Without this, panel's height is 'auto' (content-driven) inside a
    // justifyContent:'flex-end' parent, which makes the ScrollView below
    // (previously `flex: 1`) unable to resolve any space to grow into —
    // Yoga can't give a flexGrow child a share of a still-undetermined
    // parent height, so it silently collapses to 0 and only the header
    // renders. flexShrink lets panel size from its children's natural
    // height (header + scroll content) and only shrink once that exceeds
    // maxHeight, which is what actually makes the cap take effect.
    flexShrink: 1,
    borderTopWidth: 1,
    borderColor: C.border,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerTitle: {
    color: C.text1,
    fontSize: 15,
    fontWeight: '600',
    fontFamily: 'JetBrainsMono_400Regular',
  },
  // NOT `flex: 1` — see panel's flexShrink comment. flexGrow: 0 stops this
  // ScrollView from demanding a share of panel's still-undetermined auto
  // height; flexShrink: 1 lets it size to its natural content height and
  // only shrink once panel hits maxHeight, which is what makes the sheet
  // both auto-size to short content AND cap+scroll for long content.
  // minHeight: 0 is required alongside flexShrink — Yoga's default
  // flexBasis is the content's own natural height, so without an explicit
  // floor a flex item won't shrink past that size. Without this the
  // ScrollView's laid-out height can stay taller than its actual clipped
  // viewport, desyncing its internal scroll-range math from what's visibly
  // on screen (a slow drag appears to do nothing; only a fast fling that
  // outruns the mismatch visibly moves content).
  scroll: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  scrollContent: { paddingBottom: 32 },

  sectionFirst: { marginTop: 12 },
  section: { marginTop: 20 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  sectionTitle: {
    color: C.accent,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1.2,
  },
  card: {
    marginHorizontal: 12,
    backgroundColor: C.bgSurface,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: C.border,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: C.border,
    marginLeft: 12,
  },

  // Row
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 44,
  },
  rowEditing: {
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  rowLeft: { flex: 1, marginRight: 8 },
  rowKey: {
    color: C.text1,
    fontSize: 13,
  },
  rowDesc: {
    color: C.text3,
    fontSize: 11,
    marginTop: 1,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  rowValue: {
    color: C.accent,
    fontSize: 13,
    fontFamily: 'JetBrainsMono_400Regular',
  },
  rowInput: {
    color: C.accent,
    fontSize: 13,
    fontFamily: 'JetBrainsMono_400Regular',
    borderBottomWidth: 1,
    borderBottomColor: C.accent,
    paddingVertical: 4,
    marginTop: 4,
  },

  // Picker sheet
  pickerBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  pickerSheet: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: C.bgSurface,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: 1,
    borderColor: C.border,
    paddingBottom: 28,
  },
  pickerHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
  },
  pickerTitle: {
    color: C.text1,
    fontSize: 14,
    fontWeight: '600',
  },
  pickerOption: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: C.border,
  },
  pickerOptionText: {
    color: C.text3,
    fontSize: 14,
    fontFamily: 'JetBrainsMono_400Regular',
  },
  pickerOptionActive: {
    color: C.accent,
  },
  factsSheet: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    maxHeight: '75%',
    backgroundColor: C.bgSurface,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: 1,
    borderColor: C.border,
    paddingBottom: 20,
  },
  // Same flexShrink/minHeight fix as `scroll` above — this sheet's own
  // maxHeight: '75%' cap on factsSheet has the identical shrink-clamping gap.
  factsScroll: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  factsContent: { paddingBottom: 8 },
  factRow: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: C.border,
  },
  factText: {
    color: C.text1,
    fontSize: 13,
    fontFamily: 'JetBrainsMono_400Regular',
  },
  factsEmpty: {
    color: C.text3,
    fontSize: 13,
    textAlign: 'center',
    padding: 24,
  },
  factsHint: {
    color: C.text3,
    fontSize: 10,
    textAlign: 'center',
    paddingTop: 10,
    paddingHorizontal: 16,
  },

  footer: {
    color: C.text3,
    fontSize: 10,
    textAlign: 'center',
    marginTop: 20,
    fontFamily: 'JetBrainsMono_400Regular',
  },
}));
