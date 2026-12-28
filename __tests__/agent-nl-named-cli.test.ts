import { parseAgentNL } from '@/lib/agent-nl-parser';
import { applySlotAnswer } from '@/lib/agent-slot-fill';
import { mergeLlmExtractionIntoDraft } from '@/lib/agent-llm-fallback';
import { detectExplicitToolUsage } from '@/lib/agent-tool-mentions';

const CODEX = { type: 'cli', cli: 'codex' };
const CLAUDE = { type: 'cli', cli: 'claude' };

describe('the CLI named in the request does the whole job', () => {
  it.each([
    ['毎晩2時に、Codexで ~/projects/demo のテストを実行して、失敗を教えて', CODEX],
    ['毎朝8時に、Claude Codeで ~/projects/demo のテストを実行して、失敗したら教えて', CLAUDE],
    ['Codexで ~/projects/demo のテストを実行して、結果を報告して', CODEX],
    ['毎晩2時に、Codexで ~/demo の main と feature を比較して、結果を教えて', CODEX],
    ['Codexに ~/demo のテストを実行させて、結果を教えて', CODEX],
    ['every day at 9am, use Codex to compare ~/demo/a.txt with ~/demo/b.txt, then tell me what changed', CODEX],
    ['Codex should run the tests in ~/demo, then tell me what failed', CODEX],
    ['every night at 2am, using Codex, run the tests in ~/projects/demo, then tell me what failed', CODEX],
  ])('%s → one prompt on that CLI', (text, tool) => {
    const d = parseAgentNL(text);
    expect(d.tool).toEqual(tool);
    expect(d.orchestrationSteps).toBeUndefined();
    expect(d.prompt).toMatch(/教えて|報告して|tell me what/);
  });

  it('keeps that CLI when a later answer adds detail', () => {
    const d = parseAgentNL('Codexに ~/demo のテストを実行させて、結果を教えて');
    expect(applySlotAnswer('taskDetail', d, '単体テストだけ', 1).draft.tool).toEqual(CODEX);
    expect(mergeLlmExtractionIntoDraft(d, { prompt: '~/demo のテストを実行して結果を教える' } as never).tool).toEqual(CODEX);
  });

  it('a further real step stays a step, on the same CLI', () => {
    const d = parseAgentNL('Codexで ~/projects/demo のテストを実行して、READMEを直して');
    expect(d.orchestrationSteps).toHaveLength(2);
    expect(d.tool).toEqual(CODEX);
  });

  it('a second named tool, or new work to report, is left alone', () => {
    const two = parseAgentNL('Codexでコードを直して、Geminiでレビューコメントを書いて');
    expect(two.toolExplicit).toBeUndefined();
    expect(two.orchestrationSteps?.[1]).toMatchObject({ tool: { type: 'gemini-api' } });
    expect(parseAgentNL('Codexでテストを実行して、最新のニュースを教えて').orchestrationSteps).toHaveLength(2);
    expect(parseAgentNL('ニュースを集めて、Codexで記事を直して').tool).not.toEqual(CODEX);
  });
});

it.each(['毎朝Codexの新機能を調べて、要約して', 'collect news about Codex, then summarize it'])(
  'a CLI that is only the topic does not take over the agent: %s',
  (text) => {
    expect(parseAgentNL(text).tool).not.toEqual(CODEX);
  },
);

describe('README first steps', () => {
  it.each([
    ['in 2 minutes, use Codex to make a short self-introduction page at ~/hello/index.html', '@in 120000'],
    ['2分後に、Codexで ~/hello/index.html に短い自己紹介ページを作って', '@in 120000'],
    ['every morning at 7, use Codex to look at ~/hello/index.html and list what to improve', '0 7 * * *'],
    ['毎朝7時に、Codexで ~/hello/index.html を見直して、改善点を挙げて', '0 7 * * *'],
  ])('%s', (text, schedule) => {
    const d = parseAgentNL(text);
    expect(d.schedule).toBe(schedule);
    expect(d.tool).toEqual(CODEX);
    expect(d.workspaceRoot).toBe('~/hello');
  });
});

describe('English orders to a named CLI', () => {
  it.each([
    ['have Claude review ~/projects/demo', CLAUDE],
    ['every day at 9am, have Claude Code review ~/projects/demo', CLAUDE],
    ['every day at 9 let Codex check the logs', CODEX],
    ['ask Codex to run the tests', CODEX],
    ['Codex: review ~/projects/demo', CODEX],
    ['every night at 2am, Codex: run the tests', CODEX],
  ])('%s', (text, tool) => {
    expect(detectExplicitToolUsage(text)).toEqual(tool);
    expect(parseAgentNL(text).tool).toEqual(tool);
  });

  it.each([
    'summarize how to get Claude to write better code',
    'find teams that have Codex installed',
    'Claude: latest news digest',
    'write about companies that have Claude review contracts',
  ])('%s is a topic', (text) => {
    expect(detectExplicitToolUsage(text)).toBeUndefined();
  });
});
