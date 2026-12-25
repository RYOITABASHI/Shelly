import React, { memo, useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useTheme } from '@/hooks/use-theme';
import { withAlpha } from '@/lib/theme-utils';
import { usePreviewStore } from '@/store/preview-store';
import { useNativeExec } from '@/hooks/use-native-exec';
import { CodeRenderer } from '@/components/preview/renderers/CodeRenderer';
import { detectLanguage, shellEscape } from '@/lib/preview-file-detector';
import { FileContent } from '@/components/preview/FileContent';
import { useTranslation } from '@/lib/i18n';
import { colors as C } from '@/theme.config';
import { createThemedStyles } from '@/lib/themed-stylesheet';

export const CodeTab = memo(function CodeTab() {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const recentFiles = usePreviewStore((s) => s.recentFiles);
  const activeFile = usePreviewStore((s) => s.activeCodeFile);
  const setActiveFile = usePreviewStore((s) => s.setActiveCodeFile);
  const { runRawCommand: nativeRun } = useNativeExec();
  const runRawCommand = useCallback(async (cmd: string): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> => {
    const result = await nativeRun(cmd);
    return { ok: result.exitCode === 0, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  }, [nativeRun]);

  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [showDiff, setShowDiff] = useState(false);

  // Load diff
  const loadDiff = useCallback(async (path: string) => {
    setLoading(true);
    try {
      const result = await runRawCommand(`git diff ${shellEscape(path)} 2>/dev/null`);
      setContent(result.stdout || '// No diff available');
    } catch {
      setContent('// git diff failed');
    }
    setLoading(false);
  }, [runRawCommand]);

  // Refresh git file list on mount
  useEffect(() => {
    (async () => {
      try {
        const result = await runRawCommand(
          `cd $(pwd) && { git diff --name-only HEAD 2>/dev/null; git diff --name-only 2>/dev/null; } | sort -u`
        );
        const paths = (result.stdout || '').split('\n').filter(Boolean);
        const store = usePreviewStore.getState();
        for (const p of paths) {
          if (!store.recentFiles.some((f) => f.path === p)) {
            store.notifyFileChange(p);
          }
        }
      } catch {}
    })();
  }, [runRawCommand]);

  useEffect(() => {
    if (activeFile && showDiff) void loadDiff(activeFile);
  }, [activeFile, showDiff, loadDiff]);

  if (recentFiles.length === 0) {
    return (
      <View style={styles.emptyContainer}>
        <MaterialIcons name="code" size={32} color={colors.muted} />
        <Text style={[styles.emptyText, { color: colors.muted }]}>{t('preview.no_changes')}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* File name + diff toggle */}
      <View style={[styles.toolbar, { borderBottomColor: colors.border }]}>
        <TouchableOpacity
          style={[styles.fileChip, { backgroundColor: withAlpha(colors.accent, 0.1) }]}
          activeOpacity={0.7}
        >
          <Text style={[styles.filePath, { color: colors.accent }]} numberOfLines={1}>
            {activeFile || 'Select file'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.toggleBtn, showDiff && { backgroundColor: withAlpha(colors.accent, 0.15) }]}
          onPress={() => setShowDiff(!showDiff)}
          activeOpacity={0.7}
        >
          <Text style={[styles.toggleText, { color: showDiff ? colors.accent : colors.muted }]}>
            {showDiff ? 'Diff' : 'Full'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* File list (horizontal scroll) */}
      {recentFiles.length > 1 && (
        <View style={styles.fileList}>
          {recentFiles.slice(0, 10).map((f) => (
            <TouchableOpacity
              key={f.path}
              style={[styles.fileTab, f.path === activeFile && { borderBottomColor: colors.accent, borderBottomWidth: 2 }]}
              onPress={() => setActiveFile(f.path)}
              activeOpacity={0.7}
            >
              <Text style={[styles.fileTabText, { color: f.path === activeFile ? colors.foreground : colors.muted }]} numberOfLines={1}>
                {f.path.split('/').pop()}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Content */}
      {!activeFile ? null : !showDiff ? (
        <FileContent path={activeFile} />
      ) : loading ? (
        <View style={styles.emptyContainer}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : (
        <CodeRenderer content={content} language={detectLanguage(activeFile)} />
      )}
    </View>
  );
});

const styles = createThemedStyles(() => ({
  container: { flex: 1 },
  toolbar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 4, borderBottomWidth: 1, gap: 8 },
  fileChip: { flex: 1, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4 },
  filePath: { fontFamily: 'JetBrainsMono_400Regular', fontSize: 11 },
  toggleBtn: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4 },
  toggleText: { fontFamily: 'JetBrainsMono_400Regular', fontSize: 11, fontWeight: '600' },
  fileList: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: C.border },
  fileTab: { paddingHorizontal: 10, paddingVertical: 6 },
  fileTabText: { fontFamily: 'JetBrainsMono_400Regular', fontSize: 10 },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 8 },
  emptyText: { fontFamily: 'JetBrainsMono_400Regular', fontSize: 13 },
}));
