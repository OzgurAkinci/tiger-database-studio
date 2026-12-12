import type { QueryResult, ResultSet } from '@tiger-database-studio/contracts';

type Row = Record<string, unknown>;

/** Result of a read statement (at most `maxRows` rows). */
export function readSet(
  columns: string[],
  allRows: Row[],
  maxRows: number,
  columnTypes?: Array<string | null>,
): ResultSet {
  const rows = allRows.length > maxRows ? allRows.slice(0, maxRows) : allRows;
  return {
    columns,
    ...(columnTypes?.some(Boolean) && { columnTypes }),
    rows,
    rowCount: rows.length,
    truncated: allRows.length > rows.length,
  };
}

/** Result of a write statement (affected row count). */
export function writeSet(affected: number): ResultSet {
  return { columns: [], rows: [], rowCount: affected, truncated: false };
}

/** Adds per-statement results when there are several; a single statement does not grow the response. */
export function withResultSets<T extends QueryResult>(
  result: T,
  sets: ResultSet[],
): T {
  return sets.length > 1 ? { ...result, resultSets: sets } : result;
}
