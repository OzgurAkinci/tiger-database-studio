import type { DatabaseType, JdbcDatabaseType } from '@tiger-database-studio/contracts';

export type DatabaseGroup = 'server' | 'analytics' | 'document' | 'file';

export const databaseGroups: Record<DatabaseGroup, string> = {
  server: 'Relational databases',
  analytics: 'Analytics',
  document: 'Document databases',
  file: 'Local files',
};

export interface DatabaseInfo {
  label: string;
  /** Short description shown under the combobox. */
  description: string;
  group: DatabaseGroup;
  /** Name of the "Database" field for this database (service name, library…). */
  databaseLabel: string;
  databasePlaceholder: string;
  /** Additional hint for the port field. */
  portHint?: string;
  /**
   * When true, the driver does not try SSL by itself: "Prefer" connects without
   * SSL, so "Require" must be selected for SSL.
   */
  sslNoNegotiation?: boolean;
  defaultPort: number;
  defaultDatabase: string;
  defaultUsername: string;
  /** Sidebar icon color (Tailwind class). */
  color: string;
  /** Whether it is server-based (host/port/user). */
  server: boolean;
  /**
   * Query language of the editor (default SQL). `mongo`: mongosh commands; the
   * SQL tools (formatting, parameters, import, ER diagram…) are hidden.
   */
  queryLanguage?: 'sql' | 'mongo';
  /** Username and password may be left empty (no authentication). */
  credentialsOptional?: boolean;
  supports: {
    /** Inserting/editing/deleting rows in the Data Viewer. */
    rowEditing: boolean;
    /** Function / procedure list. */
    routines: boolean;
    /** Cancelling a running query. */
    cancel: boolean;
    /** SSL settings. */
    ssl: boolean;
    /** Manual transaction mode (commit / rollback). */
    transactions: boolean;
    /** Query plan (EXPLAIN). */
    explain: boolean;
  };
}

export const databases: Record<DatabaseType, DatabaseInfo> = {
  postgresql: {
    label: 'PostgreSQL',
    description: 'PostgreSQL 9.6+. Schemas, functions, EXPLAIN and row editing.',
    group: 'server',
    databaseLabel: 'Database',
    databasePlaceholder: 'postgres',
    defaultPort: 5432,
    defaultDatabase: 'postgres',
    defaultUsername: 'postgres',
    color: 'text-sky-400',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: true, transactions: true },
  },
  mysql: {
    label: 'MySQL',
    description: 'MySQL 5.7 / 8.x. Each database appears as a schema.',
    group: 'server',
    databaseLabel: 'Database',
    databasePlaceholder: 'app_db',
    defaultPort: 3306,
    defaultDatabase: '',
    defaultUsername: 'root',
    color: 'text-orange-400',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: true, transactions: true },
  },
  mariadb: {
    label: 'MariaDB',
    description: 'MariaDB 10.x / 11.x (uses the MySQL protocol).',
    group: 'server',
    databaseLabel: 'Database',
    databasePlaceholder: 'app_db',
    defaultPort: 3306,
    defaultDatabase: '',
    defaultUsername: 'root',
    color: 'text-amber-500',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: true, transactions: true },
  },
  mssql: {
    label: 'SQL Server',
    description: 'Microsoft SQL Server 2012+ and Azure SQL.',
    group: 'server',
    databaseLabel: 'Database',
    databasePlaceholder: 'master',
    defaultPort: 1433,
    defaultDatabase: 'master',
    defaultUsername: 'sa',
    color: 'text-red-400',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: true, transactions: true },
  },
  clickhouse: {
    label: 'ClickHouse',
    sslNoNegotiation: true,
    description: 'ClickHouse over HTTP (8123) or HTTPS (8443). Read-only data viewer.',
    group: 'analytics',
    databaseLabel: 'Database',
    databasePlaceholder: 'default',
    defaultPort: 8123,
    defaultDatabase: 'default',
    defaultUsername: 'default',
    color: 'text-yellow-300',
    server: true,
    // ClickHouse has no transactions and no primary key uniqueness.
    supports: { rowEditing: false, routines: false, cancel: true, ssl: true, explain: true, transactions: false },
  },
  oracle: {
    label: 'Oracle',
    sslNoNegotiation: true,
    description: 'Oracle Database 12.1+. No Instant Client needed (Thin mode).',
    group: 'server',
    databaseLabel: 'Service name',
    databasePlaceholder: 'FREEPDB1',
    defaultPort: 1521,
    // In Oracle the "database" is the service name (Oracle Free: FREEPDB1).
    defaultDatabase: 'FREEPDB1',
    defaultUsername: 'system',
    color: 'text-rose-400',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: true, transactions: true },
  },
  db2i: {
    label: 'IBM i (AS400)',
    sslNoNegotiation: true,
    description:
      'Db2 for i on IBM i (AS400) via IBM JTOpen (jt400). Requires Java 11+ (bundled in the desktop app).',
    group: 'server',
    databaseLabel: 'Default library',
    databasePlaceholder: 'QGPL',
    portHint: 'Database host server port (8471, TLS 9471). Leave the default to use the port mapper.',
    defaultPort: 8471,
    defaultDatabase: 'QGPL',
    defaultUsername: '',
    color: 'text-teal-400',
    server: true,
    // Row editing requires commitment control: tables must be journaled.
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: false, transactions: true },
  },
  db2: {
    label: 'Db2 for LUW',
    sslNoNegotiation: true,
    description:
      'IBM Db2 11.1+ on Linux, UNIX and Windows. Uses the IBM Data Server Driver for JDBC, added under Drivers.',
    group: 'server',
    databaseLabel: 'Database',
    databasePlaceholder: 'SAMPLE',
    portHint: 'Db2 instance port (50000 by default; TLS is often 50001).',
    defaultPort: 50000,
    defaultDatabase: 'SAMPLE',
    defaultUsername: 'db2inst1',
    color: 'text-emerald-400',
    server: true,
    supports: { rowEditing: true, routines: true, cancel: true, ssl: true, explain: false, transactions: true },
  },
  mongodb: {
    label: 'MongoDB',
    sslNoNegotiation: true,
    description:
      'MongoDB 4.2+ and Atlas. Queries use mongosh syntax: db.users.find({ age: { $gt: 30 } }).',
    group: 'document',
    databaseLabel: 'Default database',
    databasePlaceholder: 'test',
    portHint: 'Several hosts: host1:27017,host2:27017. For Atlas, enter the cluster host and turn on DNS seed list.',
    defaultPort: 27017,
    defaultDatabase: 'test',
    defaultUsername: '',
    color: 'text-green-400',
    server: true,
    queryLanguage: 'mongo',
    credentialsOptional: true,
    // Row editing works on documents by _id in the Data Viewer.
    supports: { rowEditing: true, routines: false, cancel: true, ssl: true, explain: true, transactions: false },
  },
  sqlite: {
    label: 'SQLite',
    description: 'A local SQLite database file.',
    group: 'file',
    databaseLabel: 'Database file',
    databasePlaceholder: '/path/to/database.sqlite',
    defaultPort: 0,
    defaultDatabase: '',
    defaultUsername: '',
    color: 'text-purple-400',
    server: false,
    supports: { rowEditing: true, routines: false, cancel: false, ssl: false, explain: true, transactions: true },
  },
};

