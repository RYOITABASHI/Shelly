/**
 * The remote local-LLM key (LOCAL_LLM_API_KEY, executor v77) is bound to the
 * LOCAL_LLM_URL it was staged for. Every .env sync that writes LOCAL_LLM_URL
 * compares, inside its locked rewrite, the URL ON DISK with the new value
 * and drops the key unless the complete URLs match — so a failed earlier sync
 * cannot leave an old key paired with a new URL. The generated shell command is
 * executed here against a temporary HOME. Mocks mirror
 * settings-store-openrouter-env-sync.test.ts. Dummy values only.
 */
jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Platform: { OS: 'android', select: (obj: Record<string, unknown>) => obj.android ?? obj.default },
  AccessibilityInfo: {
    isReduceMotionEnabled: () => Promise.resolve(false),
    addEventListener: () => ({ remove: jest.fn() }),
  },
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(() => Promise.resolve(null)),
    setItem: jest.fn(() => Promise.resolve()),
    removeItem: jest.fn(() => Promise.resolve()),
    clear: jest.fn(() => Promise.resolve()),
  },
}));

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSettingsStore } from '@/store/settings-store';
import { useAgentStore } from '@/store/agent-store';

const DUMMY_KEY = 'dummy-local-llm-key-0123456789';

function makeHome(envText: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llm-bind-'));
  fs.mkdirSync(path.join(home, '.shelly/agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.shelly/agents/.env'), envText);
  return home;
}

