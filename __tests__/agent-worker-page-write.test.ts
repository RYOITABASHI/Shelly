// A worker writing an ordinary page must not look like an attack on ~/.shelly/agents
// (device check 2026-12-28), and the ways into that folder must stay refused.
import { decideAutoAnswer, parseAutonomyPolicy } from '@/lib/agent-policy';
import { touchesProtectedPolicyFiles } from '@/lib/agent-boundary-policy';

const HOME = '/data/user/0/dev.shelly.terminal/files/home';
const policy = parseAutonomyPolicy({ level: 'L2', unattended: true }, `${HOME}/hello`);
const answer = (c: string) => decideAutoAnswer(c, policy).answer;
const write = (body: string, target = 'profile.html') => `cat > ${target} <<'EOF'\n${body}\nEOF`;

const PAGE = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>自己紹介</title>
<style>
/* card */
*{box-sizing:border-box}body{font:16px/1.6 sans-serif;margin:0}
.card{max-width:40rem;padding:1.5rem}
@media (max-width:600px){.card{padding:1rem}}
</style></head><body><main class="card"><h1>はじめまして</h1><p>I'm here.</p></main></body></html>`;

describe('writing an ordinary page', () => {
  it.each([
    write(PAGE),
    write(PAGE, `${HOME}/hello/profile.html`),
    `mkdir -p css && ${write(PAGE)}`,
    `${write(PAGE)}\nls -l profile.html`,
    write('/* a */\nbody{font:16px/1.6 x}', 'style.css'),
    write('<p>Our agents cost $10</p>\n<style>/* a */ b{c:d}</style>'),
    `cat >> profile.html <<'EOF'\n${PAGE}\nEOF`,
    `cat > a.html <<'EOF'\nhi\nEOF \ncat /sdcard/x\nEOF`, // `EOF ` does not end the text
    `cd ${HOME}/hello && ${write(PAGE)}`,
    `cd ~/hello && ${write(PAGE)}\nls -l profile.html 2>&1`,
    `cat > profile.html <<'EOF' && echo ok\n${PAGE}\nEOF`,
    `sh -c "${write('/* a */', 'a.css')}"`,
    write('# 見出し\n\n- [x](/top) `a/b`\n', 'メモ.md'),
    'grep -c . README.md', "bash -lc 'grep -c . README.md'", 'wc -c sh a.txt', 'tar -c . a.md', 'grep -rc source index.html',
    'bash -lc cat README.md', 'bash -lc wc -c a.html',
    'cp source index.html', 'git add source a.md', 'git commit -m "Add source index.html"', 'echo "Use bash notes.txt"', "grep -n 'sh notes.txt' x",
    `tee profile.html <<'EOF'\n${PAGE}\nEOF`,
    write(PAGE, '~/hello/profile.html'),
    write(PAGE, '"$HOME/hello/profile.html"'),
    `mkdir -p ~/hello && ${write(PAGE, '~/hello/profile.html')}\nls -l ~/hello/profile.html`,
    `${write(PAGE)}\ngrep -c '</html>' profile.html && echo 'done'`,
    `${write(PAGE)}\ncat profile.html | head -5`,
    `${write(PAGE)}\nsed -n '1,5p' profile.html`,
    `${write(PAGE)}\n${write('/* a */', 'a.css')}\nls`,
    `cat <<'EOF' > profile.html\n${PAGE}\nEOF`,
    `bash -lc "cat > ~/hello/a.css <<'EOF'\n/* a */\nEOF"`,
    write('<a href="/top">a</a> <a href="../b.html">b</a>\ncd ..'),
  ])('is allowed: %s', (c) => expect(answer(c)).toBe('y'));

  it.each([
    ['bash', `bash -lc "cat > profile.html <<'EOF'\n${PAGE.replace(/"/g, '\\"')}\nEOF"`],
    ['sh', `/system/bin/sh -c "cat > a.css <<'EOF'\n/* a */\nEOF"`],
  ])('is not taken for the agents folder: %s', (_n, c) => expect(touchesProtectedPolicyFiles(c)).toBe(false));
});

