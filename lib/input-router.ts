/**
 * lib/input-router.ts — v2.6
 *
 * Terminal input 4-layer routing parser.
 *
 * Priority:
 *   1. @mention    — @agent / @team / @local / API-backed agents for direct targeting
 *   2. NL + tool   — Natural language containing tool name keywords
 *   3. NL only     — Natural language, handled by the caller
 *   4. Shell cmd   — ls / git status etc → Native shell direct execution
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type RouteTarget = 'local' | 'shell' | 'suggest' | 'gemini' | 'perplexity' | 'cerebras' | 'openrouter' | 'team' | 'agent' | 'codex';

export type InputLayer =
  | 'mention'        // @agent / @local / @perplexity / etc.
  | 'nl_with_tool'   // 自然言語 + ツール名キーワード
  | 'natural'        // 自然言語のみ
  | 'command';       // シェルコマンド → ネイティブシェル直接実行

export interface ParsedInput {
  layer: InputLayer;
  target: RouteTarget;
  /** ツールに渡す実際のプロンプト/コマンド（@mentionプレフィックスを除いた文字列） */
  prompt: string;
  /** 元の入力テキスト */
  raw: string;
}

// ─── @mention パターン ────────────────────────────────────────────────────────

const MENTION_PATTERNS: Array<{ pattern: RegExp; target: RouteTarget; label: string }> = [
  { pattern: /^@local\s*/i,   target: 'local',   label: 'Local LLM' },
  { pattern: /^@llm\s*/i,     target: 'local',   label: 'Local LLM' },
  { pattern: /^@ai\s*/i,      target: 'local',   label: 'Local LLM' },
  { pattern: /^@gemini\s*/i,  target: 'gemini',  label: 'Gemini API' },
  { pattern: /^@perplexity\s*/i, target: 'perplexity', label: 'Perplexity' },
  { pattern: /^@pplx\s*/i,       target: 'perplexity', label: 'Perplexity' },
  { pattern: /^@search\s*/i,     target: 'perplexity', label: 'Perplexity' },
  { pattern: /^@openrouter\s*/i,  target: 'openrouter', label: 'OpenRouter' },
  { pattern: /^@team\s*/i,         target: 'team',        label: 'Team Table' },
  { pattern: /^@table\s*/i,       target: 'team',        label: 'Team Table' },
  { pattern: /^@cerebras\s*/i,    target: 'cerebras',    label: 'Cerebras' },
  { pattern: /^@agent\s*/i,        target: 'agent',       label: 'AI Agent' },
  { pattern: /^@edit\s*/i,         target: 'agent',       label: 'AI Agent' },
  // Not "@codex": that prefix has no handler, and the rest would read "x ...".
  { pattern: /^@code(?!x)\s*/i,         target: 'agent',       label: 'AI Agent' },
];

// ─── 自然言語 + ツール名キーワード ────────────────────────────────────────────

const NL_TOOL_PATTERNS: Array<{ keywords: string[]; target: RouteTarget; label: string }> = [
  {
    keywords: [
      'codexで', 'codexに', 'コデックスで', 'コデックスに',
      'codexを実行', 'コデックスを実行', 'codexを起動', 'コデックスを起動',
      'codex使って', 'コデックス使って', 'codex開いて', 'コデックス開いて',
    ],
    target: 'codex',
    label: 'Codex CLI',
  },
  {
    keywords: ['ローカルllmで', 'local llmで', 'ollamaで', 'ローカルで', 'オフラインで'],
    target: 'local',
    label: 'Local LLM',
  },
  {
    keywords: ['論文を調べて', '論文検索', '論文を検索', 'パープレで', 'perplexityで', 'ウェブ検索', '最新研究', 'リアルタイム検索'],
    target: 'perplexity',
    label: 'Perplexity',
  },
];

// ─── シェルコマンド判定 ────────────────────────────────────────────────────────

