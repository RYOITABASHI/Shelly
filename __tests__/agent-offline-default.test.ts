/**
 * A newly registered agent must be able to run with no network by default:
 * from the suggested tool, through what is stored, to the unattended plan.
 */
jest.mock('@/lib/home-path', () => ({ getHomePath: () => '/home' }));

import { resolveConfirmedToolAndRunOn, suggestToolForDraft } from '@/lib/agent-tool-router';
import { resolveEscalationLadder } from '@/lib/agent-escalation-ladder';
import { buildAgentPlanSpec } from '@/lib/agent-plan-spec';
import { detectRouteSignals } from '@/lib/agent-router-scoring';
import { setLocalModelInstalled } from '@/lib/local-model-presence';
import type { Agent } from '@/store/types';

const NO_KEYS = { hasCerebrasKey: false, hasGroqKey: false, hasGeminiKey: false, hasPerplexityKey: false };

function register(prompt: string, autonomous: boolean): Agent {
  const suggestion = suggestToolForDraft(prompt);
  const { tool, runOn } = resolveConfirmedToolAndRunOn({
    autonomous,
    runOn: 'auto',
    tool: suggestion.tool,
    toolExplicit: suggestion.explicit,
    cloudConsent: false,
    needsWeb: detectRouteSignals(prompt).needsWeb,
  });
  return {
    id: 'agent-1', name: 'x', prompt, tool, runOn, autonomous, schedule: '0 7 * * *',
    action: { type: 'draft' }, enabled: true, outputPath: '~/out', outputTemplate: null,
  } as unknown as Agent;
}

afterEach(() => setLocalModelInstalled(null));

describe('a new writing agent runs on this device by default', () => {
  it.each(['朝の挨拶文を書いて', '予定メモのひな形を作って', 'write a haiku', 'この文章を要約して'])('%s', (prompt) => {
    for (const autonomous of [false, true]) {
      const agent = register(prompt, autonomous);
      expect(resolveEscalationLadder(agent, NO_KEYS).tools[0].type).toBe('local');
      expect(buildAgentPlanSpec(agent).tool.type).toBe('local');
    }
  });

  it.each(['最新のAIニュースを集めて', '量子計算について調べて'])('live information is never given to the local model: %s', (prompt) => {
    expect(suggestToolForDraft(prompt).tool.type).not.toBe('local');
  });

  // The local model has no shell, files or network: it would invent a result.
  it.each([
    'ダウンロードフォルダの古いファイルを整理して', '~/projects のファイルをバックアップして', 'npm test を実行して結果を保存して',
    'run ~/backup.sh and save the output', 'delete files older than 30 days in ~/Downloads', 'fix the failing tests in ~/app',
    'ディスク容量を確認して', 'バッテリー残量を通知して', 'カレンダーの予定を教えて', '明日の天気を通知して', 'weather in Tokyo',
    'https://example.com/feed を読んで紹介文を書いて', 'サイトの死活監視をして', 'write the disk usage to report.txt', '今日の予定を書いて送って',
  ])('a task that needs tools keeps the previous engine: %s', (prompt) => {
    expect(register(prompt, true).tool).toEqual({ type: 'cli', cli: 'codex' });
  });

  it('a named engine still wins', () => {
    expect(register('Codexで日報のひな形を作って', true).tool).toEqual({ type: 'cli', cli: 'codex' });
    expect(suggestToolForDraft('Geminiで挨拶文を書いて').tool.type).toBe('gemini-api');
  });

  it('without a local model, an unattended agent keeps the engine it had before', () => {
    setLocalModelInstalled(false);
    expect(register('朝の挨拶文を書いて', true).tool).toEqual({ type: 'cli', cli: 'codex' });
  });
});