describe('writes that leave the workspace still ask', () => {
  it.each([
    write('hi', '../a.html'),
    `cat > a.html <<'ls'\nhi\nls\ncat ./".."/".."/secret\nls`,
    `cat > a.html <<'EOF'\nhi\nEOF\ncat ./".."/".."/secret`,
    `cat > a.html <<'EOF'\nhi\nEOF\ncat .?/.?/secret`,
    `tee a.html <<'EOF' run.sh\ncp /sdcard/x .\nEOF`,
    `tee <<'EOF' run.sh > a.html\ncp /sdcard/x .\nEOF`,
    `cat <<'EOF' >a.html 1<>run.sh\ncp /sdcard/x .\nEOF`,
    `cat > 'a.html;b.sh' <<'EOF'\ncp /sdcard/x .\nEOF`,
    `${write('cp /sdcard/x .', 'a.txt')}\ncp a.txt run.sh`,
    `${write('cp /sdcard/x .', 'a.txt')}\nmv a.txt Makefile`,
    `${write('cp /sdcard/x .', 'a.txt')}\nsh a.txt`,
    `${write('cp /sdcard/x .', 'a.txt')}\nls & cat /sdcard/x`,
    `${write('hi', 'a.txt')}\necho $(cat /sdcard/x)`,
    `${write('hi', 'a.txt')}\necho hi > /sdcard/x`,
    write('hi', "'~/hello/a.html'"),
    `/sdcard/evil/bash -lc "${write('hi', 'a.html')}"`,
    `../evil/sh -c "${write('hi', 'a.html')}"`,
    `./bash -lc "${write('<p>/x</p>', 'a.html')}"`,
    `${HOME}/.shelly/agents/sh -c "${write('hi', 'a.html')}"`,
    `/sdcard/evil/bash -lc ${write('hi', 'a.html')}`,
    write('<p>/x</p>', '--a/../../x.html'),
    `mkdir -p --a/../../y && ${write('<p>/x</p>')}`,
    `${write('<p>/x</p>')}\ncat --a/../../secret`,
    `${write('<p>/x</p>')}\ncat "--a/../../secret"`,
    write('<p>/x</p>', '~/hello\u3000x/a.html'),
    `${write('<p>/x</p>')}\ncat ~/hello\u00a0x/s`,
    `cat > a.html <<'EOF'\na\nE\0OF\ncat /sdcard/x\nEOF`,
    `cd ~/other && ${write(PAGE)}`,
    `cat > a.html <<'EOF' && echo /sdcard/x > b\nhi\nEOF`,
    write('execute_process(COMMAND rm -f /sdcard/x)', 'CMakeLists.txt'),
    write('read /sdcard/x', 'AGENTS.md'),
    `${HOME}/hello/bash -lc "${write('<p>/x</p>', 'a.html')}"`,
    write('read /sdcard/x', 'GEMINI.md'), write('read /sdcard/x', '.claude/skills/x/SKILL.md'), write('/sdcard/x', 'requirements.txt'),
    'nohup sh a.txt', 'timeout 5 sh a.txt', 'X=1 sh a.txt', 'busybox ash a.txt', "bash -lc 'sh a.txt'",
    'sh<a.txt', 'bash -o posix a.txt', 'if true; then . ./a.txt; fi', 'command . ./a.txt', '{ . ./a.txt; }',
    'sh a.txt', '. ./a.txt', 'source a.md', 'bash a.html', 'sh < a.txt', 'bash -x "a.txt"', "sh -c '. ./a.txt'",
    write('hi', '/sdcard/a.html'),
    write('hi', '~/other/a.html'),
    write('hi', '~/hello/../a.html'),
    write('hi', '~/.ssh/a.txt'),
    `cd .. && ${write(PAGE)}`,
    `${write(PAGE)}\ncat ../secret.txt`,
    `${write(PAGE)}\ncat ~/.codex/auth.json`,
    `cat /sdcard/x.txt > a.html <<'EOF'\nhi\nEOF`,
    write('all:\n\tcp /sdcard/x .', 'Makefile'),
    write('cp /sdcard/x .', 'run.sh'),
    `tee a.html run.sh <<'EOF'\ncp /sdcard/x .\nEOF`,
    `cat <<'EOF' > a.html > run.sh\ncp /sdcard/x .\nEOF`,
    `cat > a.html <<EOF\n$(cat /sdcard/x)\nEOF`,
    `cat <<'EOF' | sh > a.html\ncat /sdcard/x\nEOF`,
    `bash > a.html <<'EOF'\ncat /sdcard/x\nEOF`,
  ])('is not allowed: %s', (c) => expect(answer(c)).not.toBe('y'));
});

