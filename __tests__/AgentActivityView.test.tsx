import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockExec = jest.fn();
jest.mock('@/hooks/use-native-exec', () => ({ execCommand: (...args: unknown[]) => mockExec(...args) }));
jest.mock('@/lib/home-path', () => ({ getHomePath: () => '/home' }));
jest.mock('@/lib/i18n', () => {
  const en = jest.requireActual('@/lib/i18n/locales/en').default;
  const t = (key: string, params: Record<string, unknown> = {}) =>
    Object.entries(params).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), en[key] ?? key);
  return { useTranslation: () => ({ t, locale: 'en' }) };
});
jest.mock('@/hooks/use-panel-background', () => ({ usePanelBackground: (hex: string) => hex }));
jest.mock('@/lib/theme-engine', () => ({
  useTheme: () => ({ colors: { surface: '#111111', foreground: '#FFFFFF', muted: '#888888', accent: '#00FF00', border: '#333333', success: '#00FF00', warning: '#FFFF00', error: '#FF0000' } }),
}));

import AgentActivityView from '@/components/panes/AgentActivityView';
import { getSelectedRunAgentId, selectRunAgent } from '@/lib/agent-runs-selection';
import { useAgentStore } from '@/store/agent-store';
import type { Agent } from '@/store/types';

const now = Date.now();
const ts = (ago: number) => new Date(now - ago).toISOString();
const DRIVER = [
  { ts: ts(3000), kind: 'gate_decision', command: 'ls', answer: 'y', actionDecision: 'accept', decision: 'accept', verdictDecision: 'allow', reason: 'read-only' },
  { ts: ts(2000), kind: 'gate_decision', command: 'https://evil.example', answer: 'n', actionDecision: 'decline', decision: 'decline', verdictDecision: 'deny', reason: 'halted', cwd: '/w' },
];
const MCP = [{ ts: ts(1000), kind: 'mcp_agent_definition', event: 'mcp_put_agent_definition', principal: 'a'.repeat(32), code: 'approval_requested' }];

const answer = (files: Record<string, unknown[]>, end = ' END 0 0') => (cmd: string) => {
  const nonce = /N='(act-[a-z0-9]+)'/.exec(cmd)![1];
  const body = Object.entries(files).map(([f, lines]) => `\n${nonce} FILE 10 ${f}\n${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`).join('');
  return Promise.resolve({ exitCode: 0, stdout: `${body}\n${nonce}${end}\n`, stderr: '' });
};
const files = { 'logs/daily/agent-driver-audit.jsonl': [...DRIVER, '{bad'], 'audits/mcp-ingress-audit.jsonl': MCP };

async function show(props: Partial<React.ComponentProps<typeof AgentActivityView>> = {}) {
  const view = render(<AgentActivityView agentFilter={null} reloadKey={0} onRefresh={jest.fn()} {...props} />);
  await act(async () => {});
  return view;
}
const labels = () => screen.queryAllByTestId(/^activity-row-/).map((r) => String(r.props.accessibilityLabel));

beforeEach(() => {
  mockExec.mockReset().mockImplementation(answer(files));
  act(() => {
    selectRunAgent(null);
    useAgentStore.setState({ agents: [{ id: 'daily', name: 'Morning Digest' } as Agent], runHistory: {} });
  });
});

it('lists newest first with who, what, a worded outcome and the reason', async () => {
  await show();
  expect(mockExec).toHaveBeenCalledTimes(1);
  const rows = labels();
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain('MCP client aaaaaaaa, Create or change an agent over MCP, Asked, Waiting for your answer');
  expect(rows[1]).toContain('Morning Digest, Command, Denied, STOP-ALL was on');
  expect(rows[2]).toContain('Allowed');
  expect(screen.getByText('Denied')).toBeTruthy();
  expect(screen.getByText('Lines that could not be read: 1')).toBeTruthy();
});

it('filters by outcome and by agent', async () => {
  await show();
  fireEvent.press(screen.getByTestId('activity-chip-denied'));
  expect(labels()).toHaveLength(1);
  fireEvent.press(screen.getByTestId('activity-chip-approvals'));
  expect(labels()[0]).toContain('Asked');
  act(() => { fireEvent.press(screen.getByTestId('activity-chip-agent-daily')); });
  expect(getSelectedRunAgentId()).toBe('daily');
});

it('a tap shows the details as plain text', async () => {
  await show({ agentFilter: 'daily' });
  expect(labels()).toHaveLength(2);
  const row = screen.getAllByTestId(/^activity-row-/)[0];
  fireEvent.press(row);
  expect(screen.getByText('Reason code: halted')).toBeTruthy();
  expect(screen.getByText('Folder: /w')).toBeTruthy();
  expect(screen.getByText('File: logs/daily/agent-driver-audit.jsonl')).toBeTruthy();
  expect(screen.getByText('Command: https://evil.example').props.onPress).toBeUndefined();
});

it('empty, error and a kept list after a failed refresh are told apart', async () => {
  mockExec.mockImplementation(answer({}));
  const first = await show();
  expect(screen.getByText('Nothing recorded yet')).toBeTruthy();
  first.unmount();

  mockExec.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'timeout' });
  const second = await show();
  expect(screen.getByText('The activity log could not be read')).toBeTruthy();
  second.unmount();

  mockExec.mockImplementation(answer(files, ' END 2 1'));
  const third = await show();
  expect(screen.getByText(/Older entries are not shown/)).toBeTruthy();
  expect(screen.getByText('Files that could not be opened: 1')).toBeTruthy();
  mockExec.mockRejectedValue(new Error('x'));
  third.rerender(<AgentActivityView agentFilter={null} reloadKey={1} onRefresh={jest.fn()} />);
  await act(async () => {});
  expect(labels()).toHaveLength(3);
  expect(screen.getByText(/The last refresh failed/)).toBeTruthy();
});
