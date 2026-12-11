import { useEffect, useMemo, useState } from 'react';
import type { TableFilter, TableRelationsResponse } from '@tiger-database-studio/contracts';

import { connectionsApi } from '../api/connections';
import { filterSummary, keyOfColumn, keysByColumn, referencedFilters, referencingFilters } from '../lib/foreignKeys';
import type { MenuEntry } from '../lib/menu';

type Row = Record<string, unknown>;

export type OpenRelated = (schema: string, table: string, filters: TableFilter[]) => void;

interface Options {
  connectionId: string | null;
  /** Table the rows come from; null disables navigation. */
  schema: string | null;
  table: string | null;
  rows: Row[];
  onOpenRelated: OpenRelated | undefined;
  /**
   * Whether a result column holds the table column of the same name. Query
   * results pass this so renamed or computed columns are never used as key values.
   */
  isTableColumn?: (column: string) => boolean;
}

export interface ForeignKeyNavigation {
  cellLink: (rowIndex: number, column: string) => string | null;
  onCellLink: (rowIndex: number, column: string) => void;
  rowMenu: (rowIndex: number, column: string) => MenuEntry[];
}

/**
 * Loads the table's foreign keys and provides the grid callbacks for opening
 * referenced rows (cell button, Ctrl+click) and referencing rows (context menu).
 * Returns null when navigation is not available.
 */
export function useForeignKeyNavigation({
  connectionId,
  schema,
  table,
  rows,
  onOpenRelated,
  isTableColumn,
}: Options): ForeignKeyNavigation | null {
  // Depends on whether navigation is available, not on the callback identity:
  // parents may pass a new function on every render, which would refetch each time.
  const navigable = Boolean(onOpenRelated);
  const key = navigable && connectionId && schema && table ? `${connectionId}|${schema}|${table}` : null;
  const [relations, setRelations] = useState<{ key: string; value: TableRelationsResponse } | null>(null);
  useEffect(() => {
    if (!key || !connectionId || !schema || !table) return;
    let cancelled = false;
    connectionsApi.getTableRelations(connectionId, schema, table).then(
      (response) => {
        if (!cancelled) setRelations({ key, value: response });
      },
      // Without relationships, continue without navigation.
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
    // schema/table/connectionId change together with key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = relations && relations.key === key ? relations.value : null;
  const columnKeys = useMemo(() => keysByColumn(current?.outgoing ?? []), [current]);

  if (!current || !onOpenRelated) return null;
  if (current.outgoing.length === 0 && current.incoming.length === 0) return null;

  /** The row restricted to columns holding table values. */
  const rowAt = (rowIndex: number): Row | null => {
    const row = rows[rowIndex];
    if (!row || !isTableColumn) return row ?? null;
    return Object.fromEntries(Object.entries(row).filter(([column]) => isTableColumn(column)));
  };
  const cellKey = (column: string) =>
    isTableColumn && !isTableColumn(column) ? undefined : keyOfColumn(columnKeys, column);

  const cellLink = (rowIndex: number, column: string): string | null => {
    const fk = cellKey(column);
    const row = fk ? rowAt(rowIndex) : null;
    const target = fk && row ? referencedFilters(fk, row) : null;
    return fk && target ? `Open ${fk.referencedTable} where ${filterSummary(target)}` : null;
  };

  const onCellLink = (rowIndex: number, column: string) => {
    const fk = cellKey(column);
    const row = fk ? rowAt(rowIndex) : null;
    const target = fk && row ? referencedFilters(fk, row) : null;
    if (fk && target) onOpenRelated(fk.referencedSchema, fk.referencedTable, target);
  };

  const rowMenu = (rowIndex: number, column: string): MenuEntry[] => {
    const row = rowAt(rowIndex);
    if (!row) return [];
    const items: MenuEntry[] = [];

    const outgoing = current.outgoing
      .map((fk) => ({ fk, target: referencedFilters(fk, row) }))
      .filter((item) => item.target !== null);
    const columnKey = cellKey(column);
    const cellTarget = outgoing.find((item) => item.fk === columnKey);
    if (cellTarget) {
      items.push({
        label: `Open Referenced Row (${cellTarget.fk.referencedTable})`,
        onSelect: () => onOpenRelated(cellTarget.fk.referencedSchema, cellTarget.fk.referencedTable, cellTarget.target!),
      });
    }
    if (outgoing.length > (cellTarget ? 1 : 0)) {
      items.push({
        label: 'Referenced Rows',
        onSelect: () => undefined,
        submenu: outgoing.map(({ fk, target }) => ({
          label: `${fk.referencedTable} (${fk.columns.join(', ')})`,
          onSelect: () => onOpenRelated(fk.referencedSchema, fk.referencedTable, target!),
        })),
      });
    }

    const incoming = current.incoming
      .map((fk) => ({ fk, target: referencingFilters(fk, row) }))
      .filter((item) => item.target !== null);
    if (incoming.length) {
      items.push({
        label: 'Referencing Rows',
        onSelect: () => undefined,
        submenu: incoming.map(({ fk, target }) => ({
          label: `${fk.table} (${fk.columns.join(', ')})`,
          onSelect: () => onOpenRelated(fk.schema, fk.table, target!),
        })),
      });
    }
    return items;
  };

  return { cellLink, onCellLink, rowMenu };
}
