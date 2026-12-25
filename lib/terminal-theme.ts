/**
 * lib/terminal-theme.ts — Terminal ANSI color theme definitions
 *
 * One 16-color ANSI palette per app preset (lib/theme-presets.ts).
 * NativeTerminalView gets the resolved palette as a prop.
 */

import { normalizeThemePresetId, type ThemePresetId } from '@/lib/theme-preset-id';

export type TerminalTheme = {
  name: string;
  label: string;
  background: string;
  foreground: string;
  cursor: string;
  black: string; red: string; green: string; yellow: string;
  blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string;
  brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
};

export const TERMINAL_THEMES: Record<ThemePresetId, TerminalTheme> = {
  blue: {
    name: 'blue', label: 'Blue',
    background: '#000000', foreground: '#D6ECF7', cursor: '#1CA9E0',
    black: '#050A0D', red: '#FF5A3C', green: '#2BD9C4', yellow: '#F2B705',
    blue: '#1CA9E0', magenta: '#6FA8D8', cyan: '#5CC8F0', white: '#D6ECF7',
    brightBlack: '#3E5A70', brightRed: '#FF7A60', brightGreen: '#5FF2DF',
    brightYellow: '#FFD84A', brightBlue: '#5CC8F0', brightMagenta: '#9AC7F0',
    brightCyan: '#8BE8FF', brightWhite: '#FFFFFF',
  },
  'case-file': {
    // 2026-09-16: this entry went through two wrong guesses before an
    // on-device screenshot finally showed the real cause. TerminalPane.tsx
    // hardcodes TERMINAL_SURFACE_BACKGROUND ('#000000') as the PTY view's
    // background ONLY when `transparentBackground` is off — but that prop
    // (`terminalWallpaperActive`) is true whenever the user has ANY
    // wallpaper file picked (`wallpaperUri`) and
    // settings.terminalWallpaperTransparency is on (true by default per
    // CLAUDE.md), REGARDLESS of wallpaperOpacity. Case File's
    // suspendWallpaperForTheme() zeroes wallpaperOpacity but never clears
    // wallpaperUri, so for anyone with a wallpaper file set (the common
    // case — confirmed via a shared screenshot), the terminal view and
    // its wrapping pane both render `transparent`, letting the root
    // BackgroundLayer's solid `C.bgDeep` (Case File's cream) show through
    // — not black. The previous "sepia on black" palette read as
    // near-invisible cream-on-cream in that (common) configuration.
    // Dark ink on cream, like the rest of the chrome.
    // (Only users with zero wallpaper ever configured still get a solid
    // black surface here — the same dark-ink tones read worse there, but
    // that's a narrower case than cream-via-transparency.)
    //
    // 2026-10-06 retro-PC retune (product owner: "レトロPC風に"): printed-
    // manual ink on beige paper — near-black sepia ink for default text and
    // cursor, muted print-like hues (ink red, forest green, ochre instead of
    // yellow, navy, plum, teal), bright variants a touch more saturated but
    // never neon, and ANSI white/bright-white mapped to dark grey/ink so
    // `\e[37m`/`\e[97m` text stays visible. Every color is >= 4.5:1 against
    // both #E8E3D0 (bgDeep) and #F2ECD6 (bgSurface) — enforced by
    // __tests__/case-file-terminal-palette.test.ts.
    name: 'case-file', label: 'Case File',
    background: '#E8E3D0', foreground: '#1E1A12', cursor: '#1E1A12',
    black: '#1E1A12', red: '#9A1F1A', green: '#2F5A2A', yellow: '#7A5410',
    blue: '#23407A', magenta: '#6E2A5E', cyan: '#1F5E62', white: '#4A4538',
    brightBlack: '#5E5746', brightRed: '#A8261C', brightGreen: '#2E6B2A',
    brightYellow: '#825800', brightBlue: '#2B4FA0', brightMagenta: '#84306F',
    brightCyan: '#1A6A6C', brightWhite: '#2A2416',
  },
};

/** Removed and unknown names get the dark palette. */
export function getTerminalTheme(name: unknown): TerminalTheme {
  return TERMINAL_THEMES[normalizeThemePresetId(name)];
}
