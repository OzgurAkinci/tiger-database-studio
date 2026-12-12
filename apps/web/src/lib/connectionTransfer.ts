/**
 * Sharing connection lists with teammates: a JSON file with connection
 * settings and collections, never passwords or SSH secrets (those are not
 * part of a connection profile; each user enters their own on first connect).
 *
 * Imported files come from other people, so every field is validated and
 * only known settings are kept.
 */
import type {
  ConnectionCollection,
  ConnectionEnvironment,
  ConnectionOptions,
  ConnectionProfile,
  CreateConnectionPayload,
  DatabaseType,
  JdbcDatabaseType,
  JdbcDriver,
  SslMode,
} from '@tiger-database-studio/contracts';

export const CONNECTIONS_FILE_FORMAT = 'tiger-database-studio/connections';
export const CONNECTIONS_FILE_VERSION = 1;
/** Larger files are refused (a connection list is a few KB). */
export const MAX_CONNECTIONS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CONNECTIONS = 2000;

const DATABASE_TYPES: DatabaseType[] = [
  'postgresql',
  'mysql',
  'mariadb',
  'sqlite',
  'mssql',
  'clickhouse',
  'oracle',
  'db2i',
  'db2',
  'mongodb',
];
const SSL_MODES: SslMode[] = ['disable', 'prefer', 'require', 'verify-ca', 'verify-full'];
const ENVIRONMENTS: ConnectionEnvironment[] = ['development', 'test', 'staging', 'production'];

/** JDBC driver a connection uses, matched by these fields on the importing machine. */
export interface ExportedDriver {
  name: string;
  dbType: JdbcDatabaseType;
  driverClass: string | null;
  maven: string | null;
}

export interface ExportedConnection {
  name: string;
  type: DatabaseType;
  host?: string | null;
  port?: number | null;
  database: string;
  username?: string | null;
  sslMode?: SslMode;
  options?: ConnectionOptions;
  /** Index into `collections`; null when ungrouped. */
  collection?: number | null;
  driver?: ExportedDriver | null;
}

export interface ExportedCollection {
  name: string;
  color: string | null;
}

export interface ConnectionsFile {
  format: typeof CONNECTIONS_FILE_FORMAT;
  version: number;
  exportedAt: string;
  appVersion?: string;
  collections: ExportedCollection[];
  connections: ExportedConnection[];
}

export interface ExportOptions {
  /** Usernames are often personal; leave them out to let each user fill in their own. */
  includeUsernames: boolean;
  /** Private key paths are machine-specific and reveal local folder names. */
  includeKeyPaths: boolean;
  appVersion?: string;
  now?: Date;
}

function parseOptions(json: string): ConnectionOptions {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ConnectionOptions) : {};
  } catch {
    return {};
  }
}

/** Builds the export file for the selected connections (and the collections they use). */
export function buildConnectionsFile(
  connections: ConnectionProfile[],
  collections: ConnectionCollection[],
  drivers: JdbcDriver[],
  options: ExportOptions,
): ConnectionsFile {
  const usedCollections: ExportedCollection[] = [];
  const collectionIndex = new Map<string, number>();
  const indexOf = (id: string | null) => {
    if (!id) return null;
    const collection = collections.find((item) => item.id === id);
    if (!collection) return null;
    if (!collectionIndex.has(id)) {
      collectionIndex.set(id, usedCollections.length);
      usedCollections.push({ name: collection.name, color: collection.color });
    }
    return collectionIndex.get(id)!;
  };

  return {
    format: CONNECTIONS_FILE_FORMAT,
    version: CONNECTIONS_FILE_VERSION,
    exportedAt: (options.now ?? new Date()).toISOString(),
    ...(options.appVersion && { appVersion: options.appVersion }),
    collections: usedCollections,
    connections: connections.map((connection) => {
      const stored = parseOptions(connection.options_json);
      const exportedOptions: ConnectionOptions = {
        ...(stored.environment && { environment: stored.environment }),
        ...(stored.readOnly && { readOnly: true }),
        ...(stored.mongo && { mongo: stored.mongo }),
        ...(stored.ssh?.enabled && {
          ssh: {
            enabled: true,
            host: stored.ssh.host,
            port: stored.ssh.port,
            username: options.includeUsernames ? stored.ssh.username : '',
            authMethod: stored.ssh.authMethod,
            ...(options.includeKeyPaths && stored.ssh.privateKeyPath && { privateKeyPath: stored.ssh.privateKeyPath }),
          },
        }),
      };
      const driver = connection.driver_id ? drivers.find((item) => item.id === connection.driver_id) : undefined;
      return {
        name: connection.name,
        type: connection.type,
        ...(connection.host !== null && { host: connection.host }),
        ...(connection.port !== null && { port: connection.port }),
        database: connection.database,
        ...(options.includeUsernames && connection.username !== null && { username: connection.username }),
        // SQLite is a local file: no SSL.
        ...(connection.type !== 'sqlite' &&
          SSL_MODES.includes(connection.ssl_mode as SslMode) && { sslMode: connection.ssl_mode as SslMode }),
        ...(Object.keys(exportedOptions).length > 0 && { options: exportedOptions }),
        collection: indexOf(connection.collection_id),
        ...(driver && {
          driver: {
            name: driver.name,
            dbType: driver.db_type,
            driverClass: driver.driver_class,
            maven: driver.maven_coordinates,
          },
        }),
      };
    }),
  };
}

