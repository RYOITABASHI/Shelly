/** Settings saved before mcpListenScope existed: tailscale if the server was on, never network. */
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
const saved = async () => JSON.parse((await AsyncStorage.getItem(KEY))!);

afterEach(() => AsyncStorage.clear());

it('is device on a fresh install', async () => {
  expect((await load()).mcpListenScope).toBe('device');
});

it('moves an install with the server on to tailscale, once, and saves it', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ mcpServerEnabled: true }));
  expect((await load()).mcpListenScope).toBe('tailscale');
  expect(await saved()).toMatchObject({ mcpServerEnabled: true, mcpListenScope: 'tailscale' });
});

it('uses device when the server was off, and stays there when it is turned on later', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ mcpServerEnabled: false }));
  expect((await load()).mcpListenScope).toBe('device');
  expect(await saved()).toMatchObject({ mcpListenScope: 'device' });
  await AsyncStorage.setItem(KEY, JSON.stringify({ ...(await saved()), mcpServerEnabled: true }));
  expect((await load()).mcpListenScope).toBe('device');
});

it.each(['device', 'tailscale', 'network'])('keeps a stored %s', async (scope) => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ mcpServerEnabled: true, mcpListenScope: scope }));
  expect((await load()).mcpListenScope).toBe(scope);
});

it('replaces an unknown stored value with device', async () => {
  await AsyncStorage.setItem(KEY, JSON.stringify({ mcpServerEnabled: true, mcpListenScope: 'lan' }));
  expect((await load()).mcpListenScope).toBe('device');
  expect(await saved()).toMatchObject({ mcpListenScope: 'device' });
});
