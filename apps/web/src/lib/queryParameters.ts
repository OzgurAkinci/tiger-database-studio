import type { DatabaseType } from '@tiger-database-studio/contracts';

/**
 * Parameterized queries: `:name` and `?` placeholders are detected and the
 * values entered by the user are inserted into the SQL as literals. This works
 * the same way in multi-statement scripts and on every database.
 */

export interface QueryParameter {
  /** Value key: "id" for `:id` (lowercase), "?1", "?2"… for `?`. */
  key: string;
  /** Display name: ":id" or "?1". */
  label: string;
  /** Positions of the placeholder in the SQL. */
  ranges: Array<{ from: number; to: number }>;
}

export type ParameterType = 'auto' | 'text' | 'number' | 'null' | 'raw';

export interface ParameterValue {
  type: ParameterType;
  value: string;
}

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[\w$#]/;

/**
 * Procedure/trigger bodies and PL/SQL blocks use their own variables such as
 * `:new` and `:old`; `:name` is not searched in them.
 */
const PROGRAM_BODY =
  /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?(?:TRIGGER|PROCEDURE|FUNCTION|PACKAGE|TYPE)\b|DECLARE\b|BEGIN\b)/i;

/** Finds the parameters in the SQL, skipping comments, strings and quoted names. */
export function findParameters(sql: string, type: DatabaseType | null): QueryParameter[] {
  // MongoDB commands are not SQL: `{ name: 1 }` is not a parameter.
  if (type === 'mongodb') return [];
  const named = !PROGRAM_BODY.test(sql);
  // In PostgreSQL, ? is a JSON operator.
  const positional = type !== 'postgresql';

  const found = new Map<string, QueryParameter>();
  const add = (key: string, label: string, from: number, to: number) => {
    const existing = found.get(key);
    if (existing) existing.ranges.push({ from, to });
    else found.set(key, { key, label, ranges: [{ from, to }] });
  };

  let position = 0;
  let index = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    // Comments
    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }

    // Strings and quoted names
    if (char === "'" || char === '"' || char === '`') {
      index = skipQuoted(sql, index, char, type);
      continue;
    }
    if (char === '[' && type === 'mssql') {
      const end = sql.indexOf(']', index + 1);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }

    // PostgreSQL dollar quotes: $$ … $$, $tag$ … $tag$
    if (char === '$' && type === 'postgresql') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(index, index + 64))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, index + tag.length);
        index = end === -1 ? sql.length : end + tag.length;
        continue;
      }
    }

    if (char === ':' && named) {
      const previous = sql[index - 1] ?? '';
      // "::" (cast), ":=" (assignment), "a:b" and "::x" are not parameters.
      if (
        next !== undefined &&
        IDENTIFIER_START.test(next) &&
        previous !== ':' &&
        !IDENTIFIER_PART.test(previous)
      ) {
        let end = index + 1;
        while (end < sql.length && IDENTIFIER_PART.test(sql[end])) end += 1;
        const name = sql.slice(index + 1, end);
        add(name.toLowerCase(), `:${name}`, index, end);
        index = end;
        continue;
      }
      if (next === ':') {
        index += 2;
        continue;
      }
    }

    if (char === '?' && positional) {
      position += 1;
      add(`?${position}`, `?${position}`, index, index + 1);
    }

    index += 1;
  }

  return [...found.values()];
}

function skipQuoted(sql: string, start: number, quote: string, type: DatabaseType | null): number {
  // MySQL allows \' escapes inside strings.
  const backslash = quote === "'" && (type === 'mysql' || type === 'mariadb');
  let index = start + 1;

  while (index < sql.length) {
    const char = sql[index];
    if (backslash && char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }

  return sql.length;
}

const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/** Converts a value to an SQL literal; throws on an invalid number. */
export function parameterLiteral(
  parameter: ParameterValue,
  type: DatabaseType | null,
  label = 'Parameter',
): string {
  const value = parameter.value;

  switch (parameter.type) {
    case 'null':
      return 'NULL';
    case 'raw':
      if (!value.trim()) throw new Error(`${label}: SQL expression is empty.`);
      return value;
    case 'number':
      if (!NUMBER.test(value.trim())) throw new Error(`${label}: "${value}" is not a number.`);
      return value.trim();
    case 'auto':
      if (NUMBER.test(value.trim()) && !/^[-+]?0\d/.test(value.trim())) return value.trim();
      return quoteText(value, type);
    case 'text':
      return quoteText(value, type);
  }
}

function quoteText(value: string, type: DatabaseType | null) {
  let escaped = value.replace(/'/g, "''");
  if (type === 'mysql' || type === 'mariadb') escaped = escaped.replace(/\\/g, '\\\\');
  return `'${escaped}'`;
}

export interface SubstitutedSql {
  sql: string;
  /** Maps a position in the generated SQL to the position in the original SQL. */
  originalOffset: (offset: number) => number;
}

/** Replaces the parameters with their values. */
export function substituteParameters(
  sql: string,
  parameters: QueryParameter[],
  values: Record<string, ParameterValue>,
  type: DatabaseType | null,
): SubstitutedSql {
  const replacements = parameters
    .flatMap((parameter) => {
      const value = values[parameter.key];
      if (!value) throw new Error(`No value for ${parameter.label}.`);
      const literal = parameterLiteral(value, type, parameter.label);
      return parameter.ranges.map((range) => ({ ...range, literal }));
    })
    .sort((a, b) => a.from - b.from);

  let output = '';
  let cursor = 0;
  const segments: Array<{ start: number; end: number; from: number; to: number }> = [];

  for (const replacement of replacements) {
    output += sql.slice(cursor, replacement.from);
    const start = output.length;
    output += replacement.literal;
    segments.push({ start, end: output.length, from: replacement.from, to: replacement.to });
    cursor = replacement.to;
  }
  output += sql.slice(cursor);

  return {
    sql: output,
    originalOffset: (offset) => {
      let delta = 0;
      for (const segment of segments) {
        if (offset < segment.start) break;
        // A position inside an inserted value maps to the start of the placeholder.
        if (offset < segment.end) return segment.from;
        delta = segment.to - segment.end;
      }
      return offset + delta;
    },
  };
}
