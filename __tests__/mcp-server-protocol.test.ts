import { createHash, createHmac } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';

// scripts/shelly-mcp-server.js is a dependency-free node script shipped as an
// APK asset; when require()d it exports its transport-agnostic handler instead
// of starting a server.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mcp = require('../scripts/shelly-mcp-server.js');

const TOKEN = 'test-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const MODERN = '2026-07-28';

type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };
type Out = { status: number; headers: Record<string, string>; body: string | null };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makeHandler(callTool: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>, extra: Record<string, unknown> = {}) {
  // Every tool on by default here; the settings-off cases pass exec / readTerminal / diagnostics / typedOps: false.
  return mcp.createMcpHandler({ token: TOKEN, callTool, initialHoldMs: 5, retryHoldMs: 20, exec: true, readTerminal: true, diagnostics: true, typedOps: true, ...extra });
}

function post(handler: { handle: (r: unknown) => Promise<Out> }, body: unknown, headers: Record<string, string> = {}) {
  return handler.handle({ method: 'POST', url: '/mcp', headers: { ...AUTH, ...headers }, body: JSON.stringify(body) });
}

function parse(out: Out) {
  return out.body === null ? null : JSON.parse(out.body);
}

const modernMeta = (version = MODERN) => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
});

/** A well-formed 2026-07-28 request: body _meta + mirrored headers. */
function modern(handler: Parameters<typeof post>[0], id: number, method: string, params: Record<string, unknown> = {}, headerOverrides: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'mcp-protocol-version': MODERN, 'mcp-method': method };
  if (typeof params.name === 'string') headers['mcp-name'] = params.name;
  return post(handler, { jsonrpc: '2.0', id, method, params: { ...params, _meta: modernMeta() } }, { ...headers, ...headerOverrides });
}

async function legacySession(handler: Parameters<typeof post>[0], protocolVersion = '2025-06-18') {
  const out = await post(handler, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } },
  });
  return { out, sessionId: out.headers['Mcp-Session-Id'] };
}

describe('shelly-mcp-server.js asset parity', () => {
  it('scripts/ copy and the APK asset are byte-identical', () => {
    const root = path.resolve(__dirname, '..');
    expect(fs.readFileSync(path.join(root, 'modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js'), 'utf8'))
      .toBe(fs.readFileSync(path.join(root, 'scripts/shelly-mcp-server.js'), 'utf8'));
  });
});

