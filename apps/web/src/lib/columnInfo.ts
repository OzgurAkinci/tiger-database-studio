import type { DatabaseColumn } from '@tiger-database-studio/contracts';

/** Column details shown when hovering a result column header. */
export interface ColumnInfo {
  /** Declared or reported data type (e.g. `varchar(50)`, `int8`). */
  type?: string | null;
  nullable?: boolean;
  defaultValue?: string | null;
  primaryKey?: boolean;
  foreignKey?: boolean;
  comment?: string | null;
  /** Source table (`schema.table`) when known. */
  table?: string | null;
}

/**
 * Header details per result column: the type reported with the result, merged
 * with the source table's column metadata (nullability, default, keys, comment)
 * for columns that come from that table as-is.
 */
export function buildColumnInfo(
  columns: readonly string[],
  columnTypes: ReadonlyArray<string | null> | null | undefined,
  table?: {
    columns: readonly DatabaseColumn[];
    label: string;
    /** Whether a result column carries the table column of the same name (not an expression alias). */
    isTableColumn?: (column: string) => boolean;
  } | null,
): Record<string, ColumnInfo> | undefined {
  const byName = new Map<string, DatabaseColumn>();
  for (const column of table?.columns ?? []) {
    byName.set(column.name, column);
    const lower = column.name.toLowerCase();
    if (!byName.has(lower)) byName.set(lower, column);
  }

  const result: Record<string, ColumnInfo> = {};
  let any = false;
  columns.forEach((name, index) => {
    const reported = columnTypes?.[index] ?? null;
    const source =
      table && (table.isTableColumn?.(name) ?? true)
        ? (byName.get(name) ?? byName.get(name.toLowerCase()))
        : undefined;
    if (!reported && !source) return;
    any = true;
    result[name] = source
      ? {
          type: reported ?? source.dataType,
          nullable: source.nullable,
          defaultValue: source.defaultValue,
          primaryKey: source.isPrimaryKey,
          foreignKey: source.isForeignKey,
          comment: source.comment ?? null,
          table: table!.label,
        }
      : { type: reported };
  });
  return any ? result : undefined;
}
