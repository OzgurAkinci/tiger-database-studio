import { useSyncExternalStore } from 'react';

import { readStorage, writeStorage } from './storage';

/** Panel sizes changed by dragging; shared by all tabs, stored on the device. */
export interface LayoutSizes {
  /** Database Explorer width (px). */
  sidebarWidth: number;
  /** Height of the result section in query tabs (ratio of the tab height). */
  resultsRatio: number;
  /** Split editor: width of the left group (ratio of the editor area). */
  splitRatio: number;
}

const STORAGE_KEY = 'tiger.layout';

export const DEFAULT_LAYOUT: LayoutSizes = { sidebarWidth: 280, resultsRatio: 0.42, splitRatio: 0.5 };

export const LAYOUT_LIMITS = {
  sidebarWidth: [200, 640],
  resultsRatio: [0.12, 0.85],
  splitRatio: [0.2, 0.8],
} as const;

const clamp = (value: unknown, [min, max]: readonly [number, number], fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

function load(): LayoutSizes {
  const raw = readStorage<Partial<LayoutSizes> | null>(STORAGE_KEY, null) ?? {};
  return {
    sidebarWidth: clamp(raw.sidebarWidth, LAYOUT_LIMITS.sidebarWidth, DEFAULT_LAYOUT.sidebarWidth),
    resultsRatio: clamp(raw.resultsRatio, LAYOUT_LIMITS.resultsRatio, DEFAULT_LAYOUT.resultsRatio),
    splitRatio: clamp(raw.splitRatio, LAYOUT_LIMITS.splitRatio, DEFAULT_LAYOUT.splitRatio),
  };
}

let current = load();
const listeners = new Set<() => void>();
let saveTimer: number | undefined;

export function setLayout(patch: Partial<LayoutSizes>) {
  current = {
    sidebarWidth: clamp(patch.sidebarWidth ?? current.sidebarWidth, LAYOUT_LIMITS.sidebarWidth, current.sidebarWidth),
    resultsRatio: clamp(patch.resultsRatio ?? current.resultsRatio, LAYOUT_LIMITS.resultsRatio, current.resultsRatio),
    splitRatio: clamp(patch.splitRatio ?? current.splitRatio, LAYOUT_LIMITS.splitRatio, current.splitRatio),
  };
  listeners.forEach((listener) => listener());
  // Do not write on every move while dragging.
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => writeStorage(STORAGE_KEY, current), 300);
}

export function useLayoutSizes(): LayoutSizes {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
