import { useSyncExternalStore } from 'react';

import type { CursorPosition } from '../components/SqlEditor';

/**
 * Editor cursor position shown in the status bar. Kept outside React state so a
 * cursor move re-renders only the status bar, not the whole window.
 */
let current: CursorPosition = { line: 1, column: 1 };
const listeners = new Set<() => void>();

export function setCursorPosition(position: CursorPosition): void {
  if (position.line === current.line && position.column === current.column) return;
  current = { line: position.line, column: position.column };
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const snapshot = () => current;

export function useCursorPosition(): CursorPosition {
  return useSyncExternalStore(subscribe, snapshot);
}
