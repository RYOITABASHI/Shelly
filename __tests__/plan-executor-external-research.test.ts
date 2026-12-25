jest.mock('@/lib/home-path', () => ({
  getHomePath: () => '/home/shelly-test',
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { normalizeSteps } from '@/lib/agent-orchestration';
import { articlePipelineConfigError, buildArticlePipeline, type ArticlePipelineConfig } from '@/lib/agent-pipeline-presets';
import { buildAgentPlanSpec, PLAN_SPEC_KIND, PLAN_SPEC_SCHEMA_VERSION, validateAgentPlanSpec } from '@/lib/agent-plan-spec';
import type { Agent } from '@/store/types';
import { EXAMPLE_CONFIGS } from './fixtures/article-pipeline-config';

// Executor v87: an article whose research is a file another tool writes. The
// real executor with a fake CLI driver for the writers and a fake broker that
// records every model request, so "no paid call" is what the broker saw.

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts', 'shelly-plan-executor.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const executor = require(script);

const AGENT_ID = 'agent-external-research';
const CODEX = { type: 'cli', cli: 'codex', textOnly: true } as const;
const EXTERNAL = { type: 'external' } as const;
const NOTES = 'Main study: the figure was 42% [1].\n\n## Sources\n[1] Paper A — https://example.org/paper-a';
const ARTICLE = '# A title\n\nThe body says 42% [1].\n\nA second paragraph.';
const ENGINES = { research: EXTERNAL, write: CODEX, review: CODEX, agent: { type: 'groq' } };

const config = (over: Record<string, unknown> = {}): ArticlePipelineConfig =>
  ({ ...EXAMPLE_CONFIGS['example-a'], engines: ENGINES, ...over }) as ArticlePipelineConfig;
const withEngines = (over: Record<string, unknown>) => config({ engines: { ...ENGINES, ...over } });

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const outputDir = (home: string) => path.join(home, 'vault', 'Drafts');
// The executor matches a pipeline to its agent by a rooted POSIX folder.
const itPosix = process.platform === 'win32' ? it.skip : it;

const homes: string[] = [];
afterEach(() => {
  while (homes.length) fs.rmSync(homes.pop() as string, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-external-research-')));
  homes.push(dir);
  return dir;
}

function planFor(home: string, source: ArticlePipelineConfig, over: Record<string, unknown> = {}): any {
  const preset = buildArticlePipeline(source);
  const policy = { level: 'L2', workspaceRoot: home, secretPaths: [], policyPath: '.shelly/agents/policy.json', denyPatterns: [], allowPatterns: [], unattended: true };
  return {
    kind: PLAN_SPEC_KIND,
    schemaVersion: PLAN_SPEC_SCHEMA_VERSION,
    generatedAt: 1,
    agent: { id: AGENT_ID, name: preset.name, autonomous: false, autonomyLevel: 'L2' },
    prompt: preset.prompt,
    tool: { label: 'Agent tool', ...preset.tool },
    action: { type: 'draft' },
    paths: { home },
    output: { outputDir: outputDir(home), outputNameTemplate: '{date}-x.md', slug: 'x', useGlobalOutput: false, suggestedRoots: [] },
    limits: { timeoutSeconds: 30, maxConcurrent: 2 },
    policy,
    routeDecision: { route: 'cloud', toolType: 'groq', toolLabel: 'Groq', guard: 'configured-tool', why: 'test' },
    steps: { list: normalizeSteps(preset.orchestration), budget: { maxSteps: 10, totalTimeoutMs: 30 * 60_000 }, longform: true },
    cliWorker: { cwd: home, policy },
    ...over,
  };
}

const FAKE_DRIVER = `'use strict';
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const get = (flag) => argv[argv.indexOf(flag) + 1];
const prompt = fs.readFileSync(get('--prompt-file'), 'utf8');
const dir = process.env.FAKE_RECORD_DIR;
fs.appendFileSync(path.join(dir, 'driver.jsonl'), JSON.stringify({ prompt }) + '\\n');
const review = prompt.includes('VERDICT: PASS');
fs.writeFileSync(get('--answer-file'), review ? 'VERDICT: PASS' : ${JSON.stringify(ARTICLE)});
`;

interface RunOptions {
  research?: unknown;
  plan?: (home: string) => any;
  pipelineFile?: (home: string) => unknown;
  env?: Record<string, string>;
  overrides?: unknown;
}

async function run(options: RunOptions = {}) {
  const home = tempDir();
  const record = tempDir();
  const out = outputDir(home);
  for (const dir of ['.shelly/agents/plans', '.shelly/tmp', 'vault/Drafts', `.shelly/agents/logs/${AGENT_ID}`]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  // Every model request goes through the broker; this one records and fails it.
  // File actions keep the repository's own fixture broker.
  const broker = path.join(record, 'broker.js');
  fs.writeFileSync(broker, `'use strict';
const a = process.argv.slice(2);
if (a.some((v) => /^https?:/.test(v))) {
  require('fs').appendFileSync(${JSON.stringify(path.join(record, 'http.jsonl'))}, JSON.stringify(a) + '\\n');
  process.exit(1);
}
require(${JSON.stringify(path.join(root, '__tests__', 'fixtures', 'fs-write-broker.js'))});
`);
  const driver = path.join(record, 'driver.js');
  fs.writeFileSync(driver, FAKE_DRIVER);
  if (options.research !== undefined) {
    fs.writeFileSync(path.join(out, '_research.json'), typeof options.research === 'string' ? options.research : JSON.stringify(options.research));
  }
  if (options.pipelineFile) fs.writeFileSync(path.join(home, '.shelly/agents/article-pipelines.json'), JSON.stringify(options.pipelineFile(home)));
  if (options.overrides) fs.writeFileSync(path.join(home, `.shelly/agents/logs/${AGENT_ID}/overrides.json`), JSON.stringify(options.overrides));
  const planFile = path.join(home, `.shelly/agents/plans/plan-agent-${AGENT_ID}.json`);
  fs.writeFileSync(planFile, JSON.stringify(options.plan ? options.plan(home) : planFor(home, config())));
  fs.writeFileSync(path.join(home, '.shelly/agents/.env'), `SHELLY_DEFAULT_REQUIRE_ACTION_APPROVAL='0'\nOBSIDIAN_VAULT_PATH='${path.join(home, 'vault')}'\n`);
  await new Promise<void>((resolve) => {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, FAKE_RECORD_DIR: record, SHELLY_TEST_LONGFORM_RETRY_WAIT_MS: '10', ...options.env };
    delete env.SHELLY_RUN_ORIGIN;
    if (!options.env?.SHELLY_CAP_TAINTED) delete env.SHELLY_CAP_TAINTED;
    const child = spawn(process.execPath, [script, '--plan-file', planFile, '--home', home, '--agent-id', AGENT_ID, '--broker', broker, '--agent-driver', driver, '--unattended', '1'], { env: env as NodeJS.ProcessEnv, stdio: 'ignore' });
    child.on('close', () => resolve());
  });
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const logs = path.join(home, `.shelly/agents/logs/${AGENT_ID}`);
  const log = JSON.parse(fs.readFileSync(path.join(logs, fs.readdirSync(logs).filter((n) => /^\d+\.json$/.test(n)).sort().slice(-1)[0]), 'utf8'));
  const audit = lines(path.join(logs, 'plan-executor-audit.jsonl'));
  return {
    log,
    events: (event: string) => audit.filter((a) => a.event === event),
    requests: lines(path.join(record, 'http.jsonl')),
    prompts: lines(path.join(record, 'driver.jsonl')).map((l) => l.prompt as string),
    drafts: fs.readdirSync(out).filter((n) => n.endsWith('.md')).map((n) => fs.readFileSync(path.join(out, n), 'utf8')),
    notification: lines(path.join(logs, 'native-result-notification.json'))[0],
  };
}

const file = (over: Record<string, unknown> = {}) => ({ version: 1, date: localDay(), text: NOTES, ...over });

describe('the config', () => {
  it('takes external research and builds the step', () => {
    expect(articlePipelineConfigError(config())).toBeNull();
    const steps = normalizeSteps(buildArticlePipeline(config()).orchestration);
    expect(steps[0].tool).toEqual(EXTERNAL);
    expect(buildArticlePipeline(config()).tool).toEqual({ type: 'groq' });
  });

  it('reaches the stored plan as it is, and the executor accepts that plan', () => {
    const preset = buildArticlePipeline(config());
    const spec = buildAgentPlanSpec({
      id: AGENT_ID, name: preset.name, description: '', prompt: preset.prompt, schedule: null,
      ...preset.output, tool: preset.tool, toolPinned: true, action: { type: 'draft' }, orchestration: preset.orchestration,
      enabled: true, createdAt: 1,
    } as unknown as Agent) as any;
    expect(validateAgentPlanSpec(spec)).toMatchObject({ ok: true });
    expect(spec.steps.list[0].tool).toEqual(EXTERNAL);
    expect(executor.isExternalResearchStep(spec, 0)).toBe(true);
    expect(executor.textOnlyPlanRefusal(spec)).toBe('');
    expect(JSON.stringify(spec.toolLadder ?? [])).not.toContain('perplexity');
  });

  it.each<[string, ArticlePipelineConfig]>([
    ['an extra key', withEngines({ research: { type: 'external', model: 'x' } })],
    ['external on write', withEngines({ write: EXTERNAL })],
    ['external on review', withEngines({ review: EXTERNAL })],
    ['external on agent', withEngines({ agent: EXTERNAL })],
    ['no agent engine', withEngines({ agent: undefined })],
    ['Perplexity on write', withEngines({ write: { type: 'perplexity' } })],
    ['Perplexity on review', withEngines({ review: { type: 'perplexity' } })],
    ['Perplexity on agent', withEngines({ agent: { type: 'perplexity' } })],
    ['a Perplexity editor', config({ editor: { type: 'perplexity', rubric: 'Concrete.' } })],
  ])('refuses %s', (_name, bad) => {
    expect(articlePipelineConfigError(bad)).not.toBeNull();
  });
});

describe('externalResearchPlanRefusal', () => {
  it.each<[string, (p: any) => void]>([
    ['the agent tool', (p) => { p.tool = { type: 'external' }; }],
    ['a ladder rung', (p) => { p.toolLadder = [{ type: 'external' }]; }],
    ['the write step', (p) => { p.steps.list[1].tool = { type: 'external' }; }],
    ['an extra key', (p) => { p.steps.list[0].tool = { type: 'external', path: '/etc/passwd' }; }],
    ['a chain that is not long-form', (p) => { delete p.steps.longform; }],
    ['a Perplexity agent tool', (p) => { p.tool = { type: 'perplexity' }; }],
    ['a Perplexity review step', (p) => { p.steps.list[2].tool = { type: 'perplexity' }; }],
  ])('refuses %s', (_name, mutate) => {
    const p = planFor('/h', config());
    expect(executor.externalResearchPlanRefusal(p)).toBe('');
    mutate(p);
    expect(executor.textOnlyPlanRefusal(p)).not.toBe('');
  });
});

describe('a run', () => {
  it('writes the article from the file, with its sources and no model request', async () => {
    const r = await run({ research: file() });
    expect(r.log.status).toBe('success');
    expect(r.events('external_research')).toEqual([expect.objectContaining({ status: 'ok' })]);
    expect(r.prompts[0]).toContain('the figure was 42%');
    expect(r.drafts).toHaveLength(1);
    expect(r.drafts[0]).toContain('https://example.org/paper-a');
    expect(r.requests).toEqual([]);
  }, 60_000);

  it.each<[string, unknown, string]>([
    ['no file', undefined, 'missing'],
    ["yesterday's file", file({ date: localDay(-1) }), 'stale'],
    ['broken JSON', '{"version": 1,', 'not-json'],
    ['another version', file({ version: 2 }), 'invalid'],
    ['no text', file({ text: ' \n ' }), 'empty'],
    ['no source', file({ text: 'Notes with no address at all.' }), 'no-sources'],
    ['too large a file', file({ text: 'x'.repeat(300 * 1024) }), 'too-large'],
  ])('%s: stops before writing, notifies, and calls nothing', async (_name, research, detail) => {
    const r = await run({ research });
    expect(r.log.status).toBe('skipped');
    expect(r.log.outputPreview).toMatch(/^Held \(external-research-missing\): /);
    expect(r.events('article_held')).toEqual([expect.objectContaining({ reason: 'external-research-missing', detail, draftKept: false })]);
    expect(r.notification).toMatchObject({ status: 'skipped', preview: expect.stringMatching(/^Held \(external-research-missing\)/) });
    expect(r.prompts).toEqual([]);
    expect(r.requests).toEqual([]);
    expect(r.drafts).toEqual([]);
  }, 60_000);

  it('a provider override cannot put an engine on the research step', async () => {
    const r = await run({ overrides: { v: 1, steps: { 0: { tool: { type: 'groq' } } } } });
    expect(r.events('provider_override_refused')).toHaveLength(1);
    expect(r.log.outputPreview).toMatch(/^Held \(external-research-missing\)/);
    expect(r.requests).toEqual([]);
  }, 60_000);
});

describe('a plan stored with Perplexity research', () => {
  const stored = withEngines({ research: { type: 'perplexity', model: 'sonar-pro', searchMode: 'academic' } });
  const external = (home: string) => ({ version: 1, pipelines: [config({ outputFolder: outputDir(home) })] });
  const plan = (home: string) => planFor(home, stored);

  it('the harness sees the paid request without the change', async () => {
    const r = await run({ plan });
    expect(JSON.stringify(r.requests)).toContain('api.perplexity.ai');
  }, 60_000);

  itPosix('moves to the file at the next run', async () => {
    const r = await run({ plan, pipelineFile: external, research: file() });
    expect(r.events('article_config_reloaded')).toEqual([expect.objectContaining({ fields: ['engines.research'] })]);
    expect(r.log.status).toBe('success');
    expect(r.requests).toEqual([]);
  }, 60_000);

  itPosix('a tainted run, which reads no tunables, is held rather than paid for', async () => {
    const r = await run({ plan, pipelineFile: external, research: file(), env: { SHELLY_CAP_TAINTED: '1' } });
    expect(r.requests).toEqual([]);
    expect(r.log.outputPreview).toMatch(/^Held \(external-research-missing\)/);
  }, 60_000);

  it('the file never moves an external plan back to an engine', () => {
    const p = planFor('/h', config());
    const back = { version: 1, pipelines: [{ ...stored, outputFolder: p.output.outputDir }] };
    const out = executor.articleConfigOverlay(p, back);
    expect(out.plan.steps.list[0].tool).toEqual(EXTERNAL);
  });
});

describe('a ladder with a Perplexity rung', () => {
  it('skips the rung', () => {
    const p = { ...planFor('/h', config()), toolLadder: [{ type: 'perplexity' }, { type: 'cerebras' }] };
    expect(executor.stepToolCandidates(p).map((t: any) => t.type)).toEqual(['groq', 'cerebras']);
  });
});