describe('headless stage_install_result', () => {
  let homeDir: string;
  let queueDir: string;
  let auditPath: string;
  const at = 123456789;
  const outcome = {
    sessionId: 42, status: 'failure', statusCode: 7,
    message: 'eyJabcdefghijk.abcdefghijkl.abcdefghwxyz and Bearer example-credential', at,
  };

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stage-result-'));
    queueDir = path.join(homeDir, '.shelly-mcp-queue');
    fs.mkdirSync(queueDir);
    fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), '1');
    fs.mkdirSync(path.join(homeDir, '.shelly', 'agents'), { recursive: true });
    auditPath = path.join(homeDir, '.shelly', 'agents', 'audits', 'mcp-ingress-audit.jsonl');
  });

  afterEach(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  function writeMirror(token: string, record: unknown = outcome) {
    const body = JSON.stringify(record);
    const key = createHash('sha256').update(`shelly-mcp-snapshot:${token}`).digest();
    const mac = createHmac('sha256', key).update(body).digest('hex');
    fs.writeFileSync(path.join(queueDir, 'stage-install-last.json'), JSON.stringify({ body, mac }));
  }

  function callResult(now?: () => number) {
    const queue = mcp.createFileQueueCallTool(queueDir, 'a1'.repeat(32));
    const fallback = (toolName: string, args: unknown, ingress: unknown) =>
      queue(toolName, args, ingress, { timeoutMs: 20 });
    const handler = makeHandler(mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback, now }));
    return modern(handler, 1, 'tools/call', { name: 'stage_install_result' });
  }

  const handoffData = { status: 'success', sessionId: 43, at };

  async function callWithFence(): Promise<ToolResult> {
    fs.writeFileSync(path.join(queueDir, 'stage-install-poison'), 'fenced');
    return { ok: true, data: handoffData };
  }

  it('degrades a fenced stage_install_result at the modern transport handoff', async () => {
    const handler = makeHandler(callWithFence, { queueDir });
    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'stage_install_result' }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
  });

  it('degrades a fenced stage_install_result at the legacy transport handoff', async () => {
    const handler = makeHandler(callWithFence, { queueDir });
    const { sessionId } = await legacySession(handler);
    const { result } = parse(await post(handler, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stage_install_result' },
    }, { 'mcp-session-id': sessionId }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
  });

  it('serves a stage_install_result when the handoff check finds no fence', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: handoffData }), { queueDir });
    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'stage_install_result' }));
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual(handoffData);
  });

  it('serves another tool even when a stage-install fence lands before handoff', async () => {
    const handler = makeHandler(callWithFence, { queueDir });
    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'device_status' }));
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual(handoffData);
  });

  it('returns a verified, redacted failure and appends an agentless audit line', async () => {
    writeMirror(TOKEN);
    const { result } = parse(await callResult());
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual({
      status: 'failure', sessionId: 42, statusCode: 7, message: '<redacted:JWT:...wxyz> and Bearer <redacted>', at,
    });
    const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    expect(audit).toEqual({
      ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      kind: 'mcp_stage_install_result', event: 'mcp_stage_install_result',
      principal: createHash('sha256').update(`shelly-mcp-principal:${TOKEN}`).digest('hex').slice(0, 32),
      code: 'failure',
    });
  });

  it.each(['headless', 'queue error'])('suppresses a mirror if a fence lands during its success audit (%s)', async (mode) => {
    writeMirror(TOKEN);
    const now = Date.now();
    const heartbeat = path.join(queueDir, 'bridge-heartbeat');
    if (mode === 'headless') fs.unlinkSync(heartbeat);
    else fs.writeFileSync(heartbeat, String(now));
    const fallback = jest.fn(async () => { throw new Error('queue failed'); });
    const callTool = mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback, now: () => now });
    const append = fs.appendFileSync;
    const audit = jest.spyOn(require('fs') as typeof fs, 'appendFileSync').mockImplementation((file, data, options) => {
      append(file, data, options);
      if (file === auditPath && JSON.parse(String(data)).code === 'failure') {
        fs.writeFileSync(path.join(queueDir, 'stage-install-poison'), 'fenced');
      }
    });
    try {
      await expect(callTool('stage_install_result', {}, { principal: 'ab'.repeat(16) }))
        .resolves.toMatchObject({ ok: false, code: 'read_failed' });
      expect(fallback).toHaveBeenCalledTimes(mode === 'headless' ? 0 : 1);
      const codes = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).code);
      expect(codes).toEqual(['failure', 'read_failed']);
    } finally {
      audit.mockRestore();
    }
  });

  it.each(['bad MAC', 'invalid shape'])('audits one read_failed on an unverifiable mirror with %s', async (scenario) => {
    if (scenario === 'bad MAC') writeMirror('other-token');
    else writeMirror(TOKEN, { ...outcome, status: 'user_action_required' });
    const { result } = parse(await callResult());
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'read_failed' })]);
  });

  it.each(['headless', 'queued timeout'])('fences a valid mirror with a poison marker (%s)', async (mode) => {
    writeMirror(TOKEN);
    fs.writeFileSync(path.join(queueDir, 'stage-install-poison'), Buffer.from([0]));
    const now = Date.now();
    if (mode === 'queued timeout') {
      fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), String(now));
    } else {
      fs.unlinkSync(path.join(queueDir, 'bridge-heartbeat'));
    }
    const { result } = parse(await callResult(() => now));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'read_failed' })]);
  });

  it('rejects an authenticated queued success when a fence lands before delivery', async () => {
    const now = Date.now();
    fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), String(now));
    const body = JSON.stringify({ ok: true, data: { status: 'success', sessionId: 43, at } });
    const key = createHash('sha256').update(`shelly-mcp-snapshot:${TOKEN}`).digest();
    const mac = createHmac('sha256', key).update(body).digest('hex');
    const fallback = jest.fn(async () => {
      fs.writeFileSync(path.join(queueDir, 'stage-install-poison'), 'fenced');
      return { body, mac };
    });
    const handler = makeHandler(mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback, now: () => now }));

    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'stage_install_result' }));

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'read_failed' })]);
  });

  it('reports read_failed if a fence lands during an ENOENT mirror open', async () => {
    fs.unlinkSync(path.join(queueDir, 'bridge-heartbeat'));
    const mirror = path.join(queueDir, 'stage-install-last.json');
    const fence = path.join(queueDir, 'stage-install-poison');
    const openSync = fs.openSync;
    const spy = jest.spyOn(require('fs') as typeof fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === mirror) fs.writeFileSync(fence, 'fenced');
      return openSync(file, flags, mode);
    });

    try {
      const { result } = parse(await callResult());
      expect(spy).toHaveBeenCalledWith(mirror, expect.any(Number));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('[read_failed] stage_install_result cannot be answered right now');
      const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
      expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'read_failed' })]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['absent', 'unverifiable', 'verified'])('handles a thrown queue call with a final %s mirror', async (scenario) => {
    const now = Date.now();
    fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), String(now));
    const queueError = new Error('queue failed');
    const fallback = jest.fn(async () => {
      if (scenario !== 'absent') writeMirror(scenario === 'verified' ? TOKEN : 'other-token');
      throw queueError;
    });
    const callTool = mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback, now: () => now });
    const call = callTool('stage_install_result', {}, { principal: 'ab'.repeat(16) });

    if (scenario === 'absent') {
      await expect(call).rejects.toBe(queueError);
    } else if (scenario === 'unverifiable') {
      await expect(call).resolves.toEqual({ ok: false, error: expect.any(String), code: 'read_failed' });
      const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
      expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'read_failed' })]);
    } else {
      await expect(call).resolves.toMatchObject({ ok: true, data: { status: 'failure', sessionId: 42 } });
    }
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('keeps the stale-heartbeat fail-fast response without auditing an absent mirror', async () => {
    const { result } = parse(await callResult());
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('stage_install_result cannot be answered right now');
    expect(fs.existsSync(auditPath)).toBe(false);
  });

  it('refuses the queue when the heartbeat and the mirror are absent', async () => {
    fs.unlinkSync(path.join(queueDir, 'bridge-heartbeat'));
    const fallback = jest.fn(async () => ({ ok: true, data: outcome }));
    const handler = makeHandler(mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback }));

    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'stage_install_result' }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('stage_install_result cannot be answered right now');
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each(['signed', 'unsigned', 'bad MAC'])('checks a live queue response with %s authentication', async (scenario) => {
    const now = Date.now();
    fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), String(now));
    const data = { status: 'success', sessionId: 43, at };
    const answer = { ok: true, data };
    const body = JSON.stringify(answer);
    const key = createHash('sha256').update(`shelly-mcp-snapshot:${TOKEN}`).digest();
    const mac = scenario === 'bad MAC' ? '00'.repeat(32) : createHmac('sha256', key).update(body).digest('hex');
    const fallback = jest.fn(async () => scenario === 'unsigned' ? answer : { body, mac });
    const handler = makeHandler(mcp.createDirectReadCallTool({ queueDir, token: TOKEN, fallback, now: () => now }));

    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'stage_install_result' }));
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(scenario !== 'signed');
    if (scenario === 'signed') {
      expect(JSON.parse(result.content[0].text)).toEqual(data);
    } else {
      expect(result.content[0].text).toContain('stage_install_result cannot be answered right now');
      writeMirror(TOKEN, { ...outcome, status: 'success' });
      const { result: retried } = parse(await modern(handler, 2, 'tools/call', { name: 'stage_install_result' }));
      expect(retried.isError).toBe(false);
      expect(JSON.parse(retried.content[0].text)).toEqual({ status: 'success', sessionId: 42, at });
    }
  });

  it.each(['fail-fast', 'timeout'])('uses the mirror after a queued read ends in %s', async (scenario) => {
    const liveAt = scenario === 'fail-fast' ? 1 : Date.now();
    fs.writeFileSync(path.join(queueDir, 'bridge-heartbeat'), String(liveAt));
    writeMirror(TOKEN, { ...outcome, status: 'success' });
    // The direct path sees a live heartbeat before the queue checks wall time.
    const { result } = parse(await callResult(() => liveAt));
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual({ status: 'success', sessionId: 42, at });
    expect(fs.readdirSync(path.join(queueDir, 'requests'))).toHaveLength(scenario === 'fail-fast' ? 0 : 1);
  });
});

