
import type {
  DatabaseColumn,
  DatabaseForeignKey,
  DatabaseIndex,
  SqlDialect,
} from './database-driver.interface';

export interface SequenceInfo {
  dataType?: string | null;
  start?: unknown;
  increment?: unknown;
  minValue?: unknown;
  maxValue?: unknown;
  cache?: unknown;
  cycle?: boolean;
}

const present = (value: unknown) => value !== null && value !== undefined && value !== '';

/** CREATE SEQUENCE from catalog values; clauses with no value are left out. */
export function buildSequenceDdl(
  dialect: SqlDialect,
  schema: string,
  name: string,
  info: SequenceInfo,
): string {
  const quote = dialect.quoteIdentifier;
  const clauses = [`CREATE SEQUENCE ${quote(schema)}.${quote(name)}`];

  if (info.dataType) clauses.push(`  AS ${info.dataType}`);
  if (present(info.start)) clauses.push(`  START WITH ${String(info.start)}`);
  if (present(info.increment)) clauses.push(`  INCREMENT BY ${String(info.increment)}`);
  if (present(info.minValue)) clauses.push(`  MINVALUE ${String(info.minValue)}`);
  if (present(info.maxValue)) clauses.push(`  MAXVALUE ${String(info.maxValue)}`);
  if (present(info.cache) && Number(info.cache) > 1) clauses.push(`  CACHE ${String(info.cache)}`);
  else if (present(info.cache)) clauses.push('  NO CACHE');
  if (info.cycle !== undefined) clauses.push(info.cycle ? '  CYCLE' : '  NO CYCLE');

  return `${clauses.join('\n')};`;
}

/**
 * CREATE TABLE built from catalog metadata, with the primary key, unique keys
 * and foreign keys as constraints and the other indexes as CREATE INDEX.
 * Used where the database has no DDL generator (or it is not available).
 */
export function buildTableDdl(
  dialect: SqlDialect,
  schema: string,
  table: string,
  parts: {
    columns: DatabaseColumn[];
    indexes: DatabaseIndex[];
    foreignKeys: DatabaseForeignKey[];
    /** Rendering of a column's type, nullability and default. */
    column?: (column: DatabaseColumn) => string;
  },
): string {
  const quote = dialect.quoteIdentifier;
  const list = (names: string[]) => names.map(quote).join(', ');
  const tableRef = `${quote(schema)}.${quote(table)}`;

  const renderColumn =
    parts.column ??
    ((column: DatabaseColumn) =>
      `${column.dataType}${column.defaultValue ? ` DEFAULT ${column.defaultValue}` : ''}${column.nullable ? '' : ' NOT NULL'}`);
  const lines = parts.columns.map((column) => `  ${quote(column.name)} ${renderColumn(column)}`);

  const primary = parts.indexes.find((index) => index.primary);
  const primaryColumns = primary?.columns ?? parts.columns.filter((column) => column.isPrimaryKey).map((column) => column.name);
  if (primaryColumns.length) {
    lines.push(`  ${primary ? `CONSTRAINT ${quote(primary.name)} ` : ''}PRIMARY KEY (${list(primaryColumns)})`);
  }

  for (const key of parts.foreignKeys) {
    lines.push(
      `  CONSTRAINT ${quote(key.name)} FOREIGN KEY (${list(key.columns)}) REFERENCES ${quote(key.referencedSchema)}.${quote(key.referencedTable)} (${list(key.referencedColumns)})`,
    );
  }

  const indexes = parts.indexes
    .filter((index) => !index.primary && index.columns.length > 0)
    .map(
      (index) =>
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${tableRef} (${list(index.columns)});`,
    );

  return [`CREATE TABLE ${tableRef} (\n${lines.join(',\n')}\n);`, ...indexes].join('\n\n');
}

/** CREATE INDEX for an index read from the catalog (where no generator exists). */
export function buildIndexDdl(
  dialect: SqlDialect,
  schema: string,
  table: string,
  index: DatabaseIndex,
): string {
  const quote = dialect.quoteIdentifier;
  const tableRef = `${quote(schema)}.${quote(table)}`;
  const columns = index.columns.map(quote).join(', ');

  if (index.primary) {
    return `ALTER TABLE ${tableRef} ADD CONSTRAINT ${quote(index.name)} PRIMARY KEY (${columns});`;
  }
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${tableRef} (${columns});`;
}
