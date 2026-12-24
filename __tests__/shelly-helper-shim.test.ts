/**
 * __tests__/shelly-helper-shim.test.ts
 *
 * Behavioral test for the generated `$HOME/.shelly/shelly-helper.sh` helper's node body
 * (HomeInitializer.kt, SHELLY_HELPER_SHIM): the `sb.appendLine("...")`
 * literals are extracted from the real .kt source, Kotlin-unescaped, and
 * the resulting script is run with this Node against a temp $HOME. Covers
 * the usage text and the removed `teach` / `workflow` subcommands.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const ktPath = path.resolve(
  __dirname,
  '..',
  'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/HomeInitializer.kt',
);

/** Kotlin string literal -> generated text (only the escapes the file uses). */
function unescapeKotlin(lit: string): string {
  let out = '';
  for (let i = 0; i < lit.length; i++) {
    const ch = lit[i];
    if (ch === '\\' && i + 1 < lit.length) {
      const nx = lit[++i];
      out += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx;
      continue;
    }
    if (ch === '$' && /[A-Za-z{]/.test(lit[i + 1] ?? '')) {
      throw new Error(`unescaped Kotlin template in generated shim: ${lit}`);
    }
    out += ch;
  }
  return out;
}

function extractShimJs(): string {
  const lines = fs.readFileSync(ktPath, 'utf8').split(/\r?\n/);
  const body: string[] = [];
  let on = false;
  for (const line of lines) {
    const m = line.match(/^\s*sb\.appendLine\("(.*)"\)\s*$/);
    if (!m) continue;
    if (!on && m[1] === "const fs = require('fs');") on = true;
    if (!on) continue;
    const text = unescapeKotlin(m[1]);
    if (text === 'SHELLY_HELPER_NODE') break;
    body.push(text);
  }
  return body.join('\n') + '\n';
}

let tmp: string;
let shimPath: string;
let home: string;

function shelly(...args: string[]) {
  const r = spawnSync(process.execPath, [shimPath, ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-shim-'));
  shimPath = path.join(tmp, 'shim.js');
  fs.writeFileSync(shimPath, extractShimJs());
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmp, 'home-'));
});

describe('generated shelly helper shim', () => {
  it('is v31 with BASHRC_VERSION 299', () => {
    const src = fs.readFileSync(ktPath, 'utf8');
    expect(Number(src.match(/# SHELLY_HELPER_SHIM v(\d+)/)![1])).toBeGreaterThanOrEqual(31);
    expect(Number(src.match(/private const val BASHRC_VERSION = (\d+)\b/)![1])).toBeGreaterThanOrEqual(299);
  });

  it('parses as valid JavaScript', () => {
    const r = spawnSync(process.execPath, ['--check', shimPath], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('top-level usage lists codex, and the node body refuses `codex` (bash function only)', () => {
    expect(shelly().out).toContain('shelly codex <pair|code|trust|untrust|status|stop|autostart>');
    const r = shelly('codex', 'pair');
    expect(r.code).toBe(2);
    expect(r.out).toContain('interactive Shelly terminal');
  });

  it.each([['teach', 'start', 'demo'], ['teach'], ['workflow', 'list'], ['workflow', 'delete', 'deploy', '--yes']])(
    'removed subcommand (%s %s) says so, queues nothing and leaves the saved scripts alone',
    (...args) => {
      const dir = path.join(home, '.shelly', 'workflows');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'deploy.sh'), 'make\n');
      const r = shelly(...args.filter(Boolean));
      expect(r.code).toBe(1);
      expect(r.out.trim().split('\n')).toHaveLength(1);
      expect(r.out).toContain(`shelly ${args[0]} was removed`);
      expect(fs.readdirSync(home)).toEqual(['.shelly']);
      expect(fs.readFileSync(path.join(dir, 'deploy.sh'), 'utf8')).toBe('make\n');
      expect(shelly().out).not.toMatch(/teach|workflow/);
    },
  );
});
