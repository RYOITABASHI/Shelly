/** Stored themes, fonts and sound profiles of removed looks load as kept ones. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from '@testing-library/react-native';
import { colors as C } from '@/theme.config';
import { getTerminalTheme, TERMINAL_THEMES } from '@/lib/terminal-theme';
import { normalizeThemePresetId } from '@/lib/theme-preset-id';
import { applyThemePreset, bluePalette, caseFilePalette, themePresets } from '@/lib/theme-presets';
import { useSoundStore } from '@/lib/sounds';
import { useCosmeticStore } from '@/store/cosmetic-store';
import { useSettingsStore } from '@/store/settings-store';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const read = async (key: string) => JSON.parse((await AsyncStorage.getItem(key))!);

async function loadSettings(settings: object | null, cosmetics?: unknown) {
  await AsyncStorage.clear();
  if (settings) await AsyncStorage.setItem('shelly_settings', JSON.stringify(settings));
  if (cosmetics !== undefined) {
    await AsyncStorage.setItem('shelly_cosmetics', typeof cosmetics === 'string' ? cosmetics : JSON.stringify(cosmetics));
  }
  await useSettingsStore.getState().loadSettings();
  return useSettingsStore.getState().settings;
}

const REMOVED = [
  'orange', 'purple', 'scouter-green', 'shelly', 'blackline', 'modal', 'silkscreen', 'pixel', 'mono', 'dracula',
  'nord', 'gruvbox', 'tokyo-night', 'catppuccin-mocha', 'rose-pine', 'kanagawa', 'everforest', 'one-dark',
];

describe('themes', () => {
  it('has exactly two presets, each with its terminal palette', () => {
    expect(Object.keys(themePresets)).toEqual(['blue', 'case-file']);
    expect(Object.keys(TERMINAL_THEMES)).toEqual(['blue', 'case-file']);
  });

  it.each([...REMOVED, 'no-such-theme', '__proto__', '', null, 42, {}])('maps %p to blue', async (id) => {
    expect(normalizeThemePresetId(id)).toBe('blue');
    expect(getTerminalTheme(id).name).toBe('blue');
    const s = await loadSettings({ uiFont: id, terminalTheme: 'monokai', fontSize: 17 });
    expect(s).toMatchObject({ uiFont: 'blue', terminalTheme: 'blue', fontSize: 17 });
    expect(await read('shelly_settings')).toMatchObject({ uiFont: 'blue', terminalTheme: 'blue', fontSize: 17 });
  });

  it('keeps case-file, pairs its terminal palette, and is the default of a new install', async () => {
    expect(await loadSettings({ uiFont: 'case-file', terminalTheme: 'dracula' }))
      .toMatchObject({ uiFont: 'case-file', terminalTheme: 'case-file' });
    expect(await loadSettings(null)).toMatchObject({ uiFont: 'case-file', terminalTheme: 'case-file', soundEffects: true });
  });

  it('keeps dotgothic16 and maps any other app font to the default', async () => {
    expect((await loadSettings({ appFontFamily: 'dotgothic16' })).appFontFamily).toBe('dotgothic16');
    expect((await loadSettings({ appFontFamily: 'press-start-2p' })).appFontFamily).toBe('default');
  });

  it('applies the blue palette for a removed id instead of ignoring it', () => {
    act(() => applyThemePreset('case-file'));
    expect(C.bgDeep).toBe(caseFilePalette.bgDeep);
    act(() => applyThemePreset('gruvbox'));
    expect(C.bgDeep).toBe(bluePalette.bgDeep);
  });
});

describe('sound profile', () => {
  it("turns sounds off once for a stored 'silent', then respects the user's choice", async () => {
    const s = await loadSettings({ soundEffects: true }, { soundProfile: 'silent' });
    expect(s.soundEffects).toBe(false);
    expect(useSoundStore.getState().enabled).toBe(false);
    expect(await read('shelly_settings')).toMatchObject({ soundEffects: false, soundProfileMigrated: true });

    const again = await loadSettings({ soundEffects: true, soundProfileMigrated: true }, { soundProfile: 'silent' });
    expect(again.soundEffects).toBe(true);
  });

  it.each(['modern', 'retro'])('leaves the toggle alone for %s', async (soundProfile) => {
    expect((await loadSettings({ soundEffects: true }, { soundProfile })).soundEffects).toBe(true);
    expect((await loadSettings({ soundEffects: false }, { soundProfile })).soundEffects).toBe(false);
  });

  it.each(['{broken', 'null', '[]', '"x"'])('survives a damaged cosmetics blob: %s', async (raw) => {
    expect((await loadSettings({ fontSize: 18 }, raw)).fontSize).toBe(18);
  });
});

describe('cosmetics blob', () => {
  const OLD = {
    crtEnabled: true, crtIntensity: 80, soundProfile: 'silent', fontFamily: 'silkscreen', crtFont: 'pixel-mplus',
    hapticEnabled: true, blurEnabled: true, blurIntensity: 55, wallpaperUri: 'file:///w.jpg',
  };
  const reset = () => useCosmeticStore.setState({
    isLoaded: false, wallpaperUri: null, wallpaperOpacity: 70, panelOpacity: 82, themeWallpaperSnapshot: null,
  });

  beforeEach(async () => { await AsyncStorage.clear(); reset(); });

  it('restores the wallpaper from an old suspended snapshot and drops the dead keys', async () => {
    await AsyncStorage.setItem('shelly_cosmetics', JSON.stringify({
      ...OLD, wallpaperOpacity: 0, panelOpacity: 100,
      themeWallpaperSnapshot: { wallpaperOpacity: 35, panelOpacity: 60, blurEnabled: true },
    }));
    await useCosmeticStore.getState().loadCosmetics();
    expect(useCosmeticStore.getState()).not.toHaveProperty('soundProfile');
    act(() => applyThemePreset('blue'));
    expect(await read('shelly_cosmetics')).toEqual({
      wallpaperUri: 'file:///w.jpg', wallpaperOpacity: 35, panelOpacity: 60, themeWallpaperSnapshot: null,
    });
  });

  it('does not overwrite the stored wallpaper when the theme is applied before the blob is read', async () => {
    const raw = JSON.stringify({ ...OLD, wallpaperOpacity: 35, panelOpacity: 60, themeWallpaperSnapshot: null });
    await AsyncStorage.setItem('shelly_cosmetics', raw);
    act(() => applyThemePreset('case-file'));
    expect(await AsyncStorage.getItem('shelly_cosmetics')).toBe(raw);
    await useCosmeticStore.getState().loadCosmetics();
    expect(await read('shelly_cosmetics')).toEqual({
      wallpaperUri: 'file:///w.jpg', wallpaperOpacity: 0, panelOpacity: 100,
      themeWallpaperSnapshot: { wallpaperOpacity: 35, panelOpacity: 60 },
    });
  });

  it.each(['null', '{broken', '{"wallpaperUri":5,"panelOpacity":"x","themeWallpaperSnapshot":{}}'])(
    'falls back to the defaults for a damaged blob: %s', async (raw) => {
      await AsyncStorage.setItem('shelly_cosmetics', raw);
      await useCosmeticStore.getState().loadCosmetics();
      expect(useCosmeticStore.getState()).toMatchObject({
        isLoaded: true, wallpaperUri: null, wallpaperOpacity: 70, panelOpacity: 82, themeWallpaperSnapshot: null,
      });
    });
});
