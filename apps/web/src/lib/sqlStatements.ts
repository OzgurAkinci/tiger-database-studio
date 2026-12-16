import type { DatabaseType } from '@tiger-database-studio/contracts';

import { tokenize, tokenizerOptions, type Token } from './sql-completion/tokenizer.ts';

/**
 * Splits a script into statements to run one by one. Returns each statement's
 * range in the text: `from` is the first meaningful token (leading comments
 * excluded), `to` ends after the terminating `;`. Client commands (`GO`, `/`,
 * `DELIMITER`) are not part of the statement.
 *
 * Constructs with `;` in their body are not split:
 * - `BEGIN … END` and `CASE … END` blocks (triggers, procedures, T-SQL `IF … BEGIN … END`)
 * - PostgreSQL `$$ … $$` bodies (read by the tokenizer as a single string)
 * - Oracle PL/SQL blocks: up to the `/` line (otherwise the end of the block)
 * - SQL Server procedures / functions / triggers / views: up to the `GO` line
 * - MySQL terminators changed with `DELIMITER`
 */
export interface StatementRange {
  from: number;
  to: number;
}

const ROUTINE = new Set(['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'EVENT', 'VIEW', 'TYPE']);
/** If `BEGIN` is followed by one of these, it is a transaction command, not a block. */
const BEGIN_NOT_BLOCK = new Set([
  'TRAN',
  'TRANSACTION',
  'WORK',
  'DISTRIBUTED',
  'ISOLATION',
  'DEFERRED',
  'IMMEDIATE',
  'EXCLUSIVE',
  'READ',
  'NOT',
  'DIALOG',
  'CONVERSATION',
]);
/** If `END` is followed by one of these, it closes a construct whose opening is not counted. */
const END_NOT_BLOCK = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR']);

const significant = (token: Token) => token.type !== 'space' && token.type !== 'comment';
const upper = (token: Token | undefined) => (token?.type === 'word' ? token.text.toUpperCase() : null);

/** Text from `pos` to the end of the line. */
function restOfLine(sql: string, pos: number): string {
  const newline = sql.indexOf('\n', pos);
  return sql.slice(pos, newline === -1 ? sql.length : newline).replace(/\r$/, '');
}

export function splitStatements(sql: string, type: DatabaseType | null | undefined): StatementRange[] {
  // MongoDB commands run together in one request (the service splits them).
  if (type === 'mongodb') {
    const from = sql.length - sql.trimStart().length;
    const to = sql.trimEnd().length;
    return to > from ? [{ from, to }] : [];
  }
  const tokens = tokenize(sql, tokenizerOptions(type));
  const ranges: StatementRange[] = [];
  const mysql = type === 'mysql' || type === 'mariadb';
  const oracle = type === 'oracle';
  const mssql = type === 'mssql';

  let delimiter = ';';
  // Are we at the start of a line (only whitespace before)?
  let lineStart = true;

  // Current statement.
  let start = -1;
  let end = -1;
  let depth = 0;
  /** First meaningful tokens (for the statement kind). */
  let head: string[] = [];
  /** Oracle PL/SQL or T-SQL routine: ends only at a `/` / `GO` line. */
  let lineTerminated = false;
  /** PL/SQL block in an Oracle script without `/` lines: ends after the first BEGIN … END. */
  let needsBegin = false;
  let sawBegin = false;

  // Oracle: if the text has no `/` line, PL/SQL blocks end with BEGIN … END.
  const oracleSlashLines = oracle && /^[ \t]*\/[ \t]*\r?$/m.test(sql);

  const finish = (to: number) => {
    if (start >= 0) ranges.push({ from: start, to });
    start = -1;
    end = -1;
    depth = 0;
    head = [];
    lineTerminated = false;
    needsBegin = false;
    sawBegin = false;
  };

  const decideMode = () => {
    const [first] = head;
    if (oracle) {
      const createsCode =
        (first === 'CREATE' || first === 'ALTER') &&
        head.some((word, index) => index > 0 && ROUTINE.has(word) && word !== 'VIEW') &&
        // `CREATE TYPE … AS OBJECT (…)` has no body; `TYPE BODY` is a block.
        !(head.includes('TYPE') && !head.includes('BODY'));
      const block = createsCode || first === 'DECLARE' || first === 'BEGIN';
      lineTerminated = oracleSlashLines && block;
      needsBegin = !oracleSlashLines && block;
    } else if (mssql) {
      lineTerminated =
        (first === 'CREATE' || first === 'ALTER') &&
        head.slice(1, 4).some((word) => ROUTINE.has(word) && word !== 'PACKAGE' && word !== 'EVENT');
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];

    if (token.type === 'space') {
      if (token.text.includes('\n')) lineStart = true;
      continue;
    }
    if (token.type === 'comment') {
      if (token.text.includes('\n')) lineStart = false;
      continue;
    }

    const atLineStart = lineStart;
    lineStart = false;

    // --- Client commands at line start -------------------------------------
    if (atLineStart) {
      const line = restOfLine(sql, token.from);

      if (mysql && /^delimiter\s+\S/i.test(line)) {
        if (start >= 0) finish(end);
        delimiter = line.replace(/^delimiter\s+/i, '').trim().split(/\s+/)[0];
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
      if (mssql && /^go(\s+\d+)?\s*(--.*)?$/i.test(line)) {
        if (start >= 0) finish(end);
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
      if (oracle && /^\/\s*$/.test(line)) {
        if (start >= 0) finish(end);
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
    }

    // --- Custom terminator (MySQL DELIMITER) ------------------------------
    // May be attached to a token (`END$$`): also searched inside the token.
    const at = delimiter === ';' || token.type === 'quoted' || token.type === 'string' ? -1 : sql.indexOf(delimiter, token.from);
    if (at >= 0 && at < token.to) {
      if (at > token.from) {
        if (start < 0) start = token.from;
        end = at;
      }
      if (start >= 0) finish(end);
      const stop = at + delimiter.length;
      while (index + 1 < tokens.length && tokens[index + 1].from < stop) index++;
      continue;
    }

    if (token.type === 'punct' && token.text === ';' && delimiter === ';') {
      if (start < 0) continue; // empty statement
      end = token.to;
      if (depth === 0 && !lineTerminated && (!needsBegin || sawBegin)) finish(end);
      continue;
    }

    // --- Part of the statement --------------------------------------------
    if (start < 0) start = token.from;
    end = token.to;

    if (head.length < 8 && token.type === 'word') {
      head.push(token.text.toUpperCase());
      decideMode();
    }

    const word = upper(token);
    if (word === 'BEGIN') {
      const next = upper(nextSignificant(tokens, index));
      const nextText = nextSignificant(tokens, index)?.text;
      if (!(next && BEGIN_NOT_BLOCK.has(next)) && nextText !== ';') {
        depth++;
        sawBegin = true;
      }
    } else if (word === 'CASE') {
      depth++;
    } else if (word === 'END') {
      const next = upper(nextSignificant(tokens, index));
      if (!(next && END_NOT_BLOCK.has(next))) depth = Math.max(0, depth - 1);
    }
  }

  if (start >= 0) finish(end);
  return ranges;
}

function nextSignificant(tokens: Token[], index: number): Token | undefined {
  for (let i = index + 1; i < tokens.length; i++) if (significant(tokens[i])) return tokens[i];
  return undefined;
}

/** Skips tokens up to position `stop`; returns the index of the last skipped token. */
function skipLine(tokens: Token[], index: number, stop: number): number {
  while (index + 1 < tokens.length && tokens[index + 1].from < stop) index++;
  return index;
}

/** Words that start a statement; a blank line before one of them ends the previous statement. */
const STATEMENT_START = new Set([
  'SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'REPLACE', 'VALUES', 'TABLE',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'GRANT', 'REVOKE',
  'EXEC', 'EXECUTE', 'CALL', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'USE', 'SET', 'PRAGMA',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'START', 'LOCK', 'UNLOCK',
  'ANALYZE', 'VACUUM', 'OPTIMIZE', 'REFRESH', 'REINDEX', 'COPY', 'KILL', 'DECLARE', 'PRINT',
]);
/** A statement ending in one of these continues after the blank line (`SELECT 1 UNION ⏎⏎ SELECT 2`). */
const CONTINUES = new Set(['UNION', 'ALL', 'DISTINCT', 'INTERSECT', 'EXCEPT', 'MINUS', 'AS', 'AND', 'OR', 'NOT', 'THEN', 'ELSE']);
/** Statements that are incomplete until a query body follows (`INSERT INTO t ⏎⏎ SELECT …`). */
const NEEDS_BODY = new Set(['WITH', 'INSERT', 'REPLACE', 'UPSERT', 'EXPLAIN']);
const BODY = new Set(['SELECT', 'VALUES', 'TABLE', 'UPDATE', 'DELETE', 'INSERT', 'MERGE']);

/** Routines and blocks keep their blank lines: their bodies are never split. */
function isBlock(words: string[]): boolean {
  const [first] = words;
  if (first === 'DECLARE' || first === 'BEGIN' || first === 'DO') return true;
  return (first === 'CREATE' || first === 'ALTER') && words.slice(1, 5).some((word) => ROUTINE.has(word));
}

/**
 * Splits one statement further at blank lines, so that queries written one
 * after another without `;` can be run separately. A blank line separates only
 * when the text after it starts a new statement and the text before it is
 * complete (outside parentheses, not ending in `UNION`, `,`, an operator…).
 */
function splitAtBlankLines(sql: string, range: StatementRange, type: DatabaseType | null | undefined): StatementRange[] {
  const tokens = tokenize(sql.slice(range.from, range.to), tokenizerOptions(type))
    .filter(significant)
    .map((token) => ({ ...token, from: token.from + range.from, to: token.to + range.from }));
  const words = tokens.slice(0, 5).map((token) => upper(token) ?? '');
  if (tokens.length < 2 || isBlock(words)) return [range];

  const parts: StatementRange[] = [];
  let start = tokens[0].from;
  let head = words[0];
  let hasBody = false;
  let depth = 0;

  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token.type === 'punct') {
      if (token.text === '(') depth++;
      else if (token.text === ')') depth = Math.max(0, depth - 1);
    }
    const word = upper(token);
    if (word && depth === 0 && token.from > start && BODY.has(word)) hasBody = true;

    const nextWord = upper(next);
    const complete =
      depth === 0 &&
      !(token.type === 'punct' && token.text !== ')' && token.text !== ';') &&
      !(word && CONTINUES.has(word)) &&
      !(NEEDS_BODY.has(head) && !hasBody);
    if (complete && nextWord && STATEMENT_START.has(nextWord) && /\n[ \t]*\r?\n/.test(sql.slice(token.to, next.from))) {
      parts.push({ from: start, to: token.to });
      start = next.from;
      head = nextWord;
      hasBody = false;
    }
  }
  parts.push({ from: start, to: range.to });
  return parts;
}

/**
 * The statement to run for a cursor at `pos` (Ctrl+Enter without a selection).
 * Statements end at `;` (see splitStatements) or at a blank line before the
 * next statement. A cursor between statements takes the one on its line, else
 * the closest one above it (below it at the top of the text). Returns null when
 * the text has no statement, and for MongoDB, whose commands run together.
 */
export function statementAt(sql: string, pos: number, type: DatabaseType | null | undefined): StatementRange | null {
  if (type === 'mongodb') return null;
  const ranges = splitStatements(sql, type).flatMap((range) => splitAtBlankLines(sql, range, type));
  if (ranges.length === 0) return null;

  const inside = ranges.find((range) => range.from <= pos && pos <= range.to);
  if (inside) return inside;

  const sameLine = (from: number, to: number) => !sql.slice(from, to).includes('\n');
  const before = ranges.filter((range) => range.to < pos).at(-1);
  const after = ranges.find((range) => range.from > pos);
  if (before && sameLine(before.to, pos)) return before;
  if (after && sameLine(pos, after.from)) return after;
  return before ?? after ?? null;
}
