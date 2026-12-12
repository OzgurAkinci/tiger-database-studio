import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Activity, ArrowLeftRight, FileCode2, Loader2, Network, Pin, Plus, Table2, X } from '../icons';

import { hasPendingTransaction, isDirty, type WorkspaceTab } from '../hooks/useWorkspaceTabs';
import type { ConnectionSafety } from '../lib/environments';
import { filterSummary } from '../lib/foreignKeys';
import type { MenuEntry } from '../lib/menu';
import ContextMenu from './ContextMenu';

interface TabsBarProps {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNewQuery: () => void;
  /** Moves a tab to a new position (drag and drop). */
  onMove?: (id: string, toIndex: number) => void;
  /** Renames a tab (double-click or the context menu). */
  onRename?: (id: string, title: string) => void;
  onUnpin?: (id: string) => void;
  /** Context menu entries of a tab (after Rename). */
  menuFor?: (tab: WorkspaceTab) => MenuEntry[];
  /** Environment label and read-only state of the tab's connection. */
  safetyOf?: (connectionId: string | null) => ConnectionSafety;
  /** Split editor: false for the group without the focus (its active tab is dimmed). */
  focused?: boolean;
  /** A tab dragged from the other group was dropped here, at this position. */
  onReceive?: (id: string, toIndex: number) => void;
  /** A tab was dragged out of the window: open it in a new window at this screen point. */
  onDetach?: (id: string, position: { x: number; y: number }) => void;
  /** Buttons at the right end of the bar. */
  actions?: ReactNode;
}

/** Drag data type of tabs (also read by the split editor drop zones). */
export const TAB_DRAG_TYPE = 'application/x-tiger-tab';

const isTabDrag = (event: DragEvent) => event.dataTransfer.types.includes(TAB_DRAG_TYPE);

/** Whether a drag ended outside the window (screen coordinates). */
function droppedOutside(event: DragEvent): boolean {
  const { screenX: x, screenY: y } = event;
  if (x === 0 && y === 0) return false;
  return (
    x < window.screenX ||
    y < window.screenY ||
    x > window.screenX + window.outerWidth ||
    y > window.screenY + window.outerHeight
  );
}

/** Name shown on a tab: query tabs have their own title; the others show the object they open. */
function tabLabel(tab: WorkspaceTab) {
  if (tab.kind === 'query') return tab.title;
  if (tab.kind === 'er') return `ER · ${tab.schema}`;
  if (tab.kind === 'activity') return 'Activity';
  if (tab.kind === 'compare') {
    return tab.source?.schema && tab.target?.schema
      ? `${tab.source.schema} ⇄ ${tab.target.schema}`
      : 'Compare Schemas';
  }
  if (tab.filters?.length) {
    const summary = filterSummary(tab.filters);
    return `${tab.table} · ${summary.length > 24 ? `${summary.slice(0, 23)}…` : summary}`;
  }
  return tab.table;
}

function tabTooltip(tab: WorkspaceTab) {
  switch (tab.kind) {
    case 'table':
      return `${tab.schema}.${tab.table}${tab.filters?.length ? ` where ${filterSummary(tab.filters)}` : ''}`;
    case 'er':
      return `ER diagram: ${tab.schema}`;
    case 'compare':
      return 'Compare schemas (colored by the target connection)';
    case 'activity':
      return 'Activity Monitor: sessions, running queries and locks';
    default:
      return tab.filePath ?? (tab.savedQueryId ? `${tab.title} (saved query)` : tab.title);
  }
}

