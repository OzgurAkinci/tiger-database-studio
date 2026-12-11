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
