import { create } from 'zustand';

export type PreviewTabId = 'code' | 'files';

export type RecentFile = {
  path: string;
  detectedAt: number;
  source: 'git' | 'pty';
};

interface PreviewState {
  // Inline preview hosted by the terminal pane
  isOpen: boolean;
  splitRatio: number;

  // Tabs
  activeTab: PreviewTabId;
  setActiveTab: (tab: PreviewTabId) => void;

  // Code tab
  recentFiles: RecentFile[];
  activeCodeFile: string | null;
  notifyFileChange: (path: string) => void;
  setActiveCodeFile: (path: string) => void;

  // Files tab
  currentDir: string;
  setCurrentDir: (dir: string) => void;

  // Badge
  hasNewContent: boolean;
  clearNewContent: () => void;

  openPreview: () => void;
  closePreview: () => void;
}

export const usePreviewStore = create<PreviewState>((set, get) => ({
  isOpen: false,
  splitRatio: 0.5,
  activeTab: 'files',
  recentFiles: [],
  activeCodeFile: null,
  currentDir: '',
  hasNewContent: false,

  setActiveTab: (tab) => set({ activeTab: tab }),

  notifyFileChange: (path) => {
    const { isOpen, recentFiles } = get();
    const entry: RecentFile = { path, detectedAt: Date.now(), source: 'pty' };
    const updated = [entry, ...recentFiles.filter((f) => f.path !== path)].slice(0, 20);
    set({
      recentFiles: updated,
      activeCodeFile: path,
      hasNewContent: isOpen ? get().hasNewContent : true,
    });
  },

  setActiveCodeFile: (path) => set({ activeCodeFile: path }),

  setCurrentDir: (dir) => set({ currentDir: dir }),

  clearNewContent: () => set({ hasNewContent: false }),

  openPreview: () => set({
    isOpen: true,
    activeTab: get().recentFiles.length > 0 ? 'code' : 'files',
    hasNewContent: false,
  }),

  closePreview: () => set({ isOpen: false }),
}));
