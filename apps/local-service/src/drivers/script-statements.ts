import type { DatabaseType } from '@tiger-database-studio/contracts';

/**
 * Statement classification for the script runner. Statements are split on the
 * client and start with their first significant word; leading comments are skipped anyway.
 */

const LEADING_COMMENTS =
  /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

const head = (sql: string) => sql.replace(LEADING_COMMENTS, '').slice(0, 300);

/**
 * Statement that manages the transaction itself (BEGIN / COMMIT / ROLLBACK …).
 * In auto-commit mode such a script runs as a single unit, since inserted
 * commits would break the script's own transaction.
 */
export function isTransactionControl(sql: string): boolean {
  const text = head(sql);
  return (
    /^(START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET\s+(AUTOCOMMIT|IMPLICIT_TRANSACTIONS)|SET\s+TRANSACTION)\b/i.test(
      text,
    ) ||
    /^BEGIN\s*(;|$|(TRAN|TRANSACTION|WORK|DEFERRED|IMMEDIATE|EXCLUSIVE|ISOLATION|READ|NOT|DISTRIBUTED)\b)/i.test(
      text,
    ) ||
    /^END\s*(TRANSACTION\b|WORK\b|;|$)/i.test(text)
  );
}

/**
 * Statement that cannot run inside a transaction: in auto-commit mode pending
 * changes are committed and the statement runs on a pool connection.
 */
export function needsAutocommit(type: DatabaseType, sql: string): boolean {
  const text = head(sql);
  switch (type) {
    case 'postgresql':
      return (
        /^(VACUUM|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|DROP\s+TABLESPACE|REINDEX\s+(SYSTEM|DATABASE))\b/i.test(
          text,
        ) || /^(CREATE|DROP|REINDEX)\b[^;]*\bCONCURRENTLY\b/i.test(text)
      );
    case 'sqlite':
      return /^VACUUM\b/i.test(text);
    case 'mssql':
      return /^((CREATE|ALTER|DROP)\s+DATABASE|BACKUP|RESTORE)\b/i.test(text);
    default:
      return false;
  }
}

/**
 * Statement that loses its meaning in a separate session (SQLite ATTACH is
 * connection-specific). Such a script runs as a single unit.
 */
export function needsSingleConnection(
  type: DatabaseType,
  sql: string,
): boolean {
  return type === 'sqlite' && /^(ATTACH|DETACH)\b/i.test(head(sql));
}

/**
 * Data modification statement that can be grouped (one request, inside a
 * savepoint). Speeds up large INSERT files; if the group fails it is rolled
 * back and the statements are rerun one by one.
 */
export function isBulkDml(sql: string): boolean {
  return /^(INSERT|UPDATE|DELETE|REPLACE|UPSERT)\b/i.test(head(sql));
}

/** Appends `;` (to separate statements in the group text). */
export function terminated(sql: string): string {
  return /;\s*$/.test(sql) ? sql : `${sql.trimEnd()};`;
}
