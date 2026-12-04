/** apply_staged_env_secret: verification reason / verify_only parsing and TS/Kotlin list parity. */
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/debug-logger', () => ({ logInfo: () => {}, logWarn: () => {}, logError: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import { VERIFY_REASONS, parseEnvSecretResult } from '@/lib/mcp-env-secret';

const NAME = 'AIDB_API_KEY' as const;

function result(status: string, ver: Record<string, unknown>): string {
  return JSON.stringify({
    ok: true,
    data: {
      status, name: NAME, envBytesBefore: 10, envBytesAfter: 10, stageDeleted: true,
      verification: { status: 'tool_failed', titles: [], ...ver }, untrusted: true,
    },
  });
}

describe('parseEnvSecretResult reason fields', () => {
  it('passes a known reason, exitCode and elapsedMs', () => {
    const r = parseEnvSecretResult(result('applied', { reason: 'preflight_mcp_exit', exitCode: 3, elapsedMs: 1200 }), NAME);
    expect(r && r.ok && (r.data.verification as any)).toMatchObject({ reason: 'preflight_mcp_exit', exitCode: 3, elapsedMs: 1200 });
  });
  it('maps an unknown reason to unknown and omits absent fields', () => {
    const r = parseEnvSecretResult(result('applied', { reason: 'bogus' }), NAME);
    const v = (r as any).data.verification;
    expect(v.reason).toBe('unknown');
    expect('exitCode' in v).toBe(false);
    expect('elapsedMs' in v).toBe(false);
    const r2 = parseEnvSecretResult(result('applied', {}), NAME);
    expect('reason' in (r2 as any).data.verification).toBe(false);
  });
  it('keeps integers only', () => {
    const v = (parseEnvSecretResult(result('applied', { exitCode: 1.5, elapsedMs: '5' }), NAME) as any).data.verification;
    expect('exitCode' in v).toBe(false);
    expect('elapsedMs' in v).toBe(false);
  });
  it('accepts verify_only', () => {
    const r = parseEnvSecretResult(result('verify_only', {}), NAME);
    expect(r && r.ok && r.data.status).toBe('verify_only');
  });
  it('rejects other statuses', () => {
    expect(parseEnvSecretResult(result('whatever', {}), NAME)).toBeNull();
  });
});

describe('VERIFY_REASONS parity with Kotlin', () => {
  it('matches StagedEnvSecretCore.VERIFY_REASONS', () => {
    const kt = fs.readFileSync(path.join(__dirname, '..', 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/StagedEnvSecretCore.kt'), 'utf8');
    const m = /val VERIFY_REASONS: Set<String> = setOf\(([\s\S]*?)\n    \)/.exec(kt);
    expect(m).not.toBeNull();
    const list = Array.from(m![1].matchAll(/"([a-z_]+)"/g)).map((x) => x[1]);
    expect([...list].sort()).toEqual([...VERIFY_REASONS].sort());
  });
});

describe('LOCAL_LLM_API_KEY verification is not applicable', () => {
  it('accepts a not_run verification for the name and the Kotlin core has no verify spec for it', () => {
    const raw = JSON.stringify({ ...JSON.parse(result('applied', { status: 'not_run' })), }).replace(NAME, 'LOCAL_LLM_API_KEY');
    const r = parseEnvSecretResult(raw, 'LOCAL_LLM_API_KEY');
    expect(r && r.ok && (r.data.verification as any).status).toBe('not_run');
    const kt = fs.readFileSync(path.join(__dirname, '..', 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/StagedEnvSecretCore.kt'), 'utf8');
    expect(kt).toContain('"LOCAL_LLM_API_KEY" to "local-llm-key.stage"');
    const specs = /val VERIFY_SPECS[\s\S]*?\n    \)/.exec(kt)![0];
    expect(specs).not.toContain('LOCAL_LLM_API_KEY');
  });
});
