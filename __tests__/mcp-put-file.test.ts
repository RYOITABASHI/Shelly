/**
 * put_file (RS-2): the TS argument validation and its parity with the script
 * pre-check and PutFileCore.kt (shared fixture mcp-put-file-cases.json, which
 * PutFileCoreTest.kt reads too), the `filedir:` rule target (non-recursive,
 * matched after the real path is resolved), the control areas, the RN
 * approval ladder (idempotency, rule, not_attended, dialog), and the native
 * write order (temp file → provenance record → rename) pinned as source text.
 * The content and the path never reach a log or an audit line. Dummy values only.
 */
const mockPutFileResolve = jest.fn();
const mockPutFileWrite = jest.fn();
jest.mock('expo-file-system/legacy', () => require('./helpers/mcp-typed-ops-harness').fsMock);
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({ __esModule: true, default: {
  ...require('./helpers/mcp-typed-ops-harness').nativeMock.default,
  putFileResolve: (...a: unknown[]) => mockPutFileResolve(...a),
  putFileWrite: (...a: unknown[]) => mockPutFileWrite(...a),
} }));
jest.mock('@/store/agent-store', () => require('./helpers/mcp-typed-ops-harness').agentStoreMock);
jest.mock('@/store/settings-store', () => require('./helpers/mcp-typed-ops-harness').settingsStoreMock);
jest.mock('@/store/sidebar-store', () => ({ useSidebarStore: { getState: () => ({ repoPaths: ['/storage/emulated/0/repo'] }), subscribe: () => () => {} } }));
jest.mock('@/store/terminal-store', () => ({ useTerminalStore: { getState: () => ({ sessions: [], activeSessionId: null }) } }));
jest.mock('@/lib/agent-user-policy-store', () => require('./helpers/mcp-typed-ops-harness').policyStoreMock);
jest.mock('@/lib/debug-logger', () => require('./helpers/mcp-typed-ops-harness').loggerMock);
jest.mock('@/lib/secure-store', () => ({ getConnectorSecret: async () => 'dummy-token' }));
jest.mock('@/hooks/use-native-exec', () => ({ execCommand: jest.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })) }));
jest.mock('react-native', () => require('./helpers/mcp-typed-ops-harness').reactNativeMock);
jest.mock('@/lib/i18n', () => ({
  t: (k: string, p?: Record<string, string>) => (p ? `${k}:${JSON.stringify(p)}` : k),
  tFor: (_l: string, k: string) => k,
}));

import * as nodeCrypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  __setMCPApprovalTimeoutForTests, __setMCPRequestSha256ForTests, setMCPBridgeKey, startMCPPoller, stopMCPPoller,
} from '@/lib/mcp-server-bridge';
import {
  decodeBase64Strict, PUT_FILE_MAX_BASE64_CHARS, PUT_FILE_MAX_BYTES, PUT_FILE_TOO_LARGE_MESSAGE, TYPED_OP_ERROR_CODES,
  validatePutFileArgs,
} from '@/lib/mcp-typed-ops';
import {
  filedirTarget, parsePutFileResolve, parsePutFileWriteResult, PUT_FILE_TARGET_RE, putFileControlAreaReason,
  putFileRuleLabel, putFileRuleTarget,
} from '@/lib/mcp-put-file';
import {
  findAlwaysAllowMatch, isValidAlwaysAllowTarget, isValidPrincipalFor, normalizeTarget, OP_ORIGINS, parseAlwaysAllowStatus,
  TYPED_OPS,
} from '@/lib/mcp-always-allow';
import { INGRESS_OP_STAGES } from '@/lib/ingress-origin';
import { sha256HexOfBytes } from '@/lib/sha256';
import { useMcpApprovalStore } from '@/store/mcp-approval-store';
import { nodeSha256, TEST_BRIDGE_KEY, TEST_PRINCIPAL } from './helpers/mcp-signed-request';
import { callTool as bridgeCall, h, OTHER_PRINCIPAL, resetHarness, waitFor } from './helpers/mcp-typed-ops-harness';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const server = require('../scripts/shelly-mcp-server.js');

const K = path.join(__dirname, '..', 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator');
const kt = (name: string) => fs.readFileSync(path.join(K, name), 'utf8');

type ArgCase = { name: string; args: Record<string, unknown>; code: string | null; message?: string; bytes?: number; sha256?: string };
type CaCase = { name: string; paths: string[]; home: string; homeReal: string | null; reason: string | null };
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'mcp-put-file-cases.json'), 'utf8')) as {
  args: ArgCase[];
  targets: { dir: string; target: string | null }[];
  ruleTargets: { realPath: string; target: string | null }[];
  targetRe: { target: string; valid: boolean }[];
  controlArea: CaCase[];
};

