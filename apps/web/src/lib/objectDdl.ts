import type { DatabaseType } from '@tiger-database-studio/contracts';

import { qualifiedName, quoteIdentifier } from './databases.ts';

/**
 * SQL for creating, dropping and maintaining indexes and sequences from the
 * explorer, in each database's own syntax. Names are always quoted; simple
 * names are first folded to the case the database would use unquoted, so the
 * new object can later be referenced without quotes.
 */

/**
 * Databases whose indexes can be created and dropped here (ClickHouse skip indexes differ).
 * MongoDB gets mongosh commands instead of SQL.
 */
const INDEX_DDL: ReadonlySet<DatabaseType> = new Set([
  'postgresql',
  'mysql',
  'mariadb',
  'mssql',
  'oracle',
  'db2',
  'db2i',
  'sqlite',
  'mongodb',
]);

/** Databases with sequences shown in the explorer. */
const SEQUENCE_DDL: ReadonlySet<DatabaseType> = new Set(['postgresql', 'mssql', 'oracle', 'db2', 'db2i']);

export const supportsIndexDdl = (type: DatabaseType) => INDEX_DDL.has(type);
export const supportsSequenceDdl = (type: DatabaseType) => SEQUENCE_DDL.has(type);

/** Index names are unique per table (not per schema) on these databases. */
export const indexNamesPerTable = (type: DatabaseType) =>
  type === 'mysql' || type === 'mariadb' || type === 'mssql' || type === 'mongodb';

/** Maximum identifier length (null: no practical limit). */
const MAX_NAME_LENGTH: Partial<Record<DatabaseType, number>> = {
  postgresql: 63,
  mysql: 64,
  mariadb: 64,
  mssql: 128,
  oracle: 128,
  db2: 128,
  db2i: 128,
};

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_$#]*$/;

/**
 * Name as the database stores an unquoted identifier: upper case on Oracle and
 * Db2, lower case on PostgreSQL. Other names (spaces, symbols) are kept as typed.
 */
export function normalizeObjectName(type: DatabaseType, name: string): string {
  const trimmed = name.trim();
  if (!SIMPLE_NAME.test(trimmed)) return trimmed;
  if (type === 'oracle' || type === 'db2' || type === 'db2i') return trimmed.toUpperCase();
  if (type === 'postgresql') return trimmed.toLowerCase();
  return trimmed;
}

/** Error for an invalid object name, or null. */
export function validateObjectName(type: DatabaseType, name: string): string | null {
  if (!name.trim()) return 'Enter a name.';
  if (name !== name.trim()) return 'The name must not start or end with spaces.';
  const max = MAX_NAME_LENGTH[type];
  // PostgreSQL limits bytes, the others characters.
  const length = type === 'postgresql' ? new TextEncoder().encode(name).length : name.length;
  if (max && length > max) return `The name is longer than ${max} ${type === 'postgresql' ? 'bytes' : 'characters'}.`;
  return null;
}

/** Suggested index name: `ix_<table>_<columns>` (`ux_` for unique), within the length limit. */
export function suggestIndexName(type: DatabaseType, table: string, columns: string[], unique: boolean): string {
  const clean = (text: string) => text.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const base = [unique ? 'ux' : 'ix', clean(table), ...columns.map(clean)].filter(Boolean).join('_');
  const max = MAX_NAME_LENGTH[type] ?? 128;
  return normalizeObjectName(type, base.slice(0, Math.min(max, 60)).replace(/_+$/, ''));
}

export interface IndexColumn {
  name: string;
  descending: boolean;
}

export interface CreateIndexOptions {
  schema: string;
  table: string;
  name: string;
  columns: IndexColumn[];
  unique: boolean;
  /** PostgreSQL: build without blocking writes (cannot run inside a transaction). */
  concurrently?: boolean;
  /** PostgreSQL and SQLite: no error if the name already exists. */
  ifNotExists?: boolean;
}

/** `db.getSiblingDB("shop").getCollection("orders")`: works whatever database the editor uses. */
const mongoCollection = (database: string, collection: string) =>
  `db.getSiblingDB(${JSON.stringify(database)}).getCollection(${JSON.stringify(collection)})`;

