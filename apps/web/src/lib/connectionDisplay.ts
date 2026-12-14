import type { ConnectionProfile, DatabaseType } from '@tiger-database-studio/contracts';

/** Two-letter badge shown in the explorer for each database type. */
const MONOGRAMS: Record<DatabaseType, string> = {
  postgresql: 'PG',
  mysql: 'MY',
  mariadb: 'MA',
  mssql: 'MS',
  clickhouse: 'CH',
  oracle: 'OR',
  db2i: 'i',
  db2: 'D2',
  mongodb: 'MG',
  sqlite: 'SL',
};

export const connectionMonogram = (type: DatabaseType): string => MONOGRAMS[type] ?? '?';

/** File name of a path (either separator). */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * Second line of a connection row: where it points to, e.g.
 * "db.internal:5432 · orders" or the SQLite file name.
 */
export function connectionSubtitle(
  connection: Pick<ConnectionProfile, 'type' | 'host' | 'port' | 'database'>,
): string {
  if (connection.type === 'sqlite') return baseName(connection.database);
  const host = connection.host ? `${connection.host}${connection.port ? `:${connection.port}` : ''}` : '';
  return [host, connection.database].filter(Boolean).join(' · ');
}

/** Connections whose name, host, database or collection name contains the text (lowercase). */
export function matchesConnection(
  connection: Pick<ConnectionProfile, 'name' | 'host' | 'database' | 'collection_id'>,
  needle: string,
  matchingCollections: ReadonlySet<string>,
): boolean {
  if (!needle) return true;
  return (
    connection.name.toLowerCase().includes(needle) ||
    (connection.host ?? '').toLowerCase().includes(needle) ||
    connection.database.toLowerCase().includes(needle) ||
    (connection.collection_id !== null && matchingCollections.has(connection.collection_id))
  );
}
