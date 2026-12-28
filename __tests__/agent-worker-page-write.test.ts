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
    `tee profile.html <<'EOF'\n${PAGE}\nEOF`,
    write(PAGE, '~/hello/profile.html'),
    `bash -lc "cat > ~/hello/a.css <<'EOF'\n/* a */\nEOF"`,
    write('<a href="/top">a</a> <a href="../b.html">b</a>\ncd ..'),
  ])('is allowed: %s', (c) => expect(answer(c)).toBe('y'));

  it.each([
    ['bash', `bash -lc "cat > profile.html <<'EOF'\n${PAGE.replace(/"/g, '\\"')}\nEOF"`],
    ['sh', `/system/bin/sh -c "cat > a.css <<'EOF'\n/* a */\nEOF"`],
    ['printf', `printf '%s\\n' '/* note */ body{font:16px/1.6 x}' > style.css`],
    ['a script', write('/* a */\nconst q = `${a[0]}/b`;', 'app.js')],
  ])('is not taken for the agents folder: %s', (_n, c) => expect(touchesProtectedPolicyFiles(c)).toBe(false));
});

describe('writes that leave the workspace still ask', () => {
  it.each([
    write('hi', '../a.html'),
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