export function createIndexSql(type: DatabaseType, options: CreateIndexOptions): string {
  if (type === 'mongodb') {
    const keys = options.columns.map((column) => `${JSON.stringify(column.name)}: ${column.descending ? -1 : 1}`).join(', ');
    const indexOptions = [`name: ${JSON.stringify(options.name)}`, ...(options.unique ? ['unique: true'] : [])].join(', ');
    return `${mongoCollection(options.schema, options.table)}.createIndex({ ${keys} }, { ${indexOptions} });`;
  }
  const q = (name: string) => quoteIdentifier(type, name);
  const columns = options.columns.map((column) => `${q(column.name)}${column.descending ? ' DESC' : ''}`).join(', ');
  const head = `CREATE ${options.unique ? 'UNIQUE ' : ''}INDEX`;

  switch (type) {
    case 'postgresql': {
      const flags = `${options.concurrently ? ' CONCURRENTLY' : ''}${options.ifNotExists ? ' IF NOT EXISTS' : ''}`;
      // The index is created in the table's schema; its name cannot be qualified.
      return `${head}${flags} ${q(options.name)}\n  ON ${qualifiedName(type, options.schema, options.table)} (${columns});`;
    }
    case 'sqlite':
      // SQLite qualifies the index name; the table name must not be qualified.
      return `${head}${options.ifNotExists ? ' IF NOT EXISTS' : ''} ${qualifiedName(type, options.schema, options.name)}\n  ON ${q(options.table)} (${columns});`;
    case 'mysql':
    case 'mariadb':
    case 'mssql':
      return `${head} ${q(options.name)}\n  ON ${qualifiedName(type, options.schema, options.table)} (${columns});`;
    default:
      // Oracle and Db2: the index goes into the given schema.
      return `${head} ${qualifiedName(type, options.schema, options.name)}\n  ON ${qualifiedName(type, options.schema, options.table)} (${columns});`;
  }
}

export interface IndexRef {
  schema: string;
  name: string;
  /** Table of the index (required on MySQL / MariaDB / SQL Server). */
  table: string | null;
}

export function dropIndexSql(type: DatabaseType, index: IndexRef, options: { concurrently?: boolean } = {}): string {
  if (type === 'mongodb') {
    if (!index.table) throw new Error('The collection of the index is not known.');
    return `${mongoCollection(index.schema, index.table)}.dropIndex(${JSON.stringify(index.name)});`;
  }
  if (indexNamesPerTable(type)) {
    if (!index.table) throw new Error('The table of the index is not known.');
    return `DROP INDEX ${quoteIdentifier(type, index.name)} ON ${qualifiedName(type, index.schema, index.table)};`;
  }
  const concurrently = type === 'postgresql' && options.concurrently ? ' CONCURRENTLY' : '';
  return `DROP INDEX${concurrently} ${qualifiedName(type, index.schema, index.name)};`;
}

/** Rebuild statement, or null where the database has no simple one. */
export function rebuildIndexSql(type: DatabaseType, index: IndexRef): string | null {
  switch (type) {
    case 'postgresql':
      return `REINDEX INDEX ${qualifiedName(type, index.schema, index.name)};`;
    case 'oracle':
      return `ALTER INDEX ${qualifiedName(type, index.schema, index.name)} REBUILD;`;
    case 'mssql':
      return index.table
        ? `ALTER INDEX ${quoteIdentifier(type, index.name)} ON ${qualifiedName(type, index.schema, index.table)} REBUILD;`
        : null;
    case 'sqlite':
      return `REINDEX ${qualifiedName(type, index.schema, index.name)};`;
    default:
      return null;
  }
}

/** Data types offered for a new sequence (empty: the database has no AS clause). */
export const sequenceDataTypes: Partial<Record<DatabaseType, string[]>> = {
  postgresql: ['smallint', 'integer', 'bigint'],
  mssql: ['tinyint', 'smallint', 'int', 'bigint'],
  db2: ['SMALLINT', 'INTEGER', 'BIGINT'],
  db2i: ['SMALLINT', 'INTEGER', 'BIGINT'],
  oracle: [],
};

