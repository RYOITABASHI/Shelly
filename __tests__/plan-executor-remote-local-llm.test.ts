/**
 * Remote local-LLM endpoint (executor v77).
 *
 * A PlanSpec `local` step whose LOCAL_LLM_URL is a remote, OpenAI-compatible
 * llama.cpp server goes through the capability broker's `local-llm` auth ref:
 * the broker binds LOCAL_LLM_API_KEY to the origin of LOCAL_LLM_URL read from
 * the agents key file and sends it as a Bearer header. Loopback is unchanged.
 *
 * The "remote" server is a mock on 127.0.0.1, reached under the single-label
 * name `remote-llm-test` (a test-only DNS mapping preloaded into the broker
 * process), so the real executor -> broker -> HTTP path runs. All keys are
 * dummies.
 */
let mockHome = '/home/shelly-test';
jest.mock('@/lib/home-path', () => ({
  getHomePath: () => mockHome,
}));
const mockRunLocalPlanAgent = jest.fn<Promise<void>, [string, string]>();
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: { runLocalPlanAgent: mockRunLocalPlanAgent },
}));
jest.mock('expo-notifications', () => ({}));
jest.mock('expo-file-system/legacy', () => ({}));
jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android ?? options.default },
  AccessibilityInfo: {
    isReduceMotionEnabled: () => Promise.resolve(false),
    addEventListener: () => ({ remove: jest.fn() }),
  },
}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { registerLocalPlanAgent, runAgentNow } from '@/lib/agent-manager';
import { PLAN_SPEC_KIND, PLAN_SPEC_SCHEMA_VERSION } from '@/lib/agent-plan-spec';
import { useAgentStore } from '@/store/agent-store';
import { useSettingsStore } from '@/store/settings-store';
import {
  AUTH_REFS,
  EGRESS_ALLOWLIST,
  LOCAL_LLM_AUTH_REF,
  classifyEgress,
  ipClass,
  isLoopbackAlias,
  isPrivateNetworkHost,
  localLlmEndpoint,
} from '@/lib/capability-envelope';

const root = path.resolve(__dirname, '..');
const scriptCopy = path.join(root, 'scripts', 'shelly-plan-executor.js');
const broker = path.join(root, 'scripts', 'shelly-capability-broker.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const brokerModule = require('../scripts/shelly-capability-broker.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const executorModule = require('../scripts/shelly-plan-executor.js');

const AGENT_ID = 'agent-remote-local-llm';
const FAKE_HOST = 'remote-llm-test';
// Resolves (in the broker, test-only) to a public address: plain http must be refused.
const FAKE_PUBLIC_HOST = 'remote-llm-public';
// Resolves to loopback: the key must never go to this device.
const FAKE_LOOPBACK_HOST = 'remote-llm-loop';
// The private address FAKE_HOST resolves to. The broker's policy sees this
// address; only the final socket connect is routed to the loopback mock by the
// test preload (standing in for the tailnet route), after every broker check.
const FAKE_PRIVATE_ADDR = '10.255.255.1';
const DUMMY_KEY = 'dummy-local-llm-key-0123456789';
const PIN = 'a'.repeat(64);
const EMPTY_PROC_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-fake-proc-'));

/** A --broker wrapper: maps FAKE_HOST to 127.0.0.1, records argv, runs the real broker. */
function makeBrokerWrapper(extraPreload: string[] = []): { wrapper: string; record: string; brokerPids: string; preload: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-broker-'));
  const brokerPids = path.join(dir, 'broker-pids.jsonl');
  const preload = path.join(dir, 'fake-dns.js');
  fs.writeFileSync(preload, [
    "'use strict';",
    `require('fs').appendFileSync(${JSON.stringify(brokerPids)}, JSON.stringify({ pid: process.pid, bodyFile: process.argv[process.argv.indexOf('--body-file') + 1] }) + '\\n');`,
    "const dns = require('dns');",
    'const orig = dns.lookup;',
    `const MAP = ${JSON.stringify({
      [FAKE_HOST]: { address: FAKE_PRIVATE_ADDR, family: 4 },
      [FAKE_PUBLIC_HOST]: { address: '8.8.8.8', family: 4 },
      [FAKE_LOOPBACK_HOST]: { address: '127.0.0.1', family: 4 },
    })};`,
    'dns.lookup = function (host, opts, cb) {',
    '  if (!Object.prototype.hasOwnProperty.call(MAP, host)) return orig.apply(this, arguments);',
    "  if (typeof opts === 'function') { cb = opts; opts = {}; }",
    '  const e = MAP[host];',
    '  if (opts && opts.all) return process.nextTick(cb, null, [{ address: e.address, family: e.family }]);',
    '  return process.nextTick(cb, null, e.address, e.family);',
    '};',
    '// Transport shim (test only): a connect to FAKE_PRIVATE_ADDR goes to the loopback mock.',
    "const net = require('net');",
    'const origConnect = net.Socket.prototype.connect;',
    'net.Socket.prototype.connect = function (...args) {',
    '  // Node passes either (options, cb) or its normalized [options, cb] array.',
    '  const holder = Array.isArray(args[0]) ? args[0] : args;',
    "  const o = holder[0] && typeof holder[0] === 'object' ? holder[0] : null;",
    "  if (o && typeof o.lookup === 'function') {",
    '    const inner = o.lookup;',
    '    holder[0] = Object.assign({}, o, { lookup: (h, lo, done) => inner(h, lo, (err, addr, fam) => {',
    `      const sub = (a) => (a === ${JSON.stringify(FAKE_PRIVATE_ADDR)} ? '127.0.0.1' : a);`,
    '      if (Array.isArray(addr)) return done(err, addr.map((x) => Object.assign({}, x, { address: sub(x.address) })));',
    '      return done(err, sub(addr), fam);',
    '    }) });',
    '  }',
    '  return origConnect.apply(this, args);',
    '};',
    ...extraPreload,
  ].join('\n'));
  const record = path.join(dir, 'argv.jsonl');
  const wrapper = path.join(dir, 'broker-wrapper.js');
  fs.writeFileSync(wrapper, [
    "'use strict';",
    "const fs = require('fs');",
    "const { spawnSync } = require('child_process');",
    'const argv = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(argv) + '\\n');`,
    // Unlike the production linker64 launch, this fixture forks a second
    // process. Verify the actual executor, then supervise that child ourselves.
    "const owner = argv.indexOf('--executor-pid');",
    "if (owner !== -1 && argv[owner + 1] !== String(process.ppid)) process.exit(1);",
    "if (owner !== -1) argv[owner + 1] = String(process.pid);",
    `const r = spawnSync(process.execPath, ['--require', ${JSON.stringify(preload)}, ${JSON.stringify(broker)}].concat(argv), { stdio: 'inherit' });`,
    'process.exit(r.status === null ? 1 : r.status);',
  ].join('\n'));
  return { wrapper, record, brokerPids, preload };
}

function makeHome(envLines: string[]): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-home-'));
  fs.mkdirSync(path.join(home, '.shelly/agents/plans'), { recursive: true });
  fs.mkdirSync(path.join(home, '.shelly/tmp'), { recursive: true });
  const env = path.join(home, '.shelly/agents/.env');
  fs.writeFileSync(env, envLines.concat(["SHELLY_DEFAULT_REQUIRE_ACTION_APPROVAL='0'", '']).join('\n'));
  fs.chmodSync(env, 0o600);
  return home;
}

