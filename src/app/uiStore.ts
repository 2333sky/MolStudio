import { create } from 'zustand';
import type { Compatibility } from '@/domain/types';

/**
 * UI-local ephemeral state (never domain truth). Domain state lives in
 * `useStudio()`; this store only holds view preferences and transient chrome
 * state that the StudioApi contract does not cover.
 */
export interface UiNotice {
  id: number;
  kind: 'error' | 'info';
  message: string;
}

export interface InlineCommandError {
  message: string;
  compatibility?: Compatibility;
}

const LS_KEYS = {
  rightWidth: 'molstudio.ui.rightWidth',
  drawerHeight: 'molstudio.ui.drawerHeight',
  axisVisible: 'molstudio.ui.axisVisible',
} as const;

function readPersisted<T>(key: string, fallback: T): T {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function persist(key: string, value: unknown): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable (private mode), preferences stay in-memory */
  }
}

export function clampRightWidth(width: number): number {
  return Math.min(480, Math.max(320, Math.round(width)));
}

export function clampDrawerHeight(height: number): number {
  const max =
    typeof window !== 'undefined' ? Math.min(560, Math.max(180, window.innerHeight - 220)) : 560;
  return Math.min(max, Math.max(120, Math.round(height)));
}

interface UiState {
  paletteOpen: boolean;
  captureOpen: boolean;
  axisVisible: boolean;
  rightWidth: number;
  drawerHeight: number;
  commandDraft: string;
  commandFocusToken: number;
  inlineError: InlineCommandError | null;
  notice: UiNotice | null;

  setPaletteOpen(open: boolean): void;
  setCaptureOpen(open: boolean): void;
  toggleAxis(): void;
  setRightWidth(value: number): void;
  setDrawerHeight(value: number): void;
  setCommandDraft(value: string): void;
  /** Fills the command bar with a command (never executes it) and focuses it. */
  loadCommand(value: string): void;
  setInlineError(value: InlineCommandError | null): void;
  pushNotice(message: string, kind?: 'error' | 'info'): void;
  clearNotice(): void;
}

let noticeSeq = 0;

export const useUiStore = create<UiState>((set) => ({
  paletteOpen: false,
  captureOpen: false,
  axisVisible: readPersisted<boolean>(LS_KEYS.axisVisible, false),
  rightWidth: clampRightWidth(readPersisted<number>(LS_KEYS.rightWidth, 360)),
  drawerHeight: clampDrawerHeight(readPersisted<number>(LS_KEYS.drawerHeight, 240)),
  commandDraft: '',
  commandFocusToken: 0,
  inlineError: null,
  notice: null,

  setPaletteOpen(open) {
    set({ paletteOpen: open });
  },
  setCaptureOpen(open) {
    set({ captureOpen: open });
  },
  toggleAxis() {
    set((state) => {
      const next = !state.axisVisible;
      persist(LS_KEYS.axisVisible, next);
      return { axisVisible: next };
    });
  },
  setRightWidth(value) {
    const width = clampRightWidth(value);
    persist(LS_KEYS.rightWidth, width);
    set({ rightWidth: width });
  },
  setDrawerHeight(value) {
    const height = clampDrawerHeight(value);
    persist(LS_KEYS.drawerHeight, height);
    set({ drawerHeight: height });
  },
  setCommandDraft(value) {
    set({ commandDraft: value });
  },
  loadCommand(value) {
    set((state) => ({
      commandDraft: value,
      commandFocusToken: state.commandFocusToken + 1,
      inlineError: null,
    }));
  },
  setInlineError(value) {
    set({ inlineError: value });
  },
  pushNotice(message, kind = 'error') {
    noticeSeq += 1;
    set({ notice: { id: Date.now() + noticeSeq, kind, message } });
  },
  clearNotice() {
    set({ notice: null });
  },
}));
