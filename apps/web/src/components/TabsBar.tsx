import { Activity, ArrowLeftRight, FileCode2, Loader2, Network, Plus, Table2, X } from '../icons';

import { hasPendingTransaction, isDirty, type WorkspaceTab } from '../hooks/useWorkspaceTabs';
import type { ConnectionSafety } from '../lib/environments';
import { filterSummary } from '../lib/foreignKeys';

interface TabsBarProps {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNewQuery: () => void;
  /** Environment label and read-only state of the tab's connection. */
  safetyOf?: (connectionId: string | null) => ConnectionSafety;
}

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

export default function TabsBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onNewQuery,
  safetyOf,
}: TabsBarProps) {
  return (
    <div className="h-11 shrink-0 flex items-center border-b border-(--c-292d36) bg-(--c-171a21)">
      <div role="tablist" className="flex h-full min-w-0 overflow-x-auto">
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const safety = safetyOf?.(tab.connectionId);
          const envColor = safety?.info?.color;
          const baseTitle =
            tab.kind === 'table'
              ? `${tab.schema}.${tab.table}${tab.filters?.length ? ` where ${filterSummary(tab.filters)}` : ''}`
              : tab.kind === 'er'
                ? `ER diagram: ${tab.schema}`
                : tab.kind === 'compare'
                  ? 'Compare schemas (colored by the target connection)'
                  : tab.kind === 'activity'
                    ? 'Activity Monitor: sessions, running queries and locks'
                    : tab.title;
          const badges = [safety?.info?.label, safety?.readOnly ? 'read-only' : null].filter(Boolean);

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              onClick={() => onSelect(tab.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') onSelect(tab.id);
              }}
              onMouseDown={(event) => {
                // Close with a middle click.
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(tab.id);
                }
              }}
              title={badges.length ? `${baseTitle} (${badges.join(', ')})` : baseTitle}
              className={`group h-full shrink-0 px-4 flex items-center gap-2 border-r border-(--c-292d36) text-xs cursor-pointer select-none ${
                active
                  ? 'bg-(--c-111318) text-white border-t-2 border-t-blue-500'
                  : 'text-gray-500 hover:text-gray-300'
              } ${envColor && !active ? 'border-t-2' : ''}`}
              style={
                envColor
                  ? {
                      borderTopColor: envColor,
                      ...(active && { background: `linear-gradient(${envColor}1f, transparent 70%), var(--c-111318)` }),
                    }
                  : undefined
              }
            >
              {tab.kind === 'query' ? (
                tab.running ? (
                  <Loader2 size={14} className="animate-spin text-blue-400" />
                ) : (
                  <FileCode2
                    size={14}
                    className={active ? 'text-blue-400' : 'text-gray-500'}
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

              <span className="max-w-[180px] truncate">{tabLabel(tab)}</span>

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
    </div>
  );
}
