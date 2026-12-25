/**
 * components/panes/AgentActivityView.tsx — the "Activity" tab of the Agent Runs
 * pane: every agent, MCP client and launcher in one newest-first list, with what
 * was allowed or refused and why. Read-only; all rules live in lib/activity-log.ts.
 * Reads once when opened and once per refresh (reloadKey), never on a timer.
 */
import React from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, SectionList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTheme } from '@/lib/theme-engine';
import { useTranslation } from '@/lib/i18n';
import { usePanelBackground } from '@/hooks/use-panel-background';
import { execCommand } from '@/hooks/use-native-exec';
import { useAgentStore } from '@/store/agent-store';
import { selectRunAgent } from '@/lib/agent-runs-selection';
import {
  ACTIVITY_READ_TIMEOUT_MS,
  activityWho,
  activityWording,
  addRunLogs,
  buildActivityReadCommand,
  cleanActivityText,
  groupActivityByDay,
  newActivityNonce,
  parseActivityOutput,
  selectActivity,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityOutcome,
  type ActivityParseResult,
} from '@/lib/activity-log';

const FILTERS: ActivityFilter[] = ['all', 'denied', 'approvals'];

const OUTCOME_ICON: Record<ActivityOutcome, React.ComponentProps<typeof MaterialIcons>['name']> = {
  allowed: 'check-circle-outline',
  denied: 'block',
  asked: 'help-outline',
  approved: 'thumb-up',
  done: 'done',
  failed: 'error-outline',
  stopped: 'stop',
  skipped: 'skip-next',
  recorded: 'notes',
};

async function readActivity(): Promise<ActivityParseResult> {
  // Lazy: home-path loads the native module, which plain component tests do not have.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getHomePath } = require('@/lib/home-path') as typeof import('@/lib/home-path');
  const nonce = newActivityNonce();
  const result = await execCommand(buildActivityReadCommand(getHomePath(), nonce), ACTIVITY_READ_TIMEOUT_MS);
  const parsed = result.exitCode === 0 ? parseActivityOutput(result.stdout, nonce) : null;
  if (!parsed) throw new Error('activity log not readable');
  return parsed;
}

const pad = (n: number) => String(n).padStart(2, '0');
function clock(ts: number, seconds = false): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
}

export interface AgentActivityViewProps {
  agentFilter: string | null;
  /** Bumped by the pane's refresh button. */
  reloadKey: number;
  /** Pull to refresh runs the pane's own refresh, which bumps reloadKey. */
  onRefresh: () => void;
}