describe('legacy (initialize handshake) peers', () => {
  it('negotiates the requested legacy version and mints a session', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    for (const v of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      const { out, sessionId } = await legacySession(handler, v);
      expect(out.status).toBe(200);
      expect(sessionId).toBeTruthy();
      expect(parse(out).result.protocolVersion).toBe(v);
      expect(parse(out).result.serverInfo.name).toBe('shelly');
    }
  });

  it('falls back to the newest legacy version for an unknown or modern version in initialize', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    expect(parse((await legacySession(handler, '2024-11-05')).out).result.protocolVersion).toBe('2025-11-25');
    expect(parse((await legacySession(handler, MODERN)).out).result.protocolVersion).toBe('2025-11-25');
  });

  it('serves the full legacy flow: initialized → ping → tools/list → tools/call (blocking, no resultType)', async () => {
    const calls: string[] = [];
    const handler = makeHandler(async (tool) => { calls.push(tool); return { ok: true, data: ['/repo'] }; });
    const { sessionId } = await legacySession(handler);
    const s = { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' };

    const initialized = await post(handler, { jsonrpc: '2.0', method: 'notifications/initialized' }, s);
    expect(initialized.status).toBe(202);
    expect(initialized.body).toBeNull();

    // `ping` is removed in 2026-07-28 but legacy clients still send it.
    expect(parse(await post(handler, { jsonrpc: '2.0', id: 2, method: 'ping' }, s)).result).toEqual({});

    const list = parse(await post(handler, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, s));
    expect(list.result.tools.map((t: { name: string }) => t.name)).toContain('run_command');
    expect(list.result.resultType).toBeUndefined();

    const call = parse(await post(handler, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_repos', arguments: {} } }, s));
    expect(call.result).toEqual({ content: [{ type: 'text', text: '["/repo"]' }], isError: false });
    expect(calls).toEqual(['list_repos']);
  });

  it('keeps legacy exec/write calls blocking on one POST (no MRTR)', async () => {
    const approval = deferred<ToolResult>();
    const handler = makeHandler(() => approval.promise);
    const { sessionId } = await legacySession(handler);
    const pending = post(handler, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run_command', arguments: { command: 'ls' } } }, { 'mcp-session-id': sessionId });
    setTimeout(() => approval.resolve({ ok: false, error: 'denied by user (or timed out waiting for a response)' }), 50);
    const res = parse(await pending);
    expect(res.result.isError).toBe(true);
    expect(res.result.resultType).toBeUndefined();
    expect(res.result.requestState).toBeUndefined();
  });

  it('rejects a non-initialize legacy request without a known session', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-session-id': 'bogus' });
    expect(out.status).toBe(400);
    expect(parse(out).error.code).toBe(-32000);
  });

  it('terminates a session on DELETE', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const { sessionId } = await legacySession(handler);
    const del = await handler.handle({ method: 'DELETE', url: '/mcp', headers: { ...AUTH, 'mcp-session-id': sessionId }, body: '' });
    expect(del.status).toBe(200);
    const after = await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': sessionId });
    expect(after.status).toBe(400);
  });
});

describe('2026-07-28 (stateless) peers', () => {
  it('serves tools/list without initialize, as a CacheableResult with resultType + serverInfo', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await modern(handler, 1, 'tools/list');
    expect(out.status).toBe(200);
    expect(out.headers['Mcp-Session-Id']).toBeUndefined();
    const { result } = parse(out);
    expect(result.resultType).toBe('complete');
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(result.cacheScope).toBe('private');
    expect(result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('shelly');
    expect(result.tools.map((t: { name: string }) => t.name)).toEqual(mcp.TOOLS.map((t: { name: string }) => t.name));
  });

  it('implements server/discover advertising modern + legacy versions', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const { result } = parse(await modern(handler, 'd1' as unknown as number, 'server/discover'));
    expect(result.resultType).toBe('complete');
    expect(result.supportedVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
    expect(result.capabilities).toEqual({ tools: {} });
    expect(typeof result.ttlMs).toBe('number');
    expect(result.cacheScope).toBe('private');
  });

  it('ignores an Mcp-Session-Id header on modern requests', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await modern(handler, 1, 'tools/list', {}, { 'mcp-session-id': 'stale-from-legacy' });
    expect(out.status).toBe(200);
    expect(out.headers['Mcp-Session-Id']).toBeUndefined();
  });

  it('returns UnsupportedProtocolVersion (-32022, 400) with the supported list', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta('1900-01-01') } },
      { 'mcp-protocol-version': '1900-01-01', 'mcp-method': 'tools/list' });
    expect(out.status).toBe(400);
    const { error } = parse(out);
    expect(error.code).toBe(-32022);
    expect(error.data).toEqual({ supported: mcp.SUPPORTED_VERSIONS, requested: '1900-01-01' });
  });

  it('a dual-era client probing with a modern header but no session gets a modern error, not a legacy one', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    // Header says 2026-07-28 but the body has no _meta → malformed modern request.
    const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' });
    expect(out.status).toBe(400);
    expect(parse(out).error.code).toBe(-32602);
  });

  it('rejects missing clientCapabilities with -32602 / 400', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await post(handler, {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } },
    }, { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' });
    expect(out.status).toBe(400);
    expect(parse(out).error.code).toBe(-32602);
  });

  it.each([
    ['missing MCP-Protocol-Version', { 'mcp-protocol-version': undefined as unknown as string }],
    ['mismatched MCP-Protocol-Version', { 'mcp-protocol-version': '2025-11-25' }],
    ['missing Mcp-Method', { 'mcp-method': undefined as unknown as string }],
    ['mismatched Mcp-Method', { 'mcp-method': 'tools/list' }],
    ['missing Mcp-Name', { 'mcp-name': undefined as unknown as string }],
    ['mismatched Mcp-Name', { 'mcp-name': 'list_agents' }],
  ])('rejects %s with HeaderMismatch (-32020, 400) without calling the tool', async (_label, overrides) => {
    const callTool = jest.fn(async () => ({ ok: true, data: [] } as ToolResult));
    const handler = makeHandler(callTool);
    const headers: Record<string, string> = { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'list_repos' };
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete headers[k]; else headers[k] = v;
    }
    const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_repos', arguments: {}, _meta: modernMeta() } }, headers);
    expect(out.status).toBe(400);
    expect(parse(out).error.code).toBe(-32020);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('accepts a base64-sentinel-encoded Mcp-Name', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: ['/repo'] }));
    const encoded = `=?base64?${Buffer.from('list_repos').toString('base64')}?=`;
    const out = await modern(handler, 1, 'tools/call', { name: 'list_repos', arguments: {} }, { 'mcp-name': encoded });
    expect(out.status).toBe(200);
    expect(parse(out).result.resultType).toBe('complete');
  });

  it('answers removed legacy-only methods (ping) with 404 + -32601', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await modern(handler, 1, 'ping');
    expect(out.status).toBe(404);
    expect(parse(out).error.code).toBe(-32601);
  });

  it('read-only tools/call completes synchronously with resultType complete', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [{ id: 'a' }] }));
    const { result } = parse(await modern(handler, 1, 'tools/call', { name: 'list_agents', arguments: {} }));
    expect(result.resultType).toBe('complete');
    expect(result.isError).toBe(false);
    expect(result.requestState).toBeUndefined();
  });
});

describe('transport hardening (both eras)', () => {
  it('refuses a non-loopback Origin with 403 before anything else', async () => {
    const callTool = jest.fn();
    const handler = makeHandler(callTool);
    const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { origin: 'https://evil.example' });
    expect(out.status).toBe(403);
    const ok = await post(handler, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { origin: 'http://localhost:6274' });
    expect(ok.status).toBe(200);
  });

  it('requires the bearer token in both eras', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const legacy = await handler.handle({ method: 'POST', url: '/mcp', headers: {}, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) });
    expect(legacy.status).toBe(401);
    const modernOut = await handler.handle({
      method: 'POST', url: '/mcp',
      headers: { authorization: 'Bearer wrong', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta() } }),
    });
    expect(modernOut.status).toBe(401);
  });

  it('answers GET on the endpoint with 405 (no standalone SSE stream)', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const out = await handler.handle({ method: 'GET', url: '/mcp', headers: AUTH, body: '' });
    expect(out.status).toBe(405);
  });
});

