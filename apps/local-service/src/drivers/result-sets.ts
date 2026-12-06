import type { QueryResult, ResultSet } from '@tukaka/contracts';

type Row = Record<string, unknown>;

/** Okuma ifadesinin sonucu (en fazla `maxRows` satır). */
export function readSet(
  columns: string[],
  allRows: Row[],
  maxRows: number,
): ResultSet {
  const rows = allRows.length > maxRows ? allRows.slice(0, maxRows) : allRows;
  return {
    columns,
    rows,
    rowCount: rows.length,
    truncated: allRows.length > rows.length,
  };
}

/** Yazma ifadesinin sonucu (etkilenen satır sayısı). */
export function writeSet(affected: number): ResultSet {
  return { columns: [], rows: [], rowCount: affected, truncated: false };
}

/** Birden fazla ifade sonucu varsa sonuca ekler; tek ifadede yanıtı büyütmez. */
export function withResultSets<T extends QueryResult>(
  result: T,
  sets: ResultSet[],
): T {
  return sets.length > 1 ? { ...result, resultSets: sets } : result;
}
