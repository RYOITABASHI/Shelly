// McpPipelineConfigPrepareTest reads the same rule table for the native side.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  preparePipelineConfig,
  type PipelineConfigReader,
  type PipelineConfigSnapshot,
  type PreparePipelineConfigInput,
} from '@/lib/mcp-pipeline-config-prepare';

type Case = {
  name: string;
  args: Record<string, unknown>;
  staged: string;
  current: string | null;
  expect: { code: string } | { snapshot: PipelineConfigSnapshot };
};

const fixture = JSON.parse(readFileSync(
  join(__dirname, 'fixtures', 'mcp-pipeline-config-prepare-cases.json'), 'utf8',
)) as Pick<PreparePipelineConfigInput, 'home' | 'resultDeadlineMs'> & {
  settings: ReturnType<PreparePipelineConfigInput['getSettings']>;
  texts: Record<string, string | { text: string; padToBytes: number }>;
  cases: Case[];
};

function readText(key: string): string {
  const source = fixture.texts[key];
  if (typeof source === 'string') return source;
  return source.text + ' '.repeat(source.padToBytes - Buffer.byteLength(source.text));
}

describe('shared pipeline config prepare rule table', () => {
  it.each(fixture.cases.map((entry) => [entry.name, entry] as const))('%s', async (_name, entry) => {
    const readConfig: PipelineConfigReader = async (_path, _parentCheck, staged) => {
      const textKey = staged ? entry.staged : entry.current;
      if (textKey === null) return { sha256: null, text: null };
      const text = readText(textKey);
      const bytes = Buffer.from(text, 'utf8');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      // Model the production reader's byte and digest checks on the fixture bytes.
      if (staged && bytes.length !== staged.bytes) return { error: 'size_mismatch' };
      if (staged && sha256 !== staged.sha256) return { error: 'digest_mismatch' };
      return { sha256, text };
    };
    const actual = await preparePipelineConfig({
      args: entry.args,
      home: fixture.home,
      resultDeadlineMs: fixture.resultDeadlineMs,
      getSettings: () => fixture.settings,
      checks: { isRevoked: () => false, isExpired: () => false },
      readConfig,
    });
    if ('code' in entry.expect) {
      expect(actual).toMatchObject({ ok: false, code: entry.expect.code });
    } else {
      // Compare the serializable snapshot that can be sealed and passed between runtimes.
      expect(JSON.parse(JSON.stringify(actual))).toEqual({ ok: true, snapshot: entry.expect.snapshot });
    }
  });
});