describe('MRTR mapping of the on-device approval wait (opt-in, SHELLY_MCP_MRTR=1)', () => {
  const RUN = { name: 'run_command', arguments: { command: 'echo hi', cwd: '/repo' } };
  const mh = (callTool: Parameters<typeof makeHandler>[0], extra: Record<string, unknown> = {}) =>
    makeHandler(callTool, { mrtr: true, ...extra });

  it('defers a pending approval via InputRequiredResult (requestState only, never inputRequests) and completes on retry', async () => {
    const approval = deferred<ToolResult>();
    const callTool = jest.fn(() => approval.promise);
    const handler = mh(callTool);

    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    expect(first.result.resultType).toBe('input_required');
    expect(typeof first.result.requestState).toBe('string');
    // The approval belongs to the phone owner — it is never elicited from the peer.
    expect(first.result.inputRequests).toBeUndefined();
    expect(first.result.content).toBeUndefined();

    // Still pending → the retry long-polls, then re-defers with the same state.
    const stillPending = parse(await modern(handler, 2, 'tools/call', { ...RUN, requestState: first.result.requestState }));
    expect(stillPending.result.resultType).toBe('input_required');
    expect(stillPending.result.requestState).toBe(first.result.requestState);

    approval.resolve({ ok: true, data: { stdout: 'hi\n', stderr: '', exitCode: 0 } });
    const done = parse(await modern(handler, 3, 'tools/call', { ...RUN, requestState: first.result.requestState }));
    expect(done.result.resultType).toBe('complete');
    expect(done.result.isError).toBe(false);
    expect(JSON.parse(done.result.content[0].text).stdout).toBe('hi\n');

    // Exactly one on-device request for the whole logical call.
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('a denial is returned as a complete error result on retry (fail-closed)', async () => {
    const approval = deferred<ToolResult>();
    const handler = mh(() => approval.promise);
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    approval.resolve({ ok: false, error: 'denied by user (or timed out waiting for a response)' });
    const done = parse(await modern(handler, 2, 'tools/call', { ...RUN, requestState: first.result.requestState }));
    expect(done.result.resultType).toBe('complete');
    expect(done.result.isError).toBe(true);
    expect(done.result.content[0].text).toMatch(/denied/);
  });

  it('answers immediately (no MRTR) when the bridge settles within the initial hold, e.g. gate disabled', async () => {
    const handler = mh(async () => ({ ok: false, error: 'exec/write tools are disabled' }));
    const { result } = parse(await modern(handler, 1, 'tools/call', RUN));
    expect(result.resultType).toBe('complete');
    expect(result.isError).toBe(true);
    expect(result.requestState).toBeUndefined();
  });

  it('a consumed requestState cannot be replayed', async () => {
    const approval = deferred<ToolResult>();
    const callTool = jest.fn(() => approval.promise);
    const handler = mh(callTool);
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    approval.resolve({ ok: true, data: { stdout: '', stderr: '', exitCode: 0 } });
    await modern(handler, 2, 'tools/call', { ...RUN, requestState: first.result.requestState });
    const replay = await modern(handler, 3, 'tools/call', { ...RUN, requestState: first.result.requestState });
    expect(replay.status).toBe(400);
    expect(parse(replay).error.code).toBe(-32602);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('rejects a tampered requestState without starting a new execution', async () => {
    const callTool = jest.fn(() => new Promise<ToolResult>(() => {}));
    const handler = mh(callTool);
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    const [body, mac] = first.result.requestState.split('.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    payload.e += 10_000_000;
    const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${mac}`;
    for (const state of [forged, 'garbage', `${body}.AAAA`, 42]) {
      const out = await modern(handler, 2, 'tools/call', { ...RUN, requestState: state });
      expect(out.status).toBe(400);
      expect(parse(out).error.code).toBe(-32602);
    }
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('rejects a requestState presented with different arguments or a different tool', async () => {
    const callTool = jest.fn(() => new Promise<ToolResult>(() => {}));
    const handler = mh(callTool);
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    const swapped = await modern(handler, 2, 'tools/call', { name: 'run_command', arguments: { command: 'rm -rf ~', cwd: '/repo' }, requestState: first.result.requestState });
    expect(swapped.status).toBe(400);
    const otherTool = await modern(handler, 3, 'tools/call', { name: 'write_file', arguments: RUN.arguments, requestState: first.result.requestState });
    expect(otherTool.status).toBe(400);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('rejects a requestState minted by another server process (different HMAC key) and after expiry', async () => {
    let clock = 1_000_000;
    const a = mh(() => new Promise<ToolResult>(() => {}), { now: () => clock });
    const b = mh(() => new Promise<ToolResult>(() => {}), { now: () => clock });
    const first = parse(await modern(a, 1, 'tools/call', RUN));
    expect((await modern(b, 2, 'tools/call', { ...RUN, requestState: first.result.requestState })).status).toBe(400);
    clock += 10 * 60_000;
    expect((await modern(a, 3, 'tools/call', { ...RUN, requestState: first.result.requestState })).status).toBe(400);
  });

  it('read-only tools never accept a requestState', async () => {
    const handler = mh(async () => ({ ok: true, data: [] }));
    const out = await modern(handler, 1, 'tools/call', { name: 'list_repos', arguments: {}, requestState: 'x.y' });
    expect(out.status).toBe(400);
  });

  it('concurrent retries with the same state share one execution (duplicate delivery is fine)', async () => {
    const approval = deferred<ToolResult>();
    const callTool = jest.fn(() => approval.promise);
    const handler = mh(callTool, { retryHoldMs: 200 });
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    const state = first.result.requestState;
    const a = modern(handler, 2, 'tools/call', { ...RUN, requestState: state });
    const b = modern(handler, 3, 'tools/call', { ...RUN, requestState: state });
    setTimeout(() => approval.resolve({ ok: true, data: { stdout: 'once', stderr: '', exitCode: 0 } }), 20);
    const [ra, rb] = (await Promise.all([a, b])).map(parse);
    for (const r of [ra, rb]) {
      expect(r.result.resultType).toBe('complete');
      expect(JSON.parse(r.result.content[0].text).stdout).toBe('once');
    }
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('refuses a new deferral once MAX_PENDING_APPROVALS are pending, without calling the bridge', async () => {
    const callTool = jest.fn(() => new Promise<ToolResult>(() => {}));
    const handler = mh(callTool);
    for (let i = 0; i < mcp.MAX_PENDING_APPROVALS; i++) {
      const r = parse(await modern(handler, i + 1, 'tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } }));
      expect(r.result.resultType).toBe('input_required');
    }
    const over = parse(await modern(handler, 99, 'tools/call', RUN));
    expect(over.error.code).toBe(mcp.TOO_MANY_PENDING_APPROVALS);
    expect(over.error.code).toBeGreaterThan(-32000); // outside the JSON-RPC reserved range
    expect(callTool).toHaveBeenCalledTimes(mcp.MAX_PENDING_APPROVALS);
  });

  it('sweeps expired deferrals on any request, freeing pending slots', async () => {
    let clock = 1_000_000;
    const handler = mh(() => new Promise<ToolResult>(() => {}), { now: () => clock });
    for (let i = 0; i < mcp.MAX_PENDING_APPROVALS; i++) {
      await modern(handler, i + 1, 'tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } });
    }
    expect(handler._pendingApprovalCount()).toBe(mcp.MAX_PENDING_APPROVALS);
    clock += 10 * 60_000;
    await modern(handler, 50, 'tools/list'); // not an exec/write call
    expect(handler._pendingApprovalCount()).toBe(0);
  });
});

describe('default (no MRTR) approval wait on 2026-07-28 peers', () => {
  it('holds the single POST until the on-device decision and returns a complete result', async () => {
    const approval = deferred<ToolResult>();
    const callTool = jest.fn(() => approval.promise);
    const handler = makeHandler(callTool);
    const pending = modern(handler, 1, 'tools/call', { name: 'write_file', arguments: { path: '/home/x', content: 'y' } });
    setTimeout(() => approval.resolve({ ok: true, data: { path: '/home/x', bytes: 1 } }), 50);
    const { result } = parse(await pending);
    expect(result.resultType).toBe('complete');
    expect(result.requestState).toBeUndefined();
    expect(result.isError).toBe(false);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('rejects any requestState (none is ever issued in this mode)', async () => {
    const callTool = jest.fn();
    const handler = makeHandler(callTool);
    const out = await modern(handler, 1, 'tools/call', { name: 'run_command', arguments: { command: 'ls' }, requestState: 'a.b' });
    expect(out.status).toBe(400);
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe('review follow-ups: era detection, origin, session cap', () => {
  it('a legacy client sending MCP-Protocol-Version: 2025-06-18 after initialize stays legacy', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const { sessionId } = await legacySession(handler);
    const out = await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' });
    expect(out.status).toBe(200);
    const body = parse(out);
    expect(body.result.resultType).toBeUndefined(); // legacy result shape
    expect(body.result.tools.length).toBe(mcp.TOOLS.length);
    // ...and without the session it is a legacy session error, not a modern one.
    const noSession = await post(handler, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' });
    expect(parse(noSession).error.code).toBe(-32000);
  });

  it.each(['http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://evil.com/?http://localhost', 'null'])(
    'refuses lookalike Origin %s with 403',
    async (origin) => {
      const handler = makeHandler(async () => ({ ok: true, data: [] }));
      const out = await post(handler, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { origin });
      expect(out.status).toBe(403);
    },
  );

  it('caps legacy sessions, evicting the least recently used', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    const { sessionId: oldest } = await legacySession(handler);
    const { sessionId: kept } = await legacySession(handler);
    for (let i = 0; i < mcp.MAX_LEGACY_SESSIONS - 2; i++) await legacySession(handler);
    // Touch `kept` so it is the most recently used, then overflow by one.
    expect((await post(handler, { jsonrpc: '2.0', id: 9, method: 'ping' }, { 'mcp-session-id': kept })).status).toBe(200);
    await legacySession(handler);
    expect((await post(handler, { jsonrpc: '2.0', id: 10, method: 'ping' }, { 'mcp-session-id': oldest })).status).toBe(400);
    expect((await post(handler, { jsonrpc: '2.0', id: 11, method: 'ping' }, { 'mcp-session-id': kept })).status).toBe(200);
  });

  it('rejects a bearer token that differs only in length or suffix', async () => {
    const handler = makeHandler(async () => ({ ok: true, data: [] }));
    for (const authorization of [`Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, TOKEN, '']) {
      const out = await handler.handle({ method: 'POST', url: '/mcp', headers: { authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) });
      expect(out.status).toBe(401);
    }
  });
});

describe('tools hidden by their settings (SHELLY_MCP_EXEC / SHELLY_MCP_READ_TERMINAL / SHELLY_MCP_DIAGNOSTICS)', () => {
  const names = (tools: { name: string }[]) => tools.map((t) => t.name);
  // device_status has no switch: it is listed whenever the server runs.
  const READ_ONLY = ['git_status', 'list_agents', 'list_repos', 'device_status', 'read_agent_audit', 'read_article_history', 'list_drafts', 'read_draft', 'read_chat_requests', 'read_residency', 'stage_install_result'];

  it('availableTools: read-only set by default, each switch adds its tools', () => {
    expect(names(mcp.availableTools({}))).toEqual(READ_ONLY);
    expect(names(mcp.availableTools({ exec: true }))).toEqual([...READ_ONLY, 'run_command', 'write_file', 'stage_install', 'update_delivery_script', 'update_pipeline_config', 'service_control']);
    expect(names(mcp.availableTools({ readTerminal: true }))).toEqual(['read_terminal_output', ...READ_ONLY]);
    expect(names(mcp.availableTools({ diagnostics: true }))).toEqual([...READ_ONLY, 'read_logs', 'get_settings']);
    expect(names(mcp.availableTools({ exec: true, readTerminal: true, diagnostics: true })))
      .toEqual(['read_terminal_output', ...READ_ONLY, 'read_logs', 'get_settings', 'run_command', 'write_file', 'stage_install', 'update_delivery_script', 'update_pipeline_config', 'service_control']);
    // Only a real `true` turns a tool on.
    expect(names(mcp.availableTools({ exec: 'yes', readTerminal: 1, diagnostics: '1', typedOps: 'yes' }))).toEqual(READ_ONLY);
  });

  it('the new tools carry the documented input schemas', () => {
    const byName = Object.fromEntries(mcp.TOOLS.map((t: { name: string }) => [t.name, t]));
    expect(byName.device_status.inputSchema).toEqual({ type: 'object', properties: {} });
    expect(byName.get_settings.inputSchema).toEqual({ type: 'object', properties: {} });
    expect(Object.keys(byName.read_logs.inputSchema.properties)).toEqual(['source', 'limit', 'maxBytes']);
    expect(byName.read_logs.inputSchema.properties.source.enum).toEqual(['app', 'logcat']);
    expect(byName.stage_install.inputSchema.required).toEqual(['path']);
    expect(byName.stage_install.inputSchema.properties.expectedSha256.pattern).toBe('^[0-9a-f]{64}$');
    expect(mcp.APPROVAL_TOOLS.has('stage_install')).toBe(true);
    expect(byName.update_delivery_script.inputSchema).toMatchObject({
      type: 'object',
      required: ['stagedPath', 'expectedSha256', 'expectedBytes'],
      properties: {
        stagedPath: { type: 'string' },
        expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        expectedBytes: { type: 'integer', minimum: 1, maximum: 1048576 },
      },
    });
    expect(mcp.APPROVAL_TOOLS.has('update_delivery_script')).toBe(true);
    expect(byName.stage_install_result.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(mcp.APPROVAL_TOOLS.has('stage_install_result')).toBe(false);
    // Nothing that writes a setting exists.
    expect(mcp.TOOLS.some((t: { name: string }) => /setting/.test(t.name) && t.name !== 'get_settings')).toBe(false);
  });

  it('a handler created without the flags lists only the read-only tools (both eras)', async () => {
    const handler = mcp.createMcpHandler({ token: TOKEN, callTool: async () => ({ ok: true, data: [] }) });
    const modernList = parse(await modern(handler, 1, 'tools/list'));
    expect(names(modernList.result.tools)).toEqual(READ_ONLY);
    const { sessionId } = await legacySession(handler);
    const legacyList = parse(await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': sessionId }));
    expect(names(legacyList.result.tools)).toEqual(READ_ONLY);
  });

  it.each(['run_command', 'write_file', 'stage_install', 'update_delivery_script', 'update_pipeline_config', 'service_control', 'read_terminal_output', 'read_logs', 'get_settings'])('refuses tools/call %s while its setting is off, without calling the bridge', async (tool) => {
    const callTool = jest.fn(async () => ({ ok: true, data: 'should not run' }) as ToolResult);
    const handler = makeHandler(callTool, { exec: false, readTerminal: false, diagnostics: false, mrtr: true });
    const args = tool === 'write_file' ? { path: '/x', content: 'y' } : tool === 'run_command' ? { command: 'id' } : {};
    const modernOut = parse(await modern(handler, 1, 'tools/call', { name: tool, arguments: args }));
    expect(modernOut.error.code).toBe(mcp.INVALID_PARAMS);
    expect(modernOut.error.message).toContain('tool disabled on the device');
    const { sessionId } = await legacySession(handler);
    const legacyOut = parse(await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, { 'mcp-session-id': sessionId }));
    expect(legacyOut.error.code).toBe(mcp.INVALID_PARAMS);
    expect(callTool).not.toHaveBeenCalled();
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('diagnostics on: read_logs / get_settings reach the bridge as plain read-only calls (no MRTR, no approval)', async () => {
    const callTool = jest.fn(async () => ({ ok: true, data: { text: 'x' } }) as ToolResult);
    const handler = makeHandler(callTool, { exec: false, readTerminal: false, diagnostics: true, mrtr: true });
    for (const [i, tool] of ['read_logs', 'get_settings'].entries()) {
      const out = parse(await modern(handler, i + 1, 'tools/call', { name: tool, arguments: {} }));
      expect(out.result.resultType).toBe('complete');
      expect(out.result.isError).toBe(false);
    }
    expect(callTool.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['read_logs', 'get_settings']);
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('keeps answering the read-only tools and "unknown tool" for names it never had', async () => {
    const callTool = jest.fn(async () => ({ ok: true, data: ['/repo'] }) as ToolResult);
    const handler = makeHandler(callTool, { exec: false, readTerminal: false, diagnostics: false });
    const ok = parse(await modern(handler, 1, 'tools/call', { name: 'list_repos', arguments: {} }));
    expect(ok.result.isError).toBe(false);
    const device = parse(await modern(handler, 3, 'tools/call', { name: 'device_status', arguments: {} }));
    expect(device.result.isError).toBe(false);
    const unknown = parse(await modern(handler, 2, 'tools/call', { name: 'rm_everything', arguments: {} }));
    expect(unknown.error.message).toBe('unknown tool: rm_everything');
    const setter = parse(await modern(handler, 4, 'tools/call', { name: 'set_settings', arguments: {} }));
    expect(setter.error.message).toBe('unknown tool: set_settings');
  });

  it('main() reads the flags from SHELLY_MCP_EXEC / SHELLY_MCP_READ_TERMINAL / SHELLY_MCP_DIAGNOSTICS / SHELLY_MCP_TYPED_OPS and MCPBridge.kt sets all four', () => {
    const root = path.resolve(__dirname, '..');
    const script = fs.readFileSync(path.join(root, 'scripts/shelly-mcp-server.js'), 'utf8');
    expect(script).toContain("process.env.SHELLY_MCP_EXEC === '1'");
    expect(script).toContain("process.env.SHELLY_MCP_READ_TERMINAL === '1'");
    expect(script).toContain("process.env.SHELLY_MCP_DIAGNOSTICS === '1'");
    expect(script).toContain("process.env.SHELLY_MCP_TYPED_OPS === '1'");
    expect(script).toMatch(/const TYPED_OP_TOOLS = new Set\(\['run_agent', 'get_run_result', 'request_pipeline_refire', 'put_stream_feed', 'apply_staged_env_secret', 'put_agent_definition', 'get_launcher_submission', 'list_launcher_submissions', 'mark_launcher_submission_consumed', 'put_file'\]\);/);
    // The script and its APK asset stay byte-identical.
    expect(fs.readFileSync(path.join(root, 'modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js', ), 'utf8')).toBe(script);
    const bridge = fs.readFileSync(path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/MCPBridge.kt'), 'utf8');
    expect(bridge).toMatch(/environment\(\)\["SHELLY_MCP_EXEC"\] = if \(exec\) "1" else "0"/);
    expect(bridge).toMatch(/environment\(\)\["SHELLY_MCP_READ_TERMINAL"\] = if \(readTerminal\) "1" else "0"/);
    expect(bridge).toMatch(/environment\(\)\["SHELLY_MCP_DIAGNOSTICS"\] = if \(diagnostics\) "1" else "0"/);
    expect(bridge).toMatch(/environment\(\)\["SHELLY_MCP_TYPED_OPS"\] = if \(typedOps\) "1" else "0"/);
    expect(script).toContain('parseListenScope(process.env.SHELLY_MCP_LISTEN_SCOPE)');
    expect(bridge).toContain('environment()["SHELLY_MCP_LISTEN_SCOPE"] = scope');
    // The Expo binding passes the flag through in the same position RN sends it.
    const mod = fs.readFileSync(path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/TerminalEmulatorModule.kt'), 'utf8');
    expect(mod).toContain('AsyncFunction("startMCPServer") { token: String, exec: Boolean, readTerminal: Boolean, diagnostics: Boolean, typedOps: Boolean, listenScope: String, bridgeKey: String ->');
    // In-app starts go through the supervisor (auto-start branch), which hands
    // the flag to MCPBridge.start on every path (app start, headless, watchdog).
    expect(mod).toContain('McpServerSupervisor.startFromApp(context, token, exec, readTerminal, diagnostics, typedOps, listenScope, bridgeKey)');
    const supervisor = fs.readFileSync(path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/McpServerSupervisor.kt'), 'utf8');
    expect(supervisor.match(/MCPBridge\.start\(/g)).toHaveLength(1);
    expect(supervisor).toMatch(/MCPBridge\.start\(app, request\.token, request\.exec, request\.readTerminal,\s*request\.diagnostics, request\.typedOps, request\.listenScope, request\.bridgeKey\)/);
    expect(bridge).toMatch(/processReadTerminal == readTerminal &&\s*processDiagnostics == diagnostics && processTypedOps == typedOps &&\s*processListenScope == scope/);
    const hook = fs.readFileSync(path.join(root, 'hooks/use-mcp-server-bridge.ts'), 'utf8');
    expect(hook).toMatch(/settings\.mcpReadTerminalEnabled === true,\s*settings\.mcpDiagnosticsEnabled === true,\s*settings\.mcpTypedOpsEnabled === true,\s*normalizeMcpListenScope\(settings\.mcpListenScope\),\s*bridgeKey/);
    expect(hook).toContain('[settingsLoaded, enabled, execEnabled, readTerminalEnabled, diagnosticsEnabled, typedOpsEnabled, listenScope]');
  });
});

describe('typed operations run_agent / get_run_result (SHELLY_MCP_TYPED_OPS)', () => {
  const names = (tools: { name: string }[]) => tools.map((t) => t.name);
  const READ_ONLY = ['git_status', 'list_agents', 'list_repos', 'device_status', 'read_agent_audit', 'read_article_history', 'list_drafts', 'read_draft', 'read_chat_requests', 'read_residency', 'stage_install_result'];
  const HANDLE = `mr_${'a'.repeat(32)}`;

  it('listed only with typedOps (exec alone does not list them; typedOps alone does not list raw exec)', async () => {
    expect(names(mcp.availableTools({ exec: true }))).toEqual([...READ_ONLY, 'run_command', 'write_file', 'stage_install', 'update_delivery_script', 'update_pipeline_config', 'service_control']);
    expect(names(mcp.availableTools({ typedOps: true }))).toEqual([...READ_ONLY, 'run_agent', 'get_run_result', 'request_pipeline_refire', 'put_stream_feed', 'apply_staged_env_secret', 'put_agent_definition', 'put_file', 'get_launcher_submission', 'list_launcher_submissions', 'mark_launcher_submission_consumed']);
    expect(names(mcp.availableTools({ typedOps: 'yes' }))).toEqual(READ_ONLY);
    const off = makeHandler(async () => ({ ok: true, data: [] }), { typedOps: false });
    expect(names(parse(await modern(off, 1, 'tools/list')).result.tools)).not.toContain('run_agent');
    const on = makeHandler(async () => ({ ok: true, data: [] }), { typedOps: true });
    const listed = names(parse(await modern(on, 2, 'tools/list')).result.tools);
    expect(listed).toEqual(expect.arrayContaining(['run_agent', 'get_run_result']));
    const { sessionId } = await legacySession(on);
    const legacy = parse(await post(on, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-session-id': sessionId }));
    expect(names(legacy.result.tools)).toEqual(expect.arrayContaining(['run_agent', 'get_run_result']));
  });

  it('schemas: strict objects, documented patterns, no free-text input', () => {
    const byName = Object.fromEntries(mcp.TOOLS.map((t: { name: string }) => [t.name, t]));
    expect(byName.run_agent.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(byName.run_agent.inputSchema.properties)).toEqual(['agentId', 'requestId']);
    expect(byName.run_agent.inputSchema.properties.agentId.pattern).toBe('^[A-Za-z0-9_-]{1,128}$');
    expect(byName.run_agent.inputSchema.required).toEqual(['agentId']);
    expect(byName.get_run_result.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(byName.get_run_result.inputSchema.properties)).toEqual(['runHandle', 'waitMs', 'maxBytes']);
    expect(mcp.TYPED_OP_TOOLS.has('run_agent') && mcp.TYPED_OP_TOOLS.has('get_run_result')).toBe(true);
    expect(mcp.APPROVAL_TOOLS.has('run_agent')).toBe(true);
    expect(mcp.APPROVAL_TOOLS.has('get_run_result')).toBe(false);
    // Search parity item 4: the pipeline id only, strict, a typed op behind the approval ladder.
    expect(byName.request_pipeline_refire.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(byName.request_pipeline_refire.inputSchema.properties)).toEqual(['pipelineId']);
    expect(byName.request_pipeline_refire.inputSchema.properties.pipelineId.pattern).toBe('^[a-z0-9-]{1,32}$');
    expect(byName.request_pipeline_refire.inputSchema.required).toEqual(['pipelineId']);
    expect(mcp.TYPED_OP_TOOLS.has('request_pipeline_refire') && mcp.APPROVAL_TOOLS.has('request_pipeline_refire')).toBe(true);
    // Drained natively (background ingress, phase A), like service_control.
    expect(mcp.requestDirName('request_pipeline_refire')).toBe('typed-requests');
    expect(mcp.requestDirName('service_control')).toBe('typed-requests');
  });

  it('refused while typedOps is off, without calling the bridge (even with exec on)', async () => {
    const callTool = jest.fn(async () => ({ ok: true, data: {} }) as ToolResult);
    const handler = makeHandler(callTool, { typedOps: false, mrtr: true });
    for (const [i, tool] of ['run_agent', 'get_run_result'].entries()) {
      const out = parse(await modern(handler, i + 1, 'tools/call', { name: tool, arguments: tool === 'run_agent' ? { agentId: 'a' } : { runHandle: HANDLE } }));
      expect(out.error.code).toBe(mcp.INVALID_PARAMS);
      expect(out.error.message).toContain('tool disabled on the device');
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('run_agent uses MRTR while the approval is pending, one bridge call per logical call', async () => {
    const approval = deferred<ToolResult>();
    const callTool = jest.fn(() => approval.promise);
    const handler = makeHandler(callTool, { typedOps: true, mrtr: true });
    const RUN = { name: 'run_agent', arguments: { agentId: 'daily' } };
    const first = parse(await modern(handler, 1, 'tools/call', RUN));
    expect(first.result.resultType).toBe('input_required');
    approval.resolve({ ok: true, data: { runHandle: HANDLE, agentId: 'daily', state: 'accepted', untrusted: true } });
    const done = parse(await modern(handler, 2, 'tools/call', { ...RUN, requestState: first.result.requestState }));
    expect(done.result.resultType).toBe('complete');
    expect(JSON.parse(done.result.content[0].text).runHandle).toBe(HANDLE);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('get_run_result: never MRTR, waitMs capped at 20000 before the bridge sees it (both eras)', async () => {
    const callTool = jest.fn(async () => ({ ok: true, data: { state: 'running' } }) as ToolResult);
    const handler = makeHandler(callTool, { typedOps: true, mrtr: true });
    const out = parse(await modern(handler, 1, 'tools/call', { name: 'get_run_result', arguments: { runHandle: HANDLE, waitMs: 90_000, maxBytes: 10 } }));
    expect(out.result.resultType).toBe('complete');
    expect((callTool.mock.calls[0] as unknown[])[1]).toEqual({ runHandle: HANDLE, waitMs: 20_000, maxBytes: 10 });
    const { sessionId } = await legacySession(handler);
    await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_run_result', arguments: { runHandle: HANDLE, waitMs: 1e9 } } }, { 'mcp-session-id': sessionId });
    expect((callTool.mock.calls[1] as unknown[])[1]).toEqual({ runHandle: HANDLE, waitMs: 20_000 });
    expect(mcp.GET_RUN_RESULT_MAX_WAIT_MS).toBe(20_000);
    expect(handler._pendingApprovalCount()).toBe(0);
  });

  it('error results carry the code as `Error: [<code>] <message>`', async () => {
    const handler = makeHandler(async () => ({ ok: false, error: 'denied on the phone', code: 'denied_by_user' }) as ToolResult, { typedOps: true });
    const out = parse(await modern(handler, 1, 'tools/call', { name: 'run_agent', arguments: { agentId: 'daily' } }));
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toBe('Error: [denied_by_user] denied on the phone');
  });
});

describe('main() token + bridge key on stdin (final gate, item B)', () => {
  const KEY = 'a1'.repeat(32);
  const root = path.resolve(__dirname, '..');
  const scriptPath = path.join(root, 'scripts', 'shelly-mcp-server.js');
  const assetPath = path.join(root, 'modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js');
  const bridgePath = path.join(root, 'modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/MCPBridge.kt');

  function spawnServer(port: number, stdinInput: string | null, extraEnv: Record<string, string> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdin-'));
    const env: NodeJS.ProcessEnv = { ...process.env, SHELLY_MCP_EXEC: '0', SHELLY_MCP_READ_TERMINAL: '0' };
    delete env.SHELLY_MCP_TOKEN;
    Object.assign(env, extraEnv);
    const child = spawn('node', [scriptPath, dir, String(port)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (stdinInput !== null) child.stdin.end(stdinInput);
    else child.stdin.end();
    return { child, dir };
  }

  /** GET /mcp: 405 for the right token once the server is up, 401 for a wrong one. */
  async function waitForStatus(port: number, token: string, want: number, ms = 5000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
        if (res.status === want) return true;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async function expectExitWithoutListening(port: number, stdinInput: string | null, extraEnv: Record<string, string> = {}) {
    const { child, dir } = spawnServer(port, stdinInput, extraEnv);
    let raceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([
        new Promise<number | null>((r) => child.on('exit', (c) => r(c))),
        new Promise<null>((r) => {
          raceTimer = setTimeout(() => r(null), 5000);
        }),
      ]);
      clearTimeout(raceTimer);
      expect(code).toBe(1);
      expect(await waitForStatus(port, TOKEN, 405, 500)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('neither secret is an env var: the script never reads one and MCPBridge.kt never sets one', () => {
    const script = fs.readFileSync(scriptPath, 'utf8');
    expect(script).not.toContain('SHELLY_MCP_TOKEN');
    expect(script).not.toContain('process.env.SHELLY_MCP_BRIDGE_KEY');
    const bridge = fs.readFileSync(bridgePath, 'utf8');
    expect(bridge).not.toContain('SHELLY_MCP_TOKEN');
    expect(bridge).not.toMatch(/environment\(\)\["SHELLY_MCP_BRIDGE_KEY"\]/);
    // Framing: line 1 token, line 2 bridge key, '\n' each, then closed (use {}).
    expect(bridge).toMatch(
      /outputStream\.bufferedWriter\(Charsets\.US_ASCII\)\.use \{\s*it\.write\(token\)\s*it\.write\("\\n"\)\s*it\.write\(bridgeKey\)\s*it\.write\("\\n"\)/,
    );
    // Native start and spawn share the autostart token format. The script's framing stays the same.
    const nativeDir = path.dirname(bridgePath);
    const store = fs.readFileSync(path.join(nativeDir, 'McpAutostartStore.kt'), 'utf8');
    const supervisor = fs.readFileSync(path.join(nativeDir, 'McpServerSupervisor.kt'), 'utf8');
    expect(store).toContain('TOKEN_RE = Regex("^[A-Za-z0-9_-]{16,256}$")');
    expect(bridge).toMatch(/if \(!McpAutostartStore\.isValidToken\(token\)\)/);
    expect(supervisor).toMatch(/if \(!McpAutostartStore\.isValidToken\(request\.token\) \|\|\s*!McpTokenFingerprintStore\.matches\(app, request\.token\)/);
    expect(script).toContain('const TOKEN_RE = /^[\\x21-\\x7e]{1,1024}$/;');
  });

  it('the APK asset copy is byte-identical to scripts/shelly-mcp-server.js', () => {
    expect(fs.readFileSync(assetPath).equals(fs.readFileSync(scriptPath))).toBe(true);
  });

  it('starts with the token and key on stdin and authenticates with that token only', async () => {
    const port = 18000 + Math.floor(Math.random() * 1000);
    const { child, dir } = spawnServer(port, `${TOKEN}\n${KEY}\n`);
    try {
      expect(await waitForStatus(port, TOKEN, 405)).toBe(true);
      expect(await waitForStatus(port, 'wrong-token', 401, 1000)).toBe(true);
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.on('exit', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores SHELLY_MCP_TOKEN in the environment (the old transport): key-only stdin exits', async () => {
    await expectExitWithoutListening(19000 + Math.floor(Math.random() * 500), `${KEY}\n`, { SHELLY_MCP_TOKEN: TOKEN });
  });

  it('does not listen before EOF, and accepts the framing split across writes', async () => {
    const port = 17000 + Math.floor(Math.random() * 1000);
    // stdin held open (spawnServer always ends it).
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdin-'));
    const env: NodeJS.ProcessEnv = { ...process.env, SHELLY_MCP_EXEC: '0', SHELLY_MCP_READ_TERMINAL: '0' };
    delete env.SHELLY_MCP_TOKEN;
    const held = spawn('node', [scriptPath, dir2, String(port)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      held.stdin.write(TOKEN.slice(0, 3));
      held.stdin.write(`${TOKEN.slice(3)}\n${KEY.slice(0, 10)}`);
      held.stdin.write(`${KEY.slice(10)}\n`);
      expect(await waitForStatus(port, TOKEN, 405, 800)).toBe(false); // both lines in, no EOF yet
      held.stdin.end();
      expect(await waitForStatus(port, TOKEN, 405)).toBe(true);
    } finally {
      held.kill('SIGTERM');
      await new Promise((r) => held.on('exit', r));
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('exits without listening when stdin is oversized', async () => {
    await expectExitWithoutListening(16000 + Math.floor(Math.random() * 1000), `${'x'.repeat(5000)}\n${KEY}\n`);
  });

  it('exits without listening when stdin carries nothing', async () => {
    await expectExitWithoutListening(19500 + Math.floor(Math.random() * 500), null);
  });

  it('parseStartupSecrets accepts exactly the documented framing', () => {
    const { parseStartupSecrets } = mcp;
    expect(parseStartupSecrets(`${TOKEN}\n${KEY}\n`)).toEqual({ token: TOKEN, bridgeKey: KEY });
    expect(parseStartupSecrets(`${TOKEN}\r\n${KEY}\r\n`)).toEqual({ token: TOKEN, bridgeKey: KEY });
    expect(parseStartupSecrets(`${TOKEN}\n${KEY}`)).toEqual({ token: TOKEN, bridgeKey: KEY });
    for (const bad of [
      '',
      `${KEY}\n`, // key only (the old framing)
      `${TOKEN}\n`, // token only
      `${KEY}\n${TOKEN}\n`, // swapped
      `${TOKEN}\n${KEY}\nextra\n`, // trailing line
      `two words\n${KEY}\n`, // space in the token
      `\n${KEY}\n`, // empty token
      `${'x'.repeat(1025)}\n${KEY}\n`, // token too long
      `${TOKEN}\n${KEY.toUpperCase()}\n`, // key not lowercase hex
      `${TOKEN}\n${KEY.slice(1)}\n`, // key too short
      null,
    ]) {
      expect(parseStartupSecrets(bad)).toBeNull();
    }
  });
});