function writePlan(home: string, extra: Record<string, unknown> = {}, agentId = AGENT_ID): string {
  const policy = { level: 'L2', workspaceRoot: home, secretPaths: [], policyPath: '.shelly/agents/policy.json', denyPatterns: [], allowPatterns: [], unattended: false };
  const plan = {
    kind: PLAN_SPEC_KIND,
    schemaVersion: PLAN_SPEC_SCHEMA_VERSION,
    generatedAt: 1,
    agent: { id: agentId, name: 'Remote Local LLM', autonomous: false, autonomyLevel: 'L2', requireActionApproval: false },
    prompt: 'Summarize the day.',
    tool: { type: 'local', label: 'Local LLM', model: 'fixture' },
    action: { type: 'notify' },
    paths: { home },
    output: { outputDir: path.join(home, 'agent-output'), outputNameTemplate: '{date}-{slug}', slug: 'llmbox', useGlobalOutput: true, suggestedRoots: [] },
    limits: { timeoutSeconds: 30, maxConcurrent: 2 },
    policy,
    routeDecision: { route: 'on-device', toolType: 'local', toolLabel: 'Local LLM', guard: 'configured-tool', why: 'test' },
    ...extra,
  };
  const planFile = path.join(home, `.shelly/agents/plans/plan-agent-${agentId}.json`);
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
  return planFile;
}

function runExecutor(home: string, brokerPath: string, extraEnv: Record<string, string> = {}, planExtra: Record<string, unknown> = {}, agentId = AGENT_ID) {
  const planFile = writePlan(home, planExtra, agentId);
  const localPlanSha256 = (planExtra.tool as { execution?: string } | undefined)?.execution === 'plan-executor'
    ? createHash('sha256').update(fs.readFileSync(planFile)).digest('hex')
    : undefined;
  return spawnExecutor(home, brokerPath, planFile, agentId, extraEnv, localPlanSha256);
}

function spawnExecutor(home: string, brokerPath: string, planFile: string, agentId: string, extraEnv: Record<string, string> = {}, localPlanSha256?: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const args = [scriptCopy, '--plan-file', planFile, '--home', home, '--agent-id', agentId, '--broker', brokerPath];
    if (localPlanSha256 !== undefined) args.push('--local-plan-sha256', localPlanSha256);
    const env: Record<string, string | undefined> = {
      ...envWithoutProxy(),
      HOME: home,
      SHELLY_AGENT_ESCALATION_PUBLIC_KEY_SHA256: PIN,
      SHELLY_RUN_ORIGIN: 'user',
      SHELLY_PLAN_EXECUTOR_PROC_ROOT: EMPTY_PROC_ROOT,
    };
    delete env.SHELLY_CAP_TAINTED;
    delete env.SHELLY_INGRESS_TAINTED;
    Object.assign(env, extraEnv);
    const child = spawn(process.execPath, args, { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function readRunLog(home: string): any {
  const dir = path.join(home, `.shelly/agents/logs/${AGENT_ID}`);
  const files = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)).sort();
  return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
}

async function readAuditViaMcp(home: string, source: 'broker' | 'plan', agentId = AGENT_ID) {
  const mcp = require('../scripts/shelly-mcp-server.js');
  const queueDir = path.join(home, '.shelly-mcp-queue');
  fs.mkdirSync(queueDir, { recursive: true });
  const token = 'audit-test';
  const body = JSON.stringify({ v: 1, agents: [{ id: agentId }], repoPaths: [] });
  fs.writeFileSync(path.join(queueDir, 'snapshot.json'), JSON.stringify({ body, mac: mcp.snapshotMac(token, body) }));
  const read = mcp.createDirectReadCallTool({ queueDir, token, fallback: jest.fn() });
  return read('read_agent_audit', { agentId, source });
}

function brokerArgvs(record: string): string[][] {
  if (!fs.existsSync(record)) return [];
  return fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};

/** process.env without proxy settings: a host-level HTTP proxy would carry the
 *  fake hostname away from the local mock (CI has none; some dev VMs do). */
function envWithoutProxy(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(k)) delete env[k];
  }
  return env;
}

type Seen = { url: string; authorization: string | undefined; body: any };