export default function TabsBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onNewQuery,
  onMove,
  onRename,
  onUnpin,
  menuFor,
  safetyOf,
  focused = true,
  onReceive,
  onDetach,
  actions,
}: TabsBarProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  /** Drop marker: before (left edge) or after (right edge) a tab. */
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; tab: WorkspaceTab } | null>(null);

  // Keep the active tab visible when it changes (new tab, keyboard, explorer).
  useEffect(() => {
    if (!activeTabId) return;
    listRef.current
      ?.querySelector(`[data-tab-id="${CSS.escape(activeTabId)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, tabs.length]);

  /** Only query tabs can be renamed: the others are named after the object they show. */
  const startRename = (tab: WorkspaceTab) => {
    if (!onRename || tab.kind !== 'query') return;
    setEditingId(tab.id);
    setDraft(tabLabel(tab));
  };

  const finishRename = (commit: boolean) => {
    if (commit && editingId && onRename) {
      const tab = tabs.find((item) => item.id === editingId);
      if (tab && draft.trim() !== tabLabel(tab)) onRename(editingId, draft);
    }
    setEditingId(null);
  };

  /** Drop of a tab (from this bar or the other group's) before or after a tab; null target: at the end. */
  const drop = (draggedId: string, targetId: string | null, after: boolean) => {
    if (!draggedId || draggedId === targetId) return;
    const from = tabs.findIndex((tab) => tab.id === draggedId);
    let to = targetId === null ? tabs.length : tabs.findIndex((tab) => tab.id === targetId) + (after ? 1 : 0);
    if (from === -1) {
      onReceive?.(draggedId, to);
      return;
    }
    if (!onMove) return;
    if (from < to) to -= 1;
    if (to !== from) onMove(draggedId, to);
  };

  return (
    <div
      className="h-11 shrink-0 flex items-center border-b border-(--c-292d36) bg-(--c-171a21)"
      // Dropping on the bar outside the tabs moves the tab to the end.
      onDragOver={(event) => {
        if (!isTabDrag(event) || (event.target as Element).closest('[data-tab-id]')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      }}
      onDrop={(event) => {
        if (!isTabDrag(event) || (event.target as Element).closest('[data-tab-id]')) return;
        event.preventDefault();
        drop(event.dataTransfer.getData(TAB_DRAG_TYPE), null, true);
        setDropAt(null);
        setDragId(null);
      }}
    >
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            ...(onRename && menu.tab.kind === 'query'
              ? [{ label: 'Rename…', onSelect: () => startRename(menu.tab) } satisfies MenuEntry]
              : []),
            ...(menuFor?.(menu.tab) ?? []),
          ]}
          onClose={() => setMenu(null)}
        />
      )}
      <div
        ref={listRef}
        role="tablist"
        className="flex h-full min-w-0 overflow-x-auto overflow-y-hidden [scrollbar-width:thin]"
        onWheel={(event) => {
          // A vertical wheel scrolls the tab strip sideways.
          if (event.deltaY && !event.deltaX && listRef.current) listRef.current.scrollLeft += event.deltaY;
        }}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const safety = safetyOf?.(tab.connectionId);
          const envColor = safety?.info?.color;
          const baseTitle = tabTooltip(tab);
          const badges = [safety?.info?.label, safety?.readOnly ? 'read-only' : null, tab.pinned ? 'pinned' : null].filter(
            Boolean,
          );
          const editing = editingId === tab.id;
          const marker = dropAt?.id === tab.id && dragId !== tab.id ? dropAt : null;
          const activeClass = focused
            ? 'bg-(--c-111318) text-white border-t-2 border-t-blue-500'
            : 'bg-(--c-111318) text-gray-300 border-t-2 border-t-(--c-343a46)';

          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              draggable={Boolean(onMove) && !editing}
              onDragStart={(event) => {
                event.dataTransfer.setData(TAB_DRAG_TYPE, tab.id);
                event.dataTransfer.effectAllowed = 'move';
                setDragId(tab.id);
              }}
              onDragOver={(event) => {
                if (!isTabDrag(event)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                const after = event.clientX > rect.left + rect.width / 2;
                if (dropAt?.id !== tab.id || dropAt.after !== after) setDropAt({ id: tab.id, after });
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDropAt((current) => (current?.id === tab.id ? null : current));
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                const dragged = event.dataTransfer.getData(TAB_DRAG_TYPE);
                if (marker || (dragged && dragged !== tab.id)) drop(dragged, tab.id, marker?.after ?? false);
                setDropAt(null);
                setDragId(null);
              }}
              onDragEnd={(event) => {
                setDropAt(null);
                setDragId(null);
                // Dropped outside the window: the tab moves to a new window there.
                if (onDetach && event.dataTransfer.dropEffect === 'none' && droppedOutside(event)) {
                  onDetach(tab.id, { x: event.screenX, y: event.screenY });
                }
              }}
              onClick={() => onSelect(tab.id)}
              onDoubleClick={() => startRename(tab)}
              onContextMenu={(event) => {
                event.preventDefault();
                onSelect(tab.id);
                setMenu({ x: event.clientX, y: event.clientY, tab });
              }}
              onKeyDown={(event) => {
                if (editing) return;
                if (event.key === 'Enter' || event.key === ' ') onSelect(tab.id);
                if (event.key === 'F2') {
                  event.preventDefault();
                  startRename(tab);
                }
              }}
              onMouseDown={(event) => {
                // Close with a middle click.
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(tab.id);
                }
              }}
              title={editing ? undefined : `${baseTitle}${badges.length ? ` (${badges.join(', ')})` : ''}\n${tab.kind === 'query' ? 'Double-click to rename · ' : ''}Drag to reorder${onDetach ? ', or out of the window to open it in a new one' : ''}`}
              className={`group relative h-full shrink-0 px-4 flex items-center gap-2 border-r border-(--c-292d36) text-xs cursor-pointer select-none ${
                active ? activeClass : 'text-gray-500 hover:text-gray-300'
              } ${envColor && !active ? 'border-t-2' : ''} ${dragId === tab.id ? 'opacity-50' : ''}`}
              style={
                envColor
                  ? {
                      borderTopColor: envColor,
                      ...(active && { background: `linear-gradient(${envColor}1f, transparent 70%), var(--c-111318)` }),
                    }
                  : undefined
              }
            >
              {marker && (
                <span
                  aria-hidden
                  className={`pointer-events-none absolute top-1 bottom-1 w-0.5 rounded bg-blue-500 ${marker.after ? '-right-px' : '-left-px'}`}
                />
              )}

              {tab.kind === 'query' ? (
                tab.running ? (
                  <Loader2 size={14} className="animate-spin text-blue-400" />
                ) : (
                  <FileCode2
                    size={14}
                    className={tab.filePath ? 'text-emerald-400' : active ? 'text-blue-400' : 'text-gray-500'}
                  />
                )
              ) : tab.kind === 'er' ? (
                <Network size={14} className="text-emerald-400" />
              ) : tab.kind === 'compare' ? (
                <ArrowLeftRight size={14} className="text-amber-400" />
              ) : tab.kind === 'activity' ? (
                <Activity size={14} className="text-sky-400" />
              ) : (
                <Table2
                  size={14}
                  className={tab.tableType === 'view' ? 'text-purple-400' : 'text-sky-400'}
                />
              )}

              {editing ? (
                <input
                  autoFocus
                  value={draft}
                  aria-label="Tab name"
                  onFocus={(event) => {
                    // Select the name without the .sql extension, like file renames elsewhere.
                    const dot = event.target.value.toLowerCase().endsWith('.sql') ? event.target.value.length - 4 : event.target.value.length;
                    event.target.setSelectionRange(0, dot);
                  }}
                  onChange={(event) => setDraft(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter') finishRename(true);
                    if (event.key === 'Escape') finishRename(false);
                  }}
                  onBlur={() => finishRename(true)}
                  maxLength={200}
                  className="h-6 w-40 rounded border border-blue-500 bg-(--c-171b24) px-1.5 text-xs text-(--c-e5e7eb) outline-none"
                />
              ) : (
                <span className="max-w-[180px] truncate">{tabLabel(tab)}</span>
              )}

              {safety?.info && (
                <span
                  className="rounded px-1 text-[9px] font-semibold leading-4 tracking-wide"
                  style={{ color: safety.info.color, background: `${safety.info.color}26` }}
                >
                  {safety.info.short}
                </span>
              )}

              {hasPendingTransaction(tab) && (
                <span
                  className="rounded bg-amber-500/15 px-1 text-[9px] font-semibold leading-4 text-amber-400"
                  title="Uncommitted transaction"
                >
                  TX
                </span>
              )}

              {tab.kind === 'query' && isDirty(tab) && (
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title="Unsaved changes" />
              )}

              {tab.pinned ? (
                <button
                  type="button"
                  title="Unpin tab"
                  onClick={(event) => {
                    event.stopPropagation();
                    onUnpin?.(tab.id);
                  }}
                  className="ml-1 rounded p-0.5 text-gray-500 hover:bg-(--c-292e39) hover:text-white"
                >
                  <Pin size={12} />
                </button>
              ) : (
                <button
                  type="button"
                  title="Close tab"
                  onClick={(event) => {
                    event.stopPropagation();
                    onClose(tab.id);
                  }}
                  className="ml-1 rounded p-0.5 text-gray-600 hover:bg-(--c-292e39) hover:text-white"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onNewQuery}
        title="New query tab"
        className="p-2 ml-1 shrink-0 text-gray-500 hover:text-white"
      >
        <Plus size={16} />
      </button>
      <span className="h-full flex-1" />
      {actions}
    </div>
  );
}