/**
 * 入力がシェルコマンドかどうかを判定する。
 * 先頭が既知のコマンド名で始まる場合はシェルコマンドとみなす。
 */
const SHELL_COMMAND_PREFIXES = [
  // ファイル操作
  'ls', 'cd', 'pwd', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'touch', 'cat', 'less',
  'head', 'tail', 'find', 'grep', 'sed', 'awk', 'sort', 'uniq', 'wc', 'diff',
  // テキスト
  'echo', 'printf', 'read', 'tee',
  // プロセス
  'ps', 'kill', 'top', 'htop', 'jobs', 'fg', 'bg', 'nohup',
  // ネットワーク
  'curl', 'wget', 'ping', 'ssh', 'scp', 'nc', 'netstat', 'ifconfig', 'ip',
  // パッケージ
  'apt', 'apt-get', 'pip', 'pip3', 'npm', 'npx', 'yarn', 'pnpm',
  // 開発ツール
  'git', 'node', 'python', 'python3', 'ruby', 'go', 'cargo', 'make', 'cmake',
  'gcc', 'g++', 'clang', 'javac', 'java',
  // AI CLI
  'codex', 'ollama',
  // シェル制御
  'clear', 'history', 'which', 'whereis', 'type', 'alias', 'export', 'source',
  'chmod', 'chown', 'chgrp', 'sudo', 'su',
  // アーカイブ
  'tar', 'zip', 'unzip', 'gzip', 'gunzip',
  // その他
  'date', 'time', 'sleep', 'watch', 'xargs', 'env', 'printenv', 'set',
  'df', 'du', 'free', 'uname', 'whoami', 'id', 'hostname',
  // ターミナル制御
  'tmux', 'screen', 'vim', 'vi', 'nano', 'emacs',
];

/**
 * パイプ・リダイレクト・セミコロンなどのシェル構文を含む場合はコマンドとみなす
 */