export const databaseTypes = Object.keys(databases) as DatabaseType[];

/** Types that can use a JDBC driver (Drivers). */
export const jdbcDatabaseTypes = databaseTypes.filter(
  (type): type is JdbcDatabaseType => type !== 'mongodb',
);

/** Whether the connection is queried with mongosh commands instead of SQL. */
export function isMongo(type: DatabaseType | null | undefined): boolean {
  return Boolean(type && databases[type].queryLanguage === 'mongo');
}

/** Quotes an identifier (table/column name) for the database. */
export function quoteIdentifier(type: DatabaseType | undefined, name: string): string {
  switch (type) {
    case 'mysql':
    case 'mariadb':
    case 'clickhouse':
      return '`' + name.replace(/`/g, '``') + '`';
    case 'mssql':
      return `[${name.replace(/]/g, ']]')}]`;
    default:
      return `"${name.replace(/"/g, '""')}"`;
  }
}

export function qualifiedName(
  type: DatabaseType | undefined,
  schema: string,
  table: string,
): string {
  return `${quoteIdentifier(type, schema)}.${quoteIdentifier(type, table)}`;
}

/**
 * `SELECT *` of the first rows of a table in the database's own syntax:
 * TOP for SQL Server, FETCH FIRST for Oracle (12c+) and Db2, LIMIT elsewhere.
 */
export function selectFirstRows(
  type: DatabaseType | undefined,
  schema: string,
  table: string,
  limit = 100,
): string {
  const name = qualifiedName(type, schema, table);
  switch (type) {
    case 'mssql':
      return `SELECT TOP ${limit} *\nFROM ${name};`;
    case 'oracle':
    case 'db2i':
    case 'db2':
      return `SELECT *\nFROM ${name}\nFETCH FIRST ${limit} ROWS ONLY;`;
    default:
      return `SELECT *\nFROM ${name}\nLIMIT ${limit};`;
  }
}