export interface SequenceOptions {
  schema: string;
  name: string;
  /** Empty: the database default. */
  dataType?: string;
  start?: string;
  increment?: string;
  minValue?: string;
  maxValue?: string;
  /** Number of values cached; "1" (or "0") turns caching off. Empty: database default. */
  cache?: string;
  cycle?: boolean;
}

const INTEGER = /^[+-]?\d+$/;
const filled = (value: string | undefined): value is string => Boolean(value && value.trim());

/** Problems with the numeric options of a new sequence (empty when valid). */
export function validateSequence(options: SequenceOptions): string[] {
  const errors: string[] = [];
  const fields: Array<[string, string | undefined]> = [
    ['Start', options.start],
    ['Increment', options.increment],
    ['Minimum', options.minValue],
    ['Maximum', options.maxValue],
    ['Cache', options.cache],
  ];
  for (const [label, value] of fields) {
    if (filled(value) && !INTEGER.test(value.trim())) errors.push(`${label} must be a whole number.`);
  }
  if (errors.length) return errors;

  const big = (value: string | undefined) => (filled(value) ? BigInt(value.trim()) : null);
  const start = big(options.start);
  const increment = big(options.increment);
  const min = big(options.minValue);
  const max = big(options.maxValue);
  const cache = big(options.cache);
  if (increment === 0n) errors.push('Increment cannot be 0.');
  if (min !== null && max !== null && min >= max) errors.push('Minimum must be less than maximum.');
  if (start !== null && min !== null && start < min) errors.push('Start cannot be less than the minimum.');
  if (start !== null && max !== null && start > max) errors.push('Start cannot be greater than the maximum.');
  if (cache !== null && cache < 0n) errors.push('Cache cannot be negative.');
  return errors;
}

export function createSequenceSql(type: DatabaseType, options: SequenceOptions): string {
  const lines = [`CREATE SEQUENCE ${qualifiedName(type, options.schema, options.name)}`];
  if (filled(options.dataType) && type !== 'oracle') lines.push(`  AS ${options.dataType.trim()}`);
  if (filled(options.start)) lines.push(`  START WITH ${options.start.trim()}`);
  if (filled(options.increment)) lines.push(`  INCREMENT BY ${options.increment.trim()}`);
  if (filled(options.minValue)) lines.push(`  MINVALUE ${options.minValue.trim()}`);
  if (filled(options.maxValue)) lines.push(`  MAXVALUE ${options.maxValue.trim()}`);
  if (filled(options.cache)) {
    const cache = Number(options.cache.trim());
    if (cache > 1) lines.push(`  CACHE ${options.cache.trim()}`);
    else lines.push(type === 'postgresql' ? '  CACHE 1' : type === 'oracle' ? '  NOCACHE' : '  NO CACHE');
  }
  if (options.cycle) lines.push('  CYCLE');
  return `${lines.join('\n')};`;
}

export function dropSequenceSql(type: DatabaseType, schema: string, name: string): string {
  return `DROP SEQUENCE ${qualifiedName(type, schema, name)};`;
}

/** Statement that makes the sequence return `value` next. */
export function restartSequenceSql(type: DatabaseType, schema: string, name: string, value: string): string {
  const target = qualifiedName(type, schema, name);
  // Oracle 18c+ syntax.
  if (type === 'oracle') return `ALTER SEQUENCE ${target} RESTART START WITH ${value.trim()};`;
  return `ALTER SEQUENCE ${target} RESTART WITH ${value.trim()};`;
}

/** Whether an index with the same columns in the same order already exists. */
export function findDuplicateIndex<T extends { name: string; columns: string[] }>(
  existing: readonly T[],
  columns: readonly string[],
): T | null {
  const key = columns.map((column) => column.toLowerCase()).join('\u0000');
  return existing.find((index) => index.columns.map((column) => column.toLowerCase()).join('\u0000') === key) ?? null;
}
