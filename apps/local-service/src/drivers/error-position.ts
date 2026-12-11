import type { ErrorPosition } from '@tiger-database-studio/contracts';

/**
 * Extracts the position within the SQL from a database error (for highlighting
 * in the editor). Drivers report it differently:
 *
 * - PostgreSQL: `position` (1-based character index in the submitted text)
 * - Oracle: `offset` (0-based within the executed statement); the driver attaches it as `statement`
 * - SQL Server: `lineNumber` (1-based line in the submitted batch)
 * - MySQL / MariaDB: "… near 'xxx' at line N"
 * - SQLite: `near "xxx": syntax error`
 */
export function errorPosition(error: unknown, sql: string): ErrorPosition | null {
  if (!error || typeof error !== 'object') return null;
  const details = error as {
    position?: unknown;
    offset?: unknown;
    statement?: unknown;
    lineNumber?: unknown;
    message?: unknown;
  };
  const message = typeof details.message === 'string' ? details.message : '';

  const position = Number(details.position);
  if (typeof details.position === 'string' && Number.isInteger(position) && position > 0) {
    return { offset: position - 1 };
  }

  if (typeof details.offset === 'number' && /^ORA-\d+/.test(message)) {
    const statement = typeof details.statement === 'string' ? details.statement : null;
    const start = statement ? sql.indexOf(statement) : 0;
    if (start >= 0) return { offset: start + details.offset };
  }

  const mysql = /near '([\s\S]*?)' at line (\d+)/.exec(message);
  if (mysql) {
    const near = mysql[1].split('\n')[0].slice(0, 80);
    return { line: Number(mysql[2]), ...(near && { near }) };
  }

  const sqlite = /near "([^"]+)": syntax error/.exec(message);
  if (sqlite) return { near: sqlite[1] };

  if (typeof details.lineNumber === 'number' && details.lineNumber > 0) {
    return { line: details.lineNumber };
  }

  return null;
}