const MARKER = 'PUT-FILE-CONTENT-MARKER-91c2';
const HOME = '/data/user/0/dev.shelly.terminal/files/home';
const sha = (b: Buffer) => nodeCrypto.createHash('sha256').update(b).digest('hex');

// ── arguments (TS, script pre-check, fixture shared with Kotlin) ───────────

describe('validatePutFileArgs', () => {
  it.each(fx.args.map((c) => [c.name, c] as const))('fixture: %s', (_n, c) => {
    const r = validatePutFileArgs(c.args);
    const script = server.putFilePrecheck(c.args);
    if (c.code === null) {
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.args.bytes).toBe(c.bytes);
      expect(sha256HexOfBytes(r.args.content)).toBe(c.sha256);
      expect(r.args.requestId).toBe(typeof c.args.requestId === 'string' ? c.args.requestId : null);
      expect(script).toBeNull();
    } else {
      expect(r).toEqual({ ok: false, refusal: { code: c.code, message: c.message } });
      expect(script).toEqual({ ok: false, code: c.code, error: c.message });
    }
  });

  it('not an object / an array / null', () => {
    for (const a of ['x', [1], null]) {
      expect(validatePutFileArgs(a)).toMatchObject({ ok: false, refusal: { code: 'invalid_params' } });
      expect(server.putFilePrecheck(a)).toMatchObject({ ok: false, code: 'invalid_params' });
    }
  });

  it('the decoded cap: 262144 bytes pass, 262145 are invalid_params (never truncated)', () => {
    const at = Buffer.alloc(PUT_FILE_MAX_BYTES, 7).toString('base64');
    expect(at.length).toBeLessThanOrEqual(PUT_FILE_MAX_BASE64_CHARS);
    const ok = validatePutFileArgs({ path: `${HOME}/a`, contentBase64: at });
    expect(ok.ok && ok.args.bytes).toBe(PUT_FILE_MAX_BYTES);
    expect(server.putFilePrecheck({ path: `${HOME}/a`, contentBase64: at })).toBeNull();
    const over = Buffer.alloc(PUT_FILE_MAX_BYTES + 1, 7).toString('base64');
    expect(validatePutFileArgs({ path: `${HOME}/a`, contentBase64: over }))
      .toEqual({ ok: false, refusal: { code: 'invalid_params', message: PUT_FILE_TOO_LARGE_MESSAGE } });
    expect(server.putFilePrecheck({ path: `${HOME}/a`, contentBase64: over })).toMatchObject({ code: 'invalid_params', error: PUT_FILE_TOO_LARGE_MESSAGE });
    // Longer than any canonical encoding of the cap: refused before decoding.
    const long = 'A'.repeat(PUT_FILE_MAX_BASE64_CHARS + 4);
    expect(validatePutFileArgs({ path: `${HOME}/a`, contentBase64: long })).toMatchObject({ refusal: { message: PUT_FILE_TOO_LARGE_MESSAGE } });
  });

  it('PUT_FILE_MAX_BASE64_CHARS is 4 * ceil(cap / 3) and matches the script and Kotlin', () => {
    expect(PUT_FILE_MAX_BASE64_CHARS).toBe(4 * Math.ceil(PUT_FILE_MAX_BYTES / 3));
    expect(server.PUT_FILE_MAX_BYTES).toBe(PUT_FILE_MAX_BYTES);
    const core = kt('PutFileCore.kt');
    expect(core).toContain(`const val MAX_BYTES = ${PUT_FILE_MAX_BYTES.toLocaleString('en').replace(/,/g, '_')}`);
    expect(core).toContain(`const val MAX_BASE64_CHARS = ${PUT_FILE_MAX_BASE64_CHARS.toLocaleString('en').replace(/,/g, '_')}`);
  });

  it('strict base64 agrees with node for random bytes, and refuses every other spelling', () => {
    for (let n = 0; n < 40; n += 1) {
      const b = nodeCrypto.randomBytes(n);
      const s = b.toString('base64');
      expect(Buffer.from(decodeBase64Strict(s)!)).toEqual(b);
    }
    for (const s of ['aGk', 'aGk==', 'aGl=', 'aR==', 'a===', '====', 'aGk=\n', 'aGVsbG8-', 'aGVs\tbG8=']) {
      expect(decodeBase64Strict(s)).toBeNull();
    }
  });

  it('no refusal message carries the content', () => {
    for (const c of [
      { path: `${HOME}/a`, contentBase64: `${MARKER}=` },
      { path: `${HOME}/a`, contentBase64: Buffer.from(MARKER).toString('base64'), extra: 1 },
    ]) {
      expect(JSON.stringify(validatePutFileArgs(c))).not.toContain(MARKER);
      expect(JSON.stringify(server.putFilePrecheck(c))).not.toContain(MARKER);
    }
  });
});