describe('remote local-LLM endpoint — envelope / broker parity', () => {
  it('declares the local-llm ref beside AUTH_REFS, never inside it, with the same fields in the broker', () => {
    expect(Object.keys(AUTH_REFS).sort()).toEqual(['cerebras', 'gemini', 'groq', 'perplexity']);
    expect(EGRESS_ALLOWLIST).not.toContain(FAKE_HOST);
    expect(brokerModule.LOCAL_LLM_AUTH_REF).toEqual(LOCAL_LLM_AUTH_REF);
    expect(LOCAL_LLM_AUTH_REF).toEqual({
      ref: 'local-llm',
      envVar: 'LOCAL_LLM_API_KEY',
      header: 'Authorization',
      scheme: 'Bearer ',
      endpointEnvVar: 'LOCAL_LLM_URL',
    });
  });

  it('isPrivateNetworkHost agrees across the TS envelope, the broker and the executor', () => {
    const cases: Array<[string, boolean]> = [
      ['100.64.0.1', true], ['100.127.255.254', true], ['100.128.0.1', false], ['10.1.2.3', true],
      ['172.16.0.1', true], ['172.32.0.1', false], ['192.168.1.10', true], ['8.8.8.8', false],
      ['[fd7a:115c:a1e0::1]', true], ['[2001:db8::1]', false], ['box.tailnet-name.ts.net', true],
      ['lan-box', true], ['example.com', false], ['300.1.1.1', false], ['1234', false], ['', false],
    ];
    for (const [host, expected] of cases) {
      expect([host, isPrivateNetworkHost(host)]).toEqual([host, expected]);
      expect([host, brokerModule.isPrivateNetworkHost(host)]).toEqual([host, expected]);
      expect([host, executorModule.isPrivateNetworkHost(host)]).toEqual([host, expected]);
    }
  });

  it('ipClass / isLoopbackAlias classify every IP spelling identically in TS, broker and executor', () => {
    const cases: Array<[string, string | null, boolean]> = [
      ['127.0.0.2', 'loopback', true], ['::1', 'loopback', true], ['0:0:0:0:0:0:0:1', 'loopback', true],
      ['::ffff:0:0', 'unspecified', true], ['::ffff:7f00:1', 'loopback', true], ['::ffff:127.0.0.1', 'loopback', true],
      ['0000:0000:0000:0000:0000:ffff:7f00:0001', 'loopback', true], ['::', 'unspecified', true], ['0.0.0.0', 'unspecified', true],
      ['::127.0.0.1', 'loopback', true], ['64:ff9b::7f00:1', 'loopback', true], ['[::1]', 'loopback', true],
      ['fd7a:115c:a1e0::1', 'private', false], ['100.100.1.2', 'private', false], ['::ffff:10.1.2.3', 'private', false],
      ['8.8.8.8', 'public', false], ['2001:db8::1', 'public', false], ['fe80::1', 'special', false], ['169.254.169.254', 'special', false],
      ['1::2::3', null, false], ['localhost', null, true], ['a.localhost', null, true], ['localhost.', null, true], ['lan-box', null, false],
    ];
    for (const [h, cls, loop] of cases) {
      expect([h, ipClass(h), isLoopbackAlias(h)]).toEqual([h, cls, loop]);
      expect([h, brokerModule.ipClass(h), brokerModule.isLoopbackAlias(h)]).toEqual([h, cls, loop]);
      expect([h, executorModule.ipClass(h), executorModule.isLoopbackAlias(h)]).toEqual([h, cls, loop]);
    }
  });

  it('classifyEgress binds local-llm to the configured origin, identically in TS and the broker', () => {
    const endpoint = 'http://100.100.1.2:8080';
    const cases: Array<{ url: string; tainted: boolean; endpoint: string; decision: string }> = [
      { url: 'http://100.100.1.2:8080/v1/chat/completions', tainted: false, endpoint, decision: 'allow' },
      // tainted + this key: hard deny (no approval flag can release it)
      { url: 'http://100.100.1.2:8080/v1/chat/completions', tainted: true, endpoint, decision: 'deny' },
      // another host, another port, another scheme: never the key
      { url: 'http://100.100.1.3:8080/v1/chat/completions', tainted: false, endpoint, decision: 'deny' },
      { url: 'http://100.100.1.2:9090/v1/chat/completions', tainted: false, endpoint, decision: 'deny' },
      { url: 'https://100.100.1.2:8080/v1/chat/completions', tainted: false, endpoint, decision: 'deny' },
      { url: 'https://api.groq.com/openai/v1/chat/completions', tainted: false, endpoint, decision: 'deny' },
      // no / loopback endpoint configured -> the ref is unusable
      { url: 'http://100.100.1.2:8080/v1/chat/completions', tainted: false, endpoint: '', decision: 'deny' },
      { url: 'http://127.0.0.1:8080/v1/chat/completions', tainted: false, endpoint: 'http://127.0.0.1:8080', decision: 'deny' },
      // plain http to a public host is refused even when configured; https is fine
      { url: 'http://llm.example.com:8080/v1/chat/completions', tainted: false, endpoint: 'http://llm.example.com:8080', decision: 'deny' },
      { url: 'https://llm.example.com/v1/chat/completions', tainted: false, endpoint: 'https://llm.example.com', decision: 'allow' },
      // loopback spellings are never a remote endpoint (no key to loopback)
      { url: 'https://127.0.0.2:8080/v1/chat/completions', tainted: false, endpoint: 'https://127.0.0.2:8080', decision: 'deny' },
      { url: 'https://[::1]:8080/v1/chat/completions', tainted: false, endpoint: 'https://[::1]:8080', decision: 'deny' },
      { url: 'https://localhost.:8080/v1/chat/completions', tainted: false, endpoint: 'https://localhost.:8080', decision: 'deny' },
      { url: 'https://a.localhost:8080/v1/chat/completions', tainted: false, endpoint: 'https://a.localhost:8080', decision: 'deny' },
      { url: 'http://[::ffff:127.0.0.1]:8080/v1/chat/completions', tainted: false, endpoint: 'http://[::ffff:127.0.0.1]:8080', decision: 'deny' },
      { url: 'https://[::ffff:0:0]:8080/v1/chat/completions', tainted: false, endpoint: 'https://[::ffff:0:0]:8080', decision: 'deny' },
      { url: 'https://[0:0:0:0:0:ffff:7f00:1]:8080/v1/chat/completions', tainted: false, endpoint: 'https://[0:0:0:0:0:ffff:7f00:1]:8080', decision: 'deny' },
      // credentials in the endpoint are refused
      { url: 'http://100.100.1.2:8080/v1/chat/completions', tainted: false, endpoint: 'http://u:p@100.100.1.2:8080', decision: 'deny' },
    ];
    for (const c of cases) {
      const ts = classifyEgress({ url: c.url, authRef: 'local-llm', tainted: c.tainted, localLlmEndpoint: c.endpoint });
      const js = brokerModule.classifyEgress(c.url, 'local-llm', c.tainted, c.endpoint);
      expect([c, ts.decision]).toEqual([c, c.decision]);
      expect(js).toEqual(ts);
    }
  });

  it('a configured endpoint changes nothing for any other ref or for a request without a ref', () => {
    const endpoint = 'http://100.100.1.2:8080';
    const url = 'http://100.100.1.2:8080/v1/chat/completions';
    for (const [authRef, tainted] of [[null, false], [null, true], ['groq', false], ['gemini', true]] as const) {
      const without = classifyEgress({ url, authRef, tainted });
      const withEndpoint = classifyEgress({ url, authRef, tainted, localLlmEndpoint: endpoint });
      expect(withEndpoint).toEqual(without);
      expect(withEndpoint.decision).toBe('deny'); // plain http to a non-loopback host
      expect(brokerModule.classifyEgress(url, authRef || '', tainted, endpoint)).toEqual(brokerModule.classifyEgress(url, authRef || '', tainted));
    }
    const httpsUrl = 'https://100.100.1.2/v1/chat/completions';
    expect(classifyEgress({ url: httpsUrl, localLlmEndpoint: 'https://100.100.1.2' }).decision).toBe('approve');
    expect(classifyEgress({ url: 'https://api.groq.com/x', authRef: 'groq', localLlmEndpoint: 'https://api.groq.com' }).decision).toBe('allow');
    expect(localLlmEndpoint('https://api.groq.com')).toEqual({ origin: 'https://api.groq.com', host: 'api.groq.com', protocol: 'https:' });
  });
});

describe('remote local-LLM endpoint — executor request building', () => {
  it('a loopback LOCAL_LLM_URL builds exactly the pre-v77 request', () => {
    const plan = { agent: { id: 'a' }, prompt: 'hi', tool: { type: 'local', model: 'fixture' } };
    for (const config of [{}, { LOCAL_LLM_URL: 'http://127.0.0.1:8080' }, { LOCAL_LLM_URL: 'http://localhost:9000/', LOCAL_LLM_API_KEY_SET: '1' }]) {
      const req = executorModule.modelRequest(plan, config, { tainted: true });
      expect(req).toEqual({
        url: `${(config as any).LOCAL_LLM_URL ? String((config as any).LOCAL_LLM_URL).replace(/\/+$/, '') : 'http://127.0.0.1:8080'}/v1/chat/completions`,
        authRef: '',
        body: {
          model: 'fixture',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 2048,
          chat_template_kwargs: { enable_thinking: false },
        },
      });
      expect(JSON.stringify(req.body)).toBe('{"model":"fixture","messages":[{"role":"user","content":"hi"}],"max_tokens":2048,"chat_template_kwargs":{"enable_thinking":false}}');
    }
  });

  it('a remote LOCAL_LLM_URL with the key present uses the local-llm ref and the same body', () => {
    const plan = { agent: { id: 'a' }, prompt: 'hi', tool: { type: 'local', model: 'fixture' } };
    const req = executorModule.modelRequest(plan, { LOCAL_LLM_URL: 'http://100.100.1.2:8080', LOCAL_LLM_MODEL: 'm', LOCAL_LLM_API_KEY_SET: '1' }, { tainted: false });
    expect(req.url).toBe('http://100.100.1.2:8080/v1/chat/completions');
    expect(req.authRef).toBe('local-llm');
    expect(req.body).toEqual({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2048, chat_template_kwargs: { enable_thinking: false } });
  });

  it('refuses (TOOL_DENY) a missing key, a tainted run, and plain http to a public host', () => {
    const plan = { agent: { id: 'a' }, prompt: 'hi', tool: { type: 'local', model: 'fixture' } };
    const attempt = (config: any, opts: any) => {
      try {
        executorModule.modelRequest(plan, config, opts);
        return null;
      } catch (e: any) {
        return e;
      }
    };
    const missing = attempt({ LOCAL_LLM_URL: 'http://100.100.1.2:8080' }, { tainted: false });
    expect(missing.exitCode).toBe(48);
    expect(missing.message).toContain('LOCAL_LLM_API_KEY is missing');
    const tainted = attempt({ LOCAL_LLM_URL: 'http://100.100.1.2:8080', LOCAL_LLM_API_KEY_SET: '1' }, { tainted: true });
    expect(tainted.exitCode).toBe(48);
    expect(tainted.message).toContain('tainted');
    const insecure = attempt({ LOCAL_LLM_URL: 'http://llm.example.com:8080', LOCAL_LLM_API_KEY_SET: '1' }, { tainted: false });
    expect(insecure.exitCode).toBe(48);
    expect(insecure.message).toContain('must be https');
    const creds = attempt({ LOCAL_LLM_URL: 'https://u:p@llm.example.com', LOCAL_LLM_API_KEY_SET: '1' }, { tainted: false });
    expect(creds.exitCode).toBe(48);
  });

  it('parseConfigEnv records only whether LOCAL_LLM_API_KEY is present, never its value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, `LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    const config = executorModule.parseConfigEnv(file);
    expect(config.LOCAL_LLM_API_KEY_SET).toBe('1');
    expect(JSON.stringify(config)).not.toContain(DUMMY_KEY);
    expect(config.LOCAL_LLM_API_KEY).toBeUndefined();
    fs.writeFileSync(file, "LOCAL_LLM_URL='http://100.100.1.2:8080'\nLOCAL_LLM_API_KEY=''\n");
    expect(executorModule.parseConfigEnv(file).LOCAL_LLM_API_KEY_SET).toBeUndefined();
  });
});

