import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  ACTIVITY_FILE_TAIL_BYTES, ACTIVITY_MAX_ENTRIES, ACTIVITY_MAX_FILES, activityWho, activityWording, addRunLogs,
  buildActivityReadCommand, cleanActivityText, groupActivityByDay, newActivityNonce, parseActivityOutput, parseActivitySections,
  selectActivity, type ActivityEntry,
} from '@/lib/activity-log';
import en from '@/lib/i18n/locales/en';
import ja from '@/lib/i18n/locales/ja';
import type { AgentRunLog } from '@/store/types';

const DRIVER = 'logs/daily/agent-driver-audit.jsonl';
const EXECUTOR = 'logs/daily/plan-executor-audit.jsonl';
const MCP = 'audits/mcp-ingress-audit.jsonl';
const P = '0123456789abcdef0123456789abcdef';
const T0 = Date.parse('2026-12-24T07:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const parse = (file: string, ...lines: object[]) =>
  parseActivitySections([{ path: file, size: 1, lines: lines.map((l) => JSON.stringify(l)) }]).entries;
const one = (file: string, line: object): ActivityEntry => {
  const entries = parse(file, { ts: at(0), ...line });
  expect(entries).toHaveLength(1);
  return entries[0];
};
/** Shape of the driver's gateLine payload (gateCommandActions). */
const gate = (over: object) => ({
  kind: 'gate_decision', requestId: 3, approvalKind: 'item/commandExecution/requestApproval', actionIndex: 0, actionCount: 1,
  command: 'git push origin main', cwd: '/w', answer: 'y', actionDecision: 'accept', decision: 'accept', verdictDecision: 'allow',
  reason: 'read-only', signals: ['network-send'], level: 'L1', gateError: null, ...over,
});

describe('driver and broker lines', () => {
  it('gate decisions: allowed, denied, approved, asked, and no verdict', () => {
    expect(one(DRIVER, gate({}))).toMatchObject({ outcome: 'allowed', what: 'command', target: 'git push origin main', agentId: 'daily', who: { kind: 'agent', id: 'daily' } });
    expect(one(DRIVER, gate({ answer: 'n', actionDecision: 'decline', decision: 'decline', verdictDecision: 'deny', reason: 'policy-write' })))
      .toMatchObject({ outcome: 'denied', reason: 'policy-write' });
    const escalated = { answer: 'escalate', verdictDecision: 'gray', escalationReqId: 'r1' };
    expect(one(DRIVER, gate({ ...escalated, escalationDecision: 'accept', escalationReason: 'human reply', decision: 'allow' })))
      .toMatchObject({ outcome: 'approved', reason: 'human reply', approval: true });
    expect(one(DRIVER, gate({ ...escalated, escalationDecision: 'decline', escalationReason: 'human reply', actionDecision: 'decline', decision: 'denied' })))
      .toMatchObject({ outcome: 'denied', approval: true });
    // One action of a patch passed, but the whole request was declined.
    expect(one(DRIVER, gate({ decision: 'decline' })).outcome).toBe('denied');
    expect(one(DRIVER, { kind: 'gate_decision', command: 'x', verdictDecision: 'gray' }).outcome).toBe('asked');
    for (const odd of [
      { kind: 'gate_decision', command: 'x' }, gate({ decision: 'maybe' }), gate({ gateError: 'gate timed out' }), gate({ verdictDecision: 'gray' }), gate({ verdictDecision: 'deny' }),
    ]) expect(one(DRIVER, odd).outcome).toBe('recorded');
  });

  it('an approval is one row; a step with another result stays', () => {
    const steps = [
      { ts: at(1), kind: 'escalation_requested', reqId: 'r1', command: 'rm x' },
      { ts: at(5), kind: 'escalation_resolved', reqId: 'r1', decision: 'accept' },
      { ts: at(6), ...gate({ escalationReqId: 'r1', escalationDecision: 'accept', escalationReason: 'human reply' }) },
    ];
    expect(parse(DRIVER, ...steps).map((e) => e.outcome)).toEqual(['approved']);
    const denied = { ts: at(6), ...gate({ escalationReqId: 'r1', escalationDecision: 'decline', actionDecision: 'decline', decision: 'decline' }) };
    expect(parse(DRIVER, steps[0], steps[1], denied).map((e) => e.outcome)).toEqual(['approved', 'denied']);
    expect(parse(DRIVER, steps[0])).toMatchObject([{ outcome: 'asked', target: 'rm x' }]);
    expect(parse(DRIVER, steps[0], { ts: at(9), kind: 'escalation_timeout', reqId: 'r1' })).toMatchObject([{ outcome: 'denied', reason: 'timeout', target: 'rm x' }]);
  });

  it('other driver kinds', () => {
    expect(one(DRIVER, { kind: 'claude_tool_outside_allowlist', tool: 'WebFetch' })).toMatchObject({ outcome: 'denied', target: 'WebFetch' });
    expect(one(DRIVER, { kind: 'codex_item_type_blocked', itemType: 'dynamicToolCall' }).outcome).toBe('denied');
    expect(one(DRIVER, { kind: 'codex_spawn_error', error: 'ENOENT' })).toMatchObject({ outcome: 'failed', reason: 'ENOENT' });
    expect(one(DRIVER, { kind: 'driver_finish', reason: 'timeout_600000ms', exitCode: 124 }).outcome).toBe('failed');
    expect(parse(DRIVER, { ts: at(0), kind: 'driver_start' }, { ts: at(1), kind: 'driver_finish', reason: 'turn_completed', exitCode: 0 })).toEqual([]);
    expect(one(DRIVER, { kind: 'ingress_tainted_refused', reqId: '3', agentId: 'daily', reason: 'network-send' })).toMatchObject({ outcome: 'denied', reason: 'network-send' });
  });

  it('broker calls', () => {
    const http = { kind: 'http.request', method: 'POST', host: 'api.example.com', path: '/v1', signals: [], reason: '' };
    expect(one(DRIVER, { ...http, decision: 'allow', ok: true })).toMatchObject({ outcome: 'allowed', target: 'api.example.com/v1' });
    expect(one(DRIVER, { ...http, decision: 'allow', ok: false, status: 500 })).toMatchObject({ outcome: 'failed', reason: '500' });
    expect(one(DRIVER, { ...http, decision: 'deny', reason: 'host not allowed' })).toMatchObject({ outcome: 'denied', reason: 'host not allowed' });
    expect(one(DRIVER, http).outcome).toBe('recorded');
    expect(one(DRIVER, { kind: 'http.request.approval', stage: 'timeout', host: 'a.b' }).outcome).toBe('denied');
    expect(one(DRIVER, { kind: 'scoped.fs', op: 'write', path: 'a.md', decision: 'deny', reason: 'outside root' })).toMatchObject({ outcome: 'denied', target: 'a.md' });
  });
});

describe('executor, recovery, continuous mode, schedule', () => {
  const start = (s: number, over = {}) => ({ ts: at(s), kind: 'plan.executor', event: 'plan_start', agentId: 'daily', toolType: 'cli', actionType: 'draft', unattended: true, ...over });
  const finish = (s: number, status: string, over = {}) => ({ ts: at(s), kind: 'plan.executor', event: 'plan_finish', status, ...over });

  it('a run is one row and keeps how it began', () => {
    const rows = parse(EXECUTOR, start(0), finish(90, 'success', { durationMs: 90_000 }));
    expect(rows).toMatchObject([{ what: 'run', outcome: 'done' }]);
    expect(rows[0].details).toEqual(expect.arrayContaining([['toolType', 'cli'], ['unattended', 'true']]));
    expect(parse(EXECUTOR, start(0), finish(5, 'error', { reason: 'No API key', durationMs: 5000 }))).toMatchObject([{ outcome: 'failed', reason: 'No API key' }]);
    expect(parse(EXECUTOR, start(0))).toMatchObject([{ outcome: 'recorded', reason: 'no_end_recorded' }]);
  });

  it('a refused overlap does not end the run that is going', () => {
    const rows = parse(EXECUTOR, start(0), finish(300, 'skipped', { reason: 'previous run still active' }), finish(600, 'success', { durationMs: 600_000 }));
    expect(rows.map((r) => r.outcome)).toEqual(['skipped', 'done']);
  });

  it('STOP-ALL and the loop Stop read as stopped, with the reason', () => {
    expect(one(EXECUTOR, { kind: 'plan.executor', event: 'plan_finish', status: 'skipped', reason: 'All agents are stopped (global kill-switch is on).', durationMs: 5 }).outcome).toBe('stopped');
    expect(one(EXECUTOR, { kind: 'plan.executor', event: 'plan_halted', stepsRun: 1 })).toMatchObject({ outcome: 'stopped', reason: 'halted' });
  });

  it('a run that died is failed, with its exit code on the same row', () => {
    const rows = parse(EXECUTOR, start(0),
      { ts: at(700), kind: 'plan.recovery', event: 'plan_exit', runStartTs: at(0), exitCode: 137 },
      { ts: at(700), kind: 'plan.recovery', event: 'plan_orphaned', runId: 'x', runStartTs: at(0), reason: 'orphaned' });
    expect(rows).toMatchObject([{ what: 'plan_orphaned', outcome: 'failed', reason: 'orphaned' }]);
    expect(rows[0].details).toContainEqual(['exitCode', '137']);
  });

  it('actions, refusals and drafts', () => {
    const ev = (event: string, over = {}) => one(EXECUTOR, { kind: 'plan.executor', event, ...over });
    expect(ev('policy_gate', { actionType: 'webhook', effect: 'deny', reason: 'rule 2' })).toMatchObject({ outcome: 'denied', target: 'webhook' });
    expect(ev('policy_gate', { actionType: 'draft', effect: 'ask' }).outcome).toBe('asked');
    expect(ev('action_trusted_allow').outcome).toBe('allowed');
    expect(ev('cli_branch_refused', { engine: 'codex', reason: 'not an attended user run' }).outcome).toBe('denied');
    expect(ev('draft_saved', { folder: '/v', file: 'a.md' })).toMatchObject({ outcome: 'done', target: 'a.md' });
    expect(ev('after_draft_hook', { status: 'refused' }).outcome).toBe('denied');
    expect(ev('some_new_event')).toMatchObject({ outcome: 'recorded', what: 'some_new_event' });
    expect(parse(EXECUTOR, { ts: at(0), kind: 'plan.executor', event: 'sourcing_research' })).toEqual([]);
  });

  it('continuous mode (IngressAuditWriter.buildContinuousLine)', () => {
    const loop = (event: string, over = {}) => one(DRIVER, { kind: 'continuous_loop', event, agentId: 'daily', iteration: 3, ...over });
    expect(loop('start')).toMatchObject({ outcome: 'recorded', what: 'continuous_start', target: '#3' });
    expect(loop('pass', { code: 'ok' }).outcome).toBe('done');
    expect(loop('pass', { code: 'failed' }).outcome).toBe('failed');
    expect(loop('stop', { code: 'max_iterations' })).toMatchObject({ outcome: 'stopped', reason: 'max_iterations' });
    expect(loop('pass').outcome).toBe('recorded');
  });

  it('schedule-reconcile lines use epoch milliseconds and have no kind', () => {
    const file = 'logs/schedule-reconcile.jsonl';
    expect(parse(file, { expectedAt: T0, ts: T0, agentId: 'daily', event: 'missed' })).toMatchObject([{ ts: T0, outcome: 'skipped', what: 'missed', agentId: 'daily', who: { kind: 'schedule' } }]);
    expect(parse(file, { trigger: 'boot', error: 'X', ts: T0, agentId: '-', event: 'reconcile_start_refused' })[0]).toMatchObject({ outcome: 'failed', reason: 'X' });
    expect(parse(file, { ts: T0, agentId: '-', event: 'reconcile_start_refused' })[0].agentId).toBeUndefined();
  });
});

describe('MCP, launcher, STOP-ALL', () => {
  it.each([
    ['mcp_typed_op_refused', 'mcp_run_agent', 'denied_by_user', 'denied'],
    ['mcp_typed_op_refused', 'mcp_run_agent', 'halted', 'stopped'],
    ['mcp_raw_tool_refused', 'mcp_run_command', 'gate', 'denied'],
    ['mcp_raw_tool_refused', 'mcp_run_command', 'brand_new_code', 'denied'],
    ['mcp_raw_tool_executing', 'mcp_run_command', undefined, 'allowed'],
    ['mcp_typed_op_executing', 'mcp_run_agent', 'approve_all', 'approved'],
    ['mcp_raw_tool_executing', 'mcp_run_command', 'approved_by_user', 'approved'],
    ['mcp_raw_tool_refused', 'mcp_run_command', 'denied_by_user', 'denied'],
    ['mcp_typed_op_approved', 'mcp_run_agent', 'approved_by_user', 'approved'],
    ['mcp_raw_tool_done', 'mcp_run_command', 'ok', 'done'],
    ['mcp_raw_tool_done', 'mcp_run_command', 'failed', 'failed'],
    ['mcp_raw_tool_handed_off', 'mcp_run_command', undefined, 'recorded'],
    ['mcp_agent_definition', 'mcp_put_agent_definition', 'approval_requested', 'asked'],
    ['mcp_agent_definition', 'mcp_put_agent_definition', 'approved_on_lock_screen', 'approved'],
    ['mcp_agent_definition', 'mcp_put_agent_definition', 'created', 'done'],
    ['mcp_stage_install', 'mcp_stage_install', 'staging_failed', 'failed'],
    ['mcp_service_control', 'mcp_service_control', 'brand_new_code', 'recorded'],
    ['mcp_service_control', 'mcp_service_control', 'constructor', 'recorded'],
    ['mcp_brand_new', 'mcp_brand_new', undefined, 'recorded'],
  ])('%s %s %s → %s', (kind, event, code, outcome) => {
    expect(one(MCP, { kind, event, principal: P, code })).toMatchObject({ outcome, who: { kind: 'mcp', id: '01234567' } });
  });

  it('launcher and owner', () => {
    const l = { event: 'launcher_submit_instruction', principal: `launcher:${P}`, submissionId: 'ls_1' };
    expect(one(MCP, { kind: 'launcher_submit_denied', code: 'unauthorized', ...l })).toMatchObject({ outcome: 'denied', who: { kind: 'launcher' } });
    expect(one(MCP, { kind: 'launcher_submit_pending', code: 'ok', ...l }).outcome).toBe('asked');
    expect(one(MCP, { kind: 'launcher_submit_user_denied', code: 'ok', ...l })).toMatchObject({ outcome: 'denied', who: { kind: 'owner' } });
    const stop = (code: string) => one(MCP, { kind: 'stop_all', event: 'stop_all', code });
    expect(stop('on')).toMatchObject({ outcome: 'stopped', what: 'stop_all_on', who: { kind: 'owner' } });
    expect(stop('on_incomplete')).toMatchObject({ outcome: 'stopped', reason: 'on_incomplete' });
    expect(stop('on_failed').outcome).toBe('failed');
    expect(stop('off')).toMatchObject({ outcome: 'done', what: 'stop_all_off' });
    expect(stop('paused')).toMatchObject({ outcome: 'recorded', what: 'stop_all', reason: 'paused' });
  });

  it('an unsafe agent id in a line is not used', () => {
    expect(one(MCP, { kind: 'mcp_typed_op_refused', event: 'mcp_run_agent', principal: P, code: 'denied', agentId: '../x' }).agentId).toBeUndefined();
  });
});

describe('untrusted text, bad lines, mirrors', () => {
  it('counts lines it cannot read and never shows them as something', () => {
    const lines = ['{"ts":"2026', '[1]', 'null', JSON.stringify({ ts: 'soon', kind: 'x' }), JSON.stringify({ kind: 'x' }), JSON.stringify({ ts: at(0), kind: 'brand_new_kind', decision: 'allow' })];
    const r = parseActivitySections([{ path: DRIVER, size: 1, lines }]);
    expect(r.unreadableLines).toBe(5);
    expect(r.entries).toMatchObject([{ what: 'brand_new_kind', outcome: 'recorded' }]);
  });

  it('strips control and bidi characters and caps lengths', () => {
    const e = one(DRIVER, gate({ command: `rm\u0000 \u202Ecod.\u2066x\u001b[31m\n${'a'.repeat(5000)}`, reason: '\u200b', verdictDecision: 'allow' }));
    expect(e.target).toMatch(/^rm cod\. x \[31m a+…$/);
    expect(Array.from(e.target)).toHaveLength(300);
    expect(e.reason).toBe('');
    expect(cleanActivityText({}, 5)).toBe('');
  });

  it('drops a mirrored line once, keeps what only the mirror has, and ignores unsafe names', () => {
    const a = JSON.stringify({ ts: at(0), ...gate({}) });
    const b = JSON.stringify({ ts: at(1), ...gate({ command: 'ls' }) });
    const r = parseActivitySections([
      { path: 'audits/daily-agent-driver-audit.jsonl', size: 1, lines: [b, a, '{bad'] },
      { path: DRIVER, size: 1, lines: [a, a, '{bad'] },
      { path: 'audits/gone-agent-driver-audit.jsonl', size: 1, lines: [a] },
      { path: 'logs/../x/agent-driver-audit.jsonl', size: 1, lines: [a] },
      { path: 'logs/daily/progress.jsonl', size: 1, lines: [a] },
    ]);
    expect(r.entries.map((e) => `${e.agentId}:${e.target}`)).toEqual(['daily:ls', 'daily:git push origin main', 'daily:git push origin main', 'gone:git push origin main']);
    expect(r.unreadableLines).toBe(1);
  });
});

describe('run logs', () => {
  const log = (over: Partial<AgentRunLog>): AgentRunLog => ({ agentId: 'daily', timestamp: T0 + 90_000, status: 'success', outputPreview: 'SECRET OUTPUT', durationMs: 90_000, toolUsed: 'cerebras', ...over });

  it('adds only runs without an executor row, and never the output', () => {
    const audit = parse(EXECUTOR, { ts: at(90), kind: 'plan.executor', event: 'plan_finish', status: 'success', durationMs: 1 });
    const out = addRunLogs(audit, { daily: [log({}), log({ timestamp: T0 + 900_000, status: 'error', errorMessage: 'HTTP 500' })] });
    expect(out.map((e) => [e.source, e.outcome, e.reason])).toEqual([[EXECUTOR, 'done', ''], ['run-log', 'failed', 'HTTP 500']]);
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(addRunLogs([], { daily: [log({ status: 'pending' })] })[0].outcome).toBe('recorded');
  });

  it('a loop stop is listed once, and a good pass folds into its run', () => {
    const audit = parse(DRIVER, { ts: at(90), kind: 'continuous_loop', event: 'pass', code: 'ok', iteration: 1 }, { ts: at(91), kind: 'continuous_loop', event: 'stop', code: 'user_stop', iteration: 1 });
    const out = addRunLogs(audit, { daily: [log({}), log({ timestamp: T0 + 91_000, status: 'skipped', toolUsed: 'continuous', errorMessage: 'x' })] });
    expect(out.map((e) => e.what).sort()).toEqual(['continuous_stop', 'run']);
    expect(addRunLogs(audit, {}).map((e) => e.what)).toContain('continuous_pass');
  });
});

describe('selecting', () => {
  const entry = (i: number, over: Partial<ActivityEntry> = {}): ActivityEntry => ({ key: String(i), ts: T0 + i, who: { kind: 'agent', id: 'a' }, what: 'command', target: '', outcome: 'allowed', reason: '', agentId: 'a', source: 's', details: [], ...over });

  it('newest first, capped after the filter', () => {
    const many = [entry(0, { outcome: 'denied' }), ...Array.from({ length: ACTIVITY_MAX_ENTRIES + 5 }, (_, i) => entry(i + 1))];
    const all = selectActivity(many, { filter: 'all' });
    expect(all.cut).toBe(true);
    expect(all.entries).toHaveLength(ACTIVITY_MAX_ENTRIES);
    expect(all.entries[0].ts).toBeGreaterThan(all.entries[1].ts);
    expect(selectActivity(many, { filter: 'denied' })).toMatchObject({ cut: false, entries: [{ key: '0' }] });
  });

  it('filters', () => {
    const list = [
      entry(1), entry(2, { outcome: 'stopped' }), entry(3, { outcome: 'failed', agentId: 'b' }), entry(4, { outcome: 'asked' }),
      entry(5, { outcome: 'denied', approval: true }), entry(6, { outcome: 'denied' }),
    ];
    const keys = (o: Parameters<typeof selectActivity>[1]) => selectActivity(list, o).entries.map((e) => e.key);
    expect(keys({ filter: 'denied' })).toEqual(['6', '5', '3', '2']);
    expect(keys({ filter: 'approvals' })).toEqual(['5', '4']);
    expect(keys({ filter: 'all', agentId: 'b' })).toEqual(['3']);
  });

  it('groups by local day', () => {
    const noon = new Date(2026, 11, 24, 12).getTime();
    expect(groupActivityByDay([entry(0, { ts: noon + 86_400_000 }), entry(1, { ts: noon }), entry(2, { ts: noon - 1 })]).map((d) => [d.key, d.data.length])).toEqual([['2026-12-25', 1], ['2026-12-24', 2]]);
  });
});

describe('wording', () => {
  const t = (key: string, params?: Record<string, string | number>) => ((en as Record<string, string>)[key] ?? key).replace('{{id}}', String(params?.id));
  it('unknown codes are shown as they are', () => {
    expect(activityWording(t, 'reason', 'halted')).toBe('STOP-ALL was on');
    expect(activityWording(t, 'reason', 'brand_new_code')).toBe('brand_new_code');
    expect(activityWho(t, { kind: 'mcp', id: '01234567' }, (x) => x)).toBe('MCP client 01234567');
  });
  it('en and ja have the same keys', () => {
    const keys = (l: object) => Object.keys(l).filter((k) => k.startsWith('activity.')).sort();
    expect(keys(ja)).toEqual(keys(en));
    for (const o of ['allowed', 'denied', 'asked', 'approved', 'done', 'failed', 'stopped', 'skipped', 'recorded']) expect(keys(en)).toContain(`activity.outcome.${o}`);
  });
});

describe('the read command', () => {
  let home: string;
  let agents: string;
  const write = (rel: string, text: string, age = 0) => {
    const file = path.join(agents, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, new Date(T0 - age * 1000), new Date(T0 - age * 1000));
  };
  const line = (n: number) => `${JSON.stringify({ ts: at(n), kind: 'brand_new', reason: `n${n}` })}\n`;
  const run = () => {
    const nonce = newActivityNonce();
    const script = path.join(home, 'read.sh');
    fs.writeFileSync(script, buildActivityReadCommand(home.replace(/\\/g, '/'), nonce));
    const out = execFileSync('bash', [script.replace(/\\/g, '/')], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return { out, parsed: parseActivityOutput(out, nonce)! };
  };
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "act it's "));
    agents = path.join(home, '.shelly', 'agents');
  });

  it('nothing on disk is an empty answer, not an error', () => {
    expect(run().parsed).toEqual({ entries: [], unreadableLines: 0, unreadableFiles: 0, olderCut: false, truncated: false });
  });

  it('reads the known files, only them, and skips a mirror the live file covers', () => {
    write('logs/a1/agent-driver-audit.jsonl', line(1) + line(2));
    write('logs/a1/agent-driver-audit-s2.jsonl', line(3));
    write('logs/a1/plan-executor-audit.jsonl', line(4));
    write('logs/a1/progress.jsonl', 'SECRET');
    write('logs/a1/1.json', 'SECRET');
    write('.env', 'SECRET');
    write('logs/bad name/agent-driver-audit.jsonl', 'SECRET');
    write('audits/a1-agent-driver-audit.jsonl', line(1));
    write('audits/gone-agent-driver-audit.jsonl', line(5));
    write('audits/mcp-ingress-audit.jsonl', `${line(6)}nul\u0000l\n`);
    const { out, parsed } = run();
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('\u0000');
    expect(parsed.entries.map((e) => e.source).sort()).toEqual([
      'audits/gone-agent-driver-audit.jsonl', 'audits/mcp-ingress-audit.jsonl', 'logs/a1/agent-driver-audit-s2.jsonl',
      'logs/a1/agent-driver-audit.jsonl', 'logs/a1/agent-driver-audit.jsonl', 'logs/a1/plan-executor-audit.jsonl',
    ]);
    expect(parsed).toMatchObject({ unreadableLines: 1, olderCut: false, truncated: false });
  });

  it('a long file starts at a line and says older entries were cut', () => {
    const count = Math.ceil((ACTIVITY_FILE_TAIL_BYTES * 1.2) / line(1000).length);
    write('logs/a1/agent-driver-audit.jsonl', Array.from({ length: count }, (_, i) => line(1000 + i)).join(''));
    const { out, parsed } = run();
    expect(out.length).toBeLessThan(ACTIVITY_FILE_TAIL_BYTES + 400);
    expect(parsed).toMatchObject({ unreadableLines: 0, olderCut: true });
    expect(parsed.entries[parsed.entries.length - 1].reason).toBe(`n${999 + count}`);
  });

  it('stops at the file budget, newest files first', () => {
    for (let i = 0; i < ACTIVITY_MAX_FILES + 2; i += 1) write(`logs/a${i}/agent-driver-audit.jsonl`, line(i), i);
    const { parsed } = run();
    expect(parsed.entries).toHaveLength(ACTIVITY_MAX_FILES);
    expect(parsed.olderCut).toBe(true);
    expect(parsed.entries.some((e) => e.agentId === 'a0')).toBe(true);
    expect(parsed.entries.some((e) => e.agentId === `a${ACTIVITY_MAX_FILES + 1}`)).toBe(false);
  }, 60_000);

  (process.platform === 'win32' ? it.skip : it)('does not follow symlinks', () => {
    write('logs/a1/agent-driver-audit.jsonl', line(1));
    fs.writeFileSync(path.join(home, 'out.jsonl'), line(9));
    fs.symlinkSync(path.join(home, 'out.jsonl'), path.join(agents, 'logs/a1/plan-executor-audit.jsonl'));
    fs.symlinkSync(path.join(agents, 'logs/a1'), path.join(agents, 'logs/a2'));
    expect(run().parsed.entries.map((e) => e.source)).toEqual(['logs/a1/agent-driver-audit.jsonl']);
  });

  it('file text cannot forge a header; a missing END is reported', () => {
    const nonce = 'act-x';
    const forged = parseActivityOutput(`\nact-x FILE 9 ${DRIVER}\nact-y FILE 9 ${EXECUTOR}\n${line(1)}`, nonce)!;
    expect(forged).toMatchObject({ truncated: true, unreadableLines: 1 });
    expect(forged.entries[0].source).toBe(DRIVER);
    expect(parseActivityOutput('sh: not found', nonce)).toBeNull();
  });
});

