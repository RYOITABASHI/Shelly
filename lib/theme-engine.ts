/**
 * lib/theme-engine.ts — useTheme() for the components that use the longer
 * color names. The colors always mirror the active app preset
 * (lib/theme-presets.ts).
 */
import { useMemo } from 'react';
import { colors as TC } from '@/theme.config';
import { useThemeVersionStore } from '@/store/theme-version-store';

// ── Theme Definition ─────────────────────────────────────────────────────────

export interface ThemeColors {
  /** Main background */
  background: string;
  /** Card/surface background */
  surface: string;
  /** Elevated surface (modals, menus) */
  surfaceAlt: string;
  /** Primary foreground text */
  foreground: string;
  /** Muted/secondary text */
  muted: string;
  /** Accent color (buttons, highlights) */
  accent: string;
  /** Border color */
  border: string;
  /** Success color */
  success: string;
  /** Warning color */
  warning: string;
  /** Error color */
  error: string;
  /** Shell prompt color */
  prompt: string;
  /** Command text color */
  command: string;
  /** Inactive tab/element color */
  inactive: string;

  // ── ANSI Terminal Colors ─────────────────────────────────────────
  ansiBlack: string;
  ansiRed: string;
  ansiGreen: string;
  ansiYellow: string;
  ansiBlue: string;
  ansiMagenta: string;
  ansiCyan: string;
  ansiWhite: string;
  ansiBrightBlack: string;
  ansiBrightRed: string;
  ansiBrightGreen: string;
  ansiBrightYellow: string;
  ansiBrightBlue: string;
  ansiBrightMagenta: string;
  ansiBrightCyan: string;
  ansiBrightWhite: string;
}

export interface Theme {
  colors: ThemeColors;
}

const DEFAULT_ANSI = {
  ansiBlack: '#000000',
  ansiRed: '#FF5555',
  ansiGreen: '#50FA7B',
  ansiYellow: '#F1FA8C',
  ansiBlue: '#BD93F9',
  ansiMagenta: '#FF79C6',
  ansiCyan: '#8BE9FD',
  ansiWhite: '#F8F8F2',
  ansiBrightBlack: '#6272A4',
  ansiBrightRed: '#FF6E6E',
  ansiBrightGreen: '#69FF94',
  ansiBrightYellow: '#FFFFA5',
  ansiBrightBlue: '#D6ACFF',
  ansiBrightMagenta: '#FF92DF',
  ansiBrightCyan: '#A4FFFF',
  ansiBrightWhite: '#FFFFFF',
};

/** Colors derived from the CURRENT app preset (theme.config `colors`, mutated
 *  in place by applyThemePreset()). */
function liveColors(): ThemeColors {
  return {
    background: TC.bgDeep,
    surface: TC.bgSurface,
    surfaceAlt: TC.border,
    foreground: TC.text1,
    muted: TC.text2,
    accent: TC.accent,
    border: TC.border,
    success: TC.accentGreen,
    warning: TC.warning,
    error: TC.errorText,
    prompt: TC.accent,
    command: TC.accentCode,
    inactive: TC.text3,
    ...DEFAULT_ANSI,
  };
}

/**
 * React hook — returns a fresh object when the app preset changes
 * (theme-version-store bump from applyThemePreset()).
 */
export function useTheme(): Theme {
  const version = useThemeVersionStore((s) => s.version);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ({ colors: liveColors() }), [version]);
}