describe('remote local-LLM endpoint — executor -> broker -> mock server', () => {
  let server: http.Server;
  let port = 0;
  let seen: Seen[] = [];
  let reply: ((body: any, res: http.ServerResponse) => void) | undefined;

  beforeEach((done) => {
    seen = [];
    reply = undefined;
    server = http.createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body: any = null;
        try {
          body = JSON.parse(raw);
        } catch (_) {
          body = raw;
        }
        seen.push({ url: req.url || '', authorization: req.headers.authorization, body });
        res.setHeader('Content-Type', 'application/json');
        if (req.headers.authorization && req.headers.authorization !== `Bearer ${DUMMY_KEY}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { message: 'Invalid API Key' } }));
          return;
        }
        if (reply) reply(body, res);
        else res.end(JSON.stringify({ choices: [{ message: { content: 'A real digest from the remote model.' } }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as any).port;
      done();
    });
  });

  afterEach((done) => {
    server.close(() => done());
  });

  it.each(['remote', 'loopback'] as const)(
    'uses the current Settings endpoint for a Sidebar-registered agent (%s)',
    async (target) => {
      const remote = target === 'remote';
      const loopbackUrl = `http://127.0.0.1:${port}`;
      const remoteUrl = `http://${FAKE_HOST}:${port}`;
      const staleUrl = remote ? loopbackUrl : remoteUrl;
      const currentUrl = remote ? remoteUrl : loopbackUrl;
      const home = makeHome([`LOCAL_LLM_URL='${staleUrl}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
      const { wrapper } = makeBrokerWrapper();
      const { settings: previousSettings, isLocalLlmSettingsReady } = useSettingsStore.getState();
      const { agents, runHistory } = useAgentStore.getState();
      mockHome = home;
      try {
        const runCommand = async (command: string) => {
          const run = spawnSync('bash', [], {
            input: command,
            encoding: 'utf8',
            env: { ...process.env, HOME: home },
          });
          if (run.status !== 0) throw new Error(run.stderr);
          return run.stdout;
        };
        useSettingsStore.setState({ isLocalLlmSettingsReady: true, settings: { ...previousSettings, localLlmEnabled: true, localLlmUrl: staleUrl } });
        const agent = await registerLocalPlanAgent('Local check', 'Write a short draft', runCommand);
        const planFile = path.join(home, '.shelly/agents/plans', `plan-agent-${agent.id}.json`);
        const originalPlan = fs.readFileSync(planFile, 'utf8');
        // Simulate Settings restored ahead of the asynchronous .env mirror.
        // Set it only after registration to distinguish runtime resolution.
        useSettingsStore.setState({ settings: { ...previousSettings, localLlmEnabled: true, localLlmUrl: currentUrl, localLlmModel: 'settings-model' } });
        mockRunLocalPlanAgent.mockImplementation(async (agentId, checkedPlan) => {
          const digest = createHash('sha256').update(checkedPlan).digest('hex');
          await spawnExecutor(home, wrapper, planFile, agentId, {}, digest);
        });
        const run = () => runAgentNow(agent.id, runCommand, { waitTimeoutMs: 2000, pollMs: 1 });
        await run();
        if (remote) {
          expect(seen).toHaveLength(0);
          expect(useAgentStore.getState().runHistory[agent.id]?.at(-1)?.errorMessage)
            .toContain('LOCAL_LLM_API_KEY is missing');
          // A URL change invalidates the previous key. Simulate successful
          // application of a staged key for the newly written origin.
          const envFile = path.join(home, '.shelly/agents/.env');
          const env = fs.readFileSync(envFile, 'utf8');
          expect(env).toContain(`LOCAL_LLM_URL='${remoteUrl}'`);
          expect(env).not.toContain('LOCAL_LLM_API_KEY');
          fs.appendFileSync(envFile, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
          await run();
        }
        expect(useAgentStore.getState().runHistory[agent.id]?.at(-1)?.status).toBe('success');
        expect(fs.readFileSync(planFile, 'utf8')).toBe(originalPlan);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({
          url: '/v1/chat/completions',
          body: { model: 'settings-model' },
        });
        expect(seen[0].authorization).toBe(remote ? `Bearer ${DUMMY_KEY}` : undefined);
        const planView = await readAuditViaMcp(home, 'plan', agent.id);
        expect(planView.ok).toBe(true);
        const events = planView.data.text.split('\n').map((line: string) => JSON.parse(line));
        expect(events).toContainEqual(expect.objectContaining({
          event: 'local_generation_completed', agentId: agent.id, target,
        }));
        const receipt = await readAuditViaMcp(home, 'broker', agent.id);
        expect(receipt).toMatchObject({ ok: true, data: { agentId: agent.id, lines: remote ? 1 : 0 } });
        if (remote) {
          expect(JSON.parse(receipt.data.text)).toMatchObject({
            kind: 'http.request', authRef: 'local-llm', status: 200, ok: true,
          });
        }
      } finally {
        mockRunLocalPlanAgent.mockReset();
        mockHome = '/home/shelly-test';
        useSettingsStore.setState({ settings: previousSettings, isLocalLlmSettingsReady });
        useAgentStore.getState().setAgents(agents);
        useAgentStore.getState().setRunHistory(runHistory);
      }
    },
    30_000,
  );

  const onLinux = process.platform === 'linux' || process.platform === 'android' ? it : it.skip;
  onLinux('refuses a broker orphaned before its main function starts', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    // Launch the unwrapped production broker directly. Block its preload
    // until the kernel has reparented it; main() can see only the adopter.
    const { preload } = makeBrokerWrapper([
      `if (process.argv[1] === ${JSON.stringify(broker)}) {`,
      '  const owner = process.ppid;',
      "  if (process.argv[process.argv.indexOf('--executor-pid') + 1] !== String(owner)) throw new Error('wrong executor PID');",
      "  process.kill(owner, 'SIGKILL');",
      '  const wait = new Int32Array(new SharedArrayBuffer(4));',
      '  const end = Date.now() + 5000;',
      '  while (process.ppid === owner && Date.now() < end) Atomics.wait(wait, 0, 0, 5);',
      "  if (process.ppid === owner) throw new Error('executor still present');",
      '}',
    ]);
    const run = await runExecutor(home, broker, { NODE_OPTIONS: `--require=${JSON.stringify(preload)}` });
    expect(run.status).toBeNull();
    const { brokerAuditFile } = executorModule.runtimePaths(home, AGENT_ID);
    const giveUpAt = Date.now() + 5000;
    while (!fs.existsSync(brokerAuditFile) && Date.now() < giveUpAt) await new Promise(resolve => setTimeout(resolve, 20));
    expect(JSON.parse(fs.readFileSync(brokerAuditFile, 'utf8'))).toMatchObject({ status: 0, ok: false, reason: 'local-LLM request owner exited' });
    expect(seen).toHaveLength(0);
  }, 30000);
  onLinux.each(['owner exits during DNS', 'owner exits after bind', 'deadline expires after bind'])(
    'refuses to send when %s', async (event) => {
      const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
      const paths = executorModule.runtimePaths(home, AGENT_ID);
      fs.mkdirSync(paths.logDir, { recursive: true });
      const deadline = Date.now() + 30000;
      // In the real broker process delay exactly one callback. Its parent is
      // the disposable test wrapper. The kernel reparents the broker on kill.
      const afterOwnerExits = [
        'function afterOwnerExits(resume) {',
        '  const pid = process.ppid;',
        "  process.kill(pid, 'SIGKILL');",
        '  const timer = setInterval(() => {',
        '    if (process.ppid === pid) return;',
        '    clearInterval(timer);',
        '    resume();',
        '  }, 5);',
        '}',
      ];
      const hook = event === 'owner exits during DNS' ? [
        'const lookup = dns.lookup;',
        'dns.lookup = function (...args) { afterOwnerExits(() => lookup.apply(this, args)); };',
      ] : [
        'const listen = net.Server.prototype.listen;',
        'net.Server.prototype.listen = function (name, onBound) {',
        '  return listen.call(this, name, () => {',
        event === 'owner exits after bind' ? '    afterOwnerExits(onBound);' : `    Date.now = () => ${deadline + 1}; onBound();`,
        '  });',
        '};',
      ];
      const { wrapper, record } = makeBrokerWrapper([...afterOwnerExits, ...hook]);
      const plan = { agent: { id: AGENT_ID }, prompt: 'waiting', tool: { type: 'local' } };
      await expect(executorModule.requestModelContentWithLadder(paths, { broker: wrapper, brokerKillAtMs: deadline },
        plan, executorModule.parseConfigEnv(paths.envFile))).rejects.toThrow();
      expect(flag(brokerArgvs(record)[0], '--dispatch-deadline-ms')).toBe(String(deadline));
      // The executor can see the wrapper die before the orphan finishes its audit.
      const giveUpAt = Date.now() + 5000;
      while (!fs.existsSync(paths.brokerAuditFile) && Date.now() < giveUpAt) await new Promise(resolve => setTimeout(resolve, 20));
      const audit = JSON.parse(fs.readFileSync(paths.brokerAuditFile, 'utf8'));
      expect(audit).toMatchObject({ status: 0, ok: false, reason: event.startsWith('owner') ? 'local-LLM request owner exited' : 'local-LLM dispatch deadline expired' });
      expect(seen).toHaveLength(0);
    }, 30000,
  );

  it('releases the slot and records a transport failure on a partial response body', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    const paths = executorModule.runtimePaths(home, AGENT_ID);
    fs.mkdirSync(paths.logDir, { recursive: true });
    const config = executorModule.parseConfigEnv(paths.envFile);
    reply = (_body, res) => {
      if (seen.length === 1) {
        res.writeHead(200, { 'Content-Length': 1000 });
        res.write('{"partial":', () => res.destroy());
      } else res.end(JSON.stringify({ choices: [{ message: { content: 'Next reply.' } }] }));
    };
    const call = (stepIndex: number) => executorModule.requestModelContentWithLadder(paths, { broker: wrapper, stepIndex, brokerKillAtMs: Date.now() + 15000 },
      { agent: { id: AGENT_ID }, prompt: 'interrupt then retry', tool: { type: 'local' } }, config);
    const [first, second] = await Promise.allSettled([call(0), call(1)]);
    expect(first).toMatchObject({ status: 'rejected', reason: { status: 'unavailable' } });
    expect(second).toMatchObject({ status: 'fulfilled', value: { resultText: 'Next reply.' } });
    const rows = fs.readFileSync(paths.brokerAuditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 200, ok: false });
    expect(rows[0]).not.toHaveProperty('local_llm_cache');
    expect(rows[1]).toMatchObject({ status: 200, ok: true });
  }, 30000);

  onLinux('separate executor processes share the two endpoint slots and a killed broker releases its slot', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, brokerPids } = makeBrokerWrapper();
    let held!: http.ServerResponse;
    let firstArrived!: () => void;
    const firstReady = new Promise<void>(resolve => { firstArrived = resolve; });
    const answer = JSON.stringify({ choices: [{ message: { content: 'Regional report complete.' } }] });
    reply = (body, res) => {
      if (body.messages[0].content.includes('first agent')) {
        held = res;
        firstArrived();
      } else res.end(answer);
    };
    const first = runExecutor(home, wrapper, {}, { prompt: 'first agent' }, 'slot-a');
    await firstReady;
    const colliding = runExecutor(home, wrapper, {}, { prompt: 'colliding agent' }, 'slot-c');
    try {
      // Start the other-slot process only once the colliding broker has launched.
      const running = (): Array<{ pid: number; bodyFile: string }> =>
        fs.readFileSync(brokerPids, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const giveUpAt = Date.now() + 10000;
      while (!running().some(child => child.bodyFile.includes('slot-c'))) {
        if (Date.now() >= giveUpAt) throw new Error('colliding broker did not launch');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const other = await runExecutor(home, wrapper, {}, { prompt: 'other slot agent' }, 'slot-b');
      expect(other.status).toBe(0);
      expect(seen.map(r => r.body.id_slot)).toEqual([1, 0]);
      process.kill(running().find(child => child.bodyFile.includes('slot-a'))!.pid, 'SIGKILL');
      await first;
      expect((await colliding).status).toBe(0);
      expect(seen.map(r => r.body.id_slot)).toEqual([1, 0, 1]);
    } finally {
      held.end(answer);
    }
  }, 30000);

  it('honors a queued restart and deadline while the original remote request is still active', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    const paths = executorModule.runtimePaths(home, AGENT_ID);
    fs.mkdirSync(paths.logDir, { recursive: true });
    const config = executorModule.parseConfigEnv(paths.envFile);
    const call = (stepIndex: number, opts: object) => executorModule.requestModelContentWithLadder(paths, { broker: wrapper, stepIndex, ...opts },
      { agent: { id: AGENT_ID }, prompt: 'held slot', tool: { type: 'local' }, limits: { timeoutSeconds: 5 } }, config);
    let onArrival!: (res: http.ServerResponse) => void;
    const arrived = new Promise<http.ServerResponse>(resolve => { onArrival = resolve; });
    reply = (_body, res) => onArrival(res);
    const first = call(0, {});
    const held = await arrived;
    try {
      const branchCtl: { restartTool: object | null } = { restartTool: null };
      const restart = call(1, { branchCtl });
      const expired = call(2, { brokerKillAtMs: Date.now() + 80 });
      branchCtl.restartTool = { tool: { type: 'groq' } };
      const [switchResult, timeResult] = await Promise.allSettled([restart, expired]);
      expect(switchResult).toMatchObject({ status: 'rejected', reason: { message: 'branch restart requested' } });
      expect(timeResult.status).toBe('rejected');
      expect(seen).toHaveLength(1);
    } finally {
      held.end(JSON.stringify({ choices: [{ message: { content: 'Original request completed.' } }] }));
      await first;
    }
  }, 30000);

  it('pins parallel branches to the same slot and persists one numeric cache observation per broker call', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const observations = [
      { usage: { prompt_tokens_details: { cached_tokens: 0 } }, timings: { cache_n: 0, prompt_n: 40, prompt_ms: 12.75, ignored: DUMMY_KEY } },
      { usage: { prompt_tokens_details: { cached_tokens: 39 } }, timings: { cache_n: 39, prompt_n: -1, prompt_ms: DUMMY_KEY } },
      { usage: { prompt_tokens_details: { cached_tokens: DUMMY_KEY } }, timings: { cache_n: { text: DUMMY_KEY } } },
      {},
    ];
    const answers = ['Northern seabirds return in early spring.', 'Solar panels power the desert station.', 'Copper conducts electricity in the circuit.', 'The final report has been assembled.'];
    let active = 0;
    let peak = 0;
    let requests = 0;
    reply = (_body, res) => {
      const index = requests++;
      peak = Math.max(peak, ++active);
      setTimeout(() => {
        active--;
        res.end(JSON.stringify({ choices: [{ message: { content: answers[index] } }], ...observations[index] }));
      }, 125);
    };
    const steps = {
      list: [
        ...['northern birds', 'desert stations', 'copper circuits'].map(instruction => ({ instruction, parallelGroup: 'research' })),
        { instruction: 'prepare report' },
      ],
      budget: { maxSteps: 6, totalTimeoutMs: 30 * 60_000 },
    };
    const { wrapper } = makeBrokerWrapper();
    const result = await runExecutor(home, wrapper, {}, { steps });
    expect(result.status).toBe(0);
    expect(readRunLog(home).status).toBe('success');
    expect(seen).toHaveLength(4);
    expect(peak).toBe(1);
    for (const { body } of seen) expect(body).toMatchObject({ id_slot: seen[0].body.id_slot, cache_prompt: true });
    expect([0, 1]).toContain(seen[0].body.id_slot);
    const raw = fs.readFileSync(executorModule.runtimePaths(home, AGENT_ID).brokerAuditFile, 'utf8');
    expect(raw).not.toContain(DUMMY_KEY);
    const rows = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toMatchObject({ kind: 'http.request', authRef: 'local-llm', status: 200 });
    expect(rows.map(row => row.local_llm_cache)).toEqual([
      { cached_tokens: 0, cache_n: 0, prompt_n: 40, prompt_ms: 12.75 },
      { cached_tokens: 39, cache_n: 39 },
      undefined, undefined,
    ]);
  }, 30000);

  it('runs distinct slots together, bypasses both for loopback, and releases the queued slot after failure', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    const config = executorModule.parseConfigEnv(path.join(home, '.shelly/agents/.env'));
    const call = (id: string, prompt: string, stepIndex: number, loopback = false) => {
      const paths = executorModule.runtimePaths(home, id);
      fs.mkdirSync(paths.logDir, { recursive: true });
      return executorModule.requestModelContentWithLadder(paths, { broker: wrapper, stepIndex },
        { agent: { id }, prompt, tool: { type: 'local', model: 'fixture' }, limits: { timeoutSeconds: 5 } },
        loopback ? { LOCAL_LLM_URL: `http://127.0.0.1:${port}` } : config);
    };
    const held = new Map<string, http.ServerResponse>();
    const success = JSON.stringify({ choices: [{ message: { content: 'Model result.' } }], timings: { cache_n: 123 } });
    reply = (body, res) => {
      const prompt = body.messages[0].content;
      if (prompt === 'queued') return void res.end(success);
      held.set(prompt, res);
      // The loopback call must arrive even while both remote slots are occupied.
      if (held.size === 3) {
        held.get('first')!.writeHead(400).end(JSON.stringify({ error: DUMMY_KEY }));
        held.get('other slot')!.end(success);
        held.get('loopback')!.end(success);
      }
    };
    const calls = await Promise.allSettled([
      call('slot-a', 'first', 0), call('slot-a', 'queued', 1),
      call('slot-b', 'other slot', 0), call('loopback', 'loopback', 0, true),
    ]);
    expect(calls.map(c => c.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(String((calls[0] as PromiseRejectedResult).reason)).not.toContain(DUMMY_KEY);
    const slots = Object.fromEntries(seen.map(r => [r.body.messages[0].content, r.body.id_slot]));
    expect(slots).toEqual({ first: 1, queued: 1, 'other slot': 0, loopback: undefined });
    expect(seen[seen.length - 1].body.messages[0].content).toBe('queued');
    const row = JSON.parse(fs.readFileSync(executorModule.runtimePaths(home, 'loopback').brokerAuditFile, 'utf8'));
    expect(row).not.toHaveProperty('local_llm_cache');
  }, 30000);

  it('keeps the model result and HTTP status when a reply exceeds the cache-observation buffer', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    reply = (_body, res) => res.end(JSON.stringify({
      choices: [{ message: { content: 'Large reply received.' } }],
      padding: 'x'.repeat(2 * 1024 * 1024),
      timings: { cache_n: 9 },
    }));
    expect((await runExecutor(home, wrapper)).status).toBe(0);
    expect(readRunLog(home).status).toBe('success');
    const row = JSON.parse(fs.readFileSync(executorModule.runtimePaths(home, AGENT_ID).brokerAuditFile, 'utf8'));
    expect(row).toMatchObject({ kind: 'http.request', authRef: 'local-llm', status: 200 });
    expect(row).not.toHaveProperty('local_llm_cache');
  }, 30000);

  it.each(['secret', 'manual-pin'])('keeps a %s on-device route off the remote endpoint', async (guard) => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    await runExecutor(home, wrapper, {}, {
      routeDecision: { route: 'on-device', toolType: 'local', toolLabel: 'Local', guard, why: 'must stay on device' },
      toolLadder: [{ type: 'groq', label: 'Groq', model: 'fixture', authRef: 'groq' }],
    });
    expect(seen).toHaveLength(0);
    expect(brokerArgvs(record)).toHaveLength(0);
    expect(readRunLog(home).errorMessage).toContain('requires on-device execution');
  }, 30000);

  it('blocks an ingress-marked user launch before broker dispatch even without notification taint', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    await runExecutor(home, wrapper, { SHELLY_INGRESS_TAINTED: '1' });
    expect(seen).toHaveLength(0);
    expect(brokerArgvs(record)).toHaveLength(0);
    expect(readRunLog(home).errorMessage).toMatch(/tainted/);
  }, 30000);

  it('reaches the configured remote endpoint with the Bearer key from LOCAL_LLM_API_KEY', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    const result = await runExecutor(home, wrapper);
    expect(result.status).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('/v1/chat/completions');
    expect(seen[0].authorization).toBe(`Bearer ${DUMMY_KEY}`);
    expect(seen[0].body).toMatchObject({ model: 'fixture', max_tokens: 2048, chat_template_kwargs: { enable_thinking: false } });
    const argv = brokerArgvs(record)[0];
    expect(flag(argv, '--auth-ref')).toBe('local-llm');
    expect(argv).not.toContain('--tainted');
    expect(argv.join(' ')).not.toContain(DUMMY_KEY);
    const log = readRunLog(home);
    expect(log.status).toBe('success');
    expect(JSON.stringify(log)).not.toContain(DUMMY_KEY);
    const audit = fs.readFileSync(path.join(home, `.shelly/agents/logs/${AGENT_ID}/agent-driver-audit.jsonl`), 'utf8');
    expect(audit).toContain('local-llm');
    expect(audit).not.toContain(DUMMY_KEY);
  }, 30000);

  it.each([
    { target: 'remote', writable: true },
    { target: 'remote', writable: false },
    { target: 'loopback', writable: false },
  ])('reads the $target generation receipt for a checked draft (writable=$writable)', async ({ target, writable }) => {
    const remote = target === 'remote';
    const home = makeHome([`LOCAL_LLM_URL='http://${remote ? FAKE_HOST : '127.0.0.1'}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    await runExecutor(home, wrapper, {}, {
      tool: { type: 'local', execution: 'plan-executor', label: 'Local LLM' },
      toolLadder: [],
      action: { type: 'draft' },
      output: { outputDir: writable ? path.join(home, 'agent-output', AGENT_ID) : path.join(home, 'outside-roots'), outputNameTemplate: 'report.md', useGlobalOutput: false },
    });
    expect(readRunLog(home).status).toBe(writable ? 'success' : 'error');
    const planView = await readAuditViaMcp(home, 'plan');
    expect(planView.ok).toBe(true);
    const events = planView.data.text.split('\n').map((line: string) => JSON.parse(line));
    const nextEvent = events.findIndex((row: { event: string }) => row.event === (writable ? 'plan_finish' : 'draft_write_failed'));
    expect(nextEvent).toBeGreaterThan(0);
    expect(events.slice(0, nextEvent)).toContainEqual(expect.objectContaining({ event: 'local_generation_completed', agentId: AGENT_ID, target }));
    const auditFile = executorModule.runtimePaths(home, AGENT_ID).brokerAuditFile;
    const rows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows[0]).toMatchObject({ kind: 'http.request', status: 200, authRef: remote ? 'local-llm' : null });
    expect(rows[1]).toMatchObject({ kind: 'scoped.fs', decision: writable ? 'allow' : 'deny' });
    const receipt = await readAuditViaMcp(home, 'broker');
    expect(receipt).toMatchObject({ ok: true, data: { agentId: AGENT_ID, lines: remote ? 1 : 0 } });
    if (remote) {
      expect(JSON.parse(receipt.data.text)).toEqual({ ts: rows[0].ts, kind: 'http.request', authRef: 'local-llm', status: 200, ok: true });
    } else {
      expect(receipt.data.text).toBe('');
    }
  }, 30000);

  it('goes straight to the endpoint even when the environment configures an HTTP proxy', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper } = makeBrokerWrapper();
    // A dead proxy: anything sent through it fails; the key must never go there.
    const deadProxy = 'http://127.0.0.1:9';
    const result = await runExecutor(home, wrapper, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: deadProxy, http_proxy: deadProxy });
    expect(result.status).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBe(`Bearer ${DUMMY_KEY}`);
    expect(readRunLog(home).status).toBe('success');
  }, 30000);

  it('fails clearly, with no request and no fallback, when the key is missing', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    await runExecutor(home, wrapper);
    expect(seen).toHaveLength(0);
    expect(brokerArgvs(record)).toHaveLength(0);
    const log = readRunLog(home);
    expect(log.status).not.toBe('success');
    expect(String(log.errorMessage || '')).toContain('LOCAL_LLM_API_KEY is missing');
  }, 30000);

  it('a tainted run does not use the remote endpoint (same outcome as before v77)', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    await runExecutor(home, wrapper, { SHELLY_CAP_TAINTED: '1' });
    expect(seen).toHaveLength(0);
    expect(brokerArgvs(record)).toHaveLength(0);
    const log = readRunLog(home);
    expect(log.status).not.toBe('success');
    expect(String(log.errorMessage || '')).toContain('tainted');
  }, 30000);

  it('a broker-side key refusal is terminal: no ladder fallback to another backend', async () => {
    // Duplicate lines: the executor reads the last (present), the broker the
    // first (empty), so only the broker notices the missing key.
    const home = makeHome([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, "LOCAL_LLM_API_KEY=''", `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    await runExecutor(home, wrapper, {}, {
      toolLadder: [{ type: 'cerebras', label: 'Cerebras', model: 'fixture', authRef: 'cerebras' }],
    });
    expect(seen).toHaveLength(0);
    const argvs = brokerArgvs(record);
    expect(argvs).toHaveLength(1);
    expect(flag(argvs[0], '--auth-ref')).toBe('local-llm');
    const log = readRunLog(home);
    expect(log.status).not.toBe('success');
    expect(String(log.errorMessage || '')).toContain('refused by the capability broker (rc=43)');
    expect(String(log.errorMessage || '')).toContain('LOCAL_LLM_API_KEY');
  }, 30000);

  it('loopback requests are unchanged: no auth ref, no Authorization header, even with a key in the file', async () => {
    const home = makeHome([`LOCAL_LLM_URL='http://127.0.0.1:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]);
    const { wrapper, record } = makeBrokerWrapper();
    const result = await runExecutor(home, wrapper);
    expect(result.status).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBeUndefined();
    expect(seen[0].body).toEqual({
      model: 'fixture',
      messages: [{ role: 'user', content: expect.any(String) }],
      max_tokens: 2048,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(brokerArgvs(record)[0]).not.toContain('--auth-ref');
    const raw = fs.readFileSync(executorModule.runtimePaths(home, AGENT_ID).brokerAuditFile, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ kind: 'http.request', authRef: null, status: 200 });
  }, 30000);
});

describe('remote local-LLM endpoint — broker CLI', () => {
  let server: http.Server;
  let port = 0;
  let hits = 0;

  beforeAll((done) => {
    server = http.createServer((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => res.end('{}'));
    });
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as any).port;
      done();
    });
  });

  afterAll((done) => {
    server.close(() => done());
  });

  function runBroker(envLines: string[], url: string, authRef: string | null, extraArgs: string[] = [], childEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-cli-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, envLines.join('\n') + '\n');
    fs.chmodSync(envFile, 0o600);
    const { wrapper } = makeBrokerWrapper();
    const args = [wrapper, '--op', 'http.request', '--url', url, '--secret-env-file', envFile, '--out', path.join(dir, 'out'), '--err', path.join(dir, 'err'), '--budget-file', path.join(dir, 'budget.json'), '--timeout-seconds', '5'];
    if (authRef) args.push('--auth-ref', authRef);
    args.push(...extraArgs);
    // spawnSync blocks this event loop, so the request is only refused or never
    // made in these cases (a hit would hang until the broker's timeout).
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000, env: { ...envWithoutProxy(), ...childEnv } });
    return { status: r.status, err: fs.readFileSync(path.join(dir, 'err'), 'utf8') };
  }

  it('refuses the key for any URL that is not the configured endpoint', () => {
    const env = [`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`];
    const before = hits;
    for (const url of [
      `http://127.0.0.1:${port}/v1/chat/completions`,
      `http://${FAKE_HOST}:${port + 1}/v1/chat/completions`,
      `http://other-box:${port}/v1/chat/completions`,
      'https://api.groq.com/openai/v1/chat/completions',
    ]) {
      const r = runBroker(env, url, 'local-llm');
      expect([url, r.status]).toEqual([url, 40]);
      expect(r.err).toContain('auth-ref-host-mismatch');
      expect(r.err).not.toContain(DUMMY_KEY);
    }
    expect(hits).toBe(before);
  });

  it('a request to the configured host without the ref stays behind the approval gate', () => {
    const r = runBroker([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`], `http://${FAKE_HOST}:${port}/v1/chat/completions`, null);
    // plain http to a non-loopback host without the ref: denied as before v77
    expect(r.status).toBe(40);
    expect(r.err).toContain('insecure-scheme');
  });

  it('refuses caller headers (e.g. Host) on the local-llm ref', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-hdr-'));
    const headerFile = path.join(dir, 'h.json');
    fs.writeFileSync(headerFile, JSON.stringify({ Host: 'other-vhost' }));
    const env = [`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`];
    const before = hits;
    const r = runBroker(env, `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm', ['--header-file', headerFile]);
    expect(r.status).toBe(40);
    expect(r.err).toContain('does not accept caller headers');
    expect(hits).toBe(before);
  });

  it('refuses a group/world-readable key file for the local-llm ref', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-llmbox-mode-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, `LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'\nLOCAL_LLM_API_KEY='${DUMMY_KEY}'\n`);
    fs.chmodSync(envFile, 0o644);
    const { wrapper } = makeBrokerWrapper();
    const before = hits;
    const r = spawnSync(process.execPath, [wrapper, '--op', 'http.request', '--url', `http://${FAKE_HOST}:${port}/v1/chat/completions`, '--auth-ref', 'local-llm', '--secret-env-file', envFile, '--out', path.join(dir, 'out'), '--err', path.join(dir, 'err'), '--budget-file', path.join(dir, 'b.json')], { encoding: 'utf8', timeout: 20000, env: envWithoutProxy() as NodeJS.ProcessEnv });
    if (process.platform !== 'win32') {
      expect(r.status).toBe(43);
      expect(fs.readFileSync(path.join(dir, 'err'), 'utf8')).toContain('insecure permissions');
    }
    expect(hits).toBe(before);
  });

  it('a tainted request may not spend the key even with --approved', () => {
    const env = [`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`];
    const before = hits;
    const r = runBroker(env, `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm', ['--tainted', '1', '--approved', '1']);
    expect(r.status).toBe(40);
    expect(r.err).toContain('tainted-secret-spend');
    expect(hits).toBe(before);
  });

  it.each(['SHELLY_INGRESS_TAINTED', 'SHELLY_CAP_TAINTED'])('honors the native %s mark on the local key with no CLI taint flag', (name) => {
    const env = [`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`];
    const r = runBroker(env, `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm', ['--approved', '1'], { [name]: '1' });
    expect(r.status).toBe(40);
    expect(r.err).toContain('tainted-secret-spend');
  });

  it('plain http to a name that resolves to a public address is refused before the key is sent', () => {
    const env = [`LOCAL_LLM_URL='http://${FAKE_PUBLIC_HOST}:${port}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`];
    const r = runBroker(env, `http://${FAKE_PUBLIC_HOST}:${port}/v1/chat/completions`, 'local-llm');
    expect(r.status).toBe(40);
    expect(r.err).toContain('non-private or loopback address');
    expect(r.err).not.toContain(DUMMY_KEY);
  });

  it('isAcceptableLocalLlmAddress never accepts loopback, and needs a private address over http', () => {
    for (const [a, plaintext, ok] of [
      ['100.101.1.2', true, true], ['10.0.0.1', true, true], ['fd7a:115c:a1e0::1', true, true], ['::ffff:192.168.1.2', true, true],
      ['127.0.0.1', true, false], ['127.0.0.1', false, false], ['::1', false, false], ['::ffff:127.0.0.1', false, false], ['0.0.0.0', false, false], ['::', false, false],
      ['::ffff:0:0', false, false], ['0:0:0:0:0:ffff:7f00:1', false, false], ['fe80::1', false, false], ['169.254.169.254', false, false],
      ['8.8.8.8', true, false], ['8.8.8.8', false, true], ['2001:db8::1', true, false], ['lan-box', false, false],
    ] as const) {
      expect([a, plaintext, brokerModule.isAcceptableLocalLlmAddress(a, plaintext)]).toEqual([a, plaintext, ok]);
    }
  });

  it('an https IP literal endpoint that is link-local is refused at connect time', () => {
    const endpoint = 'https://169.254.169.254';
    const r = runBroker([`LOCAL_LLM_URL='${endpoint}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`], `${endpoint}/v1/chat/completions`, 'local-llm');
    expect(r.status).toBe(40);
    expect(r.err).toContain('not an address the remote local-LLM key may be sent to');
  });

  it('a name that resolves to loopback never gets the key, over http or https', () => {
    for (const scheme of ['http', 'https']) {
      const endpoint = `${scheme}://${FAKE_LOOPBACK_HOST}:${port}`;
      const r = runBroker([`LOCAL_LLM_URL='${endpoint}'`, `LOCAL_LLM_API_KEY='${DUMMY_KEY}'`], `${endpoint}/v1/chat/completions`, 'local-llm');
      expect([scheme, r.status]).toEqual([scheme, 40]);
      expect(r.err).toMatch(/loopback/);
      expect(r.err).not.toContain(DUMMY_KEY);
    }
  });

  it('reads the URL and key only from canonical KEY= lines (BOM / export / spaced forms are not seen)', () => {
    const url = 'http://100.100.1.2:8080';
    expect(brokerModule.canonicalEnvValue(`LOCAL_LLM_URL='${url}'\n`, 'LOCAL_LLM_URL')).toBe(url);
    expect(brokerModule.canonicalEnvValue(`LOCAL_LLM_API_KEY=${DUMMY_KEY}\r\n`, 'LOCAL_LLM_API_KEY')).toBe(DUMMY_KEY);
    for (const line of [`\uFEFFLOCAL_LLM_API_KEY='${DUMMY_KEY}'`, `export LOCAL_LLM_API_KEY='${DUMMY_KEY}'`, ` LOCAL_LLM_API_KEY='${DUMMY_KEY}'`, `LOCAL_LLM_API_KEY ='${DUMMY_KEY}'`, `\u00A0LOCAL_LLM_API_KEY='${DUMMY_KEY}'`]) {
      expect([line, brokerModule.canonicalEnvValue(line + '\n', 'LOCAL_LLM_API_KEY')]).toEqual([line, '']);
    }
    // a BOM-prefixed key is therefore never spent: missing secret
    const r = runBroker([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`, `\uFEFFLOCAL_LLM_API_KEY='${DUMMY_KEY}'`], `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm');
    expect(r.status).toBe(43);
  });

  it('refuses the ref when no remote endpoint is configured, and names the missing key when the endpoint has none', () => {
    const noEndpoint = runBroker([`LOCAL_LLM_API_KEY='${DUMMY_KEY}'`], `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm');
    expect(noEndpoint.status).toBe(40);
    const noKey = runBroker([`LOCAL_LLM_URL='http://${FAKE_HOST}:${port}'`], `http://${FAKE_HOST}:${port}/v1/chat/completions`, 'local-llm');
    expect(noKey.status).toBe(43);
    expect(noKey.err).toContain('LOCAL_LLM_API_KEY');
  });
});
