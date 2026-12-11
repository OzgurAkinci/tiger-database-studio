/**
 * In-place editing of query results: if the result comes from a single table
 * and includes its primary key columns, determines which columns can be
 * written back to that table. In ambiguous cases (expressions, aliases, joins)
 * the column stays read-only; disabling editing is preferred over writing to
 * the wrong column.
 */

import type { DatabaseColumn } from '@tiger-database-studio/contracts';

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[(?:[^\]]|\]\])+\]|[\p{L}_#@$][\p{L}\p{N}_#@$]*)`;

export function unquoteIdentifier(part: string): string {
  const first = part[0];
  if (first === '"') return part.slice(1, -1).replace(/""/g, '"');
  if (first === '`') return part.slice(1, -1).replace(/``/g, '`');
  if (first === '[') return part.slice(1, -1).replace(/]]/g, ']');
  return part;
}

const isQuoted = (part: string) => /^["`[]/.test(part);

/** Splits a qualified name such as `a.b.c` into parts (quotes preserved). */
export function splitQualified(name: string): string[] {
  return [...name.matchAll(new RegExp(IDENT, 'gu'))].map((match) => match[0]);
}

/** Replaces comments and string literal contents with spaces (positions preserved). */
function blankOut(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (match) =>
    match.startsWith("'") ? `'${' '.repeat(match.length - 2)}'` : ' '.repeat(match.length),
  );
}

export interface SelectList {
  /** `*` or `t.*` present: all table columns are returned as is. */
  star: boolean;
  /** Columns selected as is (not renamed). */
  plain: string[];
  /** Output names produced by an expression or a rename (not writable). */
  derived: string[];
}

/**
 * Parses the SELECT list. Returns null for any construct it cannot understand
 * (the caller disables editing).
 */
export function parseSelectList(sql: string): SelectList | null {
  // Comments and string literals become spaces; positions match the original SQL.
  const blank = blankOut(sql);
  const head = /^\s*SELECT\s+(?:(?:DISTINCT|ALL)\s+)?(?:TOP\s*\(?\s*\d+\s*\)?\s*(?:PERCENT\s+)?)?/i.exec(blank);
  if (!head) return null;

  // Up to the first top-level FROM; parenthesis depth and quoted names are tracked.
  const upper = blank.toUpperCase();
  const items: string[] = [];
  let depth = 0;
  let itemStart = head[0].length;
  let end = -1;
  for (let i = head[0].length; i < blank.length; i++) {
    const char = blank[i];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === '"' || char === '`' || char === '[') {
      const next = blank.indexOf(char === '[' ? ']' : char, i + 1);
      if (next < 0) return null;
      i = next;
    } else if (char === ',' && depth === 0) {
      items.push(blank.slice(itemStart, i));
      itemStart = i + 1;
    } else if (
      depth === 0 &&
      upper.startsWith('FROM', i) &&
      /\s/.test(blank[i - 1] ?? ' ') &&
      /[\s(]/.test(blank[i + 4] ?? ' ')
    ) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  items.push(blank.slice(itemStart, end));

  const result: SelectList = { star: false, plain: [], derived: [] };
  const plain = new RegExp(`^(?:${IDENT}\\s*\\.\\s*){0,3}(${IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?$`, 'iu');
  const star = new RegExp(`^(?:(?:${IDENT}\\s*\\.\\s*){1,3})?\\*$`, 'u');
  const alias = new RegExp(`\\s(?:AS\\s+)?(${IDENT})$`, 'iu');
  const keywords = /^(?:END|NULL|TRUE|FALSE)$/i;

  for (const raw of items) {
    const item = raw.trim();
    if (!item) return null;
    if (star.test(item)) {
      result.star = true;
      continue;
    }
    const match = plain.exec(item);
    if (match && !keywords.test(match[1])) {
      const column = unquoteIdentifier(match[1]);
      const renamed = match[2] ? unquoteIdentifier(match[2]) : null;
      if (renamed && !sameName(renamed, column, isQuoted(match[2]!) || isQuoted(match[1]))) {
        result.derived.push(renamed);
      } else {
        result.plain.push(column);
      }
      continue;
    }
    // Expression: the output name is the alias (otherwise the database's name, e.g. "upper").
    const named = alias.exec(item);
    if (named && !keywords.test(named[1])) result.derived.push(unquoteIdentifier(named[1]));
  }
  return result;
}

function sameName(a: string, b: string, exact: boolean): boolean {
  return exact ? a === b : a.toLowerCase() === b.toLowerCase();
}

export interface ResultTableName {
  schema: string | null;
  table: string;
}

/** Splits guessTableName output (`"public"."users"`, `dbo.Orders`) into schema and table. */
export function parseTableName(name: string): ResultTableName | null {
  const parts = splitQualified(name).map(unquoteIdentifier);
  if (parts.length === 0 || parts.length > 3) return null;
  return {
    schema: parts.length >= 2 ? parts[parts.length - 2] : null,
    table: parts[parts.length - 1],
  };
}

export interface EditableResult {
  /** Result column → table column (writable ones). */
  writable: Map<string, DatabaseColumn>;
  /** Primary key identifying the row: result column names, in table order. */
  keyColumns: string[];
  /** Primary key with table column names (sent to the API). */
  keyTableColumns: string[];
  /** Result column → table column (including read-only ones, for type information). */
  columnInfo: Map<string, DatabaseColumn>;
}

export type EditCheck = { ok: true; result: EditableResult } | { ok: false; reason: string };

/**
 * Maps result columns to table columns. The whole primary key must be selected
 * unchanged.
 */
export function mapEditableResult(
  resultColumns: string[],
  tableColumns: DatabaseColumn[],
  select: SelectList,
): EditCheck {
  const primaryKey = tableColumns.filter((column) => column.isPrimaryKey);
  if (primaryKey.length === 0) {
    return { ok: false, reason: 'the table has no primary key' };
  }
  if (new Set(resultColumns.map((column) => column.toLowerCase())).size !== resultColumns.length) {
    return { ok: false, reason: 'the result has duplicate column names' };
  }

  const findTableColumn = (name: string) =>
    tableColumns.find((column) => column.name === name) ??
    (() => {
      const matches = tableColumns.filter((column) => column.name.toLowerCase() === name.toLowerCase());
      return matches.length === 1 ? matches[0] : undefined;
    })();

  const derived = new Set(select.derived.map((name) => name.toLowerCase()));
  const plain = new Set(select.plain.map((name) => name.toLowerCase()));
  const columnInfo = new Map<string, DatabaseColumn>();
  const writable = new Map<string, DatabaseColumn>();

  for (const name of resultColumns) {
    const column = findTableColumn(name);
    if (!column) continue;
    columnInfo.set(name, column);
    const lower = name.toLowerCase();
    if (derived.has(lower)) continue;
    if (select.star || plain.has(lower)) writable.set(name, column);
  }

  const keyColumns: string[] = [];
  for (const key of primaryKey) {
    const resultName = [...writable.entries()].find(([, column]) => column === key)?.[0];
    if (!resultName) {
      return {
        ok: false,
        reason: `include the primary key (${primaryKey.map((column) => column.name).join(', ')}) in the SELECT list`,
      };
    }
    keyColumns.push(resultName);
  }

  return {
    ok: true,
    result: {
      writable,
      keyColumns,
      keyTableColumns: primaryKey.map((column) => column.name),
      columnInfo,
    },
  };
}
