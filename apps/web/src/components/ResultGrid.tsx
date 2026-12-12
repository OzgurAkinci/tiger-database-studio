import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Copy,
  ExternalLink,
  Key,
  Pencil,
  ScrollText,
  Search,
  X,
} from '../icons';
import type { DatabaseType, TableSort } from '@tiger-database-studio/contracts';

import { useAppSettings } from '../hooks/useSettings';
import {
  describeCell,
  formatStat,
  selectionStats,
  toTsv,
  type CellDetail,
} from '../lib/cellValue';
import { dateFormatter } from '../lib/dateFormat';
import { formatCellValue } from '../lib/format';
import type { MenuEntry } from '../lib/menu';
import { sortRowIndexes } from '../lib/resultSort';
import type { ColumnInfo } from '../lib/columnInfo';
import {
  toCsvText,
  toInsertStatements,
  toJsonText,
  toMarkdown,
} from '../lib/resultFormats';
import { matchesShortcut, shortcutFor } from '../lib/shortcuts';
import ContextMenu from './ContextMenu';

export type RowState = 'new' | 'deleted' | 'selected' | null;

export type { ColumnInfo };

export interface RowPanelControls {
  close: () => void;
  /** true: opened by double-click / Enter, so keyboard focus moves to the focused column's field. */
  focusField: boolean;
  /** Called after the field has been focused. */
  onFieldFocused: () => void;
}

interface ResultGridProps {
  columns: string[];
  rows: Record<string, unknown>[];
  /** First row number (offset + 1 in paged views). */
  startIndex?: number;
  sort?: TableSort | null;
  /**
   * When set, sorting is done by the caller (e.g. ORDER BY on the server).
   * Otherwise clicking a header sorts the loaded rows in place, by value type.
   */
  onSortChange?: (sort: TableSort | null) => void;
  /** Type, nullability, comment… per column, shown in the header tooltip. */
  columnInfo?: Record<string, ColumnInfo>;
  /** Primary key columns, marked with a key icon in the header. */
  primaryKey?: string[];
  /** Content shown below the table inside the scroll area (e.g. "empty table"). */
  children?: ReactNode;
  /**
   * Search/filter bar on top: filters the loaded rows without rerunning the
   * query. Not used for editable tables (it changes row order).
   */
  searchable?: boolean;
  /**
   * When set, the search bar is rendered inside this element (e.g. the header
   * row of the results panel) instead of above the table, which then uses the full height.
   */
  searchTarget?: HTMLElement | null;
  /** Table name and quoting for "Copy as INSERT". */
  tableName?: string | null;
  databaseType?: DatabaseType | null;

  // --- Editing (Data Viewer) ---
  getRowState?: (rowIndex: number) => RowState;
  isCellChanged?: (rowIndex: number, column: string) => boolean;
  /** Untouched cell in a new row (the database default will be used). */
  isCellDefault?: (rowIndex: number, column: string) => boolean;
  editingCell?: { rowIndex: number; column: string } | null;
  renderEditor?: (rowIndex: number, column: string) => ReactNode;
  /** When set, double-click / Enter / F2 edits the cell; otherwise the detail panel opens. */
  onCellDoubleClick?: (rowIndex: number, column: string) => void;
  onRowNumberClick?: (rowIndex: number, event: React.MouseEvent) => void;

  // --- Relationships (foreign key navigation) ---
  /** Description of the linked record if the cell references one (button tooltip), else null. */
  cellLink?: (rowIndex: number, column: string) => string | null;
  /** Opens the linked record (cell button or Ctrl+click). */
  onCellLink?: (rowIndex: number, column: string) => void;
  /** Row-specific items added to the context menu. */
  rowMenu?: (rowIndex: number, column: string) => MenuEntry[];

  // --- Row panel (editing query results) ---
  /**
   * When set, double-click / Enter opens this panel on the right (instead of the
   * detail panel); it follows the focused row. F2 still edits the cell via `onCellDoubleClick`.
   */
  rowPanel?: (rowIndex: number, column: string, panel: RowPanelControls) => ReactNode;
  /** Label of the row panel button in the status bar. */
  rowPanelLabel?: string;
}

interface Pos {
  row: number;
  col: number;
}

type CopyFormat = 'tsv' | 'tsvHeader' | 'csv' | 'json' | 'markdown' | 'insert';

/** No summary is computed when more cells are selected (keeps the UI responsive). */
const MAX_SUMMARY_CELLS = 500_000;
const PAGE_ROWS = 20;
const MIN_COLUMN_WIDTH = 48;
const ROW_NUMBER_KEY = '\u0000#';

// --- Row virtualization ------------------------------------------------------
// Only the rows in view (plus a margin) are rendered. Large results otherwise
// create rows × columns DOM cells, and hidden tabs keep them all in memory.
/** Results with more rows than this are virtualized. */
const VIRTUAL_THRESHOLD = 150;
/** Rows rendered above and below the viewport. */
const OVERSCAN = 20;
/** The rendered window moves in steps of this many rows (fewer re-renders while scrolling). */
const WINDOW_STEP = 10;
/** Row height used until the first row has been measured. */
const DEFAULT_ROW_HEIGHT = 30;
/** Rows rendered before the viewport has been measured. */
const INITIAL_WINDOW = 80;

interface RowWindow {
  start: number;
  end: number;
}

const isMac = window.desktopAPI?.platform === 'darwin';

function nextSort(
  current: TableSort | null | undefined,
  column: string,
): TableSort | null {
  if (current?.column !== column) return { column, direction: 'asc' };
  if (current.direction === 'asc') return { column, direction: 'desc' };
  return null;
}

/** Highlights the matching text when searching. */
function Highlighted({ text, needle }: { text: string; needle: string }) {
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let index = 0;
  for (let found = lower.indexOf(needle); found !== -1; found = lower.indexOf(needle, index)) {
    if (found > index) parts.push(text.slice(index, found));
    parts.push(
      <mark key={found} className="rounded-sm bg-amber-400/30 text-inherit">
        {text.slice(found, found + needle.length)}
      </mark>,
    );
    index = found + needle.length;
  }
  parts.push(text.slice(index));
  return <>{parts}</>;
}