// ── filedir: rule target ───────────────────────────────────────────────────

describe('filedir target', () => {
  it.each(fx.targets.map((c) => [c.dir.slice(0, 40), c] as const))('filedirTarget %s', (_n, c) => {
    expect(filedirTarget(c.dir)).toBe(c.target);
  });
  it.each(fx.ruleTargets.map((c) => [c.realPath.slice(0, 40), c] as const))('putFileRuleTarget %s', (_n, c) => {
    expect(putFileRuleTarget(c.realPath)).toBe(c.target);
  });
  it.each(fx.targetRe.map((c) => [c.target.slice(0, 40), c] as const))('TARGET_RE %s', (_n, c) => {
    expect(PUT_FILE_TARGET_RE.test(c.target)).toBe(c.valid);
    expect(isValidAlwaysAllowTarget('put_file', c.target)).toBe(c.valid);
  });

  it('is a typed op of the MCP origin; the target is never derived from the arguments', () => {
    expect(TYPED_OPS).toContain('put_file');
    expect(OP_ORIGINS.put_file).toBe('mcp');
    expect(isValidPrincipalFor('put_file', TEST_PRINCIPAL)).toBe(true);
    expect(isValidPrincipalFor('put_file', `launcher:${TEST_PRINCIPAL}`)).toBe(false);
    expect(normalizeTarget('put_file', { path: `${HOME}/notes/a.md`, contentBase64: '' })).toBeNull();
    for (const other of ['stream-feed', 'agent:x', `filedir:${HOME}/notes`]) {
      if (other.startsWith('filedir:')) {
        expect(isValidAlwaysAllowTarget('run_agent', other)).toBe(false);
        expect(isValidAlwaysAllowTarget('put_stream_feed', other)).toBe(false);
      } else {
        expect(isValidAlwaysAllowTarget('put_file', other)).toBe(false);
      }
    }
  });

  const rule = (over: Record<string, unknown> = {}) => ({
    id: 'r_00000000000000a1', principal: TEST_PRINCIPAL, op: 'put_file', target: `filedir:${HOME}/notes`, label: 'notes', createdAt: 1, ...over,
  });

  it('a stored rule parses and matches only its principal', () => {
    expect(parseAlwaysAllowStatus(JSON.stringify({ version: 1, status: 'ok', rules: [rule()] }))).toMatchObject({ status: 'ok' });
    expect(parseAlwaysAllowStatus(JSON.stringify({ version: 1, status: 'ok', rules: [rule({ target: `filedir:${HOME}/notes/` })] })).status)
      .toBe('unreadable');
    const rules = [rule()] as never[];
    expect(findAlwaysAllowMatch(rules, OTHER_PRINCIPAL, 'put_file', `filedir:${HOME}/notes`, null)).toBeNull();
  });

  it('non-recursive: a rule for a dir covers files directly in it, not below it, not beside it', () => {
    const rules = [rule()] as never[];
    const m = (realPath: string) => {
      const target = putFileRuleTarget(realPath);
      return target ? findAlwaysAllowMatch(rules, TEST_PRINCIPAL, 'put_file', target, null) : null;
    };
    expect(m(`${HOME}/notes/a.md`)).toMatchObject({ id: 'r_00000000000000a1' });
    expect(m(`${HOME}/notes/sub/a.md`)).toBeNull();
    expect(m(`${HOME}/notes2/a.md`)).toBeNull();
    expect(m(`${HOME}/a.md`)).toBeNull();
    expect(m(`${HOME}/notes`)).toBeNull();
  });

  it('matched on the REAL path: a symlinked dir is judged by where it points', () => {
    // The client sends ~/link/a.md; native resolves ~/link → ~/notes.
    const viaLink = { ok: true, realPath: `${HOME}/notes/a.md`, pathSha256: 'a'.repeat(64), target: `filedir:${HOME}/notes` };
    const parsed = parsePutFileResolve(JSON.stringify(viaLink));
    expect(parsed).toEqual(viaLink);
    // A rule for the link's own directory never matches the resolved target.
    const linkRule = [rule({ target: `filedir:${HOME}/link` })] as never[];
    expect(findAlwaysAllowMatch(linkRule, TEST_PRINCIPAL, 'put_file', viaLink.target, null)).toBeNull();
    // Native must name exactly the real parent: any other target is refused as malformed.
    expect(parsePutFileResolve(JSON.stringify({ ...viaLink, target: `filedir:${HOME}/link` }))).toBeNull();
    expect(parsePutFileResolve(JSON.stringify({ ...viaLink, target: null }))).toBeNull();
  });

  it('rule label stays within 64 characters and has no unsafe characters', () => {
    const long = `filedir:/storage/emulated/0/${'deep/'.repeat(30)}end`;
    const label = putFileRuleLabel('write files in', long);
    expect(label.length).toBeLessThanOrEqual(64);
    expect(label.endsWith('end')).toBe(true);
    expect(putFileRuleLabel('write files in', 'filedir:/a\u202eb')).toBe('write files in /a?b');
  });
});