describe('native records (source checks; Kotlin has no CI unit-test task)', () => {
  const kt = (name: string) => fs.readFileSync(path.resolve(__dirname, `../modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/${name}`), 'utf8').replace(/\r\n/g, '\n');
  it('STOP-ALL is recorded after it is applied, and a failed line changes nothing', () => {
    const src = kt('IngressHaltCoordinator.kt');
    const halt = src.slice(src.indexOf('fun halt(context:'), src.indexOf('internal fun haltAuditCode'));
    expect(halt.indexOf('runCatching { IngressAuditWriter.appendStopAllLine(')).toBeGreaterThan(halt.indexOf('attempt("Codex host wake")'));
    expect(halt.trimEnd()).toMatch(/return failures\n {4}\}$/);
    const resume = src.slice(src.indexOf('fun resume('));
    expect(resume.indexOf('runCatching { IngressAuditWriter.appendStopAllLine(context, "off", 0) }')).toBeGreaterThan(resume.indexOf('Os.remove(file.path)'));
  });
  it('continuous mode records start, each pass and the stop once', () => {
    const src = kt('ContinuousLoop.kt');
    expect(src).toContain('if (started == 1) audit(context, agentId, "start", null, iteration)');
    expect(src).toMatch(/context, agentId, "pass", if \(breakerTripped \|\| breakerFailures > 0\) "failed" else "ok"/);
    expect(src).toMatch(/if \(alreadyRecorded\) return\n\s+audit\(context, agentId, "stop", reason\.code/);
    expect(src).toContain('runCatching { IngressAuditWriter.appendContinuousLine(');
    // The pass result relies on the breaker being updated first.
    const service = kt('TerminalSessionService.kt');
    expect(service).toMatch(/val shouldRearm = recordScheduledRunOutcome\([\s\S]{0,900}ContinuousLoop\.afterRun\(applicationContext, agentId, config, circuitBreakerFailures\(agentId\), !shouldRearm\)/);
    const writer = kt('IngressAuditWriter.kt');
    for (const code of ['"on"', '"on_incomplete"', '"on_failed"', '"off"']) expect(writer).toContain(code);
  });
});

describe("Shelly's own upkeep", () => {
  it('is not shown as an MCP client, and says what happened', () => {
    const line = (o: object) => JSON.stringify({ ts: '2026-12-25T04:00:00.000Z', ...o });
    const { entries } = parseActivitySections([{
      path: 'audits/mcp-ingress-audit.jsonl', size: 1, lines: [
        line({ kind: 'mcp_service_control', event: 'mcp_service_control', action: 'start', serviceId: 'svc', code: 'reconcile_started' }),
        line({ kind: 'mcp_service_control', event: 'mcp_service_control', action: 'start', serviceId: 'svc', code: 'not_attended', principal: 'a'.repeat(32) }),
      ],
    }]);
    expect(entries.map((e) => [e.who.kind, e.what, e.outcome]).sort()).toEqual([
      ['mcp', 'mcp_service_control', 'denied'],
      ['shelly', 'service_upkeep', 'done'],
    ]);
  });
});
