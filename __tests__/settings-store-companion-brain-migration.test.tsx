/** A stored 'auto' is the old default, not a choice: it moves to the on-device default once. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSettingsStore } from '@/store/settings-store';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const KEY = 'shelly_settings';
const load = async () => {
  await useSettingsStore.getState().loadSettings();
  return useSettingsStore.getState().settings;
};

describe('companionBrainMode default', () => {
  afterEach(() => AsyncStorage.clear());

  it('is on-device on a fresh install', async () => {
    expect((await load()).companionBrainMode).toBe('local-only');
  });

  it('moves an old stored auto once and saves the result', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ companionBrainMode: 'auto' }));
    expect((await load()).companionBrainMode).toBe('local-only');
    const saved = JSON.parse((await AsyncStorage.getItem(KEY))!);
    expect(saved).toMatchObject({ companionBrainMode: 'local-only', companionBrainLocalDefaultApplied: true });
  });

  it('keeps auto when the user turned it on after the move', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ companionBrainMode: 'auto', companionBrainLocalDefaultApplied: true }));
    expect((await load()).companionBrainMode).toBe('auto');
  });
});