// ── control areas ──────────────────────────────────────────────────────────

describe('control areas', () => {
  it.each(fx.controlArea.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    expect(putFileControlAreaReason(c.paths, c.home, c.homeReal)).toBe(c.reason);
  });
});

// ── native answers ─────────────────────────────────────────────────────────

describe('parsePutFileWriteResult', () => {
  const exp = { sha256: 'b'.repeat(64), bytes: 6, pathSha256: 'a'.repeat(64), requestId: null as string | null };
  it('accepts a success naming exactly what was asked', () => {
    const ok = { ok: true, data: { pathSha256: exp.pathSha256, sha256: exp.sha256, bytes: 6 } };
    expect(parsePutFileWriteResult(JSON.stringify(ok), exp)).toEqual(ok);
  });
  it.each([
    null, 'x', '[]', '{"ok":false,"code":"Bad","error":"e"}',
    JSON.stringify({ ok: true, data: { pathSha256: 'c'.repeat(64), sha256: 'b'.repeat(64), bytes: 6 } }),
    JSON.stringify({ ok: true, data: { pathSha256: 'a'.repeat(64), sha256: 'b'.repeat(64), bytes: 7 } }),
    JSON.stringify({ ok: true, data: { pathSha256: 'a'.repeat(64), sha256: 'b'.repeat(64), bytes: 6, requestId: 'other_req' } }),
    JSON.stringify({ ok: true, data: { pathSha256: 'a'.repeat(64), sha256: 'b'.repeat(64), bytes: 6, existing: 1 } }),
  ])('refuses %s', (raw) => {
    expect(parsePutFileWriteResult(raw, exp)).toBeNull();
  });
  it('the error codes are in the typed-op vocabulary the script renders', () => {
    for (const code of ['write_failed', 'audit_failed', 'store_failed', 'policy_denied', 'target_changed', 'not_attended']) {
      expect(TYPED_OP_ERROR_CODES).toContain(code);
    }
    const core = kt('PutFileCore.kt');
    for (const m of core.matchAll(/Refusal\("([a-z_]+)"/g)) expect(TYPED_OP_ERROR_CODES).toContain(m[1]);
  });
});

// ── script: listing, routing, pre-check before enqueueing ──────────────────

describe('script', () => {
  const names = (tools: { name: string }[]) => tools.map((t) => t.name);
  const ingress = { principal: TEST_PRINCIPAL, clientNameSelfReported: 'c' };
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-put-file-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const queued = () => ['requests', 'typed-requests', 'raw-requests']
    .flatMap((d) => (fs.existsSync(path.join(dir, d)) ? fs.readdirSync(path.join(dir, d)) : []));

  it('is listed only with typedOps and routed to typed-requests/', () => {
    expect(names(server.availableTools({ typedOps: true }))).toContain('put_file');
    expect(names(server.availableTools({ exec: true }))).not.toContain('put_file');
    expect(server.TYPED_OP_TOOLS.has('put_file')).toBe(true);
    expect(server.TYPED_REQUEST_TOOLS.has('put_file')).toBe(true);
    expect(server.requestDirName('put_file')).toBe('typed-requests');
    const tool = server.TOOLS.find((t: { name: string }) => t.name === 'put_file');
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(tool.inputSchema.properties)).toEqual(['path', 'contentBase64', 'requestId']);
    expect(tool.inputSchema.required).toEqual(['path', 'contentBase64']);
  });

  it('a full-size write fits its own request cap (and the native one) and is enqueued', async () => {
    const callTool = server.createFileQueueCallTool(dir, TEST_BRIDGE_KEY);
    const args = { path: `${HOME}/${'p'.repeat(900)}`, contentBase64: Buffer.alloc(PUT_FILE_MAX_BYTES, 1).toString('base64'), requestId: 'req_12345678' };
    const pending = callTool('put_file', args, ingress);
    const typed = fs.readdirSync(path.join(dir, 'typed-requests')).filter((n: string) => n.endsWith('.json'));
    expect(typed).toHaveLength(1);
    const size = fs.statSync(path.join(dir, 'typed-requests', typed[0])).size;
    expect(size).toBeGreaterThan(server.TYPED_REQUEST_MAX_BYTES);
    expect(size).toBeLessThanOrEqual(server.PUT_FILE_REQUEST_MAX_BYTES);
    expect(kt('PutFileCore.kt')).toContain('const val MAX_REQUEST_BYTES = 384 * 1024');
    expect(server.PUT_FILE_REQUEST_MAX_BYTES).toBe(384 * 1024);
    const callId = typed[0].replace(/\.json$/, '');
    fs.writeFileSync(path.join(dir, 'results', `${callId}.json`), JSON.stringify({ ok: true, data: null }));
    await pending;
  });

  it('bad arguments are refused before anything is enqueued', async () => {
    const callTool = server.createFileQueueCallTool(dir, TEST_BRIDGE_KEY);
    const r = await callTool('put_file', { path: 'rel', contentBase64: '' }, ingress);
    expect(r).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(queued()).toEqual([]);
    expect(server.putFileRequestTooLarge('x'.repeat(384 * 1024))).toBeNull();
    expect(server.putFileRequestTooLarge('x'.repeat(384 * 1024 + 1))).toMatchObject({ code: 'invalid_params' });
  });
});

