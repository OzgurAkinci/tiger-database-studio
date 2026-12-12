/**
 * Split editor: tabs live in one list and belong to the left (0) or right (1)
 * group. Each group has its own active tab; one group has the focus, and the
 * app's "active tab" is the focused group's. Without tabs on the right, there
 * is no split.
 */

export type Group = 0 | 1;

export interface GroupLayout {
  /** Ids of the tabs in the right group. */
  side: string[];
  /** Active tab per group. */
  active: [string | null, string | null];
  focused: Group;
}

interface Identified {
  id: string;
}

export const SINGLE_GROUP: GroupLayout = { side: [], active: [null, null], focused: 0 };

/** The layout as it applies to these tabs: stale ids dropped, a one-sided split collapsed. */
export function resolveGroups<T extends Identified>(tabs: T[], layout: GroupLayout) {
  const sideSet = new Set(layout.side);
  const right = tabs.filter((tab) => sideSet.has(tab.id));
  // All tabs on the right (or none): one group.
  const split = right.length > 0 && right.length < tabs.length;
  const groupOf = (id: string): Group => (split && sideSet.has(id) ? 1 : 0);
  const tabsOf = (group: Group) => tabs.filter((tab) => groupOf(tab.id) === group);
  const activeOf = (group: Group): string | null => {
    const candidates = tabsOf(group);
    const wanted = split ? layout.active[group] : (layout.active[layout.focused] ?? layout.active[0]);
    return candidates.find((tab) => tab.id === wanted)?.id ?? candidates[0]?.id ?? null;
  };
  const focused: Group = split ? layout.focused : 0;
  return { split, groupOf, tabsOf, activeOf, focused, activeTabId: activeOf(focused) };
}

const withActive = (active: GroupLayout['active'], group: Group, id: string | null): GroupLayout['active'] =>
  group === 0 ? [id, active[1]] : [active[0], id];

/**
 * Makes a tab active and focuses its group. A tab not in the list yet (just
 * opened) joins the focused group.
 */
export function activate<T extends Identified>(layout: GroupLayout, tabs: T[], id: string | null): GroupLayout {
  const { split, groupOf, focused } = resolveGroups(tabs, layout);
  if (id === null) return { ...layout, active: withActive(layout.active, focused, null) };
  const known = tabs.some((tab) => tab.id === id);
  const group: Group = known ? groupOf(id) : focused;
  const side = !known && group === 1 && split && !layout.side.includes(id) ? [...layout.side, id] : layout.side;
  return { side, active: withActive(layout.active, group, id), focused: group };
}

/** Focuses a group (clicking into it). */
export function focusGroup<T extends Identified>(layout: GroupLayout, tabs: T[], group: Group): GroupLayout {
  const { split, activeOf } = resolveGroups(tabs, layout);
  if (!split || layout.focused === group) return layout;
  return { ...layout, focused: group, active: withActive(layout.active, group, activeOf(group)) };
}

/**
 * After closing a tab: its group shows the neighbor (the tab to its right, else
 * left). `before` is the tab list before the close.
 */
export function afterClose<T extends Identified>(layout: GroupLayout, before: T[], id: string): GroupLayout {
  const { groupOf, tabsOf, activeOf, focused } = resolveGroups(before, layout);
  const group = groupOf(id);
  const siblings = tabsOf(group);
  const index = siblings.findIndex((tab) => tab.id === id);
  const remaining = siblings.filter((tab) => tab.id !== id);
  const next = activeOf(group) === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : activeOf(group);
  const side = layout.side.filter((item) => item !== id);
  // The last tab of a group closed: the other group takes the whole width.
  if (remaining.length === 0) {
    const other: Group = group === 0 ? 1 : 0;
    return { side: [], active: [activeOf(other), null], focused: 0 };
  }
  return { side, active: withActive(layout.active, group, next), focused };
}

/**
 * Moves a tab to a group (creating the split) and focuses it there. Moving the
 * only tab of a group closes the split.
 */
export function moveToGroup<T extends Identified>(layout: GroupLayout, tabs: T[], id: string, group: Group): GroupLayout {
  const { groupOf, tabsOf, activeOf } = resolveGroups(tabs, layout);
  if (!tabs.some((tab) => tab.id === id)) return layout;
  const from = groupOf(id);
  if (from === group) return activate(layout, tabs, id);
  const left = tabsOf(from).filter((tab) => tab.id !== id);
  if (left.length === 0) return { side: [], active: [id, null], focused: 0 };
  const side = group === 1 ? [...layout.side.filter((item) => item !== id), id] : layout.side.filter((item) => item !== id);
  // The source group shows the neighbor of the tab that left.
  const index = tabsOf(from).findIndex((tab) => tab.id === id);
  const sourceActive = activeOf(from) === id ? left[Math.min(index, left.length - 1)].id : activeOf(from);
  const active = withActive(withActive(layout.active, from, sourceActive), group, id);
  return { side, active, focused: group };
}

/** Joins both groups into one, keeping the focused tab active. */
export function unsplit<T extends Identified>(layout: GroupLayout, tabs: T[]): GroupLayout {
  return { side: [], active: [resolveGroups(tabs, layout).activeTabId, null], focused: 0 };
}

/** Reads a stored layout, dropping anything malformed. */
export function parseGroupLayout(value: unknown): GroupLayout {
  if (!value || typeof value !== 'object') return SINGLE_GROUP;
  const raw = value as Partial<GroupLayout>;
  const side = Array.isArray(raw.side) ? raw.side.filter((id): id is string => typeof id === 'string') : [];
  const active: GroupLayout['active'] = Array.isArray(raw.active)
    ? [typeof raw.active[0] === 'string' ? raw.active[0] : null, typeof raw.active[1] === 'string' ? raw.active[1] : null]
    : [null, null];
  return { side, active, focused: raw.focused === 1 ? 1 : 0 };
}
