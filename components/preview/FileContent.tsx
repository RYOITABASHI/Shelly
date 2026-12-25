/**
 * components/preview/FileContent.tsx — loads one file and shows it read-only
 * with the renderer for its type. Shared by the Code and Files tabs.
 */
import React, { memo, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useTheme } from '@/hooks/use-theme';
import { useNativeExec } from '@/hooks/use-native-exec';
import {
  detectFileType, detectLanguage, shellEscape, MAX_PREVIEW_SIZE,
} from '@/lib/preview-file-detector';
import { CodeRenderer } from '@/components/preview/renderers/CodeRenderer';
import { MarkdownRenderer } from '@/components/preview/renderers/MarkdownRenderer';
import { ImageRenderer } from '@/components/preview/renderers/ImageRenderer';
import { JsonTreeRenderer } from '@/components/preview/renderers/JsonTreeRenderer';
import { CsvTableRenderer } from '@/components/preview/renderers/CsvTableRenderer';
import { PdfRenderer } from '@/components/preview/renderers/PdfRenderer';
import { PlainTextRenderer } from '@/components/preview/renderers/PlainTextRenderer';
import { HtmlRenderer } from '@/components/preview/renderers/HtmlRenderer';

function isJson(content: string): boolean {
  try { JSON.parse(content); return true; } catch { return false; }
}

type Loaded = { path: string; content: string };

export const FileContent = memo(function FileContent({ path }: { path: string }) {
  const { colors } = useTheme();
  const { runRawCommand } = useNativeExec();
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  const name = path.split('/').pop() || path;
  const type = detectFileType(name);

  useEffect(() => {
    if (type === 'pdf') return; // PdfRenderer only needs the path
    let cancelled = false;
    (async () => {
      let content: string;
      try {
        if (type === 'image') {
          const r = await runRawCommand(`base64 ${shellEscape(path)}`);
          const ext = name.split('.').pop()?.toLowerCase() || 'png';
          content = `data:image/${ext === 'svg' ? 'svg+xml' : ext};base64,${(r.stdout || '').replace(/\s/g, '')}`;
        } else {
          const stat = await runRawCommand(`stat -c %s ${shellEscape(path)} 2>/dev/null`);
          const size = parseInt(stat.stdout?.trim() || '0', 10);
          const r = await runRawCommand(
            size > MAX_PREVIEW_SIZE ? `head -n 1000 ${shellEscape(path)}` : `cat ${shellEscape(path)}`,
          );
          content = r.stdout || '';
        }
      } catch {
        content = '// Error loading file';
      }
      if (!cancelled) setLoaded({ path, content });
    })();
    return () => { cancelled = true; };
  }, [path, name, type, runRawCommand]);

  if (type === 'pdf') return <PdfRenderer filePath={path} />;
  if (loaded?.path !== path) {
    return <View style={styles.center}><ActivityIndicator size="small" color={colors.accent} /></View>;
  }

  const { content } = loaded;
  switch (type) {
    case 'html':      return <HtmlRenderer html={content} />;
    case 'markdown':  return <MarkdownRenderer content={content} />;
    case 'image':     return <ImageRenderer uri={content} filename={name} />;
    case 'code':      return <CodeRenderer content={content} language={detectLanguage(name)} />;
    // .jsonl, truncated or broken JSON stays readable as text.
    case 'json':
      return isJson(content)
        ? <JsonTreeRenderer content={content} />
        : <CodeRenderer content={content} language="json" />;
    case 'csv':       return <CsvTableRenderer content={content} delimiter={name.endsWith('.tsv') ? '\t' : ','} />;
    default:          return <PlainTextRenderer content={content} />;
  }
});

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
});
