/** Settings of removed features are dropped from storage, and their secret is wiped. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { useSettingsStore } from '@/store/settings-store';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const KEY = 'shelly_settings';

it('drops the Telegram poller and @team settings, keeps the rest, and deletes the bot token', async () => {
  const wiped = jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
  await AsyncStorage.setItem(KEY, JSON.stringify({
    telegramInboundEnabled: true,
    telegramAuthorizedChatId: '123',
    teamFacilitatorPriority: ['gemini'],
    teamMembers: { gemini: false },
  }));

  await useSettingsStore.getState().loadSettings();

  const saved = JSON.parse((await AsyncStorage.getItem(KEY))!);
  for (const key of ['telegramInboundEnabled', 'telegramAuthorizedChatId', 'telegramBotToken', 'teamFacilitatorPriority']) {
    expect(saved).not.toHaveProperty(key);
    expect(useSettingsStore.getState().settings).not.toHaveProperty(key);
  }
  expect(saved.teamMembers.gemini).toBe(false);
  expect(wiped).toHaveBeenCalledWith('shelly_telegramBotToken');
});

it('drops the voice settings and keeps the rest', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ realtimeVoiceEnabled: true, sttProvider: 'groq', fontSize: 17 }));

  await useSettingsStore.getState().loadSettings();

  const saved = JSON.parse((await AsyncStorage.getItem(KEY))!);
  for (const key of ['realtimeVoiceEnabled', 'sttProvider']) {
    expect(saved).not.toHaveProperty(key);
    expect(useSettingsStore.getState().settings).not.toHaveProperty(key);
  }
  expect(saved.fontSize).toBe(17);
});

it('drops the chat-journal notice flag, keeps the Local chat routing choice', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({
    companionJournalDormancyNoticeShown: true,
    companionBrainMode: 'auto',
    companionBrainLocalDefaultApplied: true,
  }));

  await useSettingsStore.getState().loadSettings();

  const saved = JSON.parse((await AsyncStorage.getItem(KEY))!);
  expect(saved).not.toHaveProperty('companionJournalDormancyNoticeShown');
  expect(useSettingsStore.getState().settings).not.toHaveProperty('companionJournalDormancyNoticeShown');
  expect(saved.companionBrainMode).toBe('auto');
});

it('drops the teach mode setting and keeps the rest', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ teachAllowCloudLlm: true, fontSize: 18 }));

  await useSettingsStore.getState().loadSettings();

  const saved = JSON.parse((await AsyncStorage.getItem(KEY))!);
  expect(saved).not.toHaveProperty('teachAllowCloudLlm');
  expect(useSettingsStore.getState().settings).not.toHaveProperty('teachAllowCloudLlm');
  expect(saved.fontSize).toBe(18);
});
