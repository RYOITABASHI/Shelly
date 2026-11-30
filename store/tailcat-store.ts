import { create } from 'zustand';
import type { TailcatStatus } from '@/lib/tailcat-transfer';

// UI state is memory-only. The helper uses private, temporary state; never settings, history, or analytics.
export const useTailcatStore = create<{
  status: TailcatStatus | null;
  busy: boolean;
  setStatus: (status: TailcatStatus | null) => void;
  setBusy: (busy: boolean) => void;
}>((set) => ({ status: null, busy: false, setStatus: (status) => set({ status }), setBusy: (busy) => set({ busy }) }));
