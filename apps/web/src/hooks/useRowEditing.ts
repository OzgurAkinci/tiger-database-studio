import { useCallback, useState } from 'react';
import type { RowChange } from '@tiger-database-studio/contracts';

import type { RowState } from '../components/ResultGrid';
import { PATH_SEPARATOR } from '../lib/documentTree';

/** Converts a cell value to the text shown in the edit box. */
export function toEditableText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Original value of a column; a nested path key (`address␟city`) is followed into the row. */
function originalValue(row: Record<string, unknown> | undefined, column: string): unknown {
  if (!column.includes(PATH_SEPARATOR)) return row?.[column];
  let current: unknown = row;
  for (const segment of column.split(PATH_SEPARATOR)) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function sameValue(original: unknown, next: unknown): boolean {
  if (next === null) return original === null || original === undefined;
  if (original === null || original === undefined) return false;
  return toEditableText(original) === next;
}

interface PendingChanges {
  /** Data version it belongs to (changes become invalid when the page/filter changes). */
  version: string;
  /** Existing rows: row index → changed columns. */
  edits: Record<number, Record<string, unknown>>;
  /** New rows: only the entered columns (others use the database default). */
  inserts: Array<Record<string, unknown>>;
  /** Indexes of existing rows marked for deletion. */
  deletions: number[];
  /** Selected row indexes (existing and new rows together). */
  selected: number[];
  editing: { rowIndex: number; column: string } | null;
}

const empty = (version: string): PendingChanges => ({
  version,
  edits: {},
  inserts: [],
  deletions: [],
  selected: [],
  editing: null,
});

interface UseRowEditingOptions {
  /** Identity of the loaded data; pending changes reset when it changes. */
  version: string;
  rows: Record<string, unknown>[];
  columns: string[];
  primaryKey: string[];
  /** Editing/deleting existing rows (requires a primary key). */
  canUpdate: boolean;
  /** Inserting new rows. */
  canInsert: boolean;
}

/**
 * Manages pending row changes (inserts, edits, deletions) in the Data Viewer.
 * Nothing is sent to the database until the changes are saved.
 */
export function useRowEditing({
  version,
  rows,
  columns,
  primaryKey,
  canUpdate,
  canInsert,
}: UseRowEditingOptions) {
  const [state, setState] = useState<PendingChanges>(() => empty(version));

  // If the data was reloaded, old changes are no longer valid.
  const pending = state.version === version ? state : empty(version);

  const update = useCallback(
    (change: (current: PendingChanges) => PendingChanges) =>
      setState((previous) =>
        change(previous.version === version ? previous : empty(version)),
      ),
    [version],
  );

  const base = rows.length;
  const isNewRow = (rowIndex: number) => rowIndex >= base;

  const displayRows = [
    ...rows.map((row, index) =>
      pending.edits[index] ? { ...row, ...pending.edits[index] } : row,
    ),
    ...pending.inserts,
  ];

  const editedRowCount = Object.keys(pending.edits).filter(
    (index) => !pending.deletions.includes(Number(index)),
  ).length;

  const pendingCount =
    editedRowCount + pending.inserts.length + pending.deletions.length;

  const canEditCell = (rowIndex: number) =>
    isNewRow(rowIndex) ? canInsert : canUpdate && !pending.deletions.includes(rowIndex);

  const getRowState = (rowIndex: number): RowState => {
    if (!isNewRow(rowIndex) && pending.deletions.includes(rowIndex)) return 'deleted';
    if (pending.selected.includes(rowIndex)) return 'selected';
    if (isNewRow(rowIndex)) return 'new';
    return null;
  };

  const isCellChanged = (rowIndex: number, column: string) =>
    isNewRow(rowIndex)
      ? column in (pending.inserts[rowIndex - base] ?? {})
      : column in (pending.edits[rowIndex] ?? {});

  const isCellDefault = (rowIndex: number, column: string) =>
    isNewRow(rowIndex) && !(column in (pending.inserts[rowIndex - base] ?? {}));

  const startEdit = (rowIndex: number, column: string) => {
    if (!canEditCell(rowIndex)) return;
    update((current) => ({ ...current, editing: { rowIndex, column } }));
  };

  const cancelEdit = () => update((current) => ({ ...current, editing: null }));

  /** Writes a cell value into the pending changes (removes the change if the value is unchanged). */
  const withValue = (
    current: PendingChanges,
    rowIndex: number,
    column: string,
    value: string | null,
  ): PendingChanges => {
    const next = { ...current };

    if (rowIndex >= base) {
      const inserts = [...current.inserts];
      inserts[rowIndex - base] = { ...inserts[rowIndex - base], [column]: value };
      next.inserts = inserts;
    } else {
      const rowEdits = { ...(current.edits[rowIndex] ?? {}) };

      if (sameValue(originalValue(rows[rowIndex], column), value)) {
        delete rowEdits[column];
      } else {
        rowEdits[column] = value;
      }

      const edits = { ...current.edits };
      if (Object.keys(rowEdits).length > 0) edits[rowIndex] = rowEdits;
      else delete edits[rowIndex];
      next.edits = edits;
    }
    return next;
  };

  /** Writes the value of the cell being edited; `moveNext` moves to the cell on the right. */
  const commitEdit = (value: string | null, moveNext = false) =>
    update((current) => {
      const target = current.editing;
      if (!target) return current;

      const { rowIndex, column } = target;
      const next = withValue(current, rowIndex, column, value);

      const columnIndex = columns.indexOf(column);
      next.editing =
        moveNext && columnIndex < columns.length - 1
          ? { rowIndex, column: columns[columnIndex + 1] }
          : null;

      return next;
    });

  /** Writes a value without opening the cell editor (e.g. the row editor panel). */
  const setCellValue = (rowIndex: number, column: string, value: string | null) => {
    if (!canEditCell(rowIndex)) return;
    update((current) => withValue(current, rowIndex, column, value));
  };

  /** Removes the pending change of one cell of an existing row. */
  const clearCellValue = (rowIndex: number, column: string) =>
    update((current) => {
      if (!(column in (current.edits[rowIndex] ?? {}))) return current;
      const rowEdits = { ...current.edits[rowIndex] };
      delete rowEdits[column];
      const edits = { ...current.edits };
      if (Object.keys(rowEdits).length > 0) edits[rowIndex] = rowEdits;
      else delete edits[rowIndex];
      return { ...current, edits };
    });

  /** Reverts the pending edits of an existing row. */
  const revertRow = (rowIndex: number) =>
    update((current) => {
      if (!(rowIndex in current.edits)) return current;
      const edits = { ...current.edits };
      delete edits[rowIndex];
      return { ...current, edits };
    });

  const toggleSelect = (rowIndex: number) =>
    update((current) => ({
      ...current,
      selected: current.selected.includes(rowIndex)
        ? current.selected.filter((index) => index !== rowIndex)
        : [...current.selected, rowIndex],
    }));

  /** Marks the selected rows for deletion (new rows are removed directly). */
  const deleteSelected = () =>
    update((current) => {
      const existing = current.selected.filter((index) => index < base);
      const newOnes = new Set(
        current.selected.filter((index) => index >= base).map((index) => index - base),
      );

      // If all of them are already marked, unmark them (undo).
      const allDeleted = existing.every((index) => current.deletions.includes(index));

      return {
        ...current,
        deletions: allDeleted
          ? current.deletions.filter((index) => !existing.includes(index))
          : [...new Set([...current.deletions, ...existing])],
        inserts: current.inserts.filter((_, index) => !newOnes.has(index)),
        selected: [],
        editing: null,
      };
    });

  const addRow = () =>
    update((current) => ({
      ...current,
      inserts: [...current.inserts, {}],
      editing: columns[0]
        ? { rowIndex: base + current.inserts.length, column: columns[0] }
        : null,
    }));

  const discard = () => setState(empty(version));

  /** Converts the pending changes to the shape the API expects. */
  const buildChanges = (): RowChange[] => {
    const keyOf = (row: Record<string, unknown>) =>
      Object.fromEntries(primaryKey.map((name) => [name, row[name]]));

    return [
      ...pending.deletions.map(
        (index): RowChange => ({ type: 'delete', key: keyOf(rows[index]) }),
      ),
      ...Object.entries(pending.edits)
        .filter(([index]) => !pending.deletions.includes(Number(index)))
        .map(
          ([index, values]): RowChange => ({
            type: 'update',
            key: keyOf(rows[Number(index)]),
            values,
          }),
        ),
      ...pending.inserts.map((values): RowChange => ({ type: 'insert', values })),
    ];
  };

  return {
    displayRows,
    pendingCount,
    /** Indexes of edited (not deleted) existing rows. */
    editedRows: Object.keys(pending.edits)
      .map(Number)
      .filter((index) => !pending.deletions.includes(index)),
    selectedCount: pending.selected.length,
    editingCell: pending.editing,
    getRowState,
    isCellChanged,
    isCellDefault,
    startEdit,
    cancelEdit,
    commitEdit,
    setCellValue,
    clearCellValue,
    /** Pending values of existing rows: row index → column (or nested path key) → value. */
    pendingEdits: pending.edits,
    revertRow,
    canEditCell,
    toggleSelect,
    deleteSelected,
    addRow,
    discard,
    buildChanges,
  };
}
