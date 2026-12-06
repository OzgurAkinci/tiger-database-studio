/**
 * Database connection limits. The pool of each connection profile opens at most
 * POOL_SIZE connections (idle ones close after 60 s). Manual transaction tabs
 * and running scripts hold a pool connection for a long time; they are capped
 * by MAX_DEDICATED_CONNECTIONS so that browsing, autocompletion and the Data
 * Viewer always have a free connection.
 */
export const POOL_SIZE = 5;
export const MAX_DEDICATED_CONNECTIONS = 3;

/** Maximum wait for a connection when the pool is full. */
export const ACQUIRE_TIMEOUT_MS = 15_000;

/**
 * Maximum time the app's own changes (row editing) wait for a locked row; once
 * it expires the change is rolled back so its locks do not queue others.
 */
export const EDIT_LOCK_TIMEOUT_MS = 10_000;
export const EDIT_STATEMENT_TIMEOUT_MS = 60_000;

export const POOL_BUSY_MESSAGE =
  'All connections to this database are busy (long-running queries or open transactions). ' +
  'Try again when one finishes, or commit or roll back an open transaction.';

/**
 * For pools without an acquire timeout (mysql2): fails after the timeout; a
 * connection that arrives later is released back to the pool.
 */
export function acquireWithTimeout<T>(
  acquire: () => Promise<T>,
  release: (item: T) => void,
  timeoutMs = ACQUIRE_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(POOL_BUSY_MESSAGE));
    }, timeoutMs);

    acquire().then(
      (item) => {
        if (settled) {
          release(item);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(item);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
