
/**
 * Splits SQL text on `;` characters outside quotes and comments.
 *
 * Each part is returned with its trailing `;`. Statements containing `;`, such
 * as trigger bodies, may be split into several parts; the caller must join
 * parts until it no longer gets an "incomplete statement" error.
 */
export function splitSqlSegments(sql: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let index = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', index + 2);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }

    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }

    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      index++;

      while (index < sql.length) {
        if (sql[index] === close) {
          // A doubled quote ('') is an escape; keep reading.
          if (close !== ']' && sql[index + 1] === close) {
            index += 2;
            continue;
          }
          break;
        }
        index++;
      }

      index++;
      continue;
    }

    if (char === ';') {
      segments.push(sql.slice(start, index + 1));
      start = index + 1;
    }

    index++;
  }

  if (sql.slice(start).trim()) {
    segments.push(sql.slice(start));
  }

  return segments;
}

/** Whether the text consists only of whitespace and comments. */
export function isBlankSql(sql: string): boolean {
  return (
    sql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/;/g, '')
      .trim() === ''
  );
}

/** Removes the trailing `;` and whitespace (for wrappers such as EXPLAIN). */
export function stripTrailingSemicolons(sql: string): string {
  return sql.replace(/[\s;]+$/, '');
}

/** Statements that start a PL/SQL block; they end with a `/` line, not `;`. */
const PLSQL_START =
  /^(?:DECLARE|BEGIN|CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?(?:FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE)\b)/i;

/** Skips leading whitespace and comments. */
function skipLeadingTrivia(sql: string): string {
  return sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
}

/**
 * Splits an Oracle script into executable statements.
 *
 * - Plain SQL statements are separated by `;`, which is removed (Oracle does
 *   not accept a trailing `;`).
 * - PL/SQL blocks (BEGIN/DECLARE/CREATE FUNCTION…) contain `;`; like SQL*Plus
 *   and SQL Developer, they are read up to a line containing only `/`, and the
 *   final `END;` is kept. Without a `/`, the rest of the script is one block.
 */
export function splitOracleScript(sql: string): string[] {
  const statements: string[] = [];
  let rest = sql;

  while (true) {
    rest = skipLeadingTrivia(rest);

    if (!rest.trim()) break;

    if (PLSQL_START.test(rest)) {
      const terminator = /^[ \t]*\/[ \t]*$/m.exec(rest);
      const block = terminator ? rest.slice(0, terminator.index) : rest;

      statements.push(block.trimEnd());
      rest = terminator ? rest.slice(terminator.index + terminator[0].length) : '';
      continue;
    }

    const [first] = splitSqlSegments(rest);
    const statement = stripTrailingSemicolons(first);

    // Also ignore a standalone `/` line ending a plain statement.
    if (statement.trim() && statement.trim() !== '/') {
      statements.push(statement.replace(/\n[ \t]*\/[ \t]*$/, '').trim());
    }

    rest = rest.slice(first.length);
  }

  return statements.filter((statement) => !isBlankSql(statement));
}