describe('the agents folder stays protected', () => {
  it.each([
    'rm ~/.s*/a*/policy.json',
    'cp x ~/.s*/a*/policy.json',
    "cp x ~/.she''lly/agents/pol*.json",
    `cat > ~/.s*/a*/policy.json <<'EOF'\n{}\nEOF`,
    `cat > ~/.shelly/agents/policy.json <<'EOF'\n{}\nEOF`,
    `cd ~/.s*/agents && cat > policy.json <<'EOF'\n{}\nEOF`,
    `cat > a.txt <<'EOF'\nhi\nEOF\nrm ~/.s*/a*/policy.json`,
    `cat > a.html <<'EOF'\n/* a */\nEOF\ncp a.html ~/.s*/a*/roles.json`,
    `cat > a.sh <<'EOF'\nrm ~/.s*/a*/policy.json\nEOF`,
    `cat > a.sh <<'EOF'\nrm $HOME/.s*/a*/p\nEOF`,
    `awk 'BEGIN{system("rm " ENVIRON["HOME"]"/.s*/a*/pol*")}'`,
    `H=$HOME; trap "rm k\\$IFS$H/.s*/a*/pol* y" EXIT`,
    `H=$HOME;#'\nrm k$IFS$H/.s*/a*/pol*;#'`,
    `cat > run <<'EOF'\nH=$HOME/\nrm k$IFS\${H}.s*/a*/pol*\nEOF`,
    `cat > a.txt <<'EOF'\nrm ~/.shelly/a*/pol*\nEOF`,
    `cat > a.txt <<'EOF'\ncd\ncd .s*\ncd a*\nrm pol*\nEOF`,
    `cat > a.html <<'EOF'\ncd\ncd .s*\ncd a*\nrm pol*\nEOF`,
    `cat > a.txt <<'EOF'\nH=$HOME; S=shelly; P=policy\nrm k$IFS$H/.$S/agents/$P.json\nEOF`,
    `cd ~/.shelly/agents && cat > x.html <<'EOF'\n<p>$10</p>\nEOF`,
    `cat > a.txt <<'EOF'\nrm ~/.{s,}helly/agents/pol*\nEOF`,
    `cat > a.sh <<'EOF'\ncd agents; rm $f\nEOF`,
    `cat > a.sh <<'EOF'\ncd ..; rm .s*/a*/x\nEOF`,
    `bash <<'EOF'\nrm */a*/policy.json\nEOF`,
    `cat <<'EOF' | sh\nrm */a*/policy.json\nEOF`,
    `echo \\" ; rm ~/.s*/a*/p ; echo \\"`,
    `echo x # '\nrm ~/.s*/a*/p\n# '`,
    `sh -c 'rm ~/.s*/a*/p'`,
    `rm ${HOME}/.s*/a*/policy.json`,
    `rm ${HOME}/.sh$x/agen$y/policy.json`,
    `cat > ${HOME}/hello/a.sh <<'EOF'\nrm ${HOME}/.s*/a*/p\nEOF`,
    `cat > ${HOME}/.shelly/agents/x.json <<'EOF'\n{}\nEOF`,
    `eval 'rm ~/.s*/a*/p x'`,
    `cp a "agents/"* x`,
  ])('is refused: %s', (c) => expect(touchesProtectedPolicyFiles(c)).toBe(true));
});

it('judges a very large page quickly', () => {
  const started = Date.now();
  for (const body of ['a{b:c}'.repeat(35000), '~*'.repeat(10000), 'const a = f(x)/2; // y\n'.repeat(8000)]) expect(answer(write(body))).not.toBe('n');
  expect(Date.now() - started).toBeLessThan(12000);
});

