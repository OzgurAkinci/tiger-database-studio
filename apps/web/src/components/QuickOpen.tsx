import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowUpDown,
  Bookmark,
  Columns3,
  Database,
  ExternalLink,
  FileCode2,
  Folder,
  Key,
  Loader2,
  Search,
  SquareFunction,
  Table2,
  Terminal,
  X,
  Zap,
} from '../icons';

import { highlightParts } from '../lib/fuzzy';
import { formatShortcut } from '../lib/menu';
import {
  QUICK_OPEN_FILTERS,
  searchQuickOpen,
  type QuickOpenFilter,
  type QuickOpenItem,
  type QuickOpenResult,
} from '../lib/quickOpen';

export type QuickOpenAction = 'open' | 'query' | 'structure' | 'er' | 'reveal' | 'copy';

interface ActionDefinition {
  action: QuickOpenAction;
  label: string;
  /** Key combination shown in the footer and handled on the input. */
  keys: 'Enter' | 'Ctrl+Enter' | 'Shift+Enter' | 'Alt+Enter' | 'Ctrl+Shift+C';
}

/** What Enter (and its modifiers) does for each kind of result. */
function actionsFor(item: QuickOpenItem): ActionDefinition[] {
  const reveal: ActionDefinition = { action: 'reveal', label: 'Show in explorer', keys: 'Alt+Enter' };
  const copy: ActionDefinition = { action: 'copy', label: 'Copy name', keys: 'Ctrl+Shift+C' };
  switch (item.kind) {
    case 'table':
    case 'view':
      return [
        { action: 'open', label: 'Open data', keys: 'Enter' },
        { action: 'query', label: 'New SELECT query', keys: 'Ctrl+Enter' },
        { action: 'structure', label: 'Structure', keys: 'Shift+Enter' },
        reveal,
        copy,
      ];
    case 'column':
      return [
        { action: 'open', label: 'Open table', keys: 'Enter' },
        { action: 'query', label: 'SELECT this column', keys: 'Ctrl+Enter' },
        { action: 'structure', label: 'Table structure', keys: 'Shift+Enter' },
        reveal,
        copy,
      ];
    case 'routine':
      return [{ action: 'open', label: 'Open definition', keys: 'Enter' }, reveal, copy];
    case 'object':
      return [
        { action: 'open', label: 'Show definition', keys: 'Enter' },
        ...(item.object?.table
          ? [{ action: 'structure', label: 'Table structure', keys: 'Shift+Enter' } satisfies ActionDefinition]
          : []),
        reveal,
        copy,
      ];
    case 'schema':
      return [
        { action: 'reveal', label: 'Show in explorer', keys: 'Enter' },
        { action: 'query', label: 'New query', keys: 'Ctrl+Enter' },
        { action: 'er', label: 'ER diagram', keys: 'Shift+Enter' },
        copy,
      ];
    case 'connection':
      return [{ action: 'open', label: 'New query', keys: 'Enter' }, reveal];
    case 'tab':
      return [{ action: 'open', label: 'Switch to tab', keys: 'Enter' }];
    case 'saved':
      return [{ action: 'open', label: 'Open query', keys: 'Enter' }];
    case 'command':
      return [{ action: 'open', label: 'Run', keys: 'Enter' }];
  }
}

const OBJECT_ICONS = { index: Key, sequence: ArrowUpDown, trigger: Zap, synonym: ExternalLink };
const OBJECT_COLORS = {
  index: 'text-teal-400',
  sequence: 'text-amber-400',
  trigger: 'text-orange-400',
  synonym: 'text-cyan-400',
};

function ItemIcon({ item }: { item: QuickOpenItem }) {
  const size = 14;
  switch (item.kind) {
    case 'table':
      return <Table2 size={size} className="text-sky-400" />;
    case 'view':
      return <Table2 size={size} className="text-purple-400" />;
    case 'column':
      return <Columns3 size={size} className="text-gray-400" />;
    case 'routine':
      return (
        <SquareFunction size={size} className={item.subtype === 'procedure' ? 'text-pink-400' : 'text-emerald-400'} />
      );
    case 'object': {
      const type = item.object?.type ?? 'index';
      const Icon = OBJECT_ICONS[type];
      return <Icon size={size} className={OBJECT_COLORS[type]} />;
    }
    case 'schema':
      return <Folder size={size} className="text-amber-300" />;
    case 'connection':
      return <Database size={size} className="text-blue-400" />;
    case 'tab':
      return <FileCode2 size={size} className="text-blue-400" />;
    case 'saved':
      return <Bookmark size={size} className="text-yellow-400" />;
    case 'command':
      return <Terminal size={size} className="text-gray-400" />;
  }
}

