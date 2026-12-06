import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import type { DatabaseType, TableSort } from '@tukaka/contracts';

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
import {
  toCsvText,
  toInsertStatements,
  toJsonText,
  toMarkdown,
} from '../lib/resultFormats';
import { matchesShortcut, shortcutFor } from '../lib/shortcuts';
import ContextMenu from './ContextMenu';

export type RowState = 'new' | 'deleted' | 'selected' | null;

export interface RowPanelControls {
  close: () => void;
  /** true: çift tık / Enter ile açıldı, odaklanan kolonun alanına klavye geçsin. */
  focusField: boolean;
  /** Alan odaklandıktan sonra çağrılır. */
  onFieldFocused: () => void;
}

interface ResultGridProps {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Satır numaralarının başlangıcı (sayfalı görünümde offset + 1). */
  startIndex?: number;
  sort?: TableSort | null;
  /** Verilirse kolon başlıkları tıklanarak sıralanabilir. */
  onSortChange?: (sort: TableSort | null) => void;
  /** Başlıkta anahtar simgesiyle gösterilecek birincil anahtar kolonları. */
  primaryKey?: string[];
  /** Tablonun altında, kaydırma alanında gösterilecek içerik (ör. "boş tablo"). */
  children?: ReactNode;
  /**
   * Üstte arama/filtre çubuğu: gelen satırlar içinde, sorgu yeniden
   * çalıştırılmadan. Düzenlenebilir tablolarda kullanılmaz (satır sırası değişir).
   */
  searchable?: boolean;
  /**
   * Verilirse arama çubuğu tablonun üstü yerine bu öğenin içine (ör. sonuç
   * panelinin başlık satırı) çizilir; tablo tüm yüksekliği kullanır.
   */
  searchTarget?: HTMLElement | null;
  /** "INSERT olarak kopyala" için tablo adı ve tırnaklama. */
  tableName?: string | null;
  databaseType?: DatabaseType | null;

  // --- Düzenleme (Data Viewer) ---
  getRowState?: (rowIndex: number) => RowState;
  isCellChanged?: (rowIndex: number, column: string) => boolean;
  /** Yeni satırlarda dokunulmamış hücre (veritabanı varsayılanı kullanılacak). */
  isCellDefault?: (rowIndex: number, column: string) => boolean;
  editingCell?: { rowIndex: number; column: string } | null;
  renderEditor?: (rowIndex: number, column: string) => ReactNode;
  /** Verilirse çift tık / Enter / F2 hücreyi düzenler; verilmezse detay panelini açar. */
  onCellDoubleClick?: (rowIndex: number, column: string) => void;
  onRowNumberClick?: (rowIndex: number, event: React.MouseEvent) => void;

  // --- İlişkiler (yabancı anahtarla gezinme) ---
  /** Hücre bağlı bir kayda gidiyorsa açıklaması (düğmenin ipucu), yoksa null. */
  cellLink?: (rowIndex: number, column: string) => string | null;
  /** Bağlı kaydı açar (hücredeki düğme ya da Ctrl+tık). */
  onCellLink?: (rowIndex: number, column: string) => void;
  /** Sağ tık menüsüne eklenecek satıra özel öğeler. */
  rowMenu?: (rowIndex: number, column: string) => MenuEntry[];

  // --- Satır paneli (sorgu sonucunu düzenleme) ---
  /**
   * Verilirse çift tık / Enter sağda bu paneli açar (detay paneli yerine);
   * panel odaklanan satırı izler. F2 yine `onCellDoubleClick` ile hücreyi düzenler.
   */
  rowPanel?: (rowIndex: number, column: string, panel: RowPanelControls) => ReactNode;
  /** Durum çubuğundaki satır paneli düğmesinin etiketi. */
  rowPanelLabel?: string;
}

interface Pos {
  row: number;
  col: number;
}

type CopyFormat = 'tsv' | 'tsvHeader' | 'csv' | 'json' | 'markdown' | 'insert';

/** Bu sayıdan fazla hücre seçilirse özet hesaplanmaz (arayüz donmasın). */
const MAX_SUMMARY_CELLS = 500_000;
const PAGE_ROWS = 20;
const MIN_COLUMN_WIDTH = 48;
const ROW_NUMBER_KEY = '\u0000#';

const isMac = window.desktopAPI?.platform === 'darwin';

function nextSort(
  current: TableSort | null | undefined,
  column: string,
): TableSort | null {
  if (current?.column !== column) return { column, direction: 'asc' };
  if (current.direction === 'asc') return { column, direction: 'desc' };
  return null;
}

/** Aramada eşleşen metnin vurgulanması. */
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