// ── RN approval ladder (handed-off request) ────────────────────────────────

describe('RN ladder', () => {
  const tool = 'put_file';
  const CONTENT = Buffer.from(`${MARKER} body\n`);
  const REAL = `${HOME}/notes/a.md`;
  const PATH_SHA = sha(Buffer.from(REAL));
  const TARGET = `filedir:${HOME}/notes`;
  const baseArgs = (over: Record<string, unknown> = {}) => ({ path: REAL, contentBase64: CONTENT.toString('base64'), ...over });
  const call = (args: Record<string, unknown> = baseArgs(), opts: Record<string, unknown> = {}) =>
    bridgeCall(tool, args, { handoff: 'valid', ...opts });
  const current = () => useMcpApprovalStore.getState().current;
  const resolvedOk = (over: Record<string, unknown> = {}) => JSON.stringify({ ok: true, realPath: REAL, pathSha256: PATH_SHA, target: TARGET, ...over });
  const written = (over: Record<string, unknown> = {}) => JSON.stringify({ ok: true, data: { pathSha256: PATH_SHA, sha256: sha(CONTENT), bytes: CONTENT.length, ...over } });
  const audits = () => h.audits.map(({ agentId, json }) => {
    expect(agentId).toBeNull();
    expect(Object.keys(json).sort()).toEqual(['code', 'event', 'kind', 'principal']);
    expect(json).toMatchObject({ kind: 'mcp_put_file', event: 'mcp_put_file', principal: TEST_PRINCIPAL });
    return json.code;
  });
  const addRule = (over: Record<string, unknown> = {}) => {
    const r = { id: 'r_00000000000000b1', principal: TEST_PRINCIPAL, op: tool, target: TARGET, label: 'notes', createdAt: 1, ...over };
    h.rules.push(r as never);
    return r;
  };
  const noLeak = () => {
    for (const l of h.logs) {
      expect(l).not.toContain(MARKER);
      expect(l).not.toContain(REAL);
    }
    for (const a of h.audits) {
      expect(JSON.stringify(a.json)).not.toContain(MARKER);
      expect(JSON.stringify(a.json)).not.toContain('notes/a.md');
    }
  };

  beforeEach(() => {
    resetHarness();
    mockPutFileResolve.mockReset();
    mockPutFileWrite.mockReset();
    mockPutFileResolve.mockResolvedValue(resolvedOk());
    __setMCPRequestSha256ForTests(nodeSha256);
    setMCPBridgeKey(TEST_BRIDGE_KEY);
    startMCPPoller();
  });
  afterEach(() => {
    noLeak();
    stopMCPPoller();
    useMcpApprovalStore.getState().denyAll();
    __setMCPRequestSha256ForTests(null);
  });

  async function dialog(decision: 'once' | 'deny' | 'always') {
    const pending = call();
    await waitFor(() => current() !== null);
    const req = current()!;
    expect(req).toMatchObject({ kind: tool });
    expect(req.alwaysAllowable).toEqual({ op: 'put_file', targetLabel: expect.stringMatching(/^mcp\.put_file_rule_label .*notes$/) });
    expect(`${req.summary}${req.detail}`).not.toContain(MARKER);
    expect(req.detail).toContain(REAL);
    expect(mockPutFileWrite).not.toHaveBeenCalled();
    useMcpApprovalStore.getState().respond(req.id, decision);
    return pending;
  }

  it('is refused without a handoff token (typed requests arrive only via native)', async () => {
    expect(await call(baseArgs(), { handoff: 'none' })).toBeNull();
    expect(mockPutFileResolve).not.toHaveBeenCalled();
  });

  it('resolves with home + the Sidebar repos as roots, then a matching rule writes without a dialog', async () => {
    addRule();
    h.appState.currentState = 'background';
    mockPutFileWrite.mockResolvedValueOnce(written());
    expect(await call()).toEqual({ ok: true, data: { pathSha256: PATH_SHA, sha256: sha(CONTENT), bytes: CONTENT.length } });
    const [p, roots, principal, requestId, contentSha, bytes] = mockPutFileResolve.mock.calls[0];
    expect([p, principal, requestId, contentSha, bytes]).toEqual([REAL, TEST_PRINCIPAL, null, sha(CONTENT), CONTENT.length]);
    expect(roots).toContain('/storage/emulated/0/repo');
    expect(roots).toHaveLength(2);
    const [argsJson, wPrincipal, , , wRoots, expectedReal] = mockPutFileWrite.mock.calls[0];
    expect(JSON.parse(argsJson)).toEqual(baseArgs());
    expect([wPrincipal, wRoots, expectedReal]).toEqual([TEST_PRINCIPAL, roots, REAL]);
    expect(current()).toBeNull();
    expect(audits()).toEqual(['always_allowed']);
  });

  it('a rule for the parent of the target dir does not match (non-recursive) → not_attended in the background', async () => {
    addRule({ target: `filedir:${HOME}` });
    h.appState.currentState = 'background';
    expect(await call()).toMatchObject({ ok: false, code: 'not_attended' });
    expect(mockPutFileWrite).not.toHaveBeenCalled();
  });

  it('a rule of another client does not match', async () => {
    addRule({ principal: OTHER_PRINCIPAL });
    h.appState.currentState = 'background';
    expect(await call()).toMatchObject({ ok: false, code: 'not_attended' });
  });

  it('"Skip all approvals" does not apply', async () => {
    h.settings.approveAllWithoutAsking = true;
    h.appState.currentState = 'background';
    expect(await call()).toMatchObject({ ok: false, code: 'not_attended' });
    expect(mockPutFileWrite).not.toHaveBeenCalled();
    expect(audits()).toEqual(['not_attended']);
  });

  it('the policy deny stage (native) refuses before any rule or dialog, rule or not', async () => {
    addRule();
    mockPutFileResolve.mockResolvedValueOnce(JSON.stringify({ ok: false, code: 'policy_denied', error: 'refused: the target is in a Shelly control area (agents config, MCP queue or app settings)' }));
    expect(await call(baseArgs({ path: `${HOME}/.shelly/agents/x.json` }))).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(current()).toBeNull();
    expect(mockPutFileWrite).not.toHaveBeenCalled();
    expect(audits()).toEqual(['policy_denied']);
  });

  it('a missing parent is refused (no mkdir)', async () => {
    mockPutFileResolve.mockResolvedValueOnce(JSON.stringify({ ok: false, code: 'invalid_params', error: 'the parent directory does not exist; put_file does not create directories' }));
    expect(await call()).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(current()).toBeNull();
  });

  it('idempotency: a repeated requestId returns the earlier result before the rule and the dialog', async () => {
    mockPutFileResolve.mockResolvedValueOnce(JSON.stringify({ ok: true, existing: { pathSha256: PATH_SHA, sha256: sha(CONTENT), bytes: CONTENT.length } }));
    const r = await call(baseArgs({ requestId: 'req_abcdefgh' }));
    expect(r).toEqual({ ok: true, data: { pathSha256: PATH_SHA, sha256: sha(CONTENT), bytes: CONTENT.length, requestId: 'req_abcdefgh', existing: true } });
    expect(mockPutFileResolve.mock.calls[0][3]).toBe('req_abcdefgh');
    expect(current()).toBeNull();
    expect(mockPutFileWrite).not.toHaveBeenCalled();
    expect(audits()).toEqual(['existing_seen']);
  });

  it('idempotency: the same requestId for another write is invalid_params', async () => {
    mockPutFileResolve.mockResolvedValueOnce(JSON.stringify({ ok: false, code: 'invalid_params', error: 'requestId was already used for another write' }));
    expect(await call(baseArgs({ requestId: 'req_abcdefgh' }))).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(mockPutFileWrite).not.toHaveBeenCalled();
  });

  it('idempotency is checked once more by native at write time (existing answered without a second write)', async () => {
    addRule();
    mockPutFileWrite.mockResolvedValueOnce(written({ requestId: 'req_abcdefgh', existing: true }));
    expect(await call(baseArgs({ requestId: 'req_abcdefgh' }))).toMatchObject({ ok: true, data: { existing: true, requestId: 'req_abcdefgh' } });
  });

  it('not in the foreground, no rule: not_attended at once, no dialog queued', async () => {
    h.appState.currentState = 'background';
    expect(await call()).toMatchObject({ ok: false, code: 'not_attended' });
    expect(useMcpApprovalStore.getState().queue).toEqual([]);
  });

  it('deny writes nothing', async () => {
    expect(await dialog('deny')).toMatchObject({ ok: false, code: 'denied' });
    expect(mockPutFileWrite).not.toHaveBeenCalled();
    expect(h.rules).toEqual([]);
  });

  it('once writes and adds no rule', async () => {
    mockPutFileWrite.mockResolvedValueOnce(written());
    expect(await dialog('once')).toMatchObject({ ok: true });
    expect(h.rules).toEqual([]);
    expect(audits()).toEqual(['approval_requested']);
  });

  it('always adds `filedir:<real dir>` (no bind) and the next call to the same dir needs no tap', async () => {
    mockPutFileWrite.mockResolvedValue(written());
    expect(await dialog('always')).toMatchObject({ ok: true });
    expect(h.rules).toHaveLength(1);
    expect(h.rules[0]).toMatchObject({ principal: TEST_PRINCIPAL, op: 'put_file', target: TARGET });
    expect(h.rules[0].bind).toBeUndefined();
    expect(h.rules[0].label.length).toBeLessThanOrEqual(64);
    h.audits = [];
    h.appState.currentState = 'background';
    expect(await call()).toMatchObject({ ok: true });
    expect(audits()).toEqual(['always_allowed']);
  });

  it('a dir too long for a rule target is asked every time and offers no "always allow"', async () => {
    mockPutFileResolve.mockResolvedValue(resolvedOk({ target: null, realPath: `/${'d'.repeat(600)}/a.md` }));
    const pending = call(baseArgs({ path: `/${'d'.repeat(600)}/a.md` }));
    await waitFor(() => current() !== null);
    expect(current()!.alwaysAllowable).toBeUndefined();
    useMcpApprovalStore.getState().respond(current()!.id, 'deny');
    expect(await pending).toMatchObject({ ok: false, code: 'denied' });
  });

  it('STOP-ALL refuses (halted) before native resolve, the rule and the dialog', async () => {
    addRule();
    h.halted = true;
    expect(await call()).toMatchObject({ ok: false, code: 'halted' });
    expect(mockPutFileResolve).not.toHaveBeenCalled();
    expect(audits()).toEqual(['halted']);
  });

  it('typed ops off: disabled', async () => {
    h.settings.mcpTypedOpsEnabled = false;
    expect(await call()).toMatchObject({ ok: false, code: 'disabled' });
  });

  it('invalid arguments (over the cap) are refused before native', async () => {
    const over = Buffer.alloc(PUT_FILE_MAX_BYTES + 1, 1).toString('base64');
    expect(await call(baseArgs({ contentBase64: over }))).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(mockPutFileResolve).not.toHaveBeenCalled();
  });

  it('native write refusals are passed on with their own codes (record failed vs rename failed)', async () => {
    addRule();
    for (const code of ['audit_failed', 'store_failed', 'write_failed', 'target_changed']) {
      mockPutFileWrite.mockResolvedValueOnce(JSON.stringify({ ok: false, code, error: 'x' }));
      expect(await call()).toMatchObject({ ok: false, code });
    }
  });

  it('a malformed native answer or an exception is native_error', async () => {
    addRule();
    mockPutFileWrite.mockResolvedValueOnce(written({ sha256: 'f'.repeat(64) }));
    expect(await call()).toMatchObject({ ok: false, code: 'native_error' });
    mockPutFileWrite.mockRejectedValueOnce(new Error(MARKER));
    expect(await call()).toMatchObject({ ok: false, code: 'native_error' });
    mockPutFileResolve.mockResolvedValueOnce('garbage');
    expect(await call()).toMatchObject({ ok: false, code: 'native_error' });
  });

  it('a dialog timeout is denied', async () => {
    __setMCPApprovalTimeoutForTests(30);
    try {
      expect(await call()).toMatchObject({ ok: false, code: 'denied' });
      expect(mockPutFileWrite).not.toHaveBeenCalled();
    } finally {
      __setMCPApprovalTimeoutForTests(null);
    }
  });
});