export function connectionsFileName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `tiger-connections-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasControlCharacters = (value: string) =>
  [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });

/** Trimmed string within the length limit; undefined otherwise. */
function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // Control characters would hide parts of a host or name in the UI.
  if (trimmed.length > max || hasControlCharacters(trimmed)) return undefined;
  return trimmed;
}

const validPort = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;

function sanitizeOptions(raw: unknown): ConnectionOptions {
  if (!isObject(raw)) return {};
  const options: ConnectionOptions = {};
  if (ENVIRONMENTS.includes(raw.environment as ConnectionEnvironment)) {
    options.environment = raw.environment as ConnectionEnvironment;
  }
  if (raw.readOnly === true) options.readOnly = true;
  if (isObject(raw.mongo)) {
    const authSource = text(raw.mongo.authSource, 200);
    options.mongo = {
      ...(authSource && { authSource }),
      ...(raw.mongo.srv === true && { srv: true }),
    };
  }
  if (isObject(raw.ssh) && raw.ssh.enabled === true) {
    const host = text(raw.ssh.host, 255);
    const port = validPort(raw.ssh.port) ?? 22;
    if (host) {
      const keyPath = text(raw.ssh.privateKeyPath, 1024);
      options.ssh = {
        enabled: true,
        host,
        port,
        username: text(raw.ssh.username, 200) ?? '',
        authMethod: raw.ssh.authMethod === 'privateKey' ? 'privateKey' : 'password',
        ...(raw.ssh.authMethod === 'privateKey' && keyPath && { privateKeyPath: keyPath }),
      };
    }
  }
  return options;
}

export interface ImportCandidate {
  /** Position in the file (stable key). */
  index: number;
  connection: CreateConnectionPayload;
  /** Collection name from the file; null when ungrouped. */
  collectionName: string | null;
  collectionColor: string | null;
  driver: ExportedDriver | null;
}

export interface ParsedConnectionsFile {
  candidates: ImportCandidate[];
  /** Entries left out, with the reason. */
  skipped: Array<{ index: number; name: string; reason: string }>;
  exportedAt: string | null;
  appVersion: string | null;
}

/** Validates an export file; throws with a readable message when it is not one. */
export function parseConnectionsFile(content: string): ParsedConnectionsFile {
  if (content.length > MAX_CONNECTIONS_FILE_BYTES) throw new Error('The file is too large for a connection list.');
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('The file is not valid JSON.');
  }
  if (!isObject(data) || data.format !== CONNECTIONS_FILE_FORMAT) {
    throw new Error('This is not a Tiger Database Studio connections file.');
  }
  if (typeof data.version !== 'number' || data.version > CONNECTIONS_FILE_VERSION) {
    throw new Error('The file was made by a newer version of Tiger Database Studio; update the app to import it.');
  }
  if (!Array.isArray(data.connections)) throw new Error('The file has no connection list.');
  if (data.connections.length > MAX_CONNECTIONS) throw new Error(`The file has more than ${MAX_CONNECTIONS} connections.`);

  const collections: ExportedCollection[] = (Array.isArray(data.collections) ? data.collections : []).map((raw) => {
    const color = isObject(raw) && typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : null;
    return { name: (isObject(raw) && text(raw.name, 100)) || '', color };
  });

  const candidates: ImportCandidate[] = [];
  const skipped: ParsedConnectionsFile['skipped'] = [];

  data.connections.forEach((raw, index) => {
    const name = (isObject(raw) && text(raw.name, 100)) || '';
    const skip = (reason: string) => skipped.push({ index, name: name || `Entry ${index + 1}`, reason });
    if (!isObject(raw)) return skip('Not a connection entry.');
    if (!name) return skip('Missing name.');
    if (!DATABASE_TYPES.includes(raw.type as DatabaseType)) return skip(`Unsupported database type "${String(raw.type)}".`);
    const type = raw.type as DatabaseType;
    const database = text(raw.database, 1024);
    if (database === undefined) return skip('Missing database.');
    const fileBased = type === 'sqlite';
    const host = text(raw.host, 255);
    if (!fileBased && !host) return skip('Missing host.');
    if (!fileBased && raw.port !== undefined && raw.port !== null && validPort(raw.port) === undefined) {
      return skip('Invalid port.');
    }

    const options = sanitizeOptions(raw.options);
    const collection =
      typeof raw.collection === 'number' && Number.isInteger(raw.collection) ? collections[raw.collection] : undefined;
    const driver = isObject(raw.driver) ? sanitizeDriver(raw.driver) : null;

    candidates.push({
      index,
      connection: {
        name,
        type,
        database,
        ...(!fileBased && {
          host,
          ...(validPort(raw.port) !== undefined && { port: validPort(raw.port) }),
          ...(text(raw.username, 200) && { username: text(raw.username, 200) }),
          ...(SSL_MODES.includes(raw.sslMode as SslMode) && { sslMode: raw.sslMode as SslMode }),
        }),
        options: fileBased ? { environment: options.environment ?? null, readOnly: options.readOnly ?? false } : options,
      },
      collectionName: collection?.name || null,
      collectionColor: collection?.color ?? null,
      driver,
    });
  });

  return {
    candidates,
    skipped,
    exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : null,
    appVersion: text(data.appVersion, 40) ?? null,
  };
}

function sanitizeDriver(raw: Record<string, unknown>): ExportedDriver | null {
  const name = text(raw.name, 200);
  if (!name || !DATABASE_TYPES.includes(raw.dbType as DatabaseType) || raw.dbType === 'mongodb') return null;
  return {
    name,
    dbType: raw.dbType as JdbcDatabaseType,
    driverClass: text(raw.driverClass, 300) ?? null,
    maven: text(raw.maven, 300) ?? null,
  };
}

/** Local driver for an exported one: same Maven artifact (any version), class or name. */
export function matchDriver(driver: ExportedDriver, drivers: JdbcDriver[]): JdbcDriver | null {
  const sameType = drivers.filter((item) => item.db_type === driver.dbType);
  const artifact = (coordinates: string | null) => coordinates?.split(':').slice(0, 2).join(':') ?? null;
  return (
    (driver.maven && sameType.find((item) => artifact(item.maven_coordinates) === artifact(driver.maven))) ||
    (driver.driverClass && sameType.find((item) => item.driver_class === driver.driverClass)) ||
    sameType.find((item) => item.name.toLowerCase() === driver.name.toLowerCase()) ||
    null
  );
}

/** Same server and database (and user): importing it again would create a duplicate. */
export function findExistingConnection(
  candidate: CreateConnectionPayload,
  connections: ConnectionProfile[],
): ConnectionProfile | null {
  const norm = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();
  return (
    connections.find(
      (connection) =>
        connection.type === candidate.type &&
        norm(connection.host) === norm(candidate.host) &&
        (connection.port ?? null) === (candidate.port ?? null) &&
        norm(connection.database) === norm(candidate.database) &&
        (!candidate.username || norm(connection.username) === norm(candidate.username)),
    ) ?? null
  );
}

/** "Sales DB" → "Sales DB (2)" when the name is taken. */
export function uniqueName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((item) => item.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let suffix = 2; ; suffix++) {
    const next = `${name} (${suffix})`;
    if (!used.has(next.toLowerCase())) return next;
  }
}
