import * as fs from 'fs';
import * as path from 'path';

const JNI = path.join(__dirname, '../modules/terminal-emulator/android/src/main/jni');

// ART's sigaction() wrapper logs a stack trace when SIGSEGV goes back to SIG_DFL.
// In a freshly forked child that can deadlock before exec and block the exec queue.
describe('forked app children never reset SIGSEGV through sigaction', () => {
  it.each(['shelly-exec.c', 'shelly-pty.c'])('%s skips SIGSEGV', (file) => {
    const source = fs.readFileSync(path.join(JNI, file), 'utf8');
    const child = source.slice(source.indexOf('/* ============ CHILD ============ */'));
    expect(child).toMatch(/for \(int s = 1; s < \w+; s\+\+\) \{\s*if \(s == SIGSEGV\) continue;\s*sigaction\(s, &sa, NULL\);/);
    expect(source.match(/sigaction\(s, &sa, NULL\)/g)).toHaveLength(1);
  });
});
