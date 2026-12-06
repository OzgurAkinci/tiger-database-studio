
import { createHash } from 'node:crypto';

import { ConnectionProfile } from '../connections/connections.service';

/**
 * Builds a fingerprint from the connection settings and password.
 * When either changes, the fingerprint changes and the pool is recreated.
 */
export function connectionFingerprint(
  connection: ConnectionProfile,
  password: string | null,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        connection.type,
        connection.host,
        connection.port,
        connection.database,
        connection.username,
        connection.ssl_mode,
        connection.options_json,
        connection.driver_id ?? null,
        password ?? '',
      ]),
    )
    .digest('hex');
}

interface PoolEntry<TPool> {
  fingerprint: string;
  pool: Promise<TPool>;
  /** Set once the pool has been created successfully. */
  ready: boolean;
}

/**
 * Keeps one pool per connection. Pool creation is asynchronous, so concurrent
 * requests share the same Promise.
 */
export class PoolRegistry<TPool> {
  private readonly entries = new Map<string, PoolEntry<TPool>>();

  constructor(
    private readonly closePool: (pool: TPool) => Promise<void>,
  ) {}

  async get(
    connection: ConnectionProfile,
    password: string | null,
    create: () => Promise<TPool>,
  ): Promise<TPool> {
    const fingerprint = connectionFingerprint(connection, password);
    const existing = this.entries.get(connection.id);

    if (existing && existing.fingerprint === fingerprint) {
      return existing.pool;
    }

    if (existing) {
      this.entries.delete(connection.id);
      void this.closeEntry(existing);
    }

    const pool = create();
    const entry: PoolEntry<TPool> = { fingerprint, pool, ready: false };

    this.entries.set(connection.id, entry);

    // If the pool could not be created, drop the entry so the next request retries.
    pool.then(
      () => {
        entry.ready = true;
      },
      () => {
        if (this.entries.get(connection.id) === entry) {
          this.entries.delete(connection.id);
        }
      },
    );

    return pool;
  }

  /** Keys whose pool has been created and not yet released. */
  openKeys(): string[] {
    return [...this.entries].filter(([, entry]) => entry.ready).map(([key]) => key);
  }

  async release(connectionId: string): Promise<void> {
    const entry = this.entries.get(connectionId);

    if (!entry) {
      return;
    }

    this.entries.delete(connectionId);
    await this.closeEntry(entry);
  }

  /** Closes every pool whose key matches the predicate. */
  async releaseWhere(matches: (key: string) => boolean): Promise<void> {
    const entries = [...this.entries].filter(([key]) => matches(key));

    for (const [key] of entries) this.entries.delete(key);
    await Promise.all(entries.map(([, entry]) => this.closeEntry(entry)));
  }

  async releaseAll(): Promise<void> {
    const entries = [...this.entries.values()];

    this.entries.clear();
    await Promise.all(entries.map((entry) => this.closeEntry(entry)));
  }

  private async closeEntry(entry: PoolEntry<TPool>): Promise<void> {
    try {
      await this.closePool(await entry.pool);
    } catch {
      // Pool never created or already closed; ignore.
    }
  }
}