const SHELL_SYNTAX_PATTERN = /[|>&;$`\\]|\d+>/;

/**
 * 相対/絶対パスで始まる場合はコマンドとみなす
 */
const PATH_COMMAND_PATTERN = /^[./~]/;

export function isShellCommand(input: string): boolean {
  const trimmed = input.trim();

  // パス形式
  if (PATH_COMMAND_PATTERN.test(trimmed)) return true;

  // シェル構文
  if (SHELL_SYNTAX_PATTERN.test(trimmed)) return true;

  // 既知コマンドプレフィックス
  const firstWord = trimmed.split(/\s+/)[0].toLowerCase();
  if (SHELL_COMMAND_PREFIXES.includes(firstWord)) return true;

  return false;
}

// ─── 軽量タスク判定（API不要、シェル直送） ───────────────────────────────────

type LightweightMatch = { command: string; label: string };

const LIGHTWEIGHT_PATTERNS: Array<{ pattern: RegExp; command: string; label: string; hasCaptureGroup?: boolean }> = [
  { pattern: /^(?:ファイル一覧|ファイルを?見せて|ファイルを?表示|フォルダの中身|list files)/i, command: 'ls -la', label: 'ls -la' },
  { pattern: /^(?:今どこ|現在の?ディレクトリ|カレントディレクトリ|current dir|where am i)/i, command: 'pwd', label: 'pwd' },
  { pattern: /^(?:ディスク容量|ディスク使用|空き容量|disk space|storage)/i, command: 'df -h', label: 'df -h' },
  { pattern: /^(?:メモリ|RAM|memory usage)/i, command: 'free -h 2>/dev/null || cat /proc/meminfo | head -5', label: 'memory check' },
  { pattern: /^(?:日時|今何時|日付|date|time now)/i, command: 'date', label: 'date' },
  { pattern: /^(?:自分は?誰|ユーザー名|whoami|who am i)/i, command: 'whoami', label: 'whoami' },
  { pattern: /^(?:OS情報|システム情報|uname|system info)/i, command: 'uname -a', label: 'uname -a' },
  { pattern: /^(?:プロセス一覧|実行中|running processes)/i, command: 'ps aux 2>/dev/null || ps', label: 'ps' },
  { pattern: /^(?:環境変数|env vars|printenv)/i, command: 'printenv | head -30', label: 'printenv' },
  { pattern: /^(?:IP.*アドレス|ipアドレス|ip address|my ip)/i, command: 'ip addr show 2>/dev/null || ifconfig 2>/dev/null || echo "ip command not found"', label: 'ip addr' },
  // Package management (npm for npm packages, guidance for system packages)
  { pattern: /^(?:パッケージ|package|npm)(?:を|)(?:更新|アップデート|update)/i, command: 'npm update -g', label: 'npm update' },
  // A sentence ("install react and run tests") is not a package list.
  { pattern: /^(?:(?:install|インストール)\s+)(?!.*\b(?:and|then|the|my)\b)([a-z0-9@\-._\/+\s]+)/i, command: 'npm install $1', label: 'npm install', hasCaptureGroup: true },
  { pattern: /^(?:(?:remove|削除|アンインストール)\s+)(?!.*\b(?:and|then|the|my)\b)([a-z0-9@\-._\/+\s]+)/i, command: 'npm uninstall $1', label: 'npm uninstall', hasCaptureGroup: true },
];

/** Shell-safe character set for package names / search terms */
const SAFE_CAPTURE_PATTERN = /^[a-zA-Z0-9._@/+ -]+$/;

function matchLightweightTask(input: string): LightweightMatch | null {
  const trimmed = input.trim();
  for (const { pattern, command, label, hasCaptureGroup } of LIGHTWEIGHT_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (match) {
      if (hasCaptureGroup && match[1]) {
        const captured = match[1].trim();
        // Reject (not strip) inputs containing shell metacharacters
        if (!captured || !SAFE_CAPTURE_PATTERN.test(captured)) return null;
        return { command: command.replace('$1', captured), label };
      }
      return { command, label };
    }
  }
  return null;
}

// ─── メインパーサー ───────────────────────────────────────────────────────────

/**
 * ユーザー入力を解析し、ルーティング情報を返す。
 *
 * 優先順位:
 *   1. @mention
 *   2. 自然言語 + ツール名
 *   3. 自然言語のみ
 *   4. シェルコマンド
 */
export function parseInput(input: string): ParsedInput {
  const trimmed = input.trim();

  // ── 1. @mention ──────────────────────────────────────────────────────────────
  for (const { pattern, target } of MENTION_PATTERNS) {
    if (pattern.test(trimmed)) {
      const prompt = trimmed.replace(pattern, '').trim();
      return {
        layer: 'mention',
        target,
        prompt,
        raw: trimmed,
      };
    }
  }

  // ── 2. 自然言語 + ツール名 ────────────────────────────────────────────────────
  const lower = trimmed.toLowerCase();
  for (const { keywords, target } of NL_TOOL_PATTERNS) {
    if (keywords.some((k) => lower.includes(k))) {
      return {
        layer: 'nl_with_tool',
        target,
        prompt: trimmed,
        raw: trimmed,
      };
    }
  }

  // ── 4. シェルコマンド（自然言語判定より先に実行） ──────────────────────────
  if (isShellCommand(trimmed)) {
    return {
      layer: 'command',
      target: 'shell',
      prompt: trimmed,
      raw: trimmed,
    };
  }

  // ── 4.5 軽量タスク → API不要、シェルコマンドに変換して直送 ─────────────────
  const shellShortcut = matchLightweightTask(trimmed);
  if (shellShortcut) {
    return {
      layer: 'command',
      target: 'shell',
      prompt: shellShortcut.command,
      raw: trimmed,
    };
  }

  // ── 3. 自然言語のみ ─────────────────────────────────────────────
  return {
    layer: 'natural',
    target: 'suggest',
    prompt: trimmed,
    raw: trimmed,
  };
}
