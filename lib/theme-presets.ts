// lib/theme-presets.ts
//
// Theme presets. Each preset fully describes the palette a user can flip
// between at runtime via Settings → Theme. theme.config.ts is seeded with
// the same values as bluePalette; applyThemePreset mutates the live
// colors object in place so the 100+ files that already do
// `import { colors as C } from '@/theme.config'` don't need to change.
//
// Keys MUST stay aligned with the keys declared in theme.config.ts's
// `colors` export. Adding a new key? Add it here AND in theme.config.ts.

import React from 'react';
import { Text } from 'react-native';
import { normalizeThemePresetId, type ThemePresetId } from '@/lib/theme-preset-id';

// ── Global Text font injection ──────────────────────────────────────
// Text.defaultProps.style is REPLACED (not merged) when a child passes
// its own `style` prop, so ~100 call sites that write
// `<Text style={styles.x}>` escape the default font. Monkey-patch
// Text.render once so the injected fontFamily lives at the head of the
// style array — explicit per-site styles still win if they specify
// fontFamily themselves, but the default covers every unspecified case.
let currentFontFamily = 'JetBrainsMono_400Regular';
let textRenderPatched = false;
function patchTextRenderOnce() {
  if (textRenderPatched) return;
  const TextAny = Text as any;
  const original = TextAny.render;
  if (typeof original !== 'function') return;
  TextAny.render = function patchedRender(...args: any[]) {
    const elem = original.apply(this, args);
    if (!elem) return elem;
    // Force every Text through the active preset font regardless of
    // fontWeight; mixing weights across the UI looks inconsistent. The
    // trailing { fontFamily } override ensures caller-set font styles
    // can't escape the preset.
    return React.cloneElement(elem, {
      style: [{ fontFamily: currentFontFamily }, elem.props?.style, { fontFamily: currentFontFamily }],
    });
  };
  textRenderPatched = true;
}

export type Palette = {
  // Backgrounds
  bgDeep: string;
  bgSurface: string;
  bgSidebar: string;
  border: string;

  // Accent
  accent: string;
  accentGreen: string;
  accentBlue: string;
  accentSky: string;
  accentPurple: string;
  accentPink: string;
  accentAmber: string;
  accentCode: string;
  warning: string;

  // Text
  text1: string;
  text2: string;
  text3: string;

  // Semantic
  errorText: string;
  errorBg: string;
  addText: string;
  addBg: string;

  // Buttons
  btnPrimaryBg: string;
  btnPrimaryText: string;
  btnSecondaryBg: string;
  btnSecondaryText: string;

  // Badges
  badgeRunningBg: string;
  badgeRunningText: string;
  badgeLinkedBg: string;
  badgeLinkedText: string;
  badgeConnectBg: string;
  badgeConnectText: string;

  // Layout buttons
  layoutActiveBg: string;
  layoutActiveText: string;
  layoutInactiveBg: string;
  layoutInactiveText: string;

  // Auto-save
  autoSaveBg: string;

  // Diff
  diffAddBorder: string;
  diffRemoveBorder: string;
};

export type ThemePreset = {
  id: ThemePresetId;
  font: string;
  colors: Palette;
};

