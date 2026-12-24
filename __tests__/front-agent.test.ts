/**
 * Front agent (窓口, BASHRC_VERSION 284): settings.frontAgent picks which
 * agent CLI's INTERACTIVE TUI starts in the first terminal tab at app start.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_FRONT_AGENT,
  __resetFrontAgentLaunchForTests,
  claimFrontAgentLaunch,
  frontAgentEnvValue,
  normalizeFrontAgent,
  settleFrontAgentLaunch,
} from '../lib/front-agent';

const ROOT = path.join(__dirname, '..');
const KT_DIR = 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator';
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const homeKt = read(`${KT_DIR}/HomeInitializer.kt`);

/** The generated bash lines (sb.appendLine("...") bodies, unescaped). */
function bashLines(): string[] {
  const out: string[] = [];
  for (const line of homeKt.split(/\r?\n/)) {
    const m = /^\s*sb\.appendLine\("(.*)"\)\s*$/.exec(line);
    if (m) out.push(m[1].replace(/\\(.)/g, '$1'));
  }
  return out;
}

describe('front agent setting', () => {
  it('defaults to none (current behaviour: plain bash)', () => {
    expect(DEFAULT_FRONT_AGENT).toBe('none');
    expect(read('store/settings-store.ts')).toMatch(/frontAgent: DEFAULT_FRONT_AGENT,/);
  });

  it('normalizes unknown persisted values to none, and loadSettings applies that', () => {
    expect(normalizeFrontAgent(undefined)).toBe('none');
    expect(normalizeFrontAgent('gemini')).toBe('none');
    // Removed 2026-12-24: a phone that still has it saved gets plain bash.
    expect(normalizeFrontAgent('antigravity')).toBe('none');
    expect(normalizeFrontAgent('claude')).toBe('claude');
    const store = read('store/settings-store.ts');
    expect(store).toMatch(/settings\.frontAgent = normalizeFrontAgent\(settings\.frontAgent\);\r?\n\s*shouldPersist = true;/);
  });

  it('persists through updateSettings like every other non-secret setting', () => {
    // updateSettings writes the whole stripApiKeys(updated) blob to
    // AsyncStorage 'shelly_settings' (through the serial persist queue, see
    // registerSettingsPersistHook); frontAgent is a plain AppSettings key.
    const store = read('store/settings-store.ts');
    expect(store).toContain('persistSettingsBlob(updated, JSON.stringify(stripApiKeys(updated))');
    expect(store).toContain("await AsyncStorage.setItem('shelly_settings', blob)");
    expect(read('store/types.ts')).toMatch(/frontAgent\?: 'none' \| 'claude';/);
  });

  it('maps settings to the native env value', () => {
    expect(frontAgentEnvValue('none')).toBeNull();
    expect(frontAgentEnvValue('antigravity')).toBeNull();
    expect(frontAgentEnvValue('claude')).toBe('claude');
    expect(frontAgentEnvValue('agy')).toBeNull();
  });
});

describe('front agent launch slot (once per app start, primary tab only)', () => {
  beforeEach(() => __resetFrontAgentLaunchForTests());

  it('only the primary session can claim it', () => {
    expect(claimFrontAgentLaunch({ sessionId: 's2', primarySessionId: 's1', setting: 'claude' })).toBeNull();
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBe('claude');
  });

  it('launches at most once, even for a later tab or the same tab', () => {
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBe('claude');
    settleFrontAgentLaunch('s1', true);
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBeNull();
    expect(claimFrontAgentLaunch({ sessionId: 's3', primarySessionId: 's3', setting: 'claude' })).toBeNull();
  });

  it("'none' at start still uses up the slot (changing the setting later does not launch in a new tab)", () => {
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'none' })).toBeNull();
    settleFrontAgentLaunch('s1', true);
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBeNull();
  });

  it('a failed native create lets the retry of the same primary tab claim again', () => {
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBe('claude');
    settleFrontAgentLaunch('s1', false);
    expect(claimFrontAgentLaunch({ sessionId: 's1', primarySessionId: 's1', setting: 'claude' })).toBe('claude');
  });
});