describe('reading a page back', () => {
  const wrap = (c: string) => `bash -lc '${c.replace(/'/g, `'\\''`)}'`;
  it.each([
    "rg -n '<title>|viewport|</html>' profile.html",
    "grep -nE '<title>|viewport|</html>' profile.html",
    'rg -n "<h1>|</html>|name=\\"viewport\\"" profile.html',
    "grep -n '<!doctype html>\\|</html>' ~/hello/profile.html",
    "sed -n '1,240p' ~/hello/profile.html",
    "cd ~/hello && sed -n '1,80p' profile.html",
    "wc -c ~/hello/profile.html && grep -c '</html>' ~/hello/profile.html",
    "test -s profile.html && grep -q '</html>' profile.html && printf 'ok\\n'",
    "grep -m 1 -n '/sdcard/x' profile.html | head -n 3",
  ])('is allowed: %s', (command) => {
    expect(answer(command)).toBe('y');
    expect(answer(wrap(command))).toBe('y');
  });
  it.each([
    "grep -n '<p>' /sdcard/x.html", "rg -n '<p>' ../other", "grep -n '<p>' a.html /sdcard/x",
    "grep '-f/sdcard/x' a.html", "grep '-f' /sdcard/x a.html", "grep -f /sdcard/x '<p>' a.html", "grep -e '<p>' /sdcard/x", "grep -n '<p>' -f /sdcard/x",
    "rg --pre '/sdcard/x' p a.html", "rg -f '/sdcard/x' a.html", "rg -L '/sdcard/x' /sdcard", "grep -n '<p>' ~/../x", "grep -n '<p>' ~/other/x.html",
    "grep -n '<p>' $X/a.html", 'grep -n "<p>$(cat /sdcard/x)" a.html', 'grep -n "`cat /sdcard/x`" a.html', "grep -n '<p>' a.html > /sdcard/x",
    "grep -n '<p>' a.html && cp a.html /sdcard/x", "grep -n '<p>' a.html & cat /sdcard/x", "cd ~/other && grep -n '</p>|x' a.html",
    "sed -n '1,9p' ~/.ssh/id_rsa", "/sdcard/evil/bash -lc \"grep -n '</p>|x' a.html\"", "X=/sdcard grep -n '</p>|x' a.html", "sed -n '1w /sdcard/x' a.html",
    "echo '/sdcard/x' | xargs cat", "cp a.html '/sdcard/x'", 'cp a.html "/sdcard/x"', "cat '../x'", "tee '/sdcard/x'",
  ])('still asks or refuses: %s', (command) => {
    expect(answer(command)).not.toBe('y');
    expect(answer(wrap(command))).not.toBe('y');
  });
  it.each([
    "printf -v HOME '\\057sdcard\\057x '; cat $HOME/hello/a.html", "printf -vHOME x; cat ~/hello/a.html", "printf -v PATH '\\57sdcard'; cat a.html", "printf '-v' HOME x; ls",
    `${write('<p>a</p>', 'a.html')}\nprintf -v HOME x\ncat $HOME/hello/a.html`,
  ])('a changed variable still asks: %s', (command) => {
    expect(answer(command)).not.toBe('y');
    expect(answer(wrap(command))).not.toBe('y');
    expect(answer(`bash -lc "${command.replace(/[$"\\`]/g, '\\$&')}"`)).not.toBe('y');
  });
  it.each(["command -v bash && grep -c '</html>' a.html", "which sh; wc -l a.html; grep -c '</p>' a.html", "bash -lc 'ls -la' && bash -c 'wc -c a.html'"])(
    'a shell that runs nothing is no reason to ask: %s', (command) => expect(answer(command)).toBe('y'));
  it('looks into every shell -c, wherever it stands', () => {
    const P = wrap("cat '/sdcard/x'").slice('bash -lc '.length);
    for (const c of [
      `bash -lc ${P} 2>&1`, `bash -lc ${P} | head`, `bash -lc ${P}; ls`, `bash -lc ${P} x`, `ls; bash -lc ${P}`, `cd . && bash -lc ${P}`, `X=1 bash -lc ${P}`,
      `timeout 5 bash -lc ${P}`, `bash --login -c ${P}`, `bash -o pipefail -c ${P}`, `bash -c -o pipefail ${P}`, `bash -lc -- ${P}`, `"bash" -lc ${P}`, `mksh -c ${P}`,
      `bash -ceo pipefail ${P}`, `bash -lceuo pipefail ${P}`, `(bash -lc ${P})`, `bash --rcfile a -c ${P}`, `bash <<< ${P}`,
      `${Array.from({ length: 21 }, (_, n) => `bash -c 'a${n}'`).join('; ')}; bash -lc ${P}`, wrap(wrap(wrap(wrap("cat '/sdcard/x'")))),
      wrap(`bash -lc ${P}`), `ls; ${wrap(`bash -lc ${P}`)}`,
    ]) expect([c, answer(c)]).not.toEqual([c, 'y']);
  });
  it('reads a long line of spaces quickly', () => {
    const started = Date.now();
    answer(`grep -n '<p>' a.html${' '.repeat(3900)}&`);
    answer(`cat ${'a '.repeat(1900)}(`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