type Display = (value: unknown) => string;

function Cell({
  value,
  nullText,
  needle,
  display,
}: {
  value: unknown;
  nullText: string;
  needle: string;
  display: Display;
}) {
  if (value === null || value === undefined) {
    return (
      <span className="text-gray-600 italic">
        {needle ? <Highlighted text={nullText} needle={needle} /> : nullText}
      </span>
    );
  }

  if (typeof value === 'boolean') {
    return (
      <span className={value ? 'text-emerald-400' : 'text-gray-500'}>
        {String(value)}
      </span>
    );
  }

  const text = display(value);
  return needle ? <Highlighted text={text} needle={needle} /> : <>{text}</>;
}

/** Text compared when searching (same as what the table shows). */
function searchText(value: unknown, nullText: string, display: Display): string {
  return value === null || value === undefined ? nullText : display(value);
}

const rowStateClass: Record<Exclude<RowState, null>, string> = {
  new: 'bg-emerald-500/[0.07]',
  deleted: 'bg-red-500/10 line-through text-red-300/70',
  selected: 'bg-blue-500/10',
};

const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export default function ResultGrid({
  columns,
  rows,
  startIndex = 1,
  sort,
  onSortChange,
  columnInfo,
  primaryKey = [],
  children,
  searchable = false,
  searchTarget = null,
  tableName,
  databaseType = null,
  getRowState,
  isCellChanged,
  isCellDefault,
  editingCell,
  renderEditor,
  onCellDoubleClick,
  onRowNumberClick,
  cellLink,
  onCellLink,
  rowMenu,
  rowPanel,
  rowPanelLabel = 'Row',
}: ResultGridProps) {
  const keyColumns = new Set(primaryKey);
  const settings = useAppSettings();
  const { nullText, dates } = settings.results;
  // Dates use the format from settings (display only; copy and export use the
  // raw value). The raw value is shown on hover.
  const display = useMemo<Display>(() => {
    const formatDate = dateFormatter(dates);
    return (value) => formatDate(value) ?? formatCellValue(value);
  }, [dates]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const theadRef = useRef<HTMLTableSectionElement>(null);
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);

  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [focus, setFocus] = useState<Pos | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [rowPanelOpen, setRowPanelOpen] = useState(false);
  /** Double-click / Enter: the panel moves keyboard focus to the focused column's field. */
  const [panelFocus, setPanelFocus] = useState(false);
  const panelOpen = rowPanel ? rowPanelOpen : false;
  const [copied, setCopied] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [search, setSearch] = useState('');
  const [searchColumn, setSearchColumn] = useState('');
  /** Sort of the loaded rows (when the caller does not sort). */
  const [localSort, setLocalSort] = useState<TableSort | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; column: string } | null>(null);
  const [headerTip, setHeaderTip] = useState<{ column: string; rect: DOMRect } | null>(null);
  const tipTimer = useRef<number | undefined>(undefined);
  /** Column widths set by dragging; when empty the table sizes to its content. */
  const [widths, setWidths] = useState<Record<string, number>>({});
  /**
   * Largest width seen per column while virtualized: only the rendered rows
   * size the columns, so they must not shrink again while scrolling.
   */
  const [autoWidths, setAutoWidths] = useState<Record<string, number>>({});

  // Reset the selection when a new result (different columns) arrives.
  const [lastColumns, setLastColumns] = useState(columns);
  if (columns !== lastColumns) {
    setLastColumns(columns);
    setAnchor(null);
    setFocus(null);
    // If the columns changed, widths and the column filter are reset too.
    if (columns.join('\u0000') !== lastColumns.join('\u0000')) {
      setWidths({});
      setAutoWidths({});
      setSearch('');
      setSearchColumn('');
      setLocalSort(null);
    }
  }

  // --- Search / filter ------------------------------------------------------
  const needle = searchable ? search.trim().toLowerCase() : '';
  const visible = useMemo(() => {
    if (!needle) return null;
    const searched = searchColumn && columns.includes(searchColumn) ? [searchColumn] : columns;
    const indexes: number[] = [];
    rows.forEach((row, index) => {
      if (searched.some((column) => searchText(row[column], nullText, display).toLowerCase().includes(needle))) {
        indexes.push(index);
      }
    });
    return indexes;
  }, [needle, searchColumn, columns, rows, nullText, display]);

  // --- Sorting ----------------------------------------------------------------
  const activeSort = onSortChange ? (sort ?? null) : localSort;
  const sortType = localSort ? columnInfo?.[localSort.column]?.type : undefined;
  /** Source row indexes in display order (null: all rows, unchanged). */
  const order = useMemo(() => {
    if (onSortChange || !localSort || !columns.includes(localSort.column)) return visible;
    const base = visible ?? rows.map((_, index) => index);
    return sortRowIndexes(rows, base, localSort.column, localSort.direction, sortType);
  }, [onSortChange, localSort, sortType, columns, visible, rows]);

  const changeSort = (next: TableSort | null) => {
    if (onSortChange) {
      onSortChange(next);
      return;
    }
    setLocalSort(next);
    setAnchor(null);
    setFocus(null);
  };

  const viewRows = useMemo(
    () => (order ? order.map((index) => rows[index]) : rows),
    [order, rows],
  );
  /** Original index of a visible row (for editing callbacks). */
  const sourceIndex = (index: number) => (order ? order[index] : index);
  const highlightColumn = (column: string) =>
    needle && (!searchColumn || searchColumn === column) ? needle : '';

  const changeSearch = (value: string, column = searchColumn) => {
    setSearch(value);
    setSearchColumn(column);
    setAnchor(null);
    setFocus(null);
  };

  // If the row count shrank (page, delete, filter), clamp the selection.
  const lastRow = viewRows.length - 1;
  const lastCol = columns.length - 1;
  const fit = (pos: Pos | null): Pos | null =>
    pos && lastRow >= 0 && lastCol >= 0
      ? { row: clamp(pos.row, 0, lastRow), col: clamp(pos.col, 0, lastCol) }
      : null;
  const a = fit(anchor);
  const f = fit(focus);

  const hasRange = a !== null && f !== null;
  const r1 = hasRange ? Math.min(a.row, f.row) : 0;
  const r2 = hasRange ? Math.max(a.row, f.row) : 0;
  const c1 = hasRange ? Math.min(a.col, f.col) : 0;
  const c2 = hasRange ? Math.max(a.col, f.col) : 0;
  const range = useMemo(
    () => (hasRange ? { r1, r2, c1, c2 } : null),
    [hasRange, r1, r2, c1, c2],
  );

  const inRange = (row: number, col: number) =>
    range !== null && row >= range.r1 && row <= range.r2 && col >= range.c1 && col <= range.c2;

  useEffect(() => {
    const stop = () => {
      dragging.current = false;
    };
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // --- Row virtualization ---------------------------------------------------
  const rowCount = viewRows.length;
  const virtual = rowCount > VIRTUAL_THRESHOLD;
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);
  const rowHeightRef = useRef(rowHeight);
  const [rowWindow, setRowWindow] = useState<RowWindow>({ start: 0, end: INITIAL_WINDOW });
  const containerWidth = useRef(0);
  /** Cell to scroll into view once it is rendered (keyboard navigation). */
  const revealRef = useRef<Pos | null>(null);

  const updateWindow = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const height = rowHeightRef.current;
    const offset = element.scrollTop - (theadRef.current?.offsetHeight ?? 0);
    const first = Math.max(0, Math.floor(offset / height) - OVERSCAN);
    const last = Math.ceil((offset + element.clientHeight) / height) + OVERSCAN;
    const start = Math.floor(first / WINDOW_STEP) * WINDOW_STEP;
    const end = Math.ceil(last / WINDOW_STEP) * WINDOW_STEP;
    setRowWindow((previous) =>
      previous.start === start && previous.end === end ? previous : { start, end },
    );
  }, []);

  // Viewport size changes (including the tab being hidden or shown again).
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      updateWindow();
      if (element.clientWidth !== containerWidth.current) {
        containerWidth.current = element.clientWidth;
        setAutoWidths((current) => (Object.keys(current).length ? {} : current));
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateWindow]);

  useLayoutEffect(() => {
    if (virtual) updateWindow();
  }, [virtual, rowCount, rowHeight, updateWindow]);

  const winStart = virtual ? Math.min(rowWindow.start, rowCount) : 0;
  const winEnd = virtual ? Math.min(rowWindow.end, rowCount) : rowCount;

  // After every render: measure the row height and column widths, and scroll a
  // pending keyboard target into view once its row is rendered.
  useLayoutEffect(() => {
    if (virtual) {
      const rendered = tbodyRef.current?.querySelectorAll<HTMLElement>(':scope > tr[data-row]');
      if (rendered && rendered.length > 0) {
        const first = rendered[0];
        const last = rendered[rendered.length - 1];
        const height = (last.offsetTop + last.offsetHeight - first.offsetTop) / rendered.length;
        if (height > 0 && Math.abs(height - rowHeightRef.current) > 0.5) {
          rowHeightRef.current = height;
          setRowHeight(height);
        }
      }
      if (Object.keys(widths).length === 0) {
        let grown = false;
        const next = { ...autoWidths };
        theadRef.current?.querySelectorAll<HTMLElement>('th[data-col]').forEach((th) => {
          const width = Math.ceil(th.getBoundingClientRect().width);
          const key = th.dataset.col!;
          if (width > (next[key] ?? 0)) {
            next[key] = width;
            grown = true;
          }
        });
        if (grown) setAutoWidths(next);
      }
    }

    const target = revealRef.current;
    if (target && (!virtual || (target.row >= winStart && target.row < winEnd))) {
      revealRef.current = null;
      scrollRef.current
        ?.querySelector(`[data-cell="${target.row}:${target.col}"]`)
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [virtual, winStart, winEnd, widths, autoWidths, viewRows, columns, settings]);

  // Keep the cell moved with the keyboard in view. In a virtualized grid the
  // row may not be rendered yet: scroll vertically by position first.
  useEffect(() => {
    if (!focus) return;
    const element = scrollRef.current;
    const row = clamp(focus.row, 0, Math.max(0, rowCount - 1));
    if (element && virtual) {
      const height = rowHeightRef.current;
      const head = theadRef.current?.offsetHeight ?? 0;
      const top = row * height;
      if (top < element.scrollTop) element.scrollTop = top;
      else if (head + top + height > element.scrollTop + element.clientHeight) {
        element.scrollTop = head + top + height - element.clientHeight;
      }
    }
    const cell = element?.querySelector(`[data-cell="${row}:${focus.col}"]`);
    if (cell) cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    revealRef.current = cell ? null : { row, col: focus.col };
    // Only when the focus moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const stats = useMemo(() => {
    if (!range) return null;
    const cells = (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1);
    if (cells > MAX_SUMMARY_CELLS) return { cells, tooMany: true as const };
    const values: unknown[] = [];
    for (let row = range.r1; row <= range.r2; row++) {
      for (let col = range.c1; col <= range.c2; col++) values.push(viewRows[row]?.[columns[col]]);
    }
    return { ...selectionStats(values), tooMany: false as const };
  }, [range, viewRows, columns]);

  // --- Copying -------------------------------------------------------------
  /**
   * Copies the selection to the clipboard in the given format. wholeRows: all
   * columns of the selected rows (instead of only the selected cells).
   */
  const copyAs = useCallback(
    async (format: CopyFormat, wholeRows = false) => {
      if (!range) return;
      const selectedRows = viewRows.slice(range.r1, range.r2 + 1);
      const selectedColumns = wholeRows ? columns : columns.slice(range.c1, range.c2 + 1);

      const text = (() => {
        switch (format) {
          case 'tsv':
            return toTsv(selectedRows, selectedColumns, false);
          case 'tsvHeader':
            return toTsv(selectedRows, selectedColumns, true);
          case 'csv':
            return toCsvText(selectedColumns, selectedRows);
          case 'json':
            return toJsonText(selectedColumns, selectedRows);
          case 'markdown':
            return toMarkdown(selectedColumns, selectedRows, nullText);
          case 'insert':
            return toInsertStatements(tableName || 'table_name', selectedColumns, selectedRows, databaseType);
        }
      })();

      try {
        await navigator.clipboard.writeText(text);
        const rowCount = selectedRows.length;
        const cells = rowCount * selectedColumns.length;
        setCopied(
          format === 'tsv' || format === 'tsvHeader'
            ? cells === 1
              ? 'Copied'
              : `Copied ${cells.toLocaleString()} cells`
            : `Copied ${rowCount.toLocaleString()} row${rowCount === 1 ? '' : 's'} as ${COPY_LABELS[format]}`,
        );
      } catch {
        setCopied('Clipboard is not available');
      }
    },
    [range, viewRows, columns, nullText, tableName, databaseType],
  );

  const select = (pos: Pos, extend: boolean) => {
    if (!extend || !a) setAnchor(pos);
    setFocus(pos);
  };

  const editOrDetail = (row: number, col: number, inline = false) => {
    if (rowPanel && !inline) {
      setDetailOpen(false);
      setRowPanelOpen(true);
      setPanelFocus(true);
    } else if (onCellDoubleClick) onCellDoubleClick(sourceIndex(row), columns[col]);
    else setDetailOpen(true);
  };

  const closeRowPanel = () => {
    setRowPanelOpen(false);
    scrollRef.current?.focus({ preventScroll: true });
  };

  const focusSearch = () => {
    searchRef.current?.focus();
    searchRef.current?.select();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isTypingTarget(event.target)) return;
    if (searchable && matchesShortcut(event.nativeEvent, shortcutFor('findInResults', settings.shortcuts), isMac)) {
      event.preventDefault();
      focusSearch();
      return;
    }
    if (lastRow < 0 || lastCol < 0) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;

    if (mod && key.toLowerCase() === 'a') {
      event.preventDefault();
      setAnchor({ row: 0, col: 0 });
      setFocus({ row: lastRow, col: lastCol });
      return;
    }
    if (mod && key.toLowerCase() === 'c') {
      if (!range) return;
      event.preventDefault();
      void copyAs(event.shiftKey ? 'tsvHeader' : 'tsv');
      return;
    }
    if (key === 'Escape') {
      if (detailOpen) setDetailOpen(false);
      else if (panelOpen) setRowPanelOpen(false);
      else {
        setAnchor(null);
        setFocus(null);
      }
      return;
    }
    if ((key === 'Enter' || key === 'F2') && f) {
      event.preventDefault();
      editOrDetail(f.row, f.col, key === 'F2');
      return;
    }

    const current = f ?? { row: 0, col: 0 };
    let next: Pos;
    switch (key) {
      case 'ArrowUp':
        next = { row: mod ? 0 : current.row - 1, col: current.col };
        break;
      case 'ArrowDown':
        next = { row: mod ? lastRow : current.row + 1, col: current.col };
        break;
      case 'ArrowLeft':
        next = { row: current.row, col: mod ? 0 : current.col - 1 };
        break;
      case 'ArrowRight':
        next = { row: current.row, col: mod ? lastCol : current.col + 1 };
        break;
      case 'Home':
        next = { row: mod ? 0 : current.row, col: 0 };
        break;
      case 'End':
        next = { row: mod ? lastRow : current.row, col: lastCol };
        break;
      case 'PageUp':
        next = { row: current.row - PAGE_ROWS, col: current.col };
        break;
      case 'PageDown':
        next = { row: current.row + PAGE_ROWS, col: current.col };
        break;
      default:
        return;
    }

    event.preventDefault();
    const pos = { row: clamp(next.row, 0, lastRow), col: clamp(next.col, 0, lastCol) };
    select(pos, event.shiftKey);
  };

  // --- Column width ---------------------------------------------------------
  const fixedLayout = Object.keys(widths).length > 0;

  /** The first drag captures every column's current width and switches the table to a fixed layout. */
  const startColumnResize = (column: string, event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const measured: Record<string, number> = { ...widths };
    if (!fixedLayout) {
      tableRef.current?.querySelectorAll<HTMLElement>('thead th[data-col]').forEach((th) => {
        measured[th.dataset.col!] = th.getBoundingClientRect().width;
      });
    }
    const startX = event.clientX;
    const startWidth = measured[column] ?? MIN_COLUMN_WIDTH;
    setWidths(measured);

    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'col-resize';
    const move = (moveEvent: PointerEvent) =>
      setWidths((current) => ({
        ...current,
        [column]: Math.max(MIN_COLUMN_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)),
      }));
    const stop = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
      document.body.style.cursor = '';
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };

  const tableWidth = fixedLayout
    ? Object.values(widths).reduce((sum, width) => sum + width, 0)
    : undefined;
  const widthStyle = (key: string) =>
    widths[key] !== undefined
      ? { width: widths[key], minWidth: widths[key], maxWidth: widths[key] }
      : virtual && autoWidths[key] !== undefined
        ? { minWidth: autoWidths[key] }
        : undefined;

  // --- Column headers: tooltip and menu --------------------------------------
  const hideHeaderTip = () => {
    window.clearTimeout(tipTimer.current);
    setHeaderTip(null);
  };
  const showHeaderTip = (column: string, element: HTMLElement) => {
    window.clearTimeout(tipTimer.current);
    tipTimer.current = window.setTimeout(() => {
      if (element.isConnected) setHeaderTip({ column, rect: element.getBoundingClientRect() });
    }, 450);
  };
  useEffect(() => () => window.clearTimeout(tipTimer.current), []);

  const selectColumn = (column: string) => {
    const col = columns.indexOf(column);
    if (col < 0 || lastRow < 0) return;
    setAnchor({ row: 0, col });
    setFocus({ row: lastRow, col });
  };

  const headerMenuItems = (column: string): MenuEntry[] => {
    const active = activeSort?.column === column ? activeSort.direction : null;
    return [
      {
        label: 'Sort Ascending',
        disabled: active === 'asc',
        onSelect: () => changeSort({ column, direction: 'asc' }),
      },
      {
        label: 'Sort Descending',
        disabled: active === 'desc',
        onSelect: () => changeSort({ column, direction: 'desc' }),
      },
      { label: 'Clear Sort', disabled: !activeSort, onSelect: () => changeSort(null) },
      { separator: true },
      { label: 'Select Column', disabled: lastRow < 0, onSelect: () => selectColumn(column) },
      { label: 'Copy Column Name', onSelect: () => void navigator.clipboard?.writeText(column) },
      ...(columnInfo?.[column]?.type
        ? ([
            {
              label: 'Copy Name and Type',
              onSelect: () => void navigator.clipboard?.writeText(`${column} ${columnInfo[column].type}`),
            },
          ] satisfies MenuEntry[])
        : []),
      ...(fixedLayout
        ? ([{ separator: true }, { label: 'Reset Column Widths', onSelect: () => setWidths({}) }] satisfies MenuEntry[])
        : []),
    ];
  };

  // --- Context menu ---------------------------------------------------------
  const openMenu = (event: React.MouseEvent, row: number, col: number) => {
    event.preventDefault();
    if (!inRange(row, col)) select({ row, col }, false);
    scrollRef.current?.focus({ preventScroll: true });
    setMenu({ x: event.clientX, y: event.clientY });
  };

  const copyFormatsMenu = (wholeRows: boolean): MenuEntry[] => [
    { label: 'Tab-separated (Excel)', onSelect: () => void copyAs('tsvHeader', wholeRows) },
    { label: 'CSV', onSelect: () => void copyAs('csv', wholeRows) },
    { label: 'JSON', onSelect: () => void copyAs('json', wholeRows) },
    { label: 'Markdown table', onSelect: () => void copyAs('markdown', wholeRows) },
    { label: 'SQL INSERT statements', onSelect: () => void copyAs('insert', wholeRows) },
  ];

  const menuItems = (): MenuEntry[] => {
    const focusValue = f ? viewRows[f.row]?.[columns[f.col]] : undefined;
    const extra = f && rowMenu ? rowMenu(sourceIndex(f.row), columns[f.col]) : [];
    return [
      ...(extra.length ? [...extra, { separator: true } satisfies MenuEntry] : []),
      { label: 'Copy', shortcut: 'Ctrl+C', onSelect: () => void copyAs('tsv') },
      { label: 'Copy with Headers', shortcut: 'Ctrl+Shift+C', onSelect: () => void copyAs('tsvHeader') },
      { label: 'Copy Selection As', submenu: copyFormatsMenu(false), onSelect: () => undefined },
      { label: 'Copy Rows As (all columns)', submenu: copyFormatsMenu(true), onSelect: () => undefined },
      { separator: true },
      {
        label: 'Show Value',
        shortcut: rowPanel ? undefined : 'Enter',
        disabled: !f,
        onSelect: () => {
          setRowPanelOpen(false);
          setDetailOpen(true);
        },
      },
      ...(searchable && f
        ? ([
            {
              label: 'Filter by This Value',
              onSelect: () => changeSearch(searchText(focusValue, nullText, display), columns[f.col]),
            },
          ] satisfies MenuEntry[])
        : []),
      ...(fixedLayout
        ? ([{ label: 'Reset Column Widths', onSelect: () => setWidths({}) }] satisfies MenuEntry[])
        : []),
    ];
  };

  const detailCell = f && detailOpen ? { pos: f, value: viewRows[f.row]?.[columns[f.col]] } : null;

  const searchBar = searchable && (
    <div
      className={
        searchTarget
          ? 'flex min-w-0 items-center gap-2 text-[11px]'
          : 'flex h-8 shrink-0 items-center gap-2 border-b border-(--c-292d36) bg-(--c-14171d) px-2 text-[11px]'
      }
    >
      <div className="flex h-6 w-44 min-w-0 shrink items-center xl:w-64 gap-1.5 rounded border border-(--c-303541) bg-(--c-1c2029) px-2 focus-within:border-blue-500">
        <Search size={11} className="shrink-0 text-gray-500" />
        <input
          ref={searchRef}
          value={search}
          onChange={(event) => changeSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              if (search) changeSearch('');
              else scrollRef.current?.focus();
            } else if (event.key === 'Enter' || event.key === 'ArrowDown') {
              event.preventDefault();
              scrollRef.current?.focus();
              if (viewRows.length > 0) select({ row: 0, col: 0 }, false);
            }
          }}
          placeholder={`Search in results (${formatShortcutLabel(shortcutFor('findInResults', settings.shortcuts))})`}
          aria-label="Search in results"
          className="min-w-0 flex-1 bg-transparent text-gray-200 outline-none placeholder:text-gray-600"
        />
        {search && (
          <button
            type="button"
            onClick={() => changeSearch('')}
            title="Clear (Esc)"
            className="text-gray-500 hover:text-white"
          >
            <X size={11} />
          </button>
        )}
      </div>
      <select
        value={searchColumn}
        onChange={(event) => changeSearch(search, event.target.value)}
        aria-label="Search column"
        className="h-6 max-w-40 rounded border border-(--c-303541) bg-(--c-1c2029) px-1.5 text-gray-300 outline-none"
      >
        <option value="">All columns</option>
        {columns.map((column) => (
          <option key={column} value={column}>
            {column}
          </option>
        ))}
      </select>
      {visible && (
        <span className="whitespace-nowrap tabular-nums text-gray-500">
          {visible.length.toLocaleString()} of {rows.length.toLocaleString()} rows
        </span>
      )}
      {fixedLayout && (
        <button
          type="button"
          onClick={() => setWidths({})}
          className={`${searchTarget ? '' : 'ml-auto '}whitespace-nowrap text-gray-500 hover:text-white`}
          title="Fit columns to their content again"
        >
          Reset widths
        </button>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {searchBar && (searchTarget ? createPortal(searchBar, searchTarget) : searchBar)}

      <div className="flex min-h-0 flex-1">
        <div
          ref={scrollRef}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onScroll={() => {
            if (headerTip) hideHeaderTip();
            if (virtual) updateWindow();
          }}
          className="relative min-w-0 flex-1 overflow-auto outline-none"
          aria-label="Result grid"
        >
          <table
            ref={tableRef}
            className={`border-collapse text-left ${fixedLayout ? '' : 'w-full'}`}
            style={{
              fontFamily: 'var(--app-font-grid)',
              fontSize: 'var(--app-grid-font-size, 12px)',
              ...(fixedLayout && { tableLayout: 'fixed', width: tableWidth }),
            }}
          >
            <thead ref={theadRef} className="sticky top-0 z-10 bg-(--c-1b1f28)">
              <tr>
                <th
                  data-col={ROW_NUMBER_KEY}
                  style={widthStyle(ROW_NUMBER_KEY)}
                  className="w-12 px-(--app-grid-pad-x) py-(--app-grid-head-pad-y) border-b border-r border-(--c-303541) text-[0.85em] font-semibold text-gray-600 text-right"
                >
                  #
                </th>

                {columns.map((column) => {
                  const active = activeSort?.column === column;
                  const label = (
                    <>
                      {keyColumns.has(column) && (
                        <Key size={10} className="shrink-0 text-amber-400" aria-label="primary key" />
                      )}
                      <span className="truncate">{column}</span>
                    </>
                  );

                  return (
                    <th
                      key={column}
                      data-col={column}
                      style={widthStyle(column)}
                      aria-sort={active ? (activeSort?.direction === 'asc' ? 'ascending' : 'descending') : undefined}
                      onMouseEnter={(event) => showHeaderTip(column, event.currentTarget)}
                      onMouseLeave={hideHeaderTip}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        hideHeaderTip();
                        // Keyboard copy (Ctrl+C) works on the column selected from the menu.
                        scrollRef.current?.focus({ preventScroll: true });
                        setHeaderMenu({ x: event.clientX, y: event.clientY, column });
                      }}
                      className="group/th relative px-(--app-grid-pad-x) py-0 border-b border-r border-(--c-303541) text-[0.92em] font-semibold text-gray-400 whitespace-nowrap overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          hideHeaderTip();
                          changeSort(nextSort(activeSort, column));
                        }}
                        aria-label={`Sort by ${column}`}
                        className={`flex w-full min-w-0 items-center gap-1.5 py-(--app-grid-head-pad-y) hover:text-white ${active ? 'text-white' : ''}`}
                      >
                        {label}
                        {active ? (
                          activeSort?.direction === 'asc' ? (
                            <ArrowUp size={12} className="shrink-0 text-blue-400" />
                          ) : (
                            <ArrowDown size={12} className="shrink-0 text-blue-400" />
                          )
                        ) : (
                          <ArrowUpDown
                            size={11}
                            className="shrink-0 text-gray-700 opacity-0 transition-opacity group-hover/th:opacity-100"
                          />
                        )}
                      </button>
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={`Resize column ${column}`}
                        title="Drag to resize · double-click to fit all columns"
                        onPointerDown={(event) => startColumnResize(column, event)}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={() => setWidths({})}
                        className="absolute right-0 top-0 z-10 h-full w-1.5 cursor-col-resize hover:bg-blue-500/60 active:bg-blue-500"
                      />
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody ref={tbodyRef} className="select-none">
              {winStart > 0 && (
                <tr aria-hidden style={{ height: winStart * rowHeight }}>
                  <td colSpan={columns.length + 1} className="p-0" />
                </tr>
              )}
              {viewRows.slice(winStart, winEnd).map((row, offset) => {
                const rowIndex = winStart + offset;
                const source = sourceIndex(rowIndex);
                const state = getRowState?.(source) ?? null;

                return (
                  <tr
                    key={source}
                    data-row
                    className={state ? rowStateClass[state] : 'hover:bg-(--c-202530)'}
                  >
                    <td
                      onClick={(event) => onRowNumberClick?.(source, event)}
                      title={onRowNumberClick ? 'Select row (Shift/⌘ for multiple)' : undefined}
                      className={`px-(--app-grid-pad-x) py-(--app-grid-pad-y) border-b border-r border-(--c-292d36) text-[0.85em] text-right tabular-nums ${
                        state === 'new' ? 'text-emerald-400' : 'text-gray-600'
                      } ${onRowNumberClick ? 'cursor-pointer hover:text-white' : ''}`}
                    >
                      {state === 'new' ? '+' : startIndex + source}
                    </td>

                    {columns.map((column, colIndex) => {
                      const value = row[column];
                      const editing =
                        editingCell?.rowIndex === source && editingCell.column === column;
                      const changed = isCellChanged?.(source, column) ?? false;
                      const isDefault = isCellDefault?.(source, column) ?? false;
                      const selected = !editing && inRange(rowIndex, colIndex);
                      const focused = !editing && f?.row === rowIndex && f.col === colIndex;
                      const width = widths[column];
                      const link = editing || isDefault ? null : (cellLink?.(source, column) ?? null);

                      return (
                        <td
                          key={column}
                          data-cell={`${rowIndex}:${colIndex}`}
                          style={width !== undefined ? { maxWidth: width } : undefined}
                          onMouseDown={(event) => {
                            if (event.button !== 0 || editing) return;
                            // Ctrl/Cmd+click: open the linked record.
                            if (link && (event.ctrlKey || event.metaKey)) {
                              event.preventDefault();
                              onCellLink?.(source, column);
                              return;
                            }
                            select({ row: rowIndex, col: colIndex }, event.shiftKey);
                            dragging.current = !event.shiftKey;
                            scrollRef.current?.focus({ preventScroll: true });
                          }}
                          onMouseEnter={() => {
                            if (dragging.current) setFocus({ row: rowIndex, col: colIndex });
                          }}
                          onDoubleClick={() => editOrDetail(rowIndex, colIndex)}
                          onContextMenu={(event) => {
                            if (!editing) openMenu(event, rowIndex, colIndex);
                          }}
                          title={
                            editing || value === null || value === undefined
                              ? undefined
                              : formatCellValue(value)
                          }
                          className={`${width === undefined ? 'max-w-[420px]' : ''} truncate border-b border-r border-(--c-292d36) text-gray-300 whitespace-nowrap ${
                            editing ? 'p-0 select-text' : 'px-(--app-grid-pad-x) py-(--app-grid-pad-y)'
                          } ${changed ? 'bg-amber-500/15 text-amber-100' : selected ? 'bg-blue-500/20' : ''} ${
                            focused ? 'outline outline-1 -outline-offset-1 outline-blue-500' : ''
                          }`}
                        >
                          {editing && renderEditor ? (
                            renderEditor(source, column)
                          ) : isDefault ? (
                            <span className="text-gray-600 italic">DEFAULT</span>
                          ) : link ? (
                            <span className="flex min-w-0 items-center gap-1">
                              <span className="min-w-0 flex-1 truncate">
                                <Cell value={value} nullText={nullText} needle={highlightColumn(column)} display={display} />
                              </span>
                              <button
                                type="button"
                                tabIndex={-1}
                                title={`${link} (Ctrl+click)`}
                                aria-label={link}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onCellLink?.(source, column);
                                }}
                                className="shrink-0 rounded p-0.5 text-sky-500/70 hover:bg-sky-500/15 hover:text-sky-300"
                              >
                                <ExternalLink size={11} />
                              </button>
                            </span>
                          ) : (
                            <Cell value={value} nullText={nullText} needle={highlightColumn(column)} display={display} />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {winEnd < rowCount && (
                <tr aria-hidden style={{ height: (rowCount - winEnd) * rowHeight }}>
                  <td colSpan={columns.length + 1} className="p-0" />
                </tr>
              )}
            </tbody>
          </table>
          {visible && visible.length === 0 && (
            <div className="p-6 text-center text-xs text-gray-500">
              No rows match “{search.trim()}”.
            </div>
          )}
          {children}
        </div>

        {panelOpen && !detailCell && f && rowPanel && (
          <RowPanelHost
            render={rowPanel}
            rowIndex={sourceIndex(f.row)}
            column={columns[f.col]}
            controls={{ close: closeRowPanel, focusField: panelFocus, onFieldFocused: () => setPanelFocus(false) }}
          />
        )}

        {detailCell && (
          <CellDetailPanel
            column={columns[detailCell.pos.col]}
            rowNumber={startIndex + sourceIndex(detailCell.pos.row)}
            value={detailCell.value}
            onClose={() => {
              setDetailOpen(false);
              scrollRef.current?.focus({ preventScroll: true });
            }}
          />
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
      {headerMenu && (
        <ContextMenu
          x={headerMenu.x}
          y={headerMenu.y}
          items={headerMenuItems(headerMenu.column)}
          onClose={() => setHeaderMenu(null)}
        />
      )}
      {headerTip &&
        createPortal(
          <ColumnTooltip
            column={headerTip.column}
            rect={headerTip.rect}
            info={columnInfo?.[headerTip.column]}
            primaryKey={keyColumns.has(headerTip.column)}
            sort={activeSort?.column === headerTip.column ? activeSort.direction : null}
            serverSort={Boolean(onSortChange)}
          />,
          document.body,
        )}

      {(stats || detailOpen || panelOpen || copied) && (
        <div className="flex h-7 shrink-0 items-center gap-4 border-t border-(--c-292d36) bg-(--c-14171d) px-3 text-[11px] text-gray-500 tabular-nums">
          {stats?.tooMany ? (
            <span>{stats.cells.toLocaleString()} cells selected</span>
          ) : stats ? (
            <>
              <span>
                {stats.cells === 1 ? '1 cell' : `${stats.cells.toLocaleString()} cells`}
                {range && range.r2 > range.r1 && range.c2 > range.c1 && (
                  <span className="text-gray-600">
                    {' '}
                    ({range.r2 - range.r1 + 1} × {range.c2 - range.c1 + 1})
                  </span>
                )}
              </span>
              {stats.cells > 1 && (
                <>
                  <Stat label="Count" value={stats.count.toLocaleString()} />
                  <Stat label="Distinct" value={stats.distinct.toLocaleString()} />
                  {stats.numeric > 0 && (
                    <>
                      <Stat label="Sum" value={formatStat(stats.sum)} />
                      <Stat label="Avg" value={formatStat(stats.avg)} />
                    </>
                  )}
                  {stats.min !== null && <Stat label="Min" value={formatStat(stats.min)} />}
                  {stats.max !== null && <Stat label="Max" value={formatStat(stats.max)} />}
                </>
              )}
            </>
          ) : (
            <span>Select a cell to see its value.</span>
          )}

          <div className="ml-auto flex items-center gap-3">
            {copied && (
              <span className="flex items-center gap-1 text-emerald-400">
                <Check size={11} />
                {copied}
              </span>
            )}
            {stats && (
              <button
                type="button"
                onClick={() => void copyAs('tsv')}
                title="Copy as tab-separated text (Ctrl+C, Ctrl+Shift+C with headers). Right-click for more formats."
                className="flex items-center gap-1 hover:text-white"
              >
                <Copy size={11} />
                Copy
              </button>
            )}
            {rowPanel && (
              <button
                type="button"
                onClick={() => {
                  setDetailOpen(false);
                  setRowPanelOpen((open) => !open);
                }}
                title="Edit the selected row in a side panel (double-click a cell or press Enter; F2 edits in place)"
                className={`flex items-center gap-1 hover:text-white ${panelOpen ? 'text-blue-400' : ''}`}
              >
                <Pencil size={11} />
                {rowPanelLabel}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setRowPanelOpen(false);
                setDetailOpen((open) => !open);
              }}
              title="Show the selected cell's full value (double-click a cell or press Enter)"
              className={`flex items-center gap-1 hover:text-white ${detailOpen ? 'text-blue-400' : ''}`}
            >
              <ScrollText size={11} />
              Value
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Renders the row panel (content provided by the caller). */
function RowPanelHost({
  render,
  rowIndex,
  column,
  controls,
}: {
  render: NonNullable<ResultGridProps['rowPanel']>;
  rowIndex: number;
  column: string;
  controls: RowPanelControls;
}) {
  return render(rowIndex, column, controls);
}

const COPY_LABELS: Record<CopyFormat, string> = {
  tsv: 'text',
  tsvHeader: 'text',
  csv: 'CSV',
  json: 'JSON',
  markdown: 'Markdown',
  insert: 'INSERT statements',
};

/** "Ctrl+F" → "⌘F" on macOS. */
function formatShortcutLabel(shortcut: string): string {
  if (!shortcut) return 'no shortcut';
  return isMac ? shortcut.replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥') : shortcut;
}

/** Header tooltip: column name, type, nullability, default, keys and comment. */
function ColumnTooltip({
  column,
  rect,
  info,
  primaryKey,
  sort,
  serverSort,
}: {
  column: string;
  rect: DOMRect;
  info: ColumnInfo | undefined;
  primaryKey: boolean;
  sort: 'asc' | 'desc' | null;
  serverSort: boolean;
}) {
  const width = 300;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const top = rect.bottom + 4;
  const isKey = primaryKey || info?.primaryKey;
  const badges = [
    isKey && { text: 'PK', className: 'bg-amber-500/15 text-amber-300' },
    info?.foreignKey && { text: 'FK', className: 'bg-sky-500/15 text-sky-300' },
    info?.nullable === false && { text: 'NOT NULL', className: 'bg-(--c-292e39) text-gray-300' },
    info?.nullable === true && { text: 'NULL', className: 'bg-(--c-292e39) text-gray-500' },
  ].filter(Boolean) as Array<{ text: string; className: string }>;

  return (
    <div
      role="tooltip"
      style={{ left, top, maxWidth: width }}
      className="pointer-events-none fixed z-[1000] min-w-40 rounded-md border border-(--c-343a46) bg-(--c-1c2029) px-3 py-2 text-[11px] text-gray-300 shadow-xl"
    >
      <div className="flex items-center gap-1.5">
        {isKey && <Key size={10} className="shrink-0 text-amber-400" />}
        <span className="break-all font-semibold text-(--c-e5e7eb)">{column}</span>
      </div>
      {info?.table && <div className="mt-0.5 break-all text-[10px] text-gray-500">{info.table}</div>}
      {(info?.type || badges.length > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {info?.type && (
            <span className="rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-blue-300">{info.type}</span>
          )}
          {badges.map((badge) => (
            <span key={badge.text} className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ${badge.className}`}>
              {badge.text}
            </span>
          ))}
        </div>
      )}
      {info?.defaultValue && (
        <div className="mt-1.5 break-all">
          <span className="text-gray-500">Default:</span> <span className="font-mono">{info.defaultValue}</span>
        </div>
      )}
      {info?.comment && (
        <div className="mt-1.5 whitespace-pre-wrap break-words border-t border-(--c-292d36) pt-1.5 text-gray-300">
          {info.comment}
        </div>
      )}
      <div className="mt-1.5 text-[10px] text-gray-600">
        {sort ? `Sorted ${sort === 'asc' ? 'ascending' : 'descending'} · ` : ''}
        Click to sort{serverSort ? '' : ' loaded rows'} · right-click for options
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span>
      <span className="text-gray-600">{label}:</span> <span className="text-gray-300">{value}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Cell detail panel
// ---------------------------------------------------------------------------

const KIND_LABELS: Record<CellDetail['kind'], string> = {
  null: 'NULL',
  boolean: 'Boolean',
  number: 'Number',
  json: 'JSON',
  xml: 'XML',
  binary: 'Binary',
  text: 'Text',
};

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function CellDetailPanel({
  column,
  rowNumber,
  value,
  onClose,
}: {
  column: string;
  rowNumber: number;
  value: unknown;
  onClose: () => void;
}) {
  const detail = useMemo(() => describeCell(value), [value]);
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);

  const imageUrl = useMemo(
    () => (detail.bytes && detail.imageMime ? `data:${detail.imageMime};base64,${toBase64(detail.bytes)}` : null),
    [detail],
  );

  const copy = async () => {
    const text =
      detail.kind === 'null' ? '' : detail.kind === 'binary' ? formatCellValue(value) : detail.text;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Ignore if the clipboard is unavailable.
    }
  };

  const meta =
    detail.kind === 'binary'
      ? `${detail.length.toLocaleString()} bytes${detail.imageMime ? ` · ${detail.imageMime}` : ''}`
      : detail.kind === 'null'
        ? null
        : `${detail.length.toLocaleString()} chars${detail.lines > 1 ? ` · ${detail.lines.toLocaleString()} lines` : ''}`;

  return (
    <aside
      className="flex w-[min(380px,45%)] shrink-0 flex-col border-l border-(--c-292d36) bg-(--c-14171d)"
      aria-label="Cell value"
    >
      <div className="flex items-center gap-2 border-b border-(--c-292d36) px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-semibold text-(--c-e5e7eb)" title={column}>
              {column}
            </span>
            <span className="shrink-0 rounded bg-(--c-292e39) px-1.5 py-0.5 text-[9px] uppercase text-gray-400">
              {KIND_LABELS[detail.kind]}
            </span>
          </div>
          <div className="mt-0.5 text-[10px] text-gray-500">
            Row {rowNumber.toLocaleString()}
            {meta && ` · ${meta}`}
          </div>
        </div>
        {detail.kind !== 'binary' && detail.kind !== 'null' && (
          <button
            type="button"
            onClick={() => setWrap((current) => !current)}
            title={wrap ? 'Do not wrap long lines' : 'Wrap long lines'}
            className={`rounded px-1.5 py-0.5 text-[10px] ${wrap ? 'bg-blue-500/10 text-blue-400' : 'text-gray-500 hover:text-white'}`}
          >
            Wrap
          </button>
        )}
        <button
          type="button"
          onClick={() => void copy()}
          title="Copy value"
          className="rounded p-1 text-gray-500 hover:bg-(--c-292e39) hover:text-white"
        >
          {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
        </button>
        <button
          type="button"
          onClick={onClose}
          title="Close (Esc)"
          className="rounded p-1 text-gray-500 hover:bg-(--c-292e39) hover:text-white"
        >
          <X size={13} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {detail.kind === 'null' ? (
          <span className="text-xs italic text-gray-600">NULL</span>
        ) : (
          <>
            {imageUrl && (
              <img
                src={imageUrl}
                alt={`${column} (row ${rowNumber})`}
                className="mb-3 max-h-64 max-w-full rounded border border-(--c-292d36) bg-[repeating-conic-gradient(#8882_0%_25%,transparent_0%_50%)] bg-[length:16px_16px]"
              />
            )}
            <pre
              className={`font-mono text-[12px] leading-relaxed text-(--c-d5d8df) ${
                wrap && detail.kind !== 'binary' ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
              }`}
            >
              {detail.text}
            </pre>
          </>
        )}
      </div>
    </aside>
  );
}
