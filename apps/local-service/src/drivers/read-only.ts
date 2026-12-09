import { ForbiddenException } from '@nestjs/common';

import { parseOptions, type ConnectionProfile } from '../connections/connections.service';
import { findMongoWrite, MongoSyntaxError } from './mongo/mongo-shell';

/**
 * Read-only connection check: only statements that read data are allowed.
 *
 * An allow list is used: a statement must start with SELECT, WITH, VALUES,
 * TABLE, SHOW, DESCRIBE, EXPLAIN or PRAGMA (without assignment). In addition it
 * must not contain INSERT / UPDATE / DELETE / MERGE anywhere (e.g. data-modifying
 * CTEs in PostgreSQL, `EXPLAIN ANALYZE DELETE …`, `SELECT … FOR UPDATE`), and
 * the main query must not use INTO (`SELECT … INTO new_table`). The contents of
 * strings, quoted identifiers and comments are ignored.
 *
 * Limitation: functions with side effects called from a SELECT (e.g. `nextval`,
 * which advances a sequence) cannot be detected from the text.
 */

const READ_STATEMENTS = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'TABLE',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
  'PRAGMA',
  'EXISTS',
]);

const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT']);

type Token =
  | { type: 'word'; text: string }
  | { type: 'punct'; text: string };

/** Extracts words and symbols, skipping comments, strings and quoted identifiers. */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < sql.length) {
    const char = sql[i];
    const next = sql[i + 1];

    if (/\s/.test(char)) {
      i++;
    } else if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      i = end === -1 ? sql.length : end + 1;
    } else if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && char === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      // A quoted identifier counts as a name (not a keyword).
      tokens.push({ type: 'punct', text: 'ident' });
    } else if (char === '$') {
      // PostgreSQL dollar quoting: $$…$$ or $tag$…$tag$.
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end === -1 ? sql.length : end + tag[0].length;
        tokens.push({ type: 'punct', text: 'ident' });
      } else {
        i++;
      }
    } else if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_$#@]*/.exec(sql.slice(i))!;
      tokens.push({ type: 'word', text: match[0].toUpperCase() });
      i += match[0].length;
    } else {
      tokens.push({ type: 'punct', text: char });
      i++;
    }
  }

  return tokens;
}

function statements(sql: string): Token[][] {
  const result: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokenize(sql)) {
    if (token.type === 'punct' && token.text === ';') {
      if (current.length) result.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) result.push(current);
  return result;
}

/** Returns why the statement writes, or null if it does not. */
function writeReason(tokens: Token[]): string | null {
  // Queries starting with a parenthesis, like `(SELECT …) UNION (SELECT …)`.
  const first = tokens.find((token) => token.type === 'word');
  if (!first) return null;

  if (!READ_STATEMENTS.has(first.text)) return `${first.text} statements are not allowed`;

  if (first.text === 'PRAGMA' && tokens.some((token) => token.text === '=')) {
    return 'PRAGMA assignments are not allowed';
  }

  let depth = 0;
  for (const token of tokens) {
    if (token.type === 'punct') {
      if (token.text === '(') depth++;
      else if (token.text === ')') depth = Math.max(0, depth - 1);
      continue;
    }
    if (WRITE_WORDS.has(token.text)) return `${token.text} is not allowed`;
    if (token.text === 'INTO' && depth === 0) return 'SELECT … INTO is not allowed';
  }
  // Reads that take row locks (`FOR SHARE`, `FOR KEY SHARE`,
  // `LOCK IN SHARE MODE`) tie up the transaction like a write.
  const words = tokens.filter((token) => token.type === 'word').map((token) => token.text);
  for (let index = 0; index < words.length - 1; index++) {
    if (words[index] === 'FOR' && (words[index + 1] === 'SHARE' || words[index + 1] === 'KEY')) {
      return 'Locking reads (FOR SHARE) are not allowed';
    }
    if (words[index] === 'LOCK' && words[index + 1] === 'IN') {
      return 'Locking reads (LOCK IN SHARE MODE) are not allowed';
    }
  }
  return null;
}

/** Reason for the first writing statement in the SQL text; null if all statements read. */
export function findWriteStatement(sql: string): string | null {
  for (const tokens of statements(sql)) {
    const reason = writeReason(tokens);
    if (reason) return reason;
  }
  return null;
}

export function isReadOnlyConnection(profile: Pick<ConnectionProfile, 'options_json'>): boolean {
  return parseOptions(profile.options_json).readOnly === true;
}

/**
 * Rejects SQL that writes on a read-only connection. For MongoDB the text is
 * mongosh commands; a syntax error is left for the driver to report.
 */
export function assertReadOnlySql(
  profile: Pick<ConnectionProfile, 'options_json'> & { type?: ConnectionProfile['type'] },
  sql: string,
): void {
  if (!isReadOnlyConnection(profile)) return;
  let reason: string | null;
  try {
    reason = profile.type === 'mongodb' ? findMongoWrite(sql) : findWriteStatement(sql);
  } catch (error) {
    if (error instanceof MongoSyntaxError) return;
    throw error;
  }
  if (reason) {
    throw new ForbiddenException(
      `This connection is read-only: ${reason}. Turn off "Read-only connection" in the connection settings to change data.`,
    );
  }
}

/** Rejects data changes (Data Viewer) on a read-only connection. */
export function assertWritable(profile: Pick<ConnectionProfile, 'options_json'>): void {
  if (isReadOnlyConnection(profile)) {
    throw new ForbiddenException('This connection is read-only: table data cannot be changed.');
  }
}

const TRANSACTION_END = new Set(['COMMIT', 'ROLLBACK', 'END', 'ABORT']);
/** Session / transaction commands that do not modify data. */
const SESSION_COMMANDS = new Set(['BEGIN', 'START', 'SET', 'USE', 'SAVEPOINT', 'RELEASE']);
const PIN_COMMANDS = new Set(['BEGIN', 'START', 'SAVEPOINT']);

/**
 * Effect of a run in manual transaction mode: if the SQL itself contains COMMIT /
 * ROLLBACK, earlier pending changes are considered finished (`reset`); write
 * statements after that are counted in `writes`.
 *
 * Approximate: for example, DDL commits implicitly in MySQL and Oracle but is
 * counted as a pending change here (the warning errs on the side of showing).
 */
export function transactionEffect(sql: string): { reset: boolean; writes: number; pins: boolean } {
  let reset = false;
  let writes = 0;
  // The user manages the transaction (savepoint, explicit BEGIN,
  // isolation level): it is not ended automatically until committed.
  let pins = false;

  for (const tokens of statements(sql)) {
    const first = tokens.find((token) => token.type === 'word');
    if (!first) continue;

    // `ROLLBACK TO SAVEPOINT x` does not end the transaction.
    const words = tokens.filter((token) => token.type === 'word').map((token) => token.text);
    if (first.text === 'ROLLBACK' && words.includes('TO')) continue;
    if (TRANSACTION_END.has(first.text)) {
      reset = true;
      writes = 0;
      pins = false;
    } else if (SESSION_COMMANDS.has(first.text)) {
      if (PIN_COMMANDS.has(first.text) || (first.text === 'SET' && words[1] === 'TRANSACTION')) {
        pins = true;
      }
      continue;
    } else if (writeReason(tokens)) {
      writes++;
    }
  }

  return { reset, writes, pins };
}
