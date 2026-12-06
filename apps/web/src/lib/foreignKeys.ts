import type { DatabaseForeignKey, TableFilter } from '@tukaka/contracts';

type Row = Record<string, unknown>;

/** Filtreye yazılacak değer; NULL ya da karmaşık değerde null (eşleşme aranmaz). */
function filterValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return null;
}

/** Eşitlik filtreleri; değerlerden biri NULL ise null (bağlantı yok). */
function equalities(columns: string[], values: unknown[]): TableFilter[] | null {
  const filters: TableFilter[] = [];
  for (const [index, column] of columns.entries()) {
    const value = filterValue(values[index]);
    if (value === null) return null;
    filters.push({ column, operator: 'eq', value });
  }
  return filters.length ? filters : null;
}

/** Satırın bu anahtarla bağlandığı kaydı bulan filtreler (ör. customers.id = 42). */
export function referencedFilters(key: DatabaseForeignKey, row: Row): TableFilter[] | null {
  return equalities(
    key.referencedColumns,
    key.columns.map((column) => row[column]),
  );
}

/** Bu satıra bu anahtarla bağlanan kayıtları bulan filtreler (ör. orders.customer_id = 42). */
export function referencingFilters(key: DatabaseForeignKey, row: Row): TableFilter[] | null {
  return equalities(
    key.columns,
    key.referencedColumns.map((column) => row[column]),
  );
}

/** Kolon → o kolonu içeren dış anahtar (ilk bulunan). */
export function keysByColumn(keys: DatabaseForeignKey[]): Map<string, DatabaseForeignKey> {
  const result = new Map<string, DatabaseForeignKey>();
  for (const key of keys) {
    for (const column of key.columns) if (!result.has(column)) result.set(column, key);
  }
  return result;
}

/** "id = 42, region = EU" */
export function filterSummary(filters: TableFilter[]): string {
  return filters
    .map((filter) =>
      filter.operator === 'eq' ? `${filter.column} = ${filter.value ?? ''}` : `${filter.column} ${filter.operator} ${filter.value ?? ''}`.trim(),
    )
    .join(', ');
}