export default function AgentActivityView({ agentFilter, reloadKey, onRefresh }: AgentActivityViewProps) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const cardBg = usePanelBackground(colors.surface);
  const agents = useAgentStore((s) => s.agents);
  const runHistory = useAgentStore((s) => s.runHistory);

  const [log, setLog] = React.useState<ActivityParseResult | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  const [filter, setFilter] = React.useState<ActivityFilter>('all');
  const [openKey, setOpenKey] = React.useState<string | null>(null);

  React.useEffect(() => {
    let current = true;
    setLoading(true);
    readActivity()
      .then((next) => {
        if (!current) return;
        setLog(next);
        setFailed(false);
      })
      .catch(() => {
        if (current) setFailed(true); // keep what is already shown
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [reloadKey]);

  const names = React.useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const nameOf = React.useCallback((id: string) => names.get(id) || id, [names]);
  const entries = React.useMemo(() => (log ? addRunLogs(log.entries, runHistory) : []), [log, runHistory]);
  // Deleted agents keep their audit files, so they stay selectable here.
  const agentIds = React.useMemo(() => {
    const ids = new Set(entries.map((e) => e.agentId).filter((id): id is string => !!id));
    if (agentFilter) ids.add(agentFilter);
    return [...ids].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  }, [entries, agentFilter, nameOf]);
  const selected = React.useMemo(() => selectActivity(entries, { filter, agentId: agentFilter }), [entries, filter, agentFilter]);
  const sections = React.useMemo(() => groupActivityByDay(selected.entries), [selected]);

  const toneOf = (outcome: ActivityOutcome): string => {
    if (outcome === 'denied' || outcome === 'failed') return colors.error;
    if (outcome === 'asked' || outcome === 'stopped') return colors.warning;
    if (outcome === 'allowed' || outcome === 'approved' || outcome === 'done') return colors.success;
    return colors.muted;
  };

  const now = new Date();
  const dayTitle = (key: string): string => {
    const of = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (key === of(now)) return t('activity.today');
    return key === of(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) ? t('activity.yesterday') : key;
  };

  const chip = (key: string, label: string, active: boolean, onPress: () => void) => (
    <TouchableOpacity
      key={key}
      testID={`activity-chip-${key}`}
      onPress={onPress}
      hitSlop={{ top: 6, bottom: 6 }}
      style={[styles.chip, { borderColor: active ? colors.accent : colors.border }]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
    >
      <Text style={[styles.chipText, { color: active ? colors.accent : colors.muted }]} numberOfLines={1}>{label}</Text>
    </TouchableOpacity>
  );

  const notes: string[] = [];
  if (failed && log) notes.push(t('activity.error_kept'));
  if (log?.truncated) notes.push(t('activity.truncated'));
  if (log?.unreadableLines) notes.push(t('activity.unreadable_lines', { count: log.unreadableLines }));
  if (log?.unreadableFiles) notes.push(t('activity.unreadable_files', { count: log.unreadableFiles }));
  if (log && (selected.cut || log.olderCut)) notes.push(t('activity.older_cut'));

  const renderRow = ({ item }: { item: ActivityEntry }) => {
    const open = openKey === item.key;
    const tone = toneOf(item.outcome);
    const who = activityWho(t, item.who, nameOf);
    const what = activityWording(t, 'what', item.what);
    const outcome = t(`activity.outcome.${item.outcome}`);
    const reason = activityWording(t, 'reason', item.reason);
    return (
      <TouchableOpacity
        testID={`activity-row-${item.key}`}
        onPress={() => setOpenKey(open ? null : item.key)}
        style={[styles.row, { borderColor: colors.border, backgroundColor: cardBg }]}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={[clock(item.ts), who, what, outcome, reason, item.target].filter(Boolean).join(', ')}
      >
        <MaterialIcons name={OUTCOME_ICON[item.outcome]} size={16} color={tone} />
        <View style={styles.rowMain}>
          <View style={styles.rowTop}>
            <Text style={[styles.meta, { color: colors.muted }]}>{clock(item.ts)}</Text>
            <Text style={[styles.who, { color: colors.foreground }]} numberOfLines={1}>{who}</Text>
            <Text style={[styles.outcome, { color: tone }]}>{outcome}</Text>
          </View>
          <Text style={[styles.body, { color: colors.foreground }]} numberOfLines={open ? undefined : 2}>
            {item.target ? `${what}: ${item.target}` : what}
          </Text>
          {reason ? (
            <Text style={[styles.body, { color: colors.muted }]} numberOfLines={open ? undefined : 2}>{reason}</Text>
          ) : null}
          {open ? (
            <View style={[styles.details, { borderTopColor: colors.border }]}>
              {([
                ['time', `${dayTitle(groupActivityByDay([item])[0].key)} ${clock(item.ts, true)}`],
                ['record', item.what],
                ...(reason && reason !== item.reason ? [['reason_code', item.reason]] : []),
                ...item.details,
                ['file', item.source],
              ] as [string, string][]).map(([field, value], index) => (
                <Text key={`${field}-${index}`} style={[styles.meta, { color: colors.muted }]}>
                  {`${activityWording(t, 'field', field)}: ${value}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <View style={styles.container}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips} contentContainerStyle={styles.chipsContent}>
        {FILTERS.map((f) => chip(f, t(`activity.filter.${f}`), filter === f, () => setFilter(f)))}
      </ScrollView>
      {agentIds.length ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips} contentContainerStyle={styles.chipsContent}>
          {chip('agent-all', t('activity.all_agents'), !agentFilter, () => selectRunAgent(null))}
          {agentIds.map((id) => chip(`agent-${id}`, cleanActivityText(nameOf(id), 40) || id, agentFilter === id, () => selectRunAgent(id)))}
        </ScrollView>
      ) : null}
      {notes.map((note) => (
        <Text key={note} style={[styles.note, { color: colors.warning }]}>{note}</Text>
      ))}
      <SectionList
        testID="activity-list"
        sections={sections}
        keyExtractor={(item) => item.key}
        renderItem={renderRow}
        renderSectionHeader={({ section }) => (
          <Text style={[styles.day, { color: colors.accent }]} accessibilityRole="header">{dayTitle(section.key as string)}</Text>
        )}
        stickySectionHeadersEnabled={false}
        initialNumToRender={20}
        windowSize={7}
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={loading && !!log} onRefresh={onRefresh} tintColor={colors.accent} />}
        ListEmptyComponent={
          loading && !log ? (
            <View style={styles.centered}><ActivityIndicator color={colors.accent} accessibilityLabel={t('activity.loading')} /></View>
          ) : (
            <View style={styles.centered}>
              <Text style={[styles.emptyTitle, { color: failed ? colors.error : colors.foreground }]}>
                {t(failed ? 'activity.error_title' : entries.length ? 'activity.empty_filter' : 'activity.empty_title')}
              </Text>
              {failed || !entries.length ? (
                <Text style={[styles.body, styles.emptyBody, { color: colors.muted }]}>
                  {t(failed ? 'activity.error_body' : 'activity.empty_body')}
                </Text>
              ) : null}
            </View>
          )
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  chips: { flexGrow: 0, flexShrink: 0 },
  chipsContent: { paddingHorizontal: 12, paddingTop: 8, gap: 6 },
  chip: { borderWidth: 1, borderRadius: 4, paddingHorizontal: 8, minHeight: 32, maxWidth: 180, justifyContent: 'center' },
  chipText: { fontSize: 11, fontWeight: '600' },
  note: { fontSize: 11, lineHeight: 16, paddingHorizontal: 12, paddingTop: 6 },
  list: { padding: 12, paddingBottom: 32, gap: 6, flexGrow: 1 },
  day: { fontSize: 12, fontWeight: '700', paddingTop: 6 },
  row: { flexDirection: 'row', gap: 8, borderWidth: 1, borderRadius: 6, padding: 10, minHeight: 44 },
  rowMain: { flex: 1, gap: 2 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  who: { flex: 1, fontSize: 12, fontWeight: '600' },
  outcome: { fontSize: 11, fontWeight: '700' },
  meta: { fontSize: 11, lineHeight: 16 },
  body: { fontSize: 11, lineHeight: 16 },
  details: { borderTopWidth: 1, marginTop: 6, paddingTop: 6 },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, gap: 6 },
  emptyTitle: { fontSize: 14, fontWeight: '600', textAlign: 'center' },
  emptyBody: { textAlign: 'center' },
});
