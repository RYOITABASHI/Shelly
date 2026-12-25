// lib/theme-preset-id.ts — the two theme ids, and the mapping for stored ones.
// Import-free so the settings store can use it without the palettes.

export type ThemePresetId = 'blue' | 'case-file';

/** Stored theme id -> kept preset. Removed and unknown ids become the plain
 *  dark theme, so an old install never lands on the light one by accident. */
export function normalizeThemePresetId(value: unknown): ThemePresetId {
  return value === 'case-file' ? 'case-file' : 'blue';
}