const KIND_LABELS: Record<QuickOpenItem['kind'], string> = {
  tab: 'tab',
  table: 'table',
  view: 'view',
  column: 'column',
  routine: 'function',
  object: 'object',
  schema: 'schema',
  connection: 'connection',
  saved: 'saved query',
  command: 'command',
};

function kindLabel(item: QuickOpenItem) {
  if (item.kind === 'routine' || item.kind === 'object') return item.subtype ?? KIND_LABELS[item.kind];
  if (item.kind === 'tab' && item.subtype && item.subtype !== 'query') return `${item.subtype} tab`;
  return KIND_LABELS[item.kind];
}

function Highlighted({ text, positions, onAccent = false }: { text: string; positions: number[]; onAccent?: boolean }) {
  return (
    <>
      {highlightParts(text, positions).map((part, index) =>
        part.match ? (
          <mark
            key={index}
            // On the selected (blue) row the match is white and underlined instead of blue.
            className={`bg-transparent font-semibold ${onAccent ? 'text-[white] underline underline-offset-2' : 'text-blue-400'}`}
          >
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** "schema.table" path of an item, with matched letters highlighted. */
function ParentPath({ result, active }: { result: QuickOpenResult; active: boolean }) {
  const { parents } = result.item;
  if (parents.length === 0) return null;
  const nodes: ReactNode[] = [];
  for (let index = parents.length - 1; index >= 0; index--) {
    nodes.push(
      <Highlighted key={index} text={parents[index]} positions={result.parentPositions[index] ?? []} onAccent={active} />,
    );
    if (index > 0) nodes.push(<span key={`dot-${index}`}>.</span>);
  }
  return <span className={`truncate text-[11px] ${active ? 'text-[white]/75' : 'text-(--c-737d8d)'}`}>{nodes}</span>;
}

export interface QuickOpenBadge {
  label: string;
  color: string;
}

/** Connection a search is limited to (Find in Database). */
export interface QuickOpenScope {
  connectionId: string;
  name: string;
  /** Short type label ("PG") and its text color class. */
  monogram: string;
  color: string;
}

/** Filters that make sense inside one database. */
const SCOPED_FILTERS = new Set<QuickOpenFilter>(['all', 'tables', 'columns', 'code']);

interface QuickOpenProps {
  items: QuickOpenItem[];
  /** Text the palette opens with (">" for commands). */
  initialQuery?: string;
  /** Limits the search to one connection; the user can remove it. */
  scope?: QuickOpenScope | null;
  recent: string[];
  activeConnectionId: string | null;
  /** Columns of a table (for the preview); null when not known. */
  columnsOf: (connectionId: string, schema: string, table: string) => string[] | null;
  badgeOf: (connectionId: string | null) => QuickOpenBadge | null;
  /** Actions the connection cannot do (e.g. SELECT queries on MongoDB). */
  isActionAvailable?: (item: QuickOpenItem, action: QuickOpenAction) => boolean;
  /** Object lists are still loading for connected databases. */
  indexing: boolean;
  /** Names of connections that are not searched (not connected in this session). */
  notIndexed: string[];
  onAction: (item: QuickOpenItem, action: QuickOpenAction) => void;
  onClose: () => void;
}

const KEY_LABELS: Record<ActionDefinition['keys'], string> = {
  Enter: '↵',
  'Ctrl+Enter': `${formatShortcut('Ctrl+')}↵`,
  'Shift+Enter': `${formatShortcut('Shift+')}↵`,
  'Alt+Enter': `${formatShortcut('Alt+')}↵`,
  'Ctrl+Shift+C': formatShortcut('Ctrl+Shift+C'),
};

export default function QuickOpen({
  items,
  initialQuery = '',
  scope: initialScope = null,
  recent,
  activeConnectionId,
  columnsOf,
  badgeOf,
  isActionAvailable,
  indexing,
  notIndexed,
  onAction,
  onClose,
}: QuickOpenProps) {
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState(initialScope);
  const filters = scope ? QUICK_OPEN_FILTERS.filter((item) => SCOPED_FILTERS.has(item.id)) : QUICK_OPEN_FILTERS;
  const [filter, setFilter] = useState<QuickOpenFilter>('all');
  const [selected, setSelected] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const pointerMoved = useRef(false);

  const results = useMemo(
    () =>
      searchQuickOpen(items, deferredQuery, {
        filter,
        recent,
        activeConnectionId,
        scopeConnectionId: scope?.connectionId ?? null,
        limit: scope ? 200 : 80,
      }),
    [items, deferredQuery, filter, recent, activeConnectionId, scope],
  );
  const index = Math.min(selected, Math.max(0, results.length - 1));
  const current = results[index] ?? null;
  const actions = current
    ? actionsFor(current.item).filter((definition) => isActionAvailable?.(current.item, definition.action) ?? true)
    : [];

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${index}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  // Preview: the table's columns, scrolled to the matched column.
  const previewTable =
    current && (current.item.kind === 'table' || current.item.kind === 'view' || current.item.kind === 'column') && current.item.connectionId
      ? {
          connectionId: current.item.connectionId,
          schema: current.item.parents.at(-1) ?? '',
          table: current.item.kind === 'column' ? current.item.parents[0] : current.item.name,
          column: current.item.kind === 'column' ? current.item.name : null,
        }
      : null;
  const previewColumns = previewTable
    ? columnsOf(previewTable.connectionId, previewTable.schema, previewTable.table)
    : null;

  useEffect(() => {
    previewRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: 'center' });
  }, [previewTable?.table, previewTable?.column]);

  const run = (result: QuickOpenResult | null, action: QuickOpenAction) => {
    if (!result || result.item.disabled) return;
    if (!actionsFor(result.item).some((definition) => definition.action === action)) return;
    if (isActionAvailable && !isActionAvailable(result.item, action)) return;
    onAction(result.item, action);
  };

  const cycleFilter = (step: number) => {
    const position = filters.findIndex((item) => item.id === filter);
    const next = filters[(position + step + filters.length) % filters.length];
    setFilter(next.id);
    setSelected(0);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const mod = event.ctrlKey || event.metaKey;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setSelected(results.length ? (index + 1) % results.length : 0);
        return;
      case 'ArrowUp':
        event.preventDefault();
        setSelected(results.length ? (index - 1 + results.length) % results.length : 0);
        return;
      case 'PageDown':
        event.preventDefault();
        setSelected(Math.min(results.length - 1, index + 8));
        return;
      case 'PageUp':
        event.preventDefault();
        setSelected(Math.max(0, index - 8));
        return;
      case 'Tab':
        event.preventDefault();
        cycleFilter(event.shiftKey ? -1 : 1);
        return;
      case 'Backspace':
        // Backspace in an empty box removes the connection scope.
        if (scope && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
          event.preventDefault();
          setScope(null);
          setSelected(0);
        }
        return;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      case 'Enter': {
        event.preventDefault();
        if (!current) return;
        const keys = mod ? 'Ctrl+Enter' : event.shiftKey ? 'Shift+Enter' : event.altKey ? 'Alt+Enter' : 'Enter';
        const definition = actionsFor(current.item).find((item) => item.keys === keys);
        if (definition) run(current, definition.action);
        return;
      }
      default:
        if (mod && event.shiftKey && event.key.toLowerCase() === 'c') {
          event.preventDefault();
          run(current, 'copy');
        }
    }
  };

  const emptyQuery = query.trim() === '';
  const commandMode = query.trimStart().startsWith('>');

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[10vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quick Open"
        className="flex max-h-[72vh] w-full max-w-[880px] flex-col overflow-hidden rounded-xl border border-(--c-343a46) bg-(--c-1a1e27) shadow-[0_24px_60px_rgba(0,0,0,0.5)]"
      >
        <div className="flex items-center gap-3 border-b border-(--c-2b303b) px-4">
          <Search size={16} className="shrink-0 text-(--c-737d8d)" />
          {scope && (
            <span
              className="flex h-7 max-w-[45%] shrink-0 items-center gap-1.5 rounded-md bg-(--c-252a34) pl-1 pr-1 text-xs text-(--c-d5d8df)"
              title={`Searching only ${scope.name} (Backspace to search everywhere)`}
            >
              <span
                className={`flex h-5 min-w-5 items-center justify-center rounded px-0.5 text-[9px] font-bold ${scope.color}`}
                style={{ background: 'color-mix(in srgb, currentColor 14%, transparent)' }}
              >
                {scope.monogram}
              </span>
              <span className="truncate">{scope.name}</span>
              <button
                type="button"
                aria-label="Search everywhere"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setScope(null);
                  setSelected(0);
                }}
                className="flex size-5 shrink-0 items-center justify-center rounded text-(--c-858d9b) hover:bg-white/10 hover:text-(--c-e5e7eb)"
              >
                <X size={12} />
              </button>
            </span>
          )}
          <input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
            onKeyDown={onKeyDown}
            placeholder={
              scope
                ? 'Search schemas, tables, columns, functions…'
                : 'Search tables, columns, functions, tabs, saved queries…   (> for commands)'
            }
            spellCheck={false}
            aria-label="Search"
            aria-controls="quick-open-results"
            aria-activedescendant={current ? `quick-open-${index}` : undefined}
            className="h-12 flex-1 bg-transparent text-sm text-(--c-e5e7eb) outline-none placeholder:text-(--c-626b7a)"
          />
          {indexing && (
            <span className="flex items-center gap-1.5 text-[11px] text-(--c-737d8d)" title="Loading object lists of connected databases">
              <Loader2 size={12} className="animate-spin" /> Indexing
            </span>
          )}
        </div>

        {!commandMode && (
          <div className="flex items-center gap-1 border-b border-(--c-2b303b) px-3 py-1.5" role="tablist" aria-label="Filter">
            {filters.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={filter === item.id}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setFilter(item.id);
                  setSelected(0);
                }}
                className={`rounded-md px-2 py-0.5 text-[11px] ${
                  filter === item.id
                    ? 'bg-blue-500/15 text-blue-400'
                    : 'text-(--c-858d9b) hover:bg-(--c-252a34) hover:text-(--c-d5d8df)'
                }`}
              >
                {item.label}
              </button>
            ))}
            <span className="ml-auto text-[10px] text-(--c-626b7a)">Tab to switch</span>
          </div>
        )}

        <div className="flex min-h-0 flex-1">
          <div
            ref={listRef}
            id="quick-open-results"
            role="listbox"
            aria-label="Results"
            className="min-h-[120px] flex-1 overflow-y-auto py-1"
            onMouseMove={() => (pointerMoved.current = true)}
          >
            {emptyQuery && results.length > 0 && (
              <div className="px-4 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-(--c-626b7a)">
                {scope ? 'Recent, schemas and tables' : recent.length ? 'Recent and open' : 'Open tabs'}
              </div>
            )}
            {results.map((result, position) => {
              const { item } = result;
              const active = position === index;
              // Inside one connection its name and badge would repeat on every row.
              const badge = scope ? null : badgeOf(item.connectionId);
              return (
                <div
                  key={item.key}
                  id={`quick-open-${position}`}
                  data-index={position}
                  role="option"
                  aria-selected={active}
                  aria-disabled={item.disabled || undefined}
                  onMouseMove={() => {
                    if (pointerMoved.current && !active) setSelected(position);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    const definitions = actionsFor(item);
                    const wanted =
                      event.ctrlKey || event.metaKey ? 'Ctrl+Enter' : event.shiftKey ? 'Shift+Enter' : event.altKey ? 'Alt+Enter' : 'Enter';
                    run(result, (definitions.find((definition) => definition.keys === wanted) ?? definitions[0]).action);
                  }}
                  className={`mx-1.5 flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 ${
                    active ? 'bg-blue-600 text-[white]' : 'text-(--c-d5d8df)'
                  } ${item.disabled ? 'opacity-45' : ''}`}
                >
                  <span className="flex w-4 shrink-0 justify-center">
                    <ItemIcon item={item} />
                  </span>
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="truncate text-[13px]">
                      <Highlighted text={item.name} positions={result.positions} onAccent={active} />
                    </span>
                    <ParentPath result={result} active={active} />
                  </span>
                  {!scope && item.connectionName && item.kind !== 'connection' && (
                    <span className={`max-w-[150px] shrink-0 truncate text-[11px] ${active ? 'text-[white]/75' : 'text-(--c-737d8d)'}`}>
                      {item.connectionName}
                    </span>
                  )}
                  {badge && (
                    <span
                      className="shrink-0 rounded px-1 text-[9px] font-semibold leading-4 tracking-wide"
                      style={{ color: active ? 'white' : badge.color, background: `${badge.color}33` }}
                    >
                      {badge.label}
                    </span>
                  )}
                  {item.shortcut ? (
                    <kbd className={`shrink-0 text-[11px] ${active ? 'text-[white]/80' : 'text-(--c-737d8d)'}`}>
                      {formatShortcut(item.shortcut)}
                    </kbd>
                  ) : (
                    <span
                      className={`w-[70px] shrink-0 text-right text-[10px] uppercase tracking-wide ${
                        active ? 'text-[white]/70' : 'text-(--c-626b7a)'
                      }`}
                    >
                      {kindLabel(item)}
                    </span>
                  )}
                </div>
              );
            })}
            {results.length === 0 && (
              <div className="px-6 py-8 text-center text-xs text-(--c-737d8d)">
                {scope && indexing ? (
                  <span className="inline-flex items-center gap-2">
                    <Loader2 size={13} className="animate-spin" /> Loading {scope.name}…
                  </span>
                ) : scope ? (
                  <>Nothing found in {scope.name}{emptyQuery ? '' : ` for “${query.trim()}”`}.</>
                ) : emptyQuery ? (
                  <>Type to search every connected database, open tabs, saved queries and commands.</>
                ) : (
                  <>
                    No results for “{query.trim()}”.
                    {notIndexed.length > 0 && (
                      <div className="mt-1.5">
                        Not searched (not connected): {notIndexed.slice(0, 4).join(', ')}
                        {notIndexed.length > 4 ? ` and ${notIndexed.length - 4} more` : ''}.
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {previewTable && (
            <div className="hidden w-[230px] shrink-0 flex-col border-l border-(--c-2b303b) bg-(--c-171a21) md:flex">
              <div className="border-b border-(--c-2b303b) px-3 py-2">
                <div className="truncate text-xs font-semibold text-(--c-e5e7eb)" title={previewTable.table}>
                  {previewTable.table}
                </div>
                <div className="truncate text-[10px] text-(--c-737d8d)">
                  {previewTable.schema}
                  {previewColumns ? ` · ${previewColumns.length} column${previewColumns.length === 1 ? '' : 's'}` : ''}
                </div>
              </div>
              <div ref={previewRef} className="flex-1 overflow-y-auto py-1">
                {previewColumns ? (
                  previewColumns.map((column) => {
                    const isCurrent = column === previewTable.column;
                    return (
                      <div
                        key={column}
                        data-current={isCurrent || undefined}
                        className={`flex items-center gap-2 px-3 py-[3px] text-[11px] ${
                          isCurrent ? 'bg-blue-500/15 font-semibold text-blue-400' : 'text-(--c-aab1bd)'
                        }`}
                      >
                        <Columns3 size={11} className="shrink-0 opacity-60" />
                        <span className="truncate">{column}</span>
                      </div>
                    );
                  })
                ) : (
                  <div className="px-3 py-3 text-[11px] text-(--c-737d8d)">Columns are not loaded for this table.</div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 border-t border-(--c-2b303b) bg-(--c-171a21) px-4 py-1.5 text-[11px] text-(--c-737d8d)">
          {current && !current.item.disabled && !emptyQuery ? (
            actions.map((definition) => (
              <button
                key={definition.action}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => run(current, definition.action)}
                className="flex items-center gap-1.5 hover:text-(--c-d5d8df)"
              >
                <kbd className="rounded border border-(--c-343a46) px-1 text-[10px] text-(--c-aab1bd)">
                  {KEY_LABELS[definition.keys]}
                </kbd>
                {definition.label}
              </button>
            ))
          ) : (
            <span>
              Tips: <code className="text-(--c-aab1bd)">orders.cust</code> column in table ·{' '}
              <code className="text-(--c-aab1bd)">sales.</code> inside schema ·{' '}
              <code className="text-(--c-aab1bd)">#email</code> columns
              {!scope && (
                <>
                  {' '}· <code className="text-(--c-aab1bd)">@prod</code> connection ·{' '}
                  <code className="text-(--c-aab1bd)">&gt;</code> commands
                </>
              )}
            </span>
          )}
          {!scope && notIndexed.length > 0 && !emptyQuery && results.length > 0 && (
            <span className="ml-auto" title={`Not connected: ${notIndexed.join(', ')}`}>
              {notIndexed.length} connection{notIndexed.length === 1 ? '' : 's'} not searched
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
