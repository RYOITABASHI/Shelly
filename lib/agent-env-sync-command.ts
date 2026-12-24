function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function dotenvValue(value: string): string {
  const normalized = value.trim().replace(/[\r\n]/g, '');
  return `'${normalized.replace(/'/g, "'\\''")}'`;
}

// Runs in bundled Node. Use the same abstract socket name as AgentEnvWriteLock
// so native migration, staged-key application and Settings cannot interleave.
const rewriteAgentEnv = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const dir = path.join(process.env.HOME, '.shelly', 'agents');

// Match executor assignment recognition when removing stale or shadowing lines.
function assignmentKey(line) {
  const equals = line.indexOf('=');
  return equals < 0 ? '' : line.slice(0, equals).trim().replace(/^export\s+/, '');
}

// Match the broker's decoding of canonical KEY=value lines.
function assignmentValue(line) {
  const value = line.slice(line.indexOf('=') + 1).trim();
  if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") {
    return value.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') {
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return value;
}

function update(changes) {
  const file = path.join(dir, '.env');
  let content = '';
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // A crash can leave a block of NUL bytes in the file. Bash then refuses to
  // source it (or silently ignores what follows), which fails every agent run.
  content = content.split('\0').join('');
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const prefixes = changes.add.map(line => line.slice(0, line.indexOf('=') + 1));
  prefixes.push(...changes.remove.map(key => key + '='));
  const drop = changes.dropWhenChanged;
  const isUrl = line => drop && assignmentKey(line) === drop.key;
  const oldUrls = lines.filter(isUrl);
  const newUrl = drop && changes.add.find(line => line.startsWith(drop.key + '='));
  const dropKey = drop && (
    oldUrls.length !== 1 ||
    !oldUrls[0].startsWith(drop.key + '=') ||
    assignmentValue(oldUrls[0]) !== assignmentValue(newUrl)
  );
  const kept = lines.filter(line => !prefixes.some(prefix => line.startsWith(prefix)) &&
    !isUrl(line) && !(dropKey && assignmentKey(line) === drop.drop));
  const next = kept.concat(changes.add);
  const tmp = path.join(dir, '.env.' + crypto.randomUUID() + '.tmp');
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, next.length ? next.join('\n') + '\n' : '');
      // Without this, a crash after the rename can leave NUL bytes in the file.
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function reportFailure(code) {
  process.stderr.write(code === 75 ? 'Agent settings are busy. Retry the settings save.\n' : 'Could not save agent settings.\n');
  process.exitCode = code;
}

function run() {
  const changes = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
  const lockPath = '\0shelly-agent-env-' + hash;
  let attempts = 0;
  function acquire() {
    const lock = net.createServer(socket => socket.destroy());
    lock.once('error', error => {
      if (error.code !== 'EADDRINUSE') reportFailure(1);
      else if (++attempts >= 20) reportFailure(75);
      else setTimeout(acquire, 50);
    });
    lock.listen(lockPath, () => {
      try { update(changes); } catch (_) { reportFailure(1); }
      finally { lock.close(); }
    });
  }
  acquire();
}

try { run(); } catch (_) { reportFailure(1); }
`;

/** Compose an atomic replace-lines rewrite in the live agent HOME. */
export function buildEnvSyncCommand(
  envUpdates: Array<[string, string]>,
  removeKeys: string[] = [],
  dropWhenChanged?: { key: string; drop: string },
): string {
  const add = envUpdates.map(([key, value]) => `${key}=${dotenvValue(value)}`);
  const payload = {
    add,
    remove: removeKeys,
    dropWhenChanged: envUpdates.some(([key]) => key === dropWhenChanged?.key) ? dropWhenChanged : undefined,
  };
  // Use the same Android launch as AgentRuntime. The native exec preload can
  // corrupt Node's descriptor operations, even though the parent shell needs it.
  return `# agent env settings update\n(\n` +
    `unset LD_PRELOAD\n` +
    `if [ -x /system/bin/linker64 ]; then\n` +
    `  set -- /system/bin/linker64 "\${LD_LIBRARY_PATH%%:*}/node"\n` +
    `else\n  set -- node\nfi\n` +
    `"$@" -e ${shQuote(rewriteAgentEnv)} <<'SHELLY_AGENT_ENV_UPDATES'\n` +
    `${JSON.stringify(payload)}\nSHELLY_AGENT_ENV_UPDATES\n)\n`;
}
