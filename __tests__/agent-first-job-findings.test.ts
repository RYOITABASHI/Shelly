import { classifyProposedCommand } from '@/lib/agent-boundary-policy';
import { detectToolPinnedSteps } from '@/lib/agent-orchestration';
import { humanizeAgentSchedule } from '@/lib/agent-plan-summary';
import { stopMessageKey } from '@/lib/agent-stop-message';
import { parseAgentNL } from '@/lib/agent-nl-parser';

const HOME = '/data/user/0/dev.shelly.terminal/files/home';
const decide = (command: string, level: 'L1' | 'L2' | 'L3' = 'L2') =>
  classifyProposedCommand(command, { workspaceRoot: `${HOME}/hello`, level }).decision;

describe('a worker can read back the file it wrote', () => {
  it.each([
    "grep -c '</html>' about.html",
    "test -f about.html && grep -q '</html>' about.html && printf 'OK\\n'",
    "sed -n '/<title>/p' about.html",
    'cat ~/hello/about.html',
    'cat "$HOME/hello/about.html"',
    "ls -l ~/hello && head -20 ~/hello/about.html",
    "grep -c '</html>' ~/hello/about.html",
  ])('allows %s', (c) => expect(decide(c)).toBe('allow'));

  it.each([
    'cat ~/.bashrc', 'cat ~/hello/../.bashrc', "cat '$HOME/hello/../../../x'", 'cat ~/hello-other/a', 'cat ~', 'ls $HOME',
    'cat ~/.codex/auth.json', 'cat $HOMEX/hello/a', 'cat ~root/hello/a',
    'cat ~/hello/".."/.bashrc', 'cat ~/hello/"../.bashrc"', "cat ~/hello/''../.bashrc", "cat $HOME/hello/'..'/x", 'cat ~/hello/.$Q./.bashrc', 'cat ~/hello/.?/.bashrc', 'cat ~/hello/.*/a', 'cat ~/hello/.[.]/a',
    'grep -r . ~/hello/".."', 'cat ~/hello/".."/.co"dex"/auth.json', 'find ~/hello/".." -name x -delete', 'git diff --output ~/hello/".."/bin/x',
    'find ~/hello -delete', 'find ~/hello -exec touch pwn +', 'less +!id ~/hello/a', 'rg --pre sh x ~/hello',
    'cat x/".."/".."/a', 'cat .$Q./.bashrc', 'cat .?/.bashrc', 'cat .\\./a', 'cat a/.[.]/../x', 'cat ".."/a', 'cat {..,a}/b', 'cat .{.,a}/b', 'cat {/etc/hosts,a}', 'cat {~/x,a}', 'cat {../x,a}', 'cat .[.a]/.bashrc', 'cat .[!a]/x', 'cat .[[:punct:]]/x', 'cat .@(.)/x', 'cat {.,{.,a}}./x',
    `bash -c -l 'cat .?/x'`, `bash -c -- 'cat .?/x'`, `bash -lc 'cat '"'"'..'"'"'/x'`, 'bash -lc cat\\ .?/x', "busybox ash -c 'cat .?/x'",
    'cat a\u00a0# .?/x', 'cat a\r# .?/x', "(# '\ncat .?/x\n# '\n)", "(true)# '\ncat .?/x # '", 'cat ./${x:-..}/x', 'x=..; cat ./$x/x', 'x=.; cat a/$x$x/x',
    `bash -lc 'cat x/".."/".."/a'`, `sh -c "cat .?/x"`, 'cat a # \'\ncat .?/x # \'', "cat <<E\n'\nE\ncat .?/x\ncat <<E\n'\nE", 'echo "$(cat .?/x)"', "cat $'\\056\\056'/x",
    "sed -n '/sdcard/p' -e p", "sed -n '/sdcard/p' -i -e d", "sed -n '/sdcard/p' -f a.sed", "sed -n '/sdcard/p' a \"-e\" p", "sed -n '/sdcard/p' {-e,p}",
    'HOME=/sdcard; cat ~/hello/a', 'cat a\nHOME=/sdcard\ncat ~/hello/a', 'export HOME=/sdcard && cat ~/hello/a', 'cat $(HOME=/ ; cat ~/hello/a)',
    'echo x > ~/hello/a', 'cp a ~/hello/b', 'rm ~/hello/a',
    'cat </html>', "cat '</html>/x'", "cat '</data>' x", "echo 'a '</html>' /sdcard/x'", "grep '</html>' /sdcard/a",
    "cat '/etc/p'", "cat sed -n '/etc/p'", "sed -n '/a/w' /sdcard/x", "sed -n '/x/p' /sdcard/a", "sed -n '/data/local/p' a",
  ])('still asks for %j', (c) => expect(decide(c)).not.toBe('allow'));

  it.each(['cat *.html', 'ls src/*.ts', 'ls src/*/', 'ls src/*.{ts,tsx}', 'mkdir -p src/{a,b}/c', 'cat ??/a', 'ls out/?', 'ls .??*/', 'ls -d .[!.]*/',
    "sed 's/.*/x/' a.txt", "sed -n 's/.*/&/p' a.txt", "sed 's/[.]/-/g' a.txt", "sed 's/[{}]//g' a.json", "sed 's/\\[//g' a.txt", "sed 's/\\.\\./-/g' a.txt", "sed -E 's/^(.*)\\/.*/\\1/' a",
    'grep -rn "foo/.*/bar" src', "grep -n \"src/[^/]*/x\" f", 'grep -c "{/" a.css', 'rg "a/.*" src', "find . -not -path '*/.*'", "find . -path './.*' -prune -o -print", "find . -regex '.*/[a-z].*'",
    "bash -lc \"sed 's/.*/x/' a.txt\"", "bash -lc 'sed '\\''s/../x/'\\'' a.txt'", 'for f in a b; do cat src/$f/x.ts; done', 'D=src; ls src/${D}/a', "bash -lc 'grep -rn \"foo/.*/bar\" src'", 'cat src/$NAME.ts', 'cat "a b/c"', 'grep -rn "a/b" src', "ls .github/*", "grep -n 'x' a/b?.ts", 'cat .env.example'])(
    'adds no question for %s', (c) => expect(decide(c)).toBe('allow'));

  it('answers a very long word at once', () => {
    const started = Date.now();
    for (const c of [`grep @(${'.'.repeat(50000)}`, `cat {/${'{'.repeat(50000)}`, `cat a/${'${'.repeat(50000)}`]) expect(decide(c)).not.toBe('allow');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reads a split secret name', () => {
    expect(classifyProposedCommand('cat x/.co"dex"/auth.json', { workspaceRoot: `${HOME}/hello`, level: 'L2' }).signals).toContain('secret-read');
  });

  it('keeps the strictest level closed for the rest of the home', () => {
    expect(decide('cat ~/.ssh/id_rsa', 'L3')).toBe('deny');
    expect(decide('cat ~/hello/a', 'L3')).toBe('allow');
  });
});

