/** These were on by default, so a stored `true` is not a choice: each moves to off once. */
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

describe.each([
  ['profileLearningEnabled', 'profileLearningDefaultOffApplied'],
  ['nacreBridgeEnabled', 'nacreBridgeDefaultOffApplied'],
] as const)('%s default', (key, applied) => {
  afterEach(() => AsyncStorage.clear());

  it('is off on a fresh install', async () => {
    expect((await load())[key]).toBe(false);
  });

  it('moves a stored true once and saves the result', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ [key]: true }));
    expect((await load())[key]).toBe(false);
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({ [key]: false, [applied]: true });
  });

  it('keeps it on when the user turned it on after the move', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ [key]: true, [applied]: true }));
    expect((await load())[key]).toBe(true);
  });
});
