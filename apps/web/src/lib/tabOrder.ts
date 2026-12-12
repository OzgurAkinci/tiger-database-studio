/** Tab bar order: pinned tabs stay at the left; tabs move by drag and drop. */

interface OrderedTab {
  id: string;
  pinned?: boolean;
}

/** Pinned tabs first, otherwise in the given order (same array when nothing changes). */
export function pinnedFirst<T extends OrderedTab>(tabs: T[]): T[] {
  const pinned = tabs.filter((tab) => tab.pinned);
  if (pinned.length === 0 || pinned.length === tabs.length) return tabs;
  const result = [...pinned, ...tabs.filter((tab) => !tab.pinned)];
  return result.every((tab, index) => tab === tabs[index]) ? tabs : result;
}

/**
 * Moves a tab to `toIndex` (its position after the move); pinned tabs stay
 * first, so an unpinned tab cannot be dropped among them and vice versa.
 */
export function moveTabTo<T extends OrderedTab>(tabs: T[], id: string, toIndex: number): T[] {
  const from = tabs.findIndex((tab) => tab.id === id);
  if (from === -1) return tabs;
  const next = [...tabs];
  const [moved] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, moved);
  const result = pinnedFirst(next);
  return result.every((tab, index) => tab === tabs[index]) ? tabs : result;
}

/** Ids of the tabs "Close Others" / "Close to the Right" / "Close All" close (pinned ones are kept). */
export function tabsToClose<T extends OrderedTab>(
  tabs: T[],
  id: string | null,
  mode: 'others' | 'right' | 'all',
): string[] {
  const index = id ? tabs.findIndex((tab) => tab.id === id) : -1;
  return tabs
    .filter((tab, position) => {
      if (tab.pinned) return false;
      if (mode === 'others') return tab.id !== id;
      if (mode === 'right') return index !== -1 && position > index;
      return true;
    })
    .map((tab) => tab.id);
}