describe('commas inside one piece of work', () => {
  const steps = (t: string) => detectToolPinnedSteps(t)?.map((s) => s.instruction) ?? null;
  it('keeps the story request as one Codex job', () => {
    const d = parseAgentNL('1分後に、Codexで ~/hello/story.html に全10章、1章1000字以上の長い物語のページを、1章ずつ書き足しながら作って');
    expect(d.orchestrationSteps ?? null).toBeNull();
    expect(d.prompt).toContain('全10章');
    expect(d.prompt).toContain('1章ずつ書き足しながら作って');
  });
  it('joins an object or an amount to its verb', () => {
    expect(steps('Codexで長い物語のページを、1章ずつ作って、ローカルLLMで要約して')).toEqual(['長い物語のページを1章ずつ作って', '要約して']);
    expect(steps('Use Codex to write story.html with 10 chapters, each over 1000 words')).toBeNull();
  });
  it.each([
    ['パープレで、最新ニュースを、ローカルLLMで要約して', 2],
    ['Codexで、ログインページを、Claude Codeでレビューして', 2],
    ['Codexで記事を、Xに投稿して', 2],
    ['Use Perplexity to collect papers, each day post to X', 2],
    ['Use Codex to write a story, adding it to Obsidian, notify me', 3],
    ['Codexで記事を、同時に春について書いて、夏について書いて、最後にまとめて', 4],
    ['同時に、ローカルLLMで春の詩を、夏の詩を、秋の詩を書いて、最後に3つをまとめて', 4],
    ['並行して、Codexでログイン画面を、設定画面を、一覧画面を作って、最後にClaude Codeでレビューして', 4],
  ] as const)('does not merge %s', (text, n) => expect(steps(text)).toHaveLength(n));
  it('does not swallow a sequencing word', () => {
    expect(steps('ローカルLLMで詩を書いて、全5行、その後、Xに投稿して')).not.toContain('全5行、その後');
    expect(steps('ローカルLLMで春の詩を、その後、夏の詩を書いて、通知して')).not.toContain('春の詩をその後');
  });
  it('keeps the tool on the whole job when amounts follow it', () => {
    expect(steps('Codexで全10章、1章1000字以上、長い物語を作って')).toBeNull();
  });
  it('leaves real steps apart', () => {
    expect(steps('パープレで論文を集めて、ローカルLLMで要約して、Xに投稿して')).toHaveLength(3);
    expect(steps('ローカルLLMで記事を書いて、タイトルを3案、Xに投稿して')).toHaveLength(3);
    expect(steps('Codexで論文を調査、ローカルLLMで要約')).toHaveLength(2);
    expect(steps('Codexで詩を。ローカルLLMで要約して')).toHaveLength(2);
  });
});

describe('a one-time job stopped midway', () => {
  const now = new Date(2026, 11, 28, 15, 0).getTime();
  const at = new Date(2026, 11, 28, 14, 20).getTime();
  const agent = { schedule: `@once ${at}`, enabled: false, lastRun: at, oneShotStatus: 'done' as const };
  const stopped = { timestamp: at + 1000, status: 'skipped' as const, outputPreview: 'All agents are stopped (global kill-switch is on).' };
  const ok = { timestamp: at + 1000, status: 'success' as const, outputPreview: 'ok' };
  it('is not shown as done', () => {
    expect(humanizeAgentSchedule(agent, 'ja', now, [stopped])).toBe('途中で停止（今日 14:20）');
    expect(humanizeAgentSchedule(agent, 'en', now, [stopped])).toBe('Stopped midway (today 14:20)');
    expect(humanizeAgentSchedule(agent, 'ja', now, [ok, { ...stopped, timestamp: at + 9000 }])).toBe('完了 · 1回実行済み（今日 14:20）');
    expect(humanizeAgentSchedule(agent, 'ja', now, [stopped, { ...ok, timestamp: at + 9000 }])).toBe('途中で停止（今日 14:20）');
  });
  it('translates only a whole stop line of a skipped run', () => {
    expect(stopMessageKey(stopped)).toBe('agentplan.stopped_all');
    expect(stopMessageKey({ ...stopped, status: 'success' })).toBeNull();
    expect(stopMessageKey({ status: 'skipped', outputPreview: 'declined' })).toBeNull();
  });
});
