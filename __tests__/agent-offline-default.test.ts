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

describe('a new agent runs on this device by default', () => {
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

  it('a named engine still wins', () => {
    expect(suggestToolForDraft('Geminiで挨拶文を書いて').tool.type).toBe('gemini-api');
  });

  it('without a local model, an unattended agent keeps the engine it had before', () => {
    setLocalModelInstalled(false);
    expect(register('朝の挨拶文を書いて', true).tool).toEqual({ type: 'cli', cli: 'codex' });
  });
});
