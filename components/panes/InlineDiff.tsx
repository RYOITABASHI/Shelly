/**
 * components/panes/InlineDiff.tsx
 *
 * Renders unified diff blocks from AI message content with syntax highlighting.
 * Read-only: the only action is copying the diff text.
 *
 * Parses:
 *   - ```diff … ``` fenced blocks
 *   - Raw unified diff lines starting with ---, +++, @@
 */

import React, { useCallback, useMemo } from 'react';
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  ToastAndroid,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { MaterialIcons } from '@expo/vector-icons';
import { playSound } from '@/lib/sounds';
import { colors as C } from '@/theme.config';
import { withAlpha } from '@/lib/theme-utils';
import { createThemedStyles } from '@/lib/themed-stylesheet';
import { useTranslation } from '@/lib/i18n';

// ─── Types ────────────────────────────────────────────────────────────────────

export type DiffLine = {
  text: string;
  type: 'add' | 'remove' | 'context' | 'header';
  lineNum?: number;
};

export type DiffHunk = {
  header: string;       // @@ line
  lines: DiffLine[];
};

type Segment =
  | { kind: 'text'; content: string }
  | { kind: 'diff'; hunks: DiffHunk[]; rawBlock: string };

// ─── Parsing ─────────────────────────────────────────────────────────────────

