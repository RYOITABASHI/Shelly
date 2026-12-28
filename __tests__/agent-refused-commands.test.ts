import { parseRefusedCommands, readRefusedCommandsNote, refusedCommandsNote, refusedCommandsReadCommand } from '@/lib/agent-refused-commands';

const END = Date.parse('2026-12-28T10:17:00Z');
const log = { agentId: 'a-1', timestamp: END, durationMs: 40_000, status: 'success', outputPreview: 'Done', toolUsed: 'Codex' } as any;
const line = (over: object = {}) =>
  JSON.stringify({ ts: '2026-12-28T10:16:40Z', kind: 'gate_decision', actionDecision: 'decline', command: 'node -e 1', signals: ['opaque-script-exec', 'write-or-exec'], ...over });

describe('refused commands in a run notice', () => {
  it('keeps this run only, once each, and skips what ran', () => {
    const raw = [
      'cut":"line"}', line({ ts: '2026-12-28T10:16:50Z', command: 'cat ~/x', signals: ['leaves-root'] }), line(), line(),
      line({ ts: '2026-12-28T09:00:00Z', command: 'older run' }), line({ actionDecision: 'accept', command: 'ls' }), line({ ts: 'bad', command: 'no time' }), line({ ts: '2026-12-28T10:17:03Z', command: 'next run' }),
    ].join('\n');
    expect(parseRefusedCommands(raw, log).map((r) => r.command)).toEqual(['node -e 1', 'cat ~/x']);
  });
  it('puts worker text on one line without control or direction characters', () => {
    expect(parseRefusedCommands(line({ command: 'a\n\u202eb\u0007\u061c\u{e0041} c' }), log)[0].command).toBe('a b c');
  });
  it('shows three with a reason, then a count', async () => {
    const raw = ['a', 'b', 'c', 'd', 'e'].map((command) => line({ command })).join('\n');
    const note = await readRefusedCommandsNote(log, async () => raw);
    expect(note.match(/^・/gm)).toHaveLength(3);
    expect(note).toMatch(/5/);
    expect(note).toMatch(/2/);
    expect(note).not.toMatch(/agentplan\.|\{\{/);
  });
  it('cuts a long command', () => {
    expect(refusedCommandsNote([{ command: 'x'.repeat(500), signals: [] }])).toContain(`${'x'.repeat(100)}…`);
  });
  it('is empty when nothing was refused, the run was skipped, or the log cannot be read', async () => {
    expect(await readRefusedCommandsNote(log, async () => '')).toBe('');
    expect(await readRefusedCommandsNote({ ...log, status: 'skipped' }, async () => line())).toBe('');
    expect(await readRefusedCommandsNote(log, async () => { throw new Error('no shell'); })).toBe('');
  });
  it('quotes the agent id', () => {
    expect(refusedCommandsReadCommand("a';rm -rf x")).not.toContain("a';rm");
  });
});
