import { useSyncExternalStore } from 'react';

import { readStorage, writeStorage } from './storage';

/** Sürüklenerek değiştirilen panel boyutları; tüm sekmelerde ortak, cihazda saklanır. */
export interface LayoutSizes {
  /** Database Explorer genişliği (px). */
  sidebarWidth: number;
  /** Sorgu sekmesinde sonuç bölümünün yüksekliği (sekme yüksekliğine oranı). */
  resultsRatio: number;
}

const STORAGE_KEY = 'tukaka.layout';

export const DEFAULT_LAYOUT: LayoutSizes = { sidebarWidth: 280, resultsRatio: 0.42 };

export const LAYOUT_LIMITS = {
  sidebarWidth: [200, 640],
  resultsRatio: [0.12, 0.85],
} as const;

const clamp = (value: unknown, [min, max]: readonly [number, number], fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

function load(): LayoutSizes {
  const raw = readStorage<Partial<LayoutSizes> | null>(STORAGE_KEY, null) ?? {};
  return {
    sidebarWidth: clamp(raw.sidebarWidth, LAYOUT_LIMITS.sidebarWidth, DEFAULT_LAYOUT.sidebarWidth),
    resultsRatio: clamp(raw.resultsRatio, LAYOUT_LIMITS.resultsRatio, DEFAULT_LAYOUT.resultsRatio),
  };
}

let current = load();
const listeners = new Set<() => void>();
let saveTimer: number | undefined;

export function setLayout(patch: Partial<LayoutSizes>) {
  current = {
    sidebarWidth: clamp(patch.sidebarWidth ?? current.sidebarWidth, LAYOUT_LIMITS.sidebarWidth, current.sidebarWidth),
    resultsRatio: clamp(patch.resultsRatio ?? current.resultsRatio, LAYOUT_LIMITS.resultsRatio, current.resultsRatio),
  };
  listeners.forEach((listener) => listener());
  // Sürüklerken her harekette yazılmasın.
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