// ── Blue palette — cool chrome with amber warnings.
export const bluePalette: Palette = {
  bgDeep:     '#000000',
  bgSurface:  '#000000',
  bgSidebar:  '#000000',
  border:     '#143A52',

  accent:        '#1CA9E0',
  accentGreen:   '#2BD9C4',
  accentBlue:    '#1CA9E0',
  accentSky:     '#5CC8F0',
  accentPurple:  '#6FA8D8',
  accentPink:    '#4FD0E0',
  accentAmber:   '#F2B705',
  accentCode:    '#5CC8F0',
  warning:       '#F2B705',

  text1:      '#D6ECF7',
  text2:      '#7FA8C4',
  text3:      '#3E5A70',

  errorText:  '#FF5A3C',
  errorBg:    'rgba(255,90,60,0.14)',
  addText:    '#2BD9C4',
  addBg:      'rgba(43,217,196,0.14)',

  btnPrimaryBg:     '#1CA9E0',
  btnPrimaryText:   '#000000',
  btnSecondaryBg:   '#0A1620',
  btnSecondaryText: '#D6ECF7',

  badgeRunningBg:   'rgba(242,183,5,0.18)',
  badgeRunningText: '#F2B705',
  badgeLinkedBg:    'rgba(43,217,196,0.18)',
  badgeLinkedText:  '#2BD9C4',
  badgeConnectBg:   '#000000',
  badgeConnectText: '#3E5A70',

  layoutActiveBg:     '#1CA9E0',
  layoutActiveText:   '#000000',
  layoutInactiveBg:   '#000000',
  layoutInactiveText: '#3E5A70',


  autoSaveBg: '#000000',

  diffAddBorder:    '#2BD9C4',
  diffRemoveBorder: '#FF5A3C',
};

// ── Case File — cream paper + black hairline "database UI" palette. ────────
// Colors match lib/theme-engine.ts's `case-file` WezTerm-style theme (worked
// out with the user via an Artifact mockup, docs/superpowers/specs/
// 2026-09-12-case-file-theme-handoff.md), reapplied here to the app-chrome
// Palette shape so Sidebar/AgentBar/tabs actually repaint — the theme-engine
// entry alone only styles a handful of modal components (DiffViewerModal,
// etc.), never the visible app chrome.
export const caseFilePalette: Palette = {
  bgDeep:     '#E8E3D0',
  bgSurface:  '#F2ECD6',
  bgSidebar:  '#D9D0B0',
  border:     '#2A2416',

  // 2026-09-16: the mockup's own dim/secondary tones (#6F6A58, #8A836A,
  // #8A6A20) read fine in a static preview image but landed under WCAG AA
  // (~3-4.5:1) once applied as real small-text colors — badges, timestamps,
  // inactive tabs — against the #E8E3D0/#F2ECD6 cream. Darkened every
  // secondary/accent tone that sits on the light backgrounds so text stays
  // legible; text1/error/border (already dark) are unchanged.
  accent:        '#2A2416',
  accentGreen:   '#2E4A2E',
  accentBlue:    '#2A3F5C',
  accentSky:     '#2A5C5C',
  accentPurple:  '#5C2A4A',
  accentPink:    '#5C2A4A',
  accentAmber:   '#6B4E12',
  accentCode:    '#2A3F5C',
  warning:       '#6B4E12',

  text1:      '#201D16',
  text2:      '#4A4636',
  text3:      '#6B6450',

  errorText:  '#8A2020',
  errorBg:    'rgba(138,32,32,0.12)',
  addText:    '#2E4A2E',
  addBg:      'rgba(46,74,46,0.12)',

  btnPrimaryBg:     '#2A2416',
  btnPrimaryText:   '#E8E3D0',
  btnSecondaryBg:   '#D9D0B0',
  btnSecondaryText: '#201D16',

  badgeRunningBg:   'rgba(107,78,18,0.18)',
  badgeRunningText: '#6B4E12',
  badgeLinkedBg:    'rgba(46,74,46,0.18)',
  badgeLinkedText:  '#2E4A2E',
  badgeConnectBg:   '#D9D0B0',
  badgeConnectText: '#4A4636',

  layoutActiveBg:     '#2A2416',
  layoutActiveText:   '#E8E3D0',
  layoutInactiveBg:   '#D9D0B0',
  layoutInactiveText: '#4A4636',


  autoSaveBg: '#D9D0B0',

  diffAddBorder:    '#2E4A2E',
  diffRemoveBorder: '#8A2020',
};

export const themePresets: Record<ThemePresetId, ThemePreset> = {
  blue:        { id: 'blue',      font: 'JetBrainsMono_400Regular', colors: bluePalette },
  'case-file': { id: 'case-file', font: 'JetBrainsMono_400Regular', colors: caseFilePalette },
};