/** Aramada karşılaştırılan metin (tabloda görünenle aynı). */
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
  // Tarihler ayardaki biçimle gösterilir (yalnızca gösterim; kopyalama ve
  // dışa aktarma ham değeri kullanır). Fare üstünde ham değer görünür.
  const display = useMemo<Display>(() => {
    const formatDate = dateFormatter(dates);
    return (value) => formatDate(value) ?? formatCellValue(value);
  }, [dates]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);

  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [focus, setFocus] = useState<Pos | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [rowPanelOpen, setRowPanelOpen] = useState(false);
  /** Çift tık / Enter: panel odaklanan kolonun alanına klavyeyi geçirsin. */
  const [panelFocus, setPanelFocus] = useState(false);
  const panelOpen = rowPanel ? rowPanelOpen : false;
  const [copied, setCopied] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [search, setSearch] = useState('');
  const [searchColumn, setSearchColumn] = useState('');
  /** Sürüklenerek ayarlanan kolon genişlikleri; boşsa tablo içeriğe göre yerleşir. */
  const [widths, setWidths] = useState<Record<string, number>>({});

  // Yeni sonuç (farklı kolonlar) gelince seçim sıfırlanır.
  const [lastColumns, setLastColumns] = useState(columns);
  if (columns !== lastColumns) {
    setLastColumns(columns);
    setAnchor(null);
    setFocus(null);
    // Kolonlar değiştiyse genişlikler ve kolon filtresi de sıfırlanır.
    if (columns.join('\u0000') !== lastColumns.join('\u0000')) {
      setWidths({});
      setSearch('');
      setSearchColumn('');
    }
  }

  // --- Arama / filtre -------------------------------------------------------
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
  const viewRows = useMemo(
    () => (visible ? visible.map((index) => rows[index]) : rows),
    [visible, rows],
  );
  /** Görünen satırın asıl sırası (düzenleme geri çağrıları için). */
  const sourceIndex = (index: number) => (visible ? visible[index] : index);
  const highlightColumn = (column: string) =>
    needle && (!searchColumn || searchColumn === column) ? needle : '';

  const changeSearch = (value: string, column = searchColumn) => {
    setSearch(value);
    setSearchColumn(column);
    setAnchor(null);
    setFocus(null);
  };

  // Satır sayısı azaldıysa (sayfa, silme, filtre) seçim sınırlara çekilir.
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

  // Klavyeyle taşınan hücre görünür kalsın.
  useEffect(() => {
    if (!focus) return;
    scrollRef.current
      ?.querySelector(`[data-cell="${focus.row}:${focus.col}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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

  // --- Kopyalama -----------------------------------------------------------
  /**
   * Seçimi verilen biçimde panoya kopyalar. wholeRows: seçili satırların
   * tüm kolonları (yalnızca seçili hücreler yerine).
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

  // --- Kolon genişliği -----------------------------------------------------
  const fixedLayout = Object.keys(widths).length > 0;

  /** İlk sürüklemede tüm kolonların o anki genişliği alınır; tablo sabit düzene geçer. */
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
    widths[key] !== undefined ? { width: widths[key], minWidth: widths[key], maxWidth: widths[key] } : undefined;

  // --- Sağ tık menüsü ------------------------------------------------------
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
            <thead className="sticky top-0 z-10 bg-(--c-1b1f28)">
              <tr>
                <th
                  data-col={ROW_NUMBER_KEY}
                  style={widthStyle(ROW_NUMBER_KEY)}
                  className="w-12 px-3 py-3 border-b border-r border-(--c-303541) text-[0.85em] font-semibold text-gray-600 text-right"
                >
                  #
                </th>

                {columns.map((column) => {
                  const active = sort?.column === column;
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
                      title={column}
                      className="relative px-4 py-0 border-b border-r border-(--c-303541) text-[0.92em] font-semibold text-gray-400 whitespace-nowrap overflow-hidden"
                    >
                      {onSortChange ? (
                        <button
                          type="button"
                          onClick={() => onSortChange(nextSort(sort, column))}
                          className={`flex w-full min-w-0 items-center gap-1.5 py-3 hover:text-white ${active ? 'text-white' : ''}`}
                          title="Sort"
                        >
                          {label}
                          {active ? (
                            sort?.direction === 'asc' ? (
                              <ArrowUp size={12} className="shrink-0 text-blue-400" />
                            ) : (
                              <ArrowDown size={12} className="shrink-0 text-blue-400" />
                            )
                          ) : (
                            <ArrowUpDown size={11} className="shrink-0 text-gray-700" />
                          )}
                        </button>
                      ) : (
                        <span className="flex min-w-0 items-center gap-1.5 py-3">{label}</span>
                      )}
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

            <tbody className="select-none">
              {viewRows.map((row, rowIndex) => {
                const source = sourceIndex(rowIndex);
                const state = getRowState?.(source) ?? null;

                return (
                  <tr
                    key={source}
                    className={state ? rowStateClass[state] : 'hover:bg-(--c-202530)'}
                  >
                    <td
                      onClick={(event) => onRowNumberClick?.(source, event)}
                      title={onRowNumberClick ? 'Select row (Shift/⌘ for multiple)' : undefined}
                      className={`px-3 py-(--app-grid-pad-y) border-b border-r border-(--c-292d36) text-[0.85em] text-right tabular-nums ${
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
                            // Ctrl/Cmd+tık: bağlı kaydı aç.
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
                            editing ? 'p-0 select-text' : 'px-4 py-(--app-grid-pad-y)'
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

/** Satır panelini çizer (çağıranın verdiği içerik). */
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

/** "Ctrl+F" → macOS'ta "⌘F". */
function formatShortcutLabel(shortcut: string): string {
  if (!shortcut) return 'no shortcut';
  return isMac ? shortcut.replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥') : shortcut;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span>
      <span className="text-gray-600">{label}:</span> <span className="text-gray-300">{value}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Hücre detay paneli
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
      // Panoya erişim yoksa sessizce geç.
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