function parseDiffLines(rawLines: string[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let addNum = 0;
  let removeNum = 0;

  for (const raw of rawLines) {
    // Skip file header lines for hunk grouping but add them to current hunk
    if (raw.startsWith('---') || raw.startsWith('+++')) {
      if (current) {
        current.lines.push({ text: raw, type: 'header' });
      }
      continue;
    }

    if (raw.startsWith('@@')) {
      // Start new hunk
      if (current) hunks.push(current);
      // Parse @@ -a,b +c,d @@ to get starting line numbers
      const match = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      removeNum = match ? parseInt(match[1], 10) - 1 : 0;
      addNum = match ? parseInt(match[2], 10) - 1 : 0;
      current = { header: raw, lines: [] };
      continue;
    }

    if (!current) {
      // Lines before first @@ — create an implicit hunk
      current = { header: '', lines: [] };
    }

    if (raw.startsWith('+')) {
      addNum++;
      current.lines.push({ text: raw, type: 'add', lineNum: addNum });
    } else if (raw.startsWith('-')) {
      removeNum++;
      current.lines.push({ text: raw, type: 'remove', lineNum: removeNum });
    } else {
      // Context line (space or empty)
      addNum++;
      removeNum++;
      current.lines.push({ text: raw, type: 'context', lineNum: addNum });
    }
  }

  if (current) hunks.push(current);
  return hunks;
}

function parseContent(content: string): Segment[] {
  const segments: Segment[] = [];
  // Match fenced ```diff ... ``` blocks (multiline)
  const fenceRe = /```diff\s*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(content)) !== null) {
    // Text before this diff block
    if (match.index > lastIndex) {
      const textBefore = content.slice(lastIndex, match.index);
      if (textBefore) segments.push({ kind: 'text', content: textBefore });
    }

    const rawBlock = match[1];
    const lines = rawBlock.split('\n');
    const hunks = parseDiffLines(lines);
    if (hunks.length > 0) {
      segments.push({ kind: 'diff', hunks, rawBlock });
    } else {
      segments.push({ kind: 'text', content: match[0] });
    }

    lastIndex = match.index + match[0].length;
  }

  // Remaining text after last diff block — check for raw unified diff lines
  const remaining = content.slice(lastIndex);
  if (remaining) {
    const rawLines = remaining.split('\n');
    const hasDiffLines = rawLines.some(
      (l) => l.startsWith('@@') || (l.startsWith('---') && rawLines.some((r) => r.startsWith('+++'))),
    );
    if (hasDiffLines) {
      const hunks = parseDiffLines(rawLines);
      if (hunks.length > 0) {
        segments.push({ kind: 'diff', hunks, rawBlock: remaining });
      } else {
        segments.push({ kind: 'text', content: remaining });
      }
    } else {
      segments.push({ kind: 'text', content: remaining });
    }
  }

  return segments;
}

// ─── Line colours ─────────────────────────────────────────────────────────────

// Mock-faithful diff palette — matches the green / red glow the AI pane's
// code proposals use in the design mock.
// Read at render time (live preset palette), not at module load.
const getLineColors = (): Record<DiffLine['type'], { bg: string; fg: string }> => ({
  add:     { bg: C.addBg,                          fg: C.addText }, // green neon
  remove:  { bg: C.errorBg,                        fg: C.errorText }, // red neon
  header:  { bg: withAlpha(C.accentBlue, 0.1),     fg: C.accentBlue }, // blue header
  context: { bg: C.bgSurface,                      fg: C.text2 }, // muted context
});

// ─── DiffLineRow ──────────────────────────────────────────────────────────────

// Per-type text glow so + / - lines read as neon in the mock.
const getLineGlows = (): Record<DiffLine['type'], { textShadowColor: string; textShadowRadius: number }> => ({
  add:     { textShadowColor: withAlpha(C.addText, 0.55),    textShadowRadius: 5 },
  remove:  { textShadowColor: withAlpha(C.errorText, 0.55),  textShadowRadius: 5 },
  header:  { textShadowColor: withAlpha(C.accentBlue, 0.5),  textShadowRadius: 4 },
  context: { textShadowColor: 'transparent',                 textShadowRadius: 0 },
});

const DiffLineRow = React.memo(function DiffLineRow({ line }: { line: DiffLine }) {
  const { bg, fg } = getLineColors()[line.type];
  const glow = getLineGlows()[line.type];
  const gutterNum = line.lineNum != null ? String(line.lineNum).padStart(3, ' ') : '   ';

  return (
    <View style={[rowStyles.row, { backgroundColor: bg }]}>
      <Text style={rowStyles.gutter} selectable={false}>
        {gutterNum}
      </Text>
      <Text
        style={[
          rowStyles.code,
          {
            color: fg,
            textShadowColor: glow.textShadowColor,
            textShadowOffset: { width: 0, height: 0 },
            textShadowRadius: glow.textShadowRadius,
          },
        ]}
        selectable
      >
        {line.text}
      </Text>
    </View>
  );
});

const rowStyles = createThemedStyles(() => ({
  row: {
    flexDirection: 'row',
    paddingVertical: 1,
    paddingHorizontal: 4,
  },
  gutter: {
    width: 30,
    fontSize: 11,
    color: C.text3,
    marginRight: 6,
    textAlign: 'right',
  },
  code: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
}));

// ─── HunkBlock ────────────────────────────────────────────────────────────────

const HunkBlock = React.memo(function HunkBlock({ hunk }: { hunk: DiffHunk }) {
  return (
    <View style={hunkStyles.container}>
      {/* Header line */}
      {hunk.header ? (
        <View style={[hunkStyles.headerRow, { backgroundColor: getLineColors().header.bg }]}>
          <Text style={[hunkStyles.headerText, { color: getLineColors().header.fg }]} selectable>
            {hunk.header}
          </Text>
        </View>
      ) : null}

      {/* Diff lines */}
      {hunk.lines.map((line, i) => (
        <DiffLineRow key={i} line={line} />
      ))}
    </View>
  );
});

const hunkStyles = createThemedStyles(() => ({
  container: {
    marginVertical: 4,
    borderRadius: 6,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.border,
  },
  headerRow: {
    paddingVertical: 3,
    paddingHorizontal: 8,
  },
  headerText: {
    fontSize: 11,
    fontWeight: '700',
  },
}));

// ─── DiffBlock ────────────────────────────────────────────────────────────────

type DiffBlockProps = {
  hunks: DiffHunk[];
  rawBlock: string;
};

function DiffBlock({ hunks, rawBlock }: DiffBlockProps) {
  const { t } = useTranslation();

  const handleCopy = useCallback(async () => {
    await Clipboard.setStringAsync(rawBlock.replace(/\s+$/, ''));
    try { playSound('copy'); } catch {}
    ToastAndroid.show(t('code_block.copied_toast'), ToastAndroid.SHORT);
  }, [rawBlock, t]);

  return (
    <View style={diffBlockStyles.container}>
      <View style={diffBlockStyles.header}>
        <Pressable
          style={diffBlockStyles.copyBtn}
          onPress={handleCopy}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('code_block.copy_a11y')}
        >
          <MaterialIcons name="content-copy" size={12} color={C.text2} />
          <Text style={diffBlockStyles.copyText}>{t('code_block.copy_label')}</Text>
        </Pressable>
      </View>

      {hunks.map((hunk, i) => (
        <HunkBlock key={i} hunk={hunk} />
      ))}
    </View>
  );
}

const diffBlockStyles = createThemedStyles(() => ({
  container: {
    marginVertical: 4,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: C.border,
  },
  copyText: {
    fontSize: 8,
    fontWeight: '700',
    color: C.text2,
    letterSpacing: 0.5,
  },
}));

// ─── InlineDiff (public API) ───────────────────────────────────────────────────

type InlineDiffProps = {
  content: string;
};

/**
 * InlineDiff parses `content` for unified diff blocks (fenced ```diff``` or
 * raw unified diff lines) and renders them with coloured line backgrounds and a
 * copy button. It never writes files.
 *
 * Non-diff text segments are rendered as plain monospace Text nodes.
 */
export default function InlineDiff({ content }: InlineDiffProps) {
  const segments = useMemo(() => parseContent(content), [content]);

  return (
    <ScrollView
      horizontal={false}
      showsVerticalScrollIndicator={false}
      style={inlineStyles.root}
    >
      {segments.map((seg, i) => {
        if (seg.kind === 'text') {
          return seg.content ? (
            <Text key={i} style={inlineStyles.plainText} selectable>
              {seg.content}
            </Text>
          ) : null;
        }
        return <DiffBlock key={i} hunks={seg.hunks} rawBlock={seg.rawBlock} />;
      })}
    </ScrollView>
  );
}

const inlineStyles = createThemedStyles(() => ({
  root: {
    flex: 1,
  },
  plainText: {
    fontSize: 13,
    color: C.text1,
    lineHeight: 18,
  },
}));

// ─── Utility export ──────────────────────────────────────────────────────────

/**
 * Returns true if the string contains a parseable unified diff block.
 * Used by AIPane to decide whether to render InlineDiff vs plain Text.
 */
export function hasDiffContent(content: string): boolean {
  if (/```diff\s*\n[\s\S]*?```/.test(content)) return true;
  const lines = content.split('\n');
  return (
    lines.some((l) => l.startsWith('@@')) &&
    lines.some((l) => l.startsWith('---')) &&
    lines.some((l) => l.startsWith('+++'))
  );
}
