/**
 * Chat diffs and the Preview file viewer are read-only: a diff can only be
 * copied, and each file type goes to its own renderer without any write.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@/modules/terminal-emulator/src/TerminalEmulatorModule', () => ({
  __esModule: true,
  default: { addListener: jest.fn(() => ({ remove: jest.fn() })) },
}));
jest.mock('@/lib/sounds', () => ({ playSound: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('@/lib/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const mockFiles: Record<string, string> = {};
const mockRun = jest.fn(async (cmd: string) => {
  const path = Object.keys(mockFiles).find((p) => cmd.includes(`'${p}'`));
  const stdout = !path ? '' : cmd.startsWith('stat') ? String(mockFiles[path].length) : mockFiles[path];
  return { exitCode: 0, stdout, stderr: '' };
});
jest.mock('@/hooks/use-native-exec', () => ({
  useNativeExec: () => ({ runRawCommand: mockRun }),
}));
jest.mock('@/components/preview/renderers/HtmlRenderer', () => ({ HtmlRenderer: 'HtmlRenderer' }));
jest.mock('@/components/preview/renderers/ImageRenderer', () => ({ ImageRenderer: 'ImageRenderer' }));
jest.mock('@/components/preview/renderers/JsonTreeRenderer', () => ({ JsonTreeRenderer: 'JsonTreeRenderer' }));
jest.mock('@/components/preview/renderers/CsvTableRenderer', () => ({ CsvTableRenderer: 'CsvTableRenderer' }));
jest.mock('@/components/preview/renderers/PdfRenderer', () => ({ PdfRenderer: 'PdfRenderer' }));
jest.mock('@/components/preview/renderers/CodeRenderer', () => ({ CodeRenderer: 'CodeRenderer' }));
jest.mock('@/components/preview/renderers/MarkdownRenderer', () => ({ MarkdownRenderer: 'MarkdownRenderer' }));
jest.mock('@/components/preview/renderers/PlainTextRenderer', () => ({ PlainTextRenderer: 'PlainTextRenderer' }));

import React from 'react';
import { ToastAndroid } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import InlineDiff from '@/components/panes/InlineDiff';
import { FileContent } from '@/components/preview/FileContent';

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockFiles)) delete mockFiles[k];
});

describe('InlineDiff', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-old line\n+new line';

  it('shows the diff with a copy button and no accept / reject', async () => {
    jest.spyOn(ToastAndroid, 'show').mockImplementation(() => {});
    const screen = render(<InlineDiff content={`Intro\n\`\`\`diff\n${diff}\n\`\`\``} />);
    expect(screen.getByText('+new line')).toBeTruthy();
    expect(screen.queryByText(/accept|reject/i)).toBeNull();

    await act(async () => { fireEvent.press(screen.getByLabelText('code_block.copy_a11y')); });
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(diff);
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('FileContent', () => {
  it.each([
    ['/w/a.ts', 'const a = 1;', 'CodeRenderer'],
    ['/w/a.json', '{"a":1}', 'JsonTreeRenderer'],
    ['/w/a.jsonl', '{"a":1}\n{"a":2}', 'CodeRenderer'],
    ['/w/a.csv', 'a,b', 'CsvTableRenderer'],
    ['/w/a.html', '<p>a</p>', 'HtmlRenderer'],
    ['/w/a.md', '# a', 'MarkdownRenderer'],
    ['/w/a.png', 'AAAA', 'ImageRenderer'],
    ['/w/LICENSE', 'text', 'PlainTextRenderer'],
  ])('renders %s with its own renderer, reading only', async (path, content, renderer) => {
    mockFiles[path] = content;
    const screen = render(<FileContent path={path} />);
    await waitFor(() => expect(screen.UNSAFE_queryAllByType(renderer as never)).toHaveLength(1));
    for (const [cmd] of mockRun.mock.calls) expect(cmd).toMatch(/^(stat -c %s|cat|base64) '/);
  });

  it('hands a PDF to its renderer without reading it', () => {
    const screen = render(<FileContent path="/w/a.pdf" />);
    expect(screen.UNSAFE_queryAllByType('PdfRenderer' as never)).toHaveLength(1);
    expect(mockRun).not.toHaveBeenCalled();
  });
});
