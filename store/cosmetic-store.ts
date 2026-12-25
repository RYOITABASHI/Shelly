import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Wallpaper + chrome transparency state.
 *
 * - `wallpaperUri` is a file:// path copied into app document storage on
 *   pick (so it survives cache eviction) — null when no wallpaper.
 * - `wallpaperOpacity` scales the image's own alpha (0-100 → 0.0-1.0).
 *   Lower values let the theme bg bleed through for a more subtle feel.
 * - `panelOpacity` scales 0-100 → 0.0-1.0 alpha applied to Sidebar /
 *   AgentBar / PaneSlot / ContextBar backgrounds.
 */
interface CosmeticState {
  isLoaded: boolean;

  wallpaperUri: string | null;
  wallpaperOpacity: number; // 0-100
  panelOpacity: number;     // 0-100

  // Case File's flat "database UI" paper look wants wallpaper transparency
  // force-off for the whole time it is active, without discarding the
  // user's actual wallpaper settings. Non-null while suspended; holds the
  // pre-suspend values so switching to the other preset restores exactly
  // what was there before.
  themeWallpaperSnapshot: { wallpaperOpacity: number; panelOpacity: number } | null;

  setWallpaper: (uri: string | null) => void;
  setWallpaperOpacity: (n: number) => void;
  setPanelOpacity: (n: number) => void;
  suspendWallpaperForTheme: () => void;
  restoreWallpaperForTheme: () => void;
  loadCosmetics: () => Promise<void>;
}

type PersistedCosmetics = Pick<
  CosmeticState,
  'wallpaperUri' | 'wallpaperOpacity' | 'panelOpacity' | 'themeWallpaperSnapshot'
>;

const clamp = (n: number) => Math.max(0, Math.min(100, n));
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Keeps only the known fields with a usable type, so an old blob (CRT, blur,
 *  font and sound-profile keys) or a damaged one cannot reach the store. */
function readPersisted(raw: string | null): Partial<PersistedCosmetics> {
  const d = raw ? JSON.parse(raw) : null;
  if (!d || typeof d !== 'object') return {};
  const out: Partial<PersistedCosmetics> = {};
  if (typeof d.wallpaperUri === 'string') out.wallpaperUri = d.wallpaperUri;
  if (isNumber(d.wallpaperOpacity)) out.wallpaperOpacity = clamp(d.wallpaperOpacity);
  if (isNumber(d.panelOpacity)) out.panelOpacity = clamp(d.panelOpacity);
  const snap = d.themeWallpaperSnapshot;
  if (snap && isNumber(snap.wallpaperOpacity) && isNumber(snap.panelOpacity)) {
    out.themeWallpaperSnapshot = {
      wallpaperOpacity: clamp(snap.wallpaperOpacity),
      panelOpacity: clamp(snap.panelOpacity),
    };
  }
  return out;
}

// The boot theme can be applied before the stored wallpaper is read. Acting
// then would write the defaults over the user's wallpaper, so the request
// waits for loadCosmetics().
let pendingThemeRequest: 'suspend' | 'restore' | null = null;

export const useCosmeticStore = create<CosmeticState>((set, get) => ({
  isLoaded: false,

  // Users opt in from Settings → Appearance → Wallpaper.
  wallpaperUri: null,
  wallpaperOpacity: 70,
  panelOpacity: 82,
  themeWallpaperSnapshot: null,

  setWallpaper: (uri) => { set({ wallpaperUri: uri }); persist(get()); },
  setWallpaperOpacity: (n) => { set({ wallpaperOpacity: clamp(n) }); persist(get()); },
  setPanelOpacity: (n) => { set({ panelOpacity: clamp(n) }); persist(get()); },
  suspendWallpaperForTheme: () => {
    const { isLoaded, themeWallpaperSnapshot, wallpaperOpacity, panelOpacity } = get();
    if (!isLoaded) { pendingThemeRequest = 'suspend'; return; }
    // Guard against clobbering the real snapshot: this can be called again
    // (e.g. app restart while Case File is still the active preset) before
    // the snapshot has been restored.
    if (themeWallpaperSnapshot) return;
    set({
      themeWallpaperSnapshot: { wallpaperOpacity, panelOpacity },
      wallpaperOpacity: 0,
      panelOpacity: 100,
    });
    persist(get());
  },
  restoreWallpaperForTheme: () => {
    const { isLoaded, themeWallpaperSnapshot } = get();
    if (!isLoaded) { pendingThemeRequest = 'restore'; return; }
    if (!themeWallpaperSnapshot) return;
    set({ ...themeWallpaperSnapshot, themeWallpaperSnapshot: null });
    persist(get());
  },
  loadCosmetics: async () => {
    try {
      set({ ...readPersisted(await AsyncStorage.getItem('shelly_cosmetics')), isLoaded: true });
    } catch { set({ isLoaded: true }); }
    const request = pendingThemeRequest;
    pendingThemeRequest = null;
    if (request === 'suspend') get().suspendWallpaperForTheme();
    else if (request === 'restore') get().restoreWallpaperForTheme();
  },
}));

function persist(s: CosmeticState) {
  const data: PersistedCosmetics = {
    wallpaperUri: s.wallpaperUri,
    wallpaperOpacity: s.wallpaperOpacity,
    panelOpacity: s.panelOpacity,
    themeWallpaperSnapshot: s.themeWallpaperSnapshot,
  };
  AsyncStorage.setItem('shelly_cosmetics', JSON.stringify(data)).catch(() => {});
}