describe('native plumbing', () => {
  it('createSession allowlists the value and only passes it on a fresh fork', () => {
    const mod = read(`${KT_DIR}/TerminalEmulatorModule.kt`);
    expect(mod).toContain('(config["frontAgent"] as? String)?.takeIf { it == "claude" }');
    // The resumed-session early return comes before the front agent is read.
    expect(mod.indexOf('"resumed" to true')).toBeLessThan(mod.indexOf('config["frontAgent"]'));
  });

  it('shelly-pty.c exports SHELLY_FRONT_AGENT only for claude', () => {
    const c = read('modules/terminal-emulator/android/src/main/jni/shelly-pty.c');
    expect(c).toMatch(/if \(frontAgent && strcmp\(frontAgent, "claude"\) == 0\) \{\r?\n\s*setenv\("SHELLY_FRONT_AGENT", frontAgent, 1\);/);
    // setenv must come after clearenv() so it survives.
    expect(c.indexOf('clearenv();')).toBeLessThan(c.indexOf('setenv("SHELLY_FRONT_AGENT"'));
  });
});

describe('front agent .bashrc snippet (v284)', () => {
  const lines = bashLines();
  const all = lines.join('\n');

  it('bumped BASHRC_VERSION to 284 (283 is reserved for S4)', () => {
    expect(Number(homeKt.match(/private const val BASHRC_VERSION = (\d+)/)![1])).toBeGreaterThanOrEqual(284);
  });

  it('captures the value only in an interactive shell and unsets the env var at the top', () => {
    const capture = lines.indexOf('case "$-" in *i*) __shelly_front_agent="${SHELLY_FRONT_AGENT:-}" ;; esac');
    const unsetEnv = lines.indexOf('unset SHELLY_FRONT_AGENT');
    expect(capture).toBeGreaterThan(0);
    expect(unsetEnv).toBe(capture + 1);
    // Before any function definition (i.e. before anything can be spawned).
    expect(unsetEnv).toBeLessThan(lines.findIndex((l) => l.startsWith('claude() {')));
    expect(unsetEnv).toBeLessThan(lines.findIndex((l) => l.startsWith('__shelly_toybox() {')));
    // Never exported.
    expect(all).not.toMatch(/export __shelly_front_agent/);
  });

  const start = lines.indexOf('if [ -n "${__shelly_front_agent:-}" ]; then');
  // The block ends at the unconditional `unset` right after its closing `fi`.
  const end = lines.findIndex((l, i) => i > start && l === 'fi' && lines[i + 1] === 'unset __shelly_front_agent');
  const block = lines.slice(start, end + 2);
  const launch = block.join('\n');

  it('launch block is the very last thing in .bashrc (after PROMPT_COMMAND / MOTD)', () => {
    expect(start).toBeGreaterThan(lines.indexOf('PROMPT_COMMAND=__shelly_prompt_command'));
    expect(start).toBeGreaterThan(lines.indexOf('  touch "$HOME/.shelly_motd_shown"'));
    expect(end).toBeGreaterThan(start);
    expect(homeKt).toMatch(/appendSessionSetup\(sb, libDir\)\s*\}/);
    expect(homeKt).toMatch(/sb\.appendLine\("unset __shelly_front_agent"\)\s*\}\s*\}/);
    expect(homeKt).toMatch(/Bashrc\.appendTo\(sb, home, libDir, agentEscalationDir\)\s*bashrc\.writeText\(sb\.toString\(\)\)/);
    expect(block.length).toBeGreaterThan(5);
  });

  it('clears the shell variable before running the CLI (no re-launch on re-source)', () => {
    const claudeCase = launch.indexOf('    claude)');
    expect(launch.indexOf('unset __shelly_front_agent', claudeCase)).toBeLessThan(launch.indexOf('then claude', claudeCase));
  });

  it('checks the installed binary and function, else prints a one-line hint and stays in bash', () => {
    expect(launch).toContain('if [ -e "$HOME/.shelly-runtime/claude-glibc/claude" ] && declare -F claude >/dev/null; then claude\n');
    expect(launch).toMatch(/else printf '[^\n]*Claude Code is not installed[^\n]*' >&2; fi ;;/);
    // Never `exec`: when the CLI exits the user lands in this tab's bash.
    expect(launch).not.toMatch(/\bexec\b/);
  });

  it('runs the interactive TUI with no arguments', () => {
    expect(launch).toMatch(/then claude\n/);
  });
});
