import type { DatabaseColumn, DatabaseTable } from '@tiger-database-studio/contracts';

/**
 * Per-connection schema/table/column cache. Data is requested only when needed
 * (e.g. the tables of a schema once `RU920B.` is typed), so suggestions stay
 * complete and current even on servers with hundreds of schemas.
 *
 * - Concurrent requests are coalesced into one.
 * - Failed requests are not cached.
 * - Entries are refreshed after a while and cleared when the connection is refreshed.
 */

export interface MetadataLoader {
  schemas: () => Promise<string[]>;
  tables: (schema: string) => Promise<DatabaseTable[]>;
  columns: (schema: string, table: string) => Promise<DatabaseColumn[]>;
}

interface Entry<T> {
  value: Promise<T>;
  expires: number;
}

const TTL_MS = 5 * 60_000;

export class MetadataCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly loader: MetadataLoader;
  private readonly ttlMs: number;

  constructor(loader: MetadataLoader, ttlMs = TTL_MS) {
    this.loader = loader;
    this.ttlMs = ttlMs;
  }

  private get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const existing = this.entries.get(key) as Entry<T> | undefined;
    if (existing && existing.expires > now) return existing.value;

    const value = load();
    const entry: Entry<T> = { value, expires: now + this.ttlMs };
    this.entries.set(key, entry);

    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });

    return value;
  }

  schemas(): Promise<string[]> {
    return this.get('schemas', () => this.loader.schemas());
  }

  tables(schema: string): Promise<DatabaseTable[]> {
    return this.get(`tables\u0001${schema}`, () => this.loader.tables(schema));
  }

  columns(schema: string, table: string): Promise<DatabaseColumn[]> {
    return this.get(`columns\u0001${schema}\u0001${table}`, () =>
      this.loader.columns(schema, table),
    );
  }

  clear(): void {
    this.entries.clear();
  }
}

const caches = new Map<string, MetadataCache>();

/** Cache of the connection (created if missing). */
export function metadataCacheFor(
  connectionId: string,
  createLoader: (connectionId: string) => MetadataLoader,
): MetadataCache {
  let cache = caches.get(connectionId);
  if (!cache) {
    cache = new MetadataCache(createLoader(connectionId));
    caches.set(connectionId, cache);
  }
  return cache;
}

/** Called when the connection is refreshed or its schema changes. */
export function invalidateMetadataCache(connectionId: string): void {
  caches.get(connectionId)?.clear();
}
