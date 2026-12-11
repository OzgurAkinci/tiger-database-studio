import type { DatabaseType } from '@tiger-database-studio/contracts';

import { isSerializedBuffer } from './format.ts';

/**
 * Converts result rows to various text formats: INSERT statements, Markdown
 * table, JSON and CSV.
 */

type Row = Record<string, unknown>;

function bufferBytes(value: unknown): Uint8Array | null {
  if (isSerializedBuffer(value)) return Uint8Array.from(value.data);
  if (value instanceof Uint8Array) return value;
  return null;
}

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export function quoteIdentifier(name: string, type: DatabaseType | null): string {
  switch (type) {
    case 'mysql':
    case 'mariadb':
    case 'clickhouse':
      return `\`${name.replace(/`/g, '``')}\``;
    case 'mssql':
      return `[${name.replace(/]/g, ']]')}]`;
    default:
      return `"${name.replace(/"/g, '""')}"`;
  }
}

/** Quotes a qualified name (schema.table) part by part; leaves it as is if already quoted. */
export function quoteQualifiedName(name: string, type: DatabaseType | null): string {
  if (/["`[]/.test(name)) return name;
  return name
    .split('.')
    .map((part) => quoteIdentifier(part, type))
    .join('.');
}

/** SQL literal of a value. */
export function sqlLiteral(value: unknown, type: DatabaseType | null): string {
  if (value === null || value === undefined) return 'NULL';

  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') {
    // SQL Server, Oracle and IBM i commonly use 1/0 instead of a boolean type.
    return type === 'mssql' || type === 'oracle' || type === 'db2i' || type === 'db2'
      ? value ? '1' : '0'
      : value ? 'TRUE' : 'FALSE';
  }

  const bytes = bufferBytes(value);
  if (bytes) {
    if (type === 'postgresql') return `'\\x${hex(bytes)}'`;
    if (type === 'mssql') return `0x${hex(bytes)}`;
    if (type === 'oracle') return `HEXTORAW('${hex(bytes)}')`;
    return `X'${hex(bytes)}'`;
  }

  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);
  let escaped = text.replace(/'/g, "''");
  if (type === 'mysql' || type === 'mariadb') escaped = escaped.replace(/\\/g, '\\\\');
  return `'${escaped}'`;
}

export function toInsertStatements(
  table: string,
  columns: string[],
  rows: Row[],
  type: DatabaseType | null,
): string {
  const target = quoteQualifiedName(table, type);
  const columnList = columns.map((column) => quoteIdentifier(column, type)).join(', ');
  return rows
    .map(
      (row) =>
        `INSERT INTO ${target} (${columnList}) VALUES (${columns
          .map((column) => sqlLiteral(row[column], type))
          .join(', ')});`,
    )
    .join('\n');
}

/** Cell text (for Markdown/CSV). */
export function plainText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const bytes = bufferBytes(value);
  if (bytes) return `0x${hex(bytes)}`;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function toMarkdown(columns: string[], rows: Row[], nullText = 'NULL'): string {
  const escape = (text: string) => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const cell = (value: unknown) =>
    value === null || value === undefined ? `*${nullText}*` : escape(plainText(value));
  const numeric = columns.map(
    (column) => rows.length > 0 && rows.every((row) => row[column] === null || row[column] === undefined || typeof row[column] === 'number'),
  );

  return [
    `| ${columns.map(escape).join(' | ')} |`,
    `| ${numeric.map((isNumber) => (isNumber ? '---:' : '---')).join(' | ')} |`,
    ...rows.map((row) => `| ${columns.map((column) => cell(row[column])).join(' | ')} |`),
  ].join('\n');
}

export function toJsonText(columns: string[], rows: Row[]): string {
  const ordered = rows.map((row) =>
    Object.fromEntries(
      columns.map((column) => {
        const value = row[column] ?? null;
        const bytes = bufferBytes(value);
        return [column, bytes ? `0x${hex(bytes)}` : value];
      }),
    ),
  );
  return JSON.stringify(ordered, null, 2);
}

export function toCsvText(columns: string[], rows: Row[], header = true): string {
  const cell = (value: unknown) => {
    const text = plainText(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = rows.map((row) => columns.map((column) => cell(row[column])).join(','));
  return (header ? [columns.map(cell).join(','), ...lines] : lines).join('\r\n');
}

/**
 * Table name for simple single-table queries (for INSERT copy); null if there
 * is a join or subquery.
 */
export function guessTableName(sql: string | null | undefined): string | null {
  if (!sql) return null;
  const text = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  if (/\bJOIN\b|\(\s*SELECT\b|\bUNION\b/i.test(text)) return null;
  const name = '(?:[\\w$#]+|"[^"]+"|`[^`]+`|\\[[^\\]]+\\])';
  const from = new RegExp(
    `\\bFROM\\s+(${name}(?:\\s*\\.\\s*${name}){0,2})(\\s+(?:AS\\s+)?[\\w$#]+)?\\s*(,)?`,
    'i',
  ).exec(text);
  // "FROM a, b": more than one table.
  if (!from || from[3]) return null;
  return from[1].replace(/\s*\.\s*/g, '.');
}
