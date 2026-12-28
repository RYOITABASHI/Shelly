import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findMadeFile, madeFileCandidates, madeFileProbe, pickMadeFile } from '@/lib/agent-made-file';
import type { AgentRunLog } from '@/store/types';

const HOME = '/data/user/0/dev.shelly.terminal/files/home';
const ROOT = `${HOME}/hello`;
const agent = (prompt: string, workspaceRoot: string | undefined = ROOT) => ({ prompt, workspaceRoot });
const log = (over: Partial<AgentRunLog> = {}): AgentRunLog => ({
  agentId: 'a', timestamp: 1_000_000_000, durationMs: 60_000, status: 'success', outputPreview: '', toolUsed: 'codex', ...over,
});

describe('madeFileCandidates', () => {
  it.each([
    ['~/hello/cafe.html にページを作って', ''],
    ['~/hello/cafe.htmlに作って', ''],
    ['make "$HOME/hello/cafe.html"', ''],
    ['make a page', '`cafe.html` を作りました。'],
    ['make a page', 'Saved to ~/hello/cafe.html.'],
    ['make a page', './cafe.html を作成'],
    ['make a page', '[cafe.html](/data/data/dev.shelly.terminal/files/home/hello/cafe.html:1)'],
  ])('finds the page in %s / %s', (prompt, result) => {
    expect(madeFileCandidates(agent(prompt), result, HOME)).toEqual([`${ROOT}/cafe.html`]);
  });

  it('puts the request before the result and reads step instructions', () => {
    const steps = [{ instruction: 'write ~/hello/b.md' }] as never;
    expect(madeFileCandidates({ ...agent('~/hello/a.html'), orchestration: { steps } as never }, 'c.png', HOME))
      .toEqual([`${ROOT}/a.html`, `${ROOT}/b.md`, `${ROOT}/c.png`]);
  });

  it.each([
    '~/other/a.html', '/sdcard/a.html', '~/hello/../.ssh/a.txt', '~/hello/.cache/a.txt', '~/hello2/a.html',
    'https://example.com/a.html', '~/hello/app.apk',
  ])('ignores %s', (text) => {
    expect(madeFileCandidates(agent(text), text, HOME)).toEqual([]);
  });

  it('accepts either spelling of the app home, and the default workspace', () => {
    expect(madeFileCandidates(agent('~/hello/a.html', '/data/data/dev.shelly.terminal/files/home/hello'), '', HOME)).toEqual([`${ROOT}/a.html`]);
    expect(madeFileCandidates({ prompt: 'a.html' }, '', HOME)).toEqual([`${HOME}/agent-output/a.html`]);
  });
});

describe('pickMadeFile', () => {
  const [a, b] = [`${ROOT}/a.html`, `${ROOT}/b.html`];
  it('takes the first one written during the run', () => {
    expect(pickMadeFile(`900000 ${a}\n999980 ${b}\n`, [a, b], log())).toBe(b);
    expect(pickMadeFile(`999980 ${b}\n999970 ${a}\n`, [a, b], log())).toBe(a);
  });
  it('skips a file edited after the run', () => {
    expect(pickMadeFile(`1000500 ${a}\n999980 ${b}\n`, [a, b], log())).toBe(b);
  });
  it('offers nothing for an older file or an empty answer', () => {
    expect(pickMadeFile(`900000 ${a}\n`, [a], log())).toBeUndefined();
    expect(pickMadeFile('', [a], log())).toBeUndefined();
  });
});

describe('findMadeFile', () => {
  const run = jest.fn(async () => `999980 ${ROOT}/a.html\n`);
  beforeEach(() => run.mockClear());
  it('returns the file', async () => {
    expect(await findMadeFile(agent('~/hello/a.html'), log(), HOME, run)).toBe(`${ROOT}/a.html`);
  });
  it.each([
    ['a failed run', log({ status: 'error' })],
    ['a run whose draft Shelly saved', log({ savedPath: '/x/draft.md' })],
  ])('does not look for %s', async (_name, entry) => {
    expect(await findMadeFile(agent('~/hello/a.html'), entry, HOME, run)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
  it('gives no link when the shell fails', async () => {
    expect(await findMadeFile(agent('~/hello/a.html'), log(), HOME, async () => { throw new Error('timeout'); })).toBeUndefined();
  });
});

const sh = process.platform === 'win32' ? undefined : '/bin/sh';
(sh ? describe : describe.skip)('madeFileProbe in a real shell', () => {
  it('prints real files inside the workspace only', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'made-')));
    try {
      const root = path.join(dir, "it's");
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(dir, 'secret.txt'), 'x');
      fs.writeFileSync(path.join(root, 'a.html'), 'x');
      fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(root, 'link.txt'));
      const all = ['a.html', 'link.txt', 'none.html'].map((name) => path.join(root, name));
      const out = spawnSync(sh!, ['-c', madeFileProbe(all, root)], { encoding: 'utf8' });
      expect(out.status).toBe(0);
      expect(out.stdout.trim()).toMatch(/^\d+ .*\/a\.html$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AI pane wiring', () => {
  it('looks up the link after every run started from the chat', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'use-ai-pane-dispatch.ts'), 'utf8');
    const runs = src.match(/await runAgentNow\((?!\.)/g) ?? [];
    expect(runs.length).toBeGreaterThan(0);
    expect(src.match(/await openFileOfferFor\(/g)).toHaveLength(runs.length);
  });
});
