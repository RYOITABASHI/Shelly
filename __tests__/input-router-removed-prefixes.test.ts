import { parseInput } from '@/lib/input-router';

describe('input router after the handlerless prefixes were removed', () => {
  it.each(['@codex fix bug', '@plan a trip', '@git status please', '@ci'])('%s is not a mention', (text) => {
    expect(parseInput(text).layer).not.toBe('mention');
  });

  it('@code still targets the agent, with its prompt intact', () => {
    expect(parseInput('@code fix bug')).toMatchObject({ layer: 'mention', target: 'agent', prompt: 'fix bug' });
  });

  it.each(['install react and run tests', 'remove old files and build the app'])('"%s" is not turned into an npm command', (text) => {
    expect(parseInput(text).prompt).not.toMatch(/^npm /);
  });

  it('a plain package list still is', () => {
    expect(parseInput('install react @types/react').prompt).toBe('npm install react @types/react');
  });
});