// ── native: decision order and the record-or-refuse write order ────────────

describe('native invariants (source text; the JVM tests run in CI)', () => {
  const core = kt('PutFileCore.kt');
  const store = kt('PutFileStore.kt');
  const consumer = kt('McpTypedOpConsumer.kt');

  it('stages: IngressDecision and the TS table agree; decide hooks exactly those, through the shared runner', () => {
    const m = kt('IngressDecision.kt').match(/OP_PUT_FILE to setOf\(([^)]*)\)/);
    expect(m).not.toBeNull();
    const stages = m![1].split(',').map((s) => s.trim().replace(/^Stage\./, '')).filter(Boolean);
    expect(stages).toEqual([...INGRESS_OP_STAGES.put_file]);
    expect(stages).not.toContain('APPROVE_ALL');
    expect(stages).not.toContain('TAINT');
    expect(kt('IngressDecision.kt')).toContain('const val OP_PUT_FILE = "put_file"');
    const body = core.slice(core.indexOf('fun decide('), core.indexOf('// ── Results'));
    expect(body).toContain('IngressDecision.evaluate(OP, hooks)');
    expect([...body.matchAll(/IngressDecision\.Stage\.([A-Z0-9_]+) to \{/g)].map((x) => x[1])).toEqual([...INGRESS_OP_STAGES.put_file]);
  });

  it('the always-allow store accepts put_file with the filedir target, MCP origin only', () => {
    const s = kt('McpAlwaysAllowStore.kt');
    expect(s).toContain('IngressDecision.OP_PUT_FILE to PutFileCore.TARGET_RE');
    expect(s).toContain('IngressDecision.OP_PUT_FILE to IngressOrigin.MCP');
    expect(s).toMatch(/TYPED_OPS: Set<String> = setOf\([^)]*IngressDecision\.OP_PUT_FILE\)/);
  });

  it('write order (PutFileCore.runWrite): temp file → re-check → record → re-check → rename; a failed record discards and refuses', () => {
    const run = core.slice(core.indexOf('fun runWrite('), core.indexOf('// ── Results'));
    const order = ['s.writeTemp()', 's.stillSame()', 's.record()', 'return AUDIT_FAILED', 's.publish()', 'return STORE_FAILED']
      .map((x) => run.indexOf(x));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(run).toMatch(/if \(!s\.record\(\)\) \{\s*s\.discardTemp\(\)\s*return AUDIT_FAILED/);
  });

  it('the store\'s steps: O_EXCL temp file, the provenance line, rename only in publish; the temp file never outlives a refusal', () => {
    const fn = store.slice(store.indexOf('private fun replaceVerified('), store.indexOf('// ── Audit'));
    expect(fn).toContain('PutFileCore.runWrite(object : PutFileCore.WriteSteps {');
    const temp = fn.slice(fn.indexOf('override fun writeTemp()'), fn.indexOf('override fun stillSame()'));
    expect(temp).toContain('OsConstants.O_EXCL');
    expect(temp).not.toContain('Os.rename');
    const record = fn.slice(fn.indexOf('override fun record()'), fn.indexOf('override fun publish()'));
    expect(record).toMatch(/PutFileCore\.OP, instanceId, IngressAuditWriter\.WRITE_PROVENANCE_STATE, "file",\s*resolved\.pathSha256, null, null, args\.sha256, args\.bytes/);
    expect((fn.match(/Os\.rename\(/g) || []).length).toBe(1);
    expect(fn.slice(fn.indexOf('override fun publish()'))).toContain('Os.rename("$dirLink/$name", "$dirLink/$leaf")');
    expect(fn).toMatch(/finally \{\s*tmpName\?\.let \{ t -> runCatching \{ Os\.remove\(/);
  });

  it('the store re-resolves and requires the same real path; the consumer re-checks the rule under the commit lock', () => {
    expect(store).toContain('if (resolved.realPath != expectedRealPath) return WriteResult.Refused(PutFileCore.TARGET_CHANGED)');
    expect(consumer).toContain('matchPutFileRule(request.principal, target) != x.ruleId -> PutFileCore.TARGET_CHANGED');
    const route = consumer.indexOf('if (request.tool == PutFileCore.OP)');
    expect(route).toBeGreaterThan(0);
    expect(route).toBeLessThan(consumer.indexOf('McpTypedOpDecision.decide(request, decisionSteps, now)'));
    // Only put_file may exceed the 64 KiB request cap.
    expect(consumer).toContain('bytes.size > MAX_REQUEST_BYTES && request.tool != PutFileCore.OP');
  });

  it('resolution reuses the write_file real-path check, then requires the parent and checks control areas', () => {
    const fn = core.slice(core.indexOf('fun resolveWith('), core.indexOf('/** One remembered result'));
    const order = ['McpRawToolDecision.resolveWriteTarget(path, roots, fs)', 'return PARENT_MISSING', 'controlAreaReason(listOf(path, realPath)'].map((x) => fn.indexOf(x));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('no path or content in native logs', () => {
    for (const src of [core, store]) {
      for (const line of src.split('\n').filter((l) => /Log\.[iwed]\(/.test(l))) {
        expect(line).not.toMatch(/realPath|args\.path|content|\$path/);
      }
    }
    const writer = kt('IngressAuditWriter.kt');
    const build = writer.slice(writer.indexOf('fun buildPutFileLine('), writer.indexOf('fun appendPutFileLine('));
    expect(build).not.toMatch(/realPath|"path"/);
  });
});
