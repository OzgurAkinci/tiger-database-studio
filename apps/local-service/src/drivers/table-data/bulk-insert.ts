import type { ParameterizedStatement, SqlDialect } from '../database-driver.interface';

export class BulkInsertError extends Error {}

export interface BulkInsertLimits {
  /** Maximum parameters per statement (e.g. SQL Server's 2100 limit). */
  maxParameters: number;
  /** Maximum rows per statement (SQL Server's 1000-row VALUES limit). */
  maxRows: number;
}

/**
 * Splits imported rows into multi-row, parameterized INSERT statements.
 * Column names are validated against the table's actual columns; values are
 * always sent as parameters (never embedded in SQL).
 */
export function buildBulkInsert(
  dialect: SqlDialect,
  schema: string,
  table: string,
  tableColumns: string[],
  columns: string[],
  rows: unknown[][],
  limits: BulkInsertLimits,
): ParameterizedStatement[] {
  if (columns.length === 0) throw new BulkInsertError('Choose at least one column to import.');

  const known = new Set(tableColumns);
  const unknown = columns.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new BulkInsertError(`Unknown column(s): ${unknown.join(', ')}`);
  }
  if (new Set(columns).size !== columns.length) {
    throw new BulkInsertError('A column can only be mapped once.');
  }

  const badRow = rows.findIndex((row) => row.length !== columns.length);
  if (badRow >= 0) {
    throw new BulkInsertError(
      `Row ${badRow + 1} has ${rows[badRow].length} values; expected ${columns.length}.`,
    );
  }

  const quote = dialect.quoteIdentifier;
  const tableRef = `${quote(schema)}.${quote(table)}`;
  const columnList = columns.map(quote).join(', ');
  const perStatement = Math.max(
    1,
    Math.min(limits.maxRows, Math.floor(limits.maxParameters / columns.length)),
  );

  const statements: ParameterizedStatement[] = [];

  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    let index = 0;
    const groups = chunk.map(() =>
      columns.map(() => dialect.placeholder(++index)).join(', '),
    );

    const sql =
      dialect.multiRowInsert === 'union'
        ? // Oracle: no multi-row VALUES; this form also works with identity columns.
          `INSERT INTO ${tableRef} (${columnList}) ${groups
            .map((group) => `SELECT ${group} FROM DUAL`)
            .join(' UNION ALL ')}`
        : `INSERT INTO ${tableRef} (${columnList}) VALUES ${groups
            .map((group) => `(${group})`)
            .join(', ')}`;

    statements.push({ sql, parameters: chunk.flat() });
  }

  return statements;
}
