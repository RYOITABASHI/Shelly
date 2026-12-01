import React, { useEffect, useRef, useState } from 'react';
import { Alert, Modal, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { useTheme } from '@/lib/theme-engine';
import { useTranslation } from '@/lib/i18n';
import { execCommand } from '@/hooks/use-native-exec';
import TerminalEmulator from '@/modules/terminal-emulator/src/TerminalEmulatorModule';
import { OPTIONAL_PACKS } from '@/lib/optional-packs';
import { installOptionalPack } from '@/lib/optional-pack-installer';
import { isTailcatActive, TailcatTransferClient, validTailcatAddress } from '@/lib/tailcat-transfer';
import { useTailcatStore } from '@/store/tailcat-store';

const client = new TailcatTransferClient(execCommand);

export function TailcatTransferSheet({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { status, busy, setStatus, setBusy } = useTailcatStore();
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [source, setSource] = useState<{ path: string; name: string } | null>(null);
  const [address, setAddress] = useState('');
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);
  const polling = useRef(false);
  const active = isTailcatActive(status);
  const reportError = () => Alert.alert(t('tailcat.title'), t('tailcat.operation_failed'));
  const stop = async () => {
    try { setStatus(await client.stop()); } catch { if (mounted.current) reportError(); }
    setAddress('');
  };
  const close = () => { void stop(); onClose(); };
  useEffect(() => {
    mounted.current = true;
    // Do not show the previous session's final result when the sheet reopens.
    if (!isTailcatActive(useTailcatStore.getState().status)) setStatus(null);
    client.available().then((ready) => { if (mounted.current) setInstalled(ready); });
    const poll = setInterval(async () => {
      if (polling.current) return;
      polling.current = true;
      try {
        const next = await client.refresh();
        if (mounted.current) setStatus(next);
      } catch {
        if (mounted.current && isTailcatActive(useTailcatStore.getState().status)) {
          // Stop rather than leave a live session behind an unreadable status.
          void client.stop().catch(() => {});
          setStatus({ ...useTailcatStore.getState().status!, phase: 'error', address: undefined });
        }
      } finally { polling.current = false; }
    }, 750);
    // Backgrounding does not stop the session (owner decision 2026-12-01): the
    // receiver must switch apps to share the connection string. Stop, closing
    // the sheet, the 10-minute lease and the 30 s idle timeout still end it.
    return () => {
      mounted.current = false;
      clearInterval(poll);
      void client.stop().then(setStatus).catch(() => {});
    };
  }, [setStatus]);
  const install = async () => {
    setBusy(true);
    try {
      await installOptionalPack(OPTIONAL_PACKS.tailcat, TerminalEmulator);
      const ready = await client.available();
      if (mounted.current) setInstalled(ready);
      if (!ready) throw new Error('not-installed');
    } catch { if (mounted.current) reportError(); }
    finally { setBusy(false); }
  };
  const select = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
      if (result.canceled || !mounted.current) return;
      const file = result.assets[0];
      if (!file.uri.startsWith('file://')) throw new Error('invalid-file');
      setSource({ path: decodeURIComponent(file.uri.slice(7)), name: file.name });
    } catch { reportError(); }
  };
  const start = (mode: 'receive' | 'send') => {
    Alert.alert(t('tailcat.title'), mode === 'receive' ? t('tailcat.receive_confirm') : t('tailcat.send_confirm'), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('tailcat.start'), onPress: async () => {
        setBusy(true); setCopied(false);
        try { setStatus(await client.start(mode, source?.path, address.trim(), source?.name)); }
        catch { if (mounted.current) reportError(); }
        finally { setBusy(false); }
      } },
    ]);
  };
  const button = (label: string, action: () => void, disabled = false) => (
    <TouchableOpacity accessibilityRole="button" disabled={disabled} onPress={action}
      style={{ borderWidth: 1, borderColor: colors.border, padding: 12, borderRadius: 8, opacity: disabled ? 0.4 : 1 }}>
      <Text style={{ color: colors.accent }}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 24, paddingTop: 48, gap: 16, flexGrow: 1, backgroundColor: colors.background }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 22 }}>{t('tailcat.title')}</Text>
        <Text style={{ color: colors.muted }}>{t('tailcat.description')}</Text>
        {installed === false && <>
          <Text style={{ color: colors.muted }}>{OPTIONAL_PACKS.tailcat.published ? t('tailcat.install_hint') : t('tailcat.release_needed')}</Text>
          {button(t('tailcat.install'), () => void install(), busy || !OPTIONAL_PACKS.tailcat.published)}
        </>}
        {installed && <>
          {button(t('tailcat.receive'), () => start('receive'), busy || active)}
          {button(source?.name || t('tailcat.select_file'), () => void select(), busy || active)}
          <TextInput accessibilityLabel={t('tailcat.address')} placeholder={t('tailcat.address')} placeholderTextColor={colors.muted}
            value={address} onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} editable={!active && !busy}
            style={{ color: colors.foreground, borderWidth: 1, borderColor: colors.border, padding: 12, borderRadius: 8 }} />
          {button(t('tailcat.send'), () => start('send'), busy || active || !source || !validTailcatAddress(address.trim()))}
        </>}
        {busy && <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{t('tailcat.working')}</Text>}
        {status && <View style={{ gap: 12 }}>
          <Text accessibilityLiveRegion="polite" style={{ color: status.phase === 'error' ? colors.error : colors.foreground }}>{t(`tailcat.phase_${status.phase}`)}</Text>
          {status.total > 0 && <Text style={{ color: colors.muted }}>{Math.floor(status.bytes / 1024)} / {Math.ceil(status.total / 1024)} KB</Text>}
          {!!status.address && active && <>
            <Text selectable style={{ color: colors.foreground }}>{status.address}</Text>
            {button(copied ? t('tailcat.copied') : t('tailcat.copy'), () => {
              void Clipboard.setStringAsync(status.address!).then(() => setCopied(true)).catch(reportError);
            })}
          </>}
          {!!status.file && <Text selectable style={{ color: colors.muted }}>{status.file}</Text>}
          {active && button(t('tailcat.stop'), () => void stop())}
        </View>}
        <Text style={{ color: colors.muted }}>{t('tailcat.limits')}</Text>
        {button(t('tailcat.close'), close)}
      </ScrollView>
    </Modal>
  );
}
