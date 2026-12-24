import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildEnvSyncCommand } from '@/lib/agent-env-sync-command';

/** Run the embedded Node rewrite without its Linux-only abstract-socket lock. */
function rewrite(home: string, updates: Array<[string, string]>): string {
  const command = buildEnvSyncCommand(updates);
  const quoted = command.slice(command.indexOf('-e ') + 3, command.indexOf(" <<'SHELLY_AGENT_ENV_UPDATES'"));
  const script = quoted.slice(1, -1).replace(/'\\''/g, "'");
  const payload = command.split('\n').find((line) => line.startsWith('{"add"'))!;
  const body = script.replace('try { run(); } catch (_) { reportFailure(1); }', `update(${payload});`);
  expect(body).not.toBe(script);
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    new Function('require', 'process', body)(require, process);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
  return fs.readFileSync(path.join(home, '.shelly', 'agents', '.env'), 'utf8');
}

describe('agent .env rewrite', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-env-'));
    fs.mkdirSync(path.join(home, '.shelly', 'agents'), { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it.each([
    ['before the settings', (nul: string) => `${nul}\nLOCAL_LLM_URL=http://127.0.0.1:8080\n`],
    ['between the settings', (nul: string) => `OTHER=1\n${nul}\nLOCAL_LLM_URL=http://127.0.0.1:8080\n`],
    ['glued to a setting', (nul: string) => `OTHER=1\n${nul}LOCAL_LLM_URL=http://127.0.0.1:8080\n`],
  ])('removes a NUL block %s and keeps the readable lines', (_name, content) => {
    fs.writeFileSync(path.join(home, '.shelly', 'agents', '.env'), content('\0'.repeat(4096)));
    const result = rewrite(home, [['GROQ_API_KEY', 'test-value']]);
    expect(result).not.toContain('\0');
    expect(result).toContain('LOCAL_LLM_URL=http://127.0.0.1:8080\n');
    expect(result).toContain("GROQ_API_KEY='test-value'\n");
  });

  it('flushes the new file before it replaces the old one', () => {
    const command = buildEnvSyncCommand([['GROQ_API_KEY', 'x']]);
    expect(command.indexOf('fs.fsyncSync(fd)')).toBeGreaterThan(0);
    expect(command.indexOf('fs.fsyncSync(fd)')).toBeLessThan(command.indexOf('fs.renameSync(tmp, file)'));
  });
});
