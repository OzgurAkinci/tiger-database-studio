import type { ErrorPosition } from '@tiger-database-studio/contracts';

export interface TextRange {
  from: number;
  to: number;
}

const TOKEN = /[\w$#@]+|"[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*'|\S/y;

/** Range of the word at `index` (or a single character if none). */
function tokenAt(sql: string, index: number): TextRange {
  let from = Math.max(0, Math.min(index, sql.length - 1));
  // If it falls on whitespace, the next word is marked.
  while (from < sql.length - 1 && /\s/.test(sql[from])) from += 1;
  TOKEN.lastIndex = from;
  const match = TOKEN.exec(sql);
  return { from, to: match ? from + match[0].length : Math.min(sql.length, from + 1) };
}

function lineStart(sql: string, line: number): number | null {
  let index = 0;
  for (let current = 1; current < line; current += 1) {
    const next = sql.indexOf('\n', index);
    if (next === -1) return null;
    index = next + 1;
  }
  return index;
}

/**
 * Converts the error position reported by the database into a range in the
 * submitted SQL. Null if it cannot be found.
 */
export function locateError(sql: string, position: ErrorPosition): TextRange | null {
  if (!sql) return null;

  if (typeof position.offset === 'number' && position.offset >= 0) {
    return tokenAt(sql, Math.min(position.offset, sql.length - 1));
  }

  const start = position.line ? lineStart(sql, position.line) : 0;

  if (position.near) {
    // Searched from the reported line first, then from the start.
    const near = position.near.trim();
    const found = near ? sql.indexOf(near, start ?? 0) : -1;
    const index = found === -1 && near ? sql.indexOf(near) : found;
    if (index !== -1) return tokenAt(sql, index);
  }

  if (position.line && start !== null) {
    const end = sql.indexOf('\n', start);
    const text = sql.slice(start, end === -1 ? sql.length : end);
    const indent = text.length - text.trimStart().length;
    if (!text.trim()) return null;
    return { from: start + indent, to: start + text.trimEnd().length };
  }

  return null;
}

/** Line and column of a position (1-based). */
export function lineAndColumn(text: string, offset: number) {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - before.lastIndexOf('\n') };
}
