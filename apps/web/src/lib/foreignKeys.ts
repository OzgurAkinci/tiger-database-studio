import type { DatabaseForeignKey, TableFilter } from '@tiger-database-studio/contracts';

type Row = Record<string, unknown>;

/** Value to put in the filter; null for NULL or complex values (no match is searched). */
function filterValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return null;
}

/** Value of the column in the row; a name differing only in case also matches. */
function columnValue(row: Row, column: string): unknown {
  if (column in row) return row[column];
  const lower = column.toLowerCase();
  const key = Object.keys(row).find((name) => name.toLowerCase() === lower);
  return key === undefined ? undefined : row[key];
}

/** Equality filters; null if any value is NULL (no link). */
function equalities(columns: string[], values: unknown[]): TableFilter[] | null {
  const filters: TableFilter[] = [];
  for (const [index, column] of columns.entries()) {
    const value = filterValue(values[index]);
    if (value === null) return null;
    filters.push({ column, operator: 'eq', value });
  }
  return filters.length ? filters : null;
}

/** Filters finding the record this row references through the key (e.g. customers.id = 42). */
export function referencedFilters(key: DatabaseForeignKey, row: Row): TableFilter[] | null {
  return equalities(
    key.referencedColumns,
    key.columns.map((column) => columnValue(row, column)),
  );
}

/** Filters finding the records referencing this row through the key (e.g. orders.customer_id = 42). */
export function referencingFilters(key: DatabaseForeignKey, row: Row): TableFilter[] | null {
  return equalities(
    key.columns,
    key.referencedColumns.map((column) => columnValue(row, column)),
  );
}

/** Column → the foreign key containing it (first match). */
export function keysByColumn(keys: DatabaseForeignKey[]): Map<string, DatabaseForeignKey> {
  const result = new Map<string, DatabaseForeignKey>();
  for (const key of keys) {
    for (const column of key.columns) if (!result.has(column)) result.set(column, key);
  }
  return result;
}

/** The foreign key containing the column; a name differing only in case also matches. */
export function keyOfColumn(
  keys: Map<string, DatabaseForeignKey>,
  column: string,
): DatabaseForeignKey | undefined {
  const exact = keys.get(column);
  if (exact) return exact;
  const lower = column.toLowerCase();
  for (const [name, key] of keys) if (name.toLowerCase() === lower) return key;
  return undefined;
}

/** "id = 42, region = EU" */
export function filterSummary(filters: TableFilter[]): string {
  return filters
    .map((filter) =>
      filter.operator === 'eq' ? `${filter.column} = ${filter.value ?? ''}` : `${filter.column} ${filter.operator} ${filter.value ?? ''}`.trim(),
    )
    .join(', ');
}