// ── Runtime apply ──────────────────────────────────────────────────
// Stores are require()d lazily to avoid circular imports.

// Session-only (not persisted) snapshot for Case File's cursor auto-switch —
// see applyThemePreset step 0b.
let caseFileUxSnapshot: { cursorShape: 'block' | 'underline' | 'bar' | undefined } | null = null;
// Preset applied last in this app run (null before the boot-time apply).
// Distinguishes a real switch INTO Case File from the boot apply and from
// re-applies of the same preset (e.g. when fonts finish loading).
let lastAppliedPresetId: ThemePresetId | null = null;

export function applyThemePreset(presetId: string) {
  const id = normalizeThemePresetId(presetId);
  const preset = themePresets[id];

  // 0. Case File's flat "database UI" paper look wants wallpaper
  //    transparency force-off for as long as it's active, without
  //    discarding the user's actual wallpaper settings — leaving this
  //    preset restores exactly what was there before switching in.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useCosmeticStore } = require('@/store/cosmetic-store');
  const cosmetic = useCosmeticStore.getState();
  if (id === 'case-file') {
    cosmetic.suspendWallpaperForTheme();
  } else {
    cosmetic.restoreWallpaperForTheme();
  }

  // 0b. Case File also pairs a block cursor for the archival-record feel.
  //     The previous shape is remembered for this app run only and comes
  //     back on leaving Case File.
  //     Only on an actual switch from another preset: Case File is now the
  //     default, and running this on the boot-time apply (or a same-preset
  //     re-apply) reset a cursor the user had changed while staying
  //     on Case File, on every launch.
  const enteringCaseFile =
    id === 'case-file' && lastAppliedPresetId !== null && lastAppliedPresetId !== 'case-file';
  lastAppliedPresetId = id;
  if (id === 'case-file') {
    if (caseFileUxSnapshot === null && enteringCaseFile) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { useSettingsStore } = require('@/store/settings-store');
      const settingsState = useSettingsStore.getState();
      caseFileUxSnapshot = { cursorShape: settingsState.settings.cursorShape };
      settingsState.updateSettings({ cursorShape: 'block' });
    }
  } else if (caseFileUxSnapshot !== null) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useSettingsStore } = require('@/store/settings-store');
    useSettingsStore.getState().updateSettings({ cursorShape: caseFileUxSnapshot.cursorShape });
    caseFileUxSnapshot = null;
  }

  // 1. Swap the live colors object fields in place.
  //    The object identity stays the same, so every
  //    `import { colors as C }` consumer sees the new values on
  //    their next render without needing a code change.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const themeConfig = require('@/theme.config');
  Object.assign(themeConfig.colors, preset.colors);

  // Keep the older useTheme()/Colors.dark runtime object in sync too.
  // Several terminal block components still read that API, so leaving it
  // stale made other themes retain blue command/link accents.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { refreshRuntimeThemeColors } = require('@/lib/theme');
  refreshRuntimeThemeColors(preset.colors);

  // 2. Install the Text.render monkey-patch (idempotent) and update the
  //    currently-active font family. Every Text component re-renders
  //    with the new family after the version bump in step 3.
  patchTextRenderOnce();
  currentFontFamily = preset.font;

  // 3. Bump the theme version so ShellLayout forces a full re-render
  //    of the tree through its key={version} root <View>.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useThemeVersionStore } = require('@/store/theme-version-store');
  useThemeVersionStore.getState().bumpVersion();
}

// ── Runtime apply — font only ───────────────────────────────────────
// Lets the app-chrome font be picked independently of the color preset
// (settings.appFontFamily), instead of being hard-locked to whatever
// `ThemePreset.font` the active preset declares. Callers apply the
// preset first (colors + its own default font), then call this after
// if the user has an explicit font override, so the override always wins.
export function applyUiFont(fontFamily: string) {
  patchTextRenderOnce();
  currentFontFamily = fontFamily;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useThemeVersionStore } = require('@/store/theme-version-store');
  useThemeVersionStore.getState().bumpVersion();
}
