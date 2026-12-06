import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Check, Copy, Key, ScrollText, X } from '../icons';
import type { TableSort } from '@tukaka/contracts';

import { useAppSettings } from '../hooks/useSettings';
import {
  describeCell,
  formatStat,
  selectionStats,
  toTsv,
  type CellDetail,
} from '../lib/cellValue';
import { formatCellValue } from '../lib/format';

export type RowState = 'new' | 'deleted' | 'selected' | null;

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
}

interface Pos {
  row: number;
  col: number;
}

/** Bu sayıdan fazla hücre seçilirse özet hesaplanmaz (arayüz donmasın). */
const MAX_SUMMARY_CELLS = 500_000;
const PAGE_ROWS = 20;

function nextSort(
  current: TableSort | null | undefined,
  column: string,
): TableSort | null {
  if (current?.column !== column) return { column, direction: 'asc' };
  if (current.direction === 'asc') return { column, direction: 'desc' };
  return null;
}

function Cell({ value, nullText }: { value: unknown; nullText: string }) {
  if (value === null || value === undefined) {
    return <span className="text-gray-600 italic">{nullText}</span>;
  }

  if (typeof value === 'boolean') {
    return (
      <span className={value ? 'text-emerald-400' : 'text-gray-500'}>
        {String(value)}
      </span>
    );
  }

  return <>{formatCellValue(value)}</>;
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
  getRowState,
  isCellChanged,
  isCellDefault,
  editingCell,
  renderEditor,
  onCellDoubleClick,
  onRowNumberClick,
}: ResultGridProps) {
  const keyColumns = new Set(primaryKey);
  const { nullText } = useAppSettings().results;
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [focus, setFocus] = useState<Pos | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  // Yeni sonuç (farklı kolonlar) gelince seçim sıfırlanır.
  const [lastColumns, setLastColumns] = useState(columns);
  if (columns !== lastColumns) {
    setLastColumns(columns);
    setAnchor(null);
    setFocus(null);
  }

  // Satır sayısı azaldıysa (sayfa, silme) seçim sınırlara çekilir.
  const lastRow = rows.length - 1;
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
      for (let col = range.c1; col <= range.c2; col++) values.push(rows[row]?.[columns[col]]);
    }
    return { ...selectionStats(values), tooMany: false as const };
  }, [range, rows, columns]);

  const copySelection = useCallback(
    async (withHeader: boolean) => {
      if (!range) return;
      const text = toTsv(
        rows.slice(range.r1, range.r2 + 1),
        columns.slice(range.c1, range.c2 + 1),
        withHeader,
      );
      try {
        await navigator.clipboard.writeText(text);
        const cells = (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1);
        setCopied(cells === 1 ? 'Copied' : `Copied ${cells.toLocaleString()} cells`);
      } catch {
        setCopied('Clipboard is not available');
      }
    },
    [range, rows, columns],
  );

  const select = (pos: Pos, extend: boolean) => {
    if (!extend || !a) setAnchor(pos);
    setFocus(pos);
  };

  const editOrDetail = (row: number, col: number) => {
    if (onCellDoubleClick) onCellDoubleClick(row, columns[col]);
    else setDetailOpen(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isTypingTarget(event.target) || lastRow < 0 || lastCol < 0) return;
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
      void copySelection(event.shiftKey);
      return;
    }
    if (key === 'Escape') {
      if (detailOpen) setDetailOpen(false);
      else {
        setAnchor(null);
        setFocus(null);
      }
      return;
    }
    if ((key === 'Enter' || key === 'F2') && f) {
      event.preventDefault();
      editOrDetail(f.row, f.col);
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

  const detailCell = f && detailOpen ? { pos: f, value: rows[f.row]?.[columns[f.col]] } : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1">
        <div
          ref={scrollRef}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          className="relative min-w-0 flex-1 overflow-auto outline-none"
          aria-label="Result grid"
        >
          <table
            className="w-full border-collapse text-left"
            style={{ fontFamily: 'var(--app-font-grid)', fontSize: 'var(--app-grid-font-size, 12px)' }}
          >
            <thead className="sticky top-0 z-10 bg-(--c-1b1f28)">
              <tr>
                <th className="w-12 px-3 py-3 border-b border-r border-(--c-303541) text-[0.85em] font-semibold text-gray-600 text-right">
                  #
                </th>

                {columns.map((column) => {
                  const active = sort?.column === column;
                  const label = (
                    <>
                      {keyColumns.has(column) && (
                        <Key size={10} className="text-amber-400" aria-label="primary key" />
                      )}
                      {column}
                    </>
                  );

                  return (
                    <th
                      key={column}
                      className="px-4 py-0 border-b border-r border-(--c-303541) text-[0.92em] font-semibold text-gray-400 whitespace-nowrap"
                    >
                      {onSortChange ? (
                        <button
                          type="button"
                          onClick={() => onSortChange(nextSort(sort, column))}
                          className={`flex w-full items-center gap-1.5 py-3 hover:text-white ${active ? 'text-white' : ''}`}
                          title="Sort"
                        >
                          {label}
                          {active ? (
                            sort?.direction === 'asc' ? (
                              <ArrowUp size={12} className="text-blue-400" />
                            ) : (
                              <ArrowDown size={12} className="text-blue-400" />
                            )
                          ) : (
                            <ArrowUpDown size={11} className="text-gray-700" />
                          )}
                        </button>
                      ) : (
                        <span className="flex items-center gap-1.5 py-3">{label}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody className="select-none">
              {rows.map((row, rowIndex) => {
                const state = getRowState?.(rowIndex) ?? null;

                return (
                  <tr
                    key={rowIndex}
                    className={state ? rowStateClass[state] : 'hover:bg-(--c-202530)'}
                  >
                    <td
                      onClick={(event) => onRowNumberClick?.(rowIndex, event)}
                      title={onRowNumberClick ? 'Select row (Shift/⌘ for multiple)' : undefined}
                      className={`px-3 py-(--app-grid-pad-y) border-b border-r border-(--c-292d36) text-[0.85em] text-right tabular-nums ${
                        state === 'new' ? 'text-emerald-400' : 'text-gray-600'
                      } ${onRowNumberClick ? 'cursor-pointer hover:text-white' : ''}`}
                    >
                      {state === 'new' ? '+' : startIndex + rowIndex}
                    </td>

                    {columns.map((column, colIndex) => {
                      const value = row[column];
                      const editing =
                        editingCell?.rowIndex === rowIndex && editingCell.column === column;
                      const changed = isCellChanged?.(rowIndex, column) ?? false;
                      const isDefault = isCellDefault?.(rowIndex, column) ?? false;
                      const selected = !editing && inRange(rowIndex, colIndex);
                      const focused = !editing && f?.row === rowIndex && f.col === colIndex;

                      return (
                        <td
                          key={column}
                          data-cell={`${rowIndex}:${colIndex}`}
                          onMouseDown={(event) => {
                            if (event.button !== 0 || editing) return;
                            select({ row: rowIndex, col: colIndex }, event.shiftKey);
                            dragging.current = !event.shiftKey;
                            scrollRef.current?.focus({ preventScroll: true });
                          }}
                          onMouseEnter={() => {
                            if (dragging.current) setFocus({ row: rowIndex, col: colIndex });
                          }}
                          onDoubleClick={() => editOrDetail(rowIndex, colIndex)}
                          title={
                            editing || value === null || value === undefined
                              ? undefined
                              : formatCellValue(value)
                          }
                          className={`max-w-[420px] truncate border-b border-r border-(--c-292d36) text-gray-300 whitespace-nowrap ${
                            editing ? 'p-0 select-text' : 'px-4 py-(--app-grid-pad-y)'
                          } ${changed ? 'bg-amber-500/15 text-amber-100' : selected ? 'bg-blue-500/20' : ''} ${
                            focused ? 'outline outline-1 -outline-offset-1 outline-blue-500' : ''
                          }`}
                        >
                          {editing && renderEditor ? (
                            renderEditor(rowIndex, column)
                          ) : isDefault ? (
                            <span className="text-gray-600 italic">DEFAULT</span>
                          ) : (
                            <Cell value={value} nullText={nullText} />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {children}
        </div>

        {detailCell && (
          <CellDetailPanel
            column={columns[detailCell.pos.col]}
            rowNumber={startIndex + detailCell.pos.row}
            value={detailCell.value}
            onClose={() => {
              setDetailOpen(false);
              scrollRef.current?.focus({ preventScroll: true });
            }}
          />
        )}
      </div>

      {(stats || detailOpen) && (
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
                onClick={() => void copySelection(false)}
                title="Copy as tab-separated text (Ctrl+C, Ctrl+Shift+C with headers)"
                className="flex items-center gap-1 hover:text-white"
              >
                <Copy size={11} />
                Copy
              </button>
            )}
            <button
              type="button"
              onClick={() => setDetailOpen((open) => !open)}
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