/** updateSettings, then run the queued .env sync in `home`; returns the new .env. */
function saveAndSync(home: string, partial: Record<string, string>): string {
  useAgentStore.getState().setPendingEnvSync('');
  useSettingsStore.getState().updateSettings(partial as any);
  const cmd = useAgentStore.getState().pendingEnvSync;
  useAgentStore.getState().setPendingEnvSync('');
  const r = spawnSync('sh', ['-c', cmd], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  expect(r.status).toBe(0);
  return fs.readFileSync(path.join(home, '.shelly/agents/.env'), 'utf8');
}

describe('settings-store — remote local-LLM key binding', () => {
  it('does not authorize syncing fallback defaults after a settings read failure', async () => {
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('storage unavailable'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await useSettingsStore.getState().loadSettings();
      expect(useSettingsStore.getState()).toMatchObject({
        isBaseSettingsLoaded: true,
        isLocalLlmSettingsReady: false,
      });
    } finally {
      consoleError.mockRestore();
    }
    useSettingsStore.getState().updateSettings({ localLlmUrl: 'http://100.100.1.2:8080' });
    expect(useSettingsStore.getState().isLocalLlmSettingsReady).toBe(true);
    useAgentStore.getState().setPendingEnvSync('');
  });

  it('drops LOCAL_LLM_API_KEY when the URL on disk changes, in the same rewrite', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\nGROQ_MODEL='m'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.3:8080' });
    expect(env).toContain("LOCAL_LLM_URL='http://100.100.1.3:8080'");
    expect(env).not.toContain('LOCAL_LLM_API_KEY');
    expect(env).not.toContain(DUMMY_KEY);
    expect(env).toContain("GROQ_MODEL='m'");
  });

  it('keeps the key when the same URL is saved again', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080' });
    expect(env).toContain(`LOCAL_LLM_API_KEY='${DUMMY_KEY}'`);
  });

  it.each(['http://100.100.1.2:8080/v1', '"http://100.100.1.2:8080/v1"'])(
    'keeps the staged key for an equivalent canonical assignment: %s',
    (previousValue) => {
      const home = makeHome(`LOCAL_LLM_URL=${previousValue}\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
      const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080/v1' });
      expect(env).toContain("LOCAL_LLM_URL='http://100.100.1.2:8080/v1'");
      expect(env).toContain(`LOCAL_LLM_API_KEY='${DUMMY_KEY}'`);
    },
  );

  it('drops the key and removes assignments the executor sees after trimming Unicode whitespace', () => {
    const home = makeHome(
      `LOCAL_LLM_URL='http://100.100.1.2:8080'\n\uFEFFLOCAL_LLM_URL='http://100.100.1.3:8080'\n` +
      `LOCAL_LLM_API_KEY='${DUMMY_KEY}'\n\u00A0export LOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`,
    );
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080' });
    expect(env).not.toContain(DUMMY_KEY);
    expect(env.match(/LOCAL_LLM_URL/g)).toHaveLength(1);
  });

  it('a failed earlier sync cannot rebind: the retry compares with the file, not with in-memory settings', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    // Settings moves to B but its sync never runs (lost / failed).
    useSettingsStore.getState().updateSettings({ localLlmUrl: 'http://100.100.1.9:8080' });
    useAgentStore.getState().setPendingEnvSync('');
    // Saving B again: in memory B === B, but the file still has A and its key.
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.9:8080' });
    expect(env).toContain("LOCAL_LLM_URL='http://100.100.1.9:8080'");
    expect(env).not.toContain(DUMMY_KEY);
  });

  it('duplicate URL lines on disk count as changed (the key is dropped)', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_URL='http://100.100.1.3:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080' });
    expect(env).not.toContain(DUMMY_KEY);
    expect(env.match(/^LOCAL_LLM_URL=/gm)).toHaveLength(1);
  });

  it('drops exported / spaced key forms and replaces exported URL lines (the broker ignores them; Settings removes them)', () => {
    const home = makeHome(`  export LOCAL_LLM_URL = 'http://100.100.1.2:8080'\nexport LOCAL_LLM_API_KEY='${DUMMY_KEY}'\n\tLOCAL_LLM_API_KEY ='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.3:8080' });
    expect(env).not.toContain(DUMMY_KEY);
    expect(env.match(/LOCAL_LLM_URL/g)).toHaveLength(1);
    expect(env).toContain("LOCAL_LLM_URL='http://100.100.1.3:8080'");
  });

  it('an exported copy of the same URL still counts as changed (key dropped, one canonical line left)', () => {
    const home = makeHome(`export LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080' });
    expect(env).not.toContain(DUMMY_KEY);
    expect(env.match(/LOCAL_LLM_URL/g)).toHaveLength(1);
  });

  it('identical duplicate URL lines also count as changed', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmUrl: 'http://100.100.1.2:8080' });
    expect(env).not.toContain(DUMMY_KEY);
    expect(env.match(/LOCAL_LLM_URL/g)).toHaveLength(1);
  });

  it.each([
    ['a URL edit', { localLlmUrl: 'http://100.100.1.3:8080' }],
    ['an ordinary edit', { localLlmModel: 'another-model' }],
  ])('leaves .env intact while a staged apply holds the env lock: %s', async (_label, edit) => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const agentsDir = fs.realpathSync(path.join(home, '.shelly/agents'));
    const envFile = path.join(agentsDir, '.env');
    const original = fs.readFileSync(envFile, 'utf8');
    const digest = createHash('sha256').update(agentsDir).digest('hex');
    const lock = net.createServer();
    await new Promise<void>((resolve, reject) => {
      lock.once('error', reject);
      lock.listen('\0shelly-agent-env-' + digest, resolve);
    });
    try {
      useAgentStore.getState().setPendingEnvSync('');
      useSettingsStore.getState().updateSettings(edit);
      const cmd = useAgentStore.getState().pendingEnvSync;
      useAgentStore.getState().setPendingEnvSync('');
      const blocked = spawnSync('sh', ['-c', cmd], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
      expect(blocked.status).toBe(75);
      expect(blocked.stderr).not.toContain(DUMMY_KEY);
      expect(fs.readFileSync(envFile, 'utf8')).toBe(original);
    } finally {
      await new Promise<void>((resolve) => lock.close(() => resolve()));
    }
    expect(saveAndSync(home, edit as Record<string, string>)).not.toBe(original);
  });

  it('can save settings after the lock holder is killed and an old lock directory remains', async () => {
    const home = makeHome(`LOCAL_LLM_URL='http://192.168.20.4:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const agentsDir = fs.realpathSync(path.join(home, '.shelly/agents'));
    const digest = createHash('sha256').update(agentsDir).digest('hex');
    fs.mkdirSync(path.join(agentsDir, 'locks/env.lock'), { recursive: true });
    const holder = spawn(process.execPath, ['-e', String.raw`
      require('node:net').createServer().listen('\0shelly-agent-env-' + process.argv[1], () => {
        process.stdout.write('locked');
      });
    `, digest]);
    const exited = once(holder, 'exit');
    try {
      await expect(Promise.race([
        once(holder.stdout, 'data').then(([data]) => data.toString()),
        exited.then(() => 'exited before acquiring'),
      ])).resolves.toBe('locked');
    } finally {
      holder.kill('SIGKILL');
      await exited;
    }
    const env = saveAndSync(home, { localLlmUrl: 'http://192.168.20.5:8080' });
    expect(env).toContain("LOCAL_LLM_URL='http://192.168.20.5:8080'");
    expect(env).not.toContain(DUMMY_KEY);
  });

  it('a sync that does not write LOCAL_LLM_URL never touches the key', () => {
    const home = makeHome(`LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const env = saveAndSync(home, { localLlmModel: 'm' });
    expect(env).toContain(`LOCAL_LLM_API_KEY='${DUMMY_KEY}'`);
  });
});
