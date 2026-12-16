/**
 * Tiger Database Studio — shared API contracts.
 *
 * This file contains types only; both sides use it via `import type`.
 */

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export type DatabaseType =
  | 'postgresql'
  | 'mysql'
  | 'mariadb'
  | 'sqlite'
  | 'mssql'
  | 'clickhouse'
  | 'oracle'
  /** IBM i (AS400) — Db2 for i, via the jt400 JDBC bridge. */
  | 'db2i'
  /** Db2 for Linux, UNIX and Windows, via the IBM Data Server Driver for JDBC (Drivers). */
  | 'db2'
  /** MongoDB: queries use mongosh syntax instead of SQL. */
  | 'mongodb';

/** Database types that can use a JDBC driver (Drivers). */
export type JdbcDatabaseType = Exclude<DatabaseType, 'mongodb'>;

/** SSH tunnel settings (stored in the connection's `options_json` field). */
export interface SshTunnelConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  /** Path of the key file for the `privateKey` method. */
  privateKeyPath?: string;
}

/** Connection-specific additional settings (`options_json`). */
export interface ConnectionOptions {
  ssh?: SshTunnelConfig;
  /** Environment label: tabs and the status bar take this color. */
  environment?: ConnectionEnvironment | null;
  /** When true, only read statements run; data changes are rejected. */
  readOnly?: boolean;
  /** MongoDB-specific settings. */
  mongo?: MongoConnectionOptions;
}

export interface MongoConnectionOptions {
  /** Database the user is defined in (default `admin`). */
  authSource?: string;
  /** Resolve the host as a DNS seed list (`mongodb+srv://`, e.g. MongoDB Atlas). */
  srv?: boolean;
}

export type ConnectionEnvironment = 'development' | 'test' | 'staging' | 'production';

export type SslMode =
  | 'disable'
  | 'prefer'
  | 'require'
  | 'verify-ca'
  | 'verify-full';

export interface ConnectionProfile {
  id: string;
  name: string;
  type: DatabaseType;
  host: string | null;
  port: number | null;
  database: string;
  username: string | null;
  credential_key: string | null;
  ssl_mode: string;
  options_json: string;
  created_at: string;
  updated_at: string;
  last_connected_at: string | null;
  /** Parent collection; null if ungrouped. */
  collection_id: string | null;
  /** User-defined JDBC driver; null means the built-in driver. */
  driver_id: string | null;
}

/** Folder grouping connections. */
export interface ConnectionCollection {
  id: string;
  name: string;
  /** Folder icon color (#rrggbb); null for the default. */
  color: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CreateCollectionPayload {
  name: string;
  color?: string | null;
}

export type UpdateCollectionPayload = Partial<CreateCollectionPayload> & {
  sortOrder?: number;
};

export interface CreateConnectionPayload {
  name: string;
  type: DatabaseType;
  database: string;
  /** Collection; null means ungrouped. */
  collectionId?: string | null;
  host?: string;
  port?: number;
  username?: string;
  sslMode?: SslMode;
  options?: ConnectionOptions;
  /** JDBC driver (defined in Drivers); null means the built-in driver. */
  driverId?: string | null;
}

/**
 * `POST /connections/test`: settings from the connection dialog, tested
 * without saving them. Empty secrets use those saved for `connectionId`.
 */
export interface TestConnectionPayload extends CreateConnectionPayload {
  password?: string;
  sshSecret?: string;
  /** The connection being edited. */
  connectionId?: string;
}

export interface SetCredentialPayload {
  /** Database password. */
  password?: string;
  /** SSH password or private key passphrase. */
  sshSecret?: string;
}

export type UpdateConnectionPayload = Partial<
  Omit<CreateConnectionPayload, 'type'>
>;

// ---------------------------------------------------------------------------
// JDBC drivers (Drivers)
// ---------------------------------------------------------------------------

/** A jar file in the driver folder. */
export interface JdbcDriverFile {
  name: string;
  size: number;
}

export interface JdbcDriver {
  id: string;
  name: string;
  /** Database type the driver is used for. */
  db_type: JdbcDatabaseType;
  /** java.sql.Driver class; detected from the jars if empty. */
  driver_class: string | null;
  /**
   * JDBC URL template; the {host}, {port} and {database} placeholders are
   * filled from the connection details.
   */
  url_template: string;
  /** "group:artifact:version" if downloaded from Maven Central. */
  maven_coordinates: string | null;
  description: string | null;
  created_at: string;
  updated_at: string;
  files: JdbcDriverFile[];
  /** Number of connections using the driver. */
  connection_count: number;
}

export interface MavenArtifact {
  group: string;
  artifact: string;
  /** E.g. the single-file "all" package for ClickHouse. */
  classifier?: string;
}

/** Recommended driver settings for a database type. */
export interface JdbcDriverPreset {
  dbType: JdbcDatabaseType;
  driverClass: string;
  urlTemplate: string;
  maven: MavenArtifact;
  /** Driver website / documentation. */
  homepage: string;
  notes?: string;
}

export interface CreateJdbcDriverPayload {
  name: string;
  dbType: JdbcDatabaseType;
  driverClass?: string | null;
  urlTemplate: string;
  description?: string | null;
}

export type UpdateJdbcDriverPayload = Partial<Omit<CreateJdbcDriverPayload, 'dbType'>>;

export interface MavenVersionsResponse {
  artifact: MavenArtifact;
  /** Newest version first. */
  versions: string[];
  latest: string | null;
}

export interface DownloadDriverPayload {
  version: string;
  /** If omitted, the recommended artifact for the database type is used. */
  group?: string;
  artifact?: string;
  classifier?: string;
  /** When true, existing jars in the folder are deleted. */
  replace?: boolean;
}

export interface DetectDriverClassResponse {
  classes: string[];
}

export interface ApiMessage {
  success: boolean;
  message: string;
}

export interface ConnectionTestResponse extends ApiMessage {
  connectionId: string;
}

/** GET /system/connections: connections with an open pool in the local service. */
export interface OpenConnectionsResponse {
  open: string[];
}

/** POST /connections/:id/disconnect */
export interface DisconnectResponse {
  success: true;
  /** Manual transaction sessions whose uncommitted changes were rolled back. */
  rolledBack: number;
}

// ---------------------------------------------------------------------------
// Query execution
// ---------------------------------------------------------------------------

export interface ExecuteQueryPayload {
  sql: string;
  parameters?: unknown[];
  /** Maximum rows to return (default 1000). */
  maxRows?: number;
  /** Timeout in ms (default 30000). Not applied to SQLite. */
  timeoutMs?: number;
  /** Client-generated id; used to cancel the query. */
  queryId?: string;
  /**
   * Default schema: unqualified table names are resolved in this schema
   * (e.g. PostgreSQL search_path, MySQL USE, Oracle CURRENT_SCHEMA).
   */
  schema?: string;
  /**
   * Manual transaction mode: the query runs in the session with this id
   * (auto-commit off); the session is opened if missing. Changes are not
   * persisted until committed.
   */
  sessionId?: string;
  /** Do not record in the query history (e.g. the row count in the confirmation dialog). */
  skipHistory?: boolean;
}

/**
 * Request to run a script statement by statement (`POST /connections/:id/script`).
 * The response is an NDJSON stream: each line is a `ScriptEvent`.
 */
export interface ExecuteScriptPayload {
  sql: string;
  /** Statement ranges within `sql` as a flat array: [from0, to0, from1, to1, …]. */
  statements: number[];
  /** Stop on error (default) or continue with the next statement. */
  onError?: 'stop' | 'continue';
  maxRows?: number;
  /** Timeout per statement, ms. */
  timeoutMs?: number;
  queryId?: string;
  schema?: string;
  /** Manual transaction session; without one, each statement is committed. */
  sessionId?: string;
}

/**
 * Script run events. `index`: the statement's position in `statements`.
 *
 * - start: with `mode: 'batch'` the script runs as a whole (it manages its own
 *   transaction); per-statement results arrive only if the driver reports them.
 * - result: consecutive write statements starting at `index` succeeded;
 *   `rowCounts[k]` is the affected row count (-1: unknown).
 * - rows: result of a read statement.
 * - error: the statement failed. If `index` is -1, the error belongs to the
 *   whole batch-run script and `errorPosition` is relative to the whole text;
 *   otherwise relative to the statement.
 * - rolledBack: changes of the successful statements in this range were lost
 *   (the database rolled back the transaction or the commit failed).
 * - batch: the batch-run script succeeded; `result` is the last statement's result.
 * - messages: server output of the statement at `index` (-1: the whole
 *   batch-run script), sent before its result or error event.
 * - done: the final event.
 */
export type ScriptEvent =
  | { type: 'start'; total: number; mode: 'statements' | 'batch'; reason?: string }
  | { type: 'result'; index: number; rowCounts: number[]; durationMs: number }
  | { type: 'rows'; index: number; set: ResultSet; durationMs: number }
  | { type: 'messages'; index: number; messages: ServerMessage[] }
  | {
      type: 'error';
      index: number;
      message: string;
      errorPosition?: ErrorPosition;
      durationMs: number;
    }
  | { type: 'rolledBack'; from: number; to: number; message: string }
  | { type: 'batch'; result: QueryResult }
  | {
      type: 'done';
      status: 'success' | 'error' | 'cancelled';
      /** Number of executed (successful + failed) statements. */
      executed: number;
      failed: number;
      /** Total rows affected by write statements. */
      rowCount: number;
      durationMs: number;
      transaction?: TransactionState;
      /** Unexpected error during the stream (connection lost, etc.). */
      message?: string;
    };

/** State of a manually managed transaction session. */
export interface TransactionState {
  sessionId: string;
  /** Whether the session is open (false if closed or never opened). */
  open: boolean;
  /** Whether there may be uncommitted data changes (a write statement ran). */
  pending: boolean;
  /** When the pending changes started (ISO); null if none. */
  pendingSince: string | null;
  /** Number of write statements run since the last commit/rollback. */
  writeCount: number;
}

export interface QueryResult {
  columns: string[];
  /** Data type of each column as reported by the driver (same order as `columns`), when available. */
  columnTypes?: Array<string | null>;
  rows: Record<string, unknown>[];
  /** Rows returned for reads, rows affected for writes. */
  rowCount: number;
  durationMs: number;
  /** true if the result was truncated because of `maxRows`. */
  truncated: boolean;
  /** Number of executed statements (null if unknown). */
  statementCount: number | null;
  /**
   * If the script ran multiple statements, the result of each, in order
   * (`columns` empty and `rowCount` the affected rows for write statements).
   * The top-level fields carry the last read result for backward compatibility.
   * On SQL Server only statements returning rows are listed.
   */
  resultSets?: ResultSet[];
  /**
   * MongoDB: per row, the BSON types that the JSON values hide (objectId, date,
   * long, decimal, uuid, binData, regex, timestamp…), keyed by field path with
   * segments joined by U+001F (array indexes as numbers). Other values have
   * their JSON type (string, bool, int/double, array, object, null).
   */
  valueTypes?: Array<Record<string, string>>;
  /** Server output of the run (notices, PRINT, DBMS_OUTPUT, warnings), in order. */
  messages?: ServerMessage[];
}

/**
 * Message the database sent while running a query, apart from its result:
 * PostgreSQL `RAISE NOTICE`, SQL Server `PRINT` / informational `RAISERROR`,
 * Oracle `DBMS_OUTPUT`, MySQL warnings. A failed query returns the messages
 * sent before the error as `messages` in the error body.
 */
export interface ServerMessage {
  /** `output`: DBMS_OUTPUT / PRINT text; the others are the server's own levels. */
  level: 'output' | 'info' | 'notice' | 'warning' | 'log' | 'debug';
  text: string;
  /** Server code (SQLSTATE, SQL Server message number, MySQL warning code). */
  code?: string;
  /** Line of the batch or routine the message came from, when known. */
  line?: number;
  /** Routine that sent the message, when known. */
  source?: string;
}

/** Result of a single statement in a script. */
export interface ResultSet {
  columns: string[];
  /** Data type of each column as reported by the driver (same order as `columns`), when available. */
  columnTypes?: Array<string | null>;
  rows: Record<string, unknown>[];
  /** Row count for reads, affected rows for writes. */
  rowCount: number;
  truncated: boolean;
  /** If the script ran statement by statement: this statement failed (rowCount is meaningless). */
  error?: string;
  /**
   * MongoDB: per row, the BSON types that the JSON values hide (objectId, date,
   * long, decimal, uuid, binData, regex, timestamp…), keyed by field path with
   * segments joined by U+001F (array indexes as numbers). Other values have
   * their JSON type (string, bool, int/double, array, object, null).
   */
  valueTypes?: Array<Record<string, string>>;
}

/**
 * Position of a database error in the SQL (`errorPosition` in the error body).
 * offset: 0-based character in the submitted text; line: 1-based line;
 * near: text near the error.
 */
export interface ErrorPosition {
  offset?: number;
  line?: number;
  near?: string;
}

export interface ExecuteQueryResponse extends QueryResult {
  success: boolean;
  connectionId: string;
  /** Session state if the query ran in a manual transaction session. */
  transaction?: TransactionState;
}

export interface CancelQueryResponse {
  success: boolean;
  /** true if the cancel request was sent to the database. */
  cancelled: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// Explorer
// ---------------------------------------------------------------------------

export interface DatabaseSchema {
  name: string;
}

export interface DatabaseTable {
  name: string;
  schema: string;
  type: 'table' | 'view';
}

export interface DatabaseColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  position: number;
  /** Column comment / description, when the database has one. */
  comment?: string | null;
}

export interface SchemasResponse {
  success: boolean;
  connectionId: string;
  schemas: DatabaseSchema[];
}

export interface TablesResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  tables: DatabaseTable[];
}

export interface ColumnsResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  columns: DatabaseColumn[];
}

/**
 * Schema → table → column list for editor autocompletion.
 */
export interface CompletionMetadata {
  success: boolean;
  connectionId: string;
  /** Schema used to resolve unqualified table names (e.g. `public`, `main`). */
  defaultSchema: string | null;
  schemas: Record<string, Record<string, string[]>>;
  /** true if the column count limit was exceeded. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Table data (Data Viewer)
// ---------------------------------------------------------------------------

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'contains'
  | 'notContains'
  | 'startsWith'
  | 'endsWith'
  | 'isNull'
  | 'isNotNull';

export interface TableFilter {
  column: string;
  operator: FilterOperator;
  /** Not used for `isNull` / `isNotNull`. */
  value?: string;
}

export type SortDirection = 'asc' | 'desc';

export interface TableSort {
  column: string;
  direction: SortDirection;
}

export interface TableDataPayload {
  limit?: number;
  offset?: number;
  sort?: TableSort;
  filters?: TableFilter[];
  /** Also compute the total row count (COUNT(*)). Default true. */
  includeTotal?: boolean;
}

export interface TableDataResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  columns: string[];
  rows: Record<string, unknown>[];
  limit: number;
  offset: number;
  /** Total rows matching the filter (null if not requested). */
  totalCount: number | null;
  /** Whether there are rows after this page. */
  hasMore: boolean;
  durationMs: number;
  /**
   * MongoDB: per row, the BSON types that the JSON values hide (objectId, date,
   * long, decimal, uuid, binData, regex, timestamp…), keyed by field path with
   * segments joined by U+001F (array indexes as numbers). Other values have
   * their JSON type (string, bool, int/double, array, object, null).
   */
  valueTypes?: Array<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Query history and saved queries
// ---------------------------------------------------------------------------

export interface QueryHistoryEntry {
  id: number;
  connectionId: string | null;
  connectionName: string | null;
  sql: string;
  status: 'success' | 'error';
  errorMessage: string | null;
  rowCount: number | null;
  durationMs: number | null;
  executedAt: string;
}

export interface QueryHistoryQuery {
  connectionId?: string;
  search?: string;
  limit?: number;
}

export interface SavedQuery {
  id: string;
  name: string;
  connectionId: string | null;
  sql: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSavedQueryPayload {
  name: string;
  sql: string;
  connectionId?: string | null;
}

export type UpdateSavedQueryPayload = Partial<CreateSavedQueryPayload>;

// ---------------------------------------------------------------------------
// Table details, routines, DDL
// ---------------------------------------------------------------------------

export interface DatabaseIndex {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}

export interface DatabaseForeignKey {
  name: string;
  table: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
}

/** Foreign key relationships of the table (for navigation in the Data Viewer). */
export interface TableRelationsResponse {
  /** Keys linking this table to other tables. */
  outgoing: DatabaseForeignKey[];
  /** Keys linking to this table (from tables in the same schema); `table` is the referencing table. */
  incoming: Array<DatabaseForeignKey & { schema: string }>;
}

export interface TableDetailsResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  indexes: DatabaseIndex[];
  foreignKeys: DatabaseForeignKey[];
  ddl: string | null;
}

export interface DatabaseRoutine {
  name: string;
  schema: string;
  type: 'function' | 'procedure';
  /** Id to distinguish overloaded functions (e.g. PG oid). */
  id: string;
  arguments: string | null;
  returnType: string | null;
}

export interface RoutinesResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  routines: DatabaseRoutine[];
}

export interface RoutineDefinitionResponse {
  success: boolean;
  connectionId: string;
  definition: string;
}

/** Schema objects listed in the explorer besides tables, views and routines. */
export type SchemaObjectType = 'index' | 'sequence' | 'trigger' | 'synonym';

export interface DatabaseSchemaObject {
  name: string;
  schema: string;
  type: SchemaObjectType;
  /** Table the object belongs to (indexes, triggers) or points to (synonyms); null otherwise. */
  table: string | null;
}

export interface SchemaObjectsResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  objects: DatabaseSchemaObject[];
}

export interface ObjectDefinitionResponse {
  success: boolean;
  connectionId: string;
  definition: string;
}

// ---------------------------------------------------------------------------
// Row editing
// ---------------------------------------------------------------------------

export type RowChange =
  | { type: 'insert'; values: Record<string, unknown> }
  | {
      type: 'update';
      /** Primary key columns and the row's original values. */
      key: Record<string, unknown>;
      values: Record<string, unknown>;
    }
  | { type: 'delete'; key: Record<string, unknown> };

export interface ApplyChangesPayload {
  changes: RowChange[];
  /** When true, the SQL is only generated, not executed (preview). */
  dryRun?: boolean;
}

export interface ApplyChangesResponse {
  success: boolean;
  /** SQL statements with parameters substituted, for the preview. */
  statements: string[];
  /** Affected row count per statement, if executed. */
  affectedRows: number[] | null;
}

// ---------------------------------------------------------------------------
// EXPLAIN and ER diagram
// ---------------------------------------------------------------------------

export interface ExplainPlanNode {
  id: string;
  label: string;
  detail: string | null;
  /** Estimated total cost (in the database's units). */
  cost: number | null;
  /** Estimated row count. */
  rows: number | null;
  children: ExplainPlanNode[];
}

export interface ExplainPayload {
  sql: string;
  /** Default schema (see ExecuteQueryPayload.schema). */
  schema?: string;
}

export interface ExplainResponse {
  success: boolean;
  connectionId: string;
  nodes: ExplainPlanNode[];
  /** Raw plan returned by the database (text or JSON). */
  raw: string;
}

export interface ErTable {
  name: string;
  type: 'table' | 'view';
  columns: Array<
    Pick<DatabaseColumn, 'name' | 'dataType' | 'isPrimaryKey' | 'isForeignKey' | 'nullable'>
  >;
}

/** Table structure for schema comparison. */
export interface SchemaSnapshotTable {
  name: string;
  type: 'table' | 'view';
  columns: Array<Pick<DatabaseColumn, 'name' | 'dataType' | 'nullable' | 'isPrimaryKey'>>;
  /** Indexes; null if they could not be fetched (too many tables, error). */
  indexes: DatabaseIndex[] | null;
}

export interface SchemaSnapshotResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  databaseType: DatabaseType;
  tables: SchemaSnapshotTable[];
  foreignKeys: DatabaseForeignKey[];
  /** true if the table count limit was exceeded. */
  truncated: boolean;
  /** false if indexes were not fetched because there are too many tables. */
  indexesIncluded: boolean;
}

export interface ErDiagramResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  tables: ErTable[];
  relationships: DatabaseForeignKey[];
  /** true if the table count limit was exceeded. */
  truncated: boolean;
}

/** GET /system/memory: memory usage of the local service and Java bridge (bytes). */
export interface ServiceMemory {
  service: { pid: number; rss: number; heapUsed: number };
  /** Running JDBC bridges (Java processes); `rss` is null if it cannot be read. */
  javaBridges: Array<{ pid: number; rss: number | null }>;
}

/** Activity Monitor: a session (connection) in the database. */
export interface ActivitySession {
  /** The database's session id (PostgreSQL pid, MySQL thread id, SQL Server spid, Oracle "sid,serial#", ClickHouse query_id). */
  id: string;
  user: string | null;
  database: string | null;
  /** Client address / host. */
  client: string | null;
  application: string | null;
  /** Common state: running, idle, idle with an open transaction, waiting for a lock. */
  status: 'active' | 'idle' | 'idleInTransaction' | 'waiting' | 'other';
  /** The database's own state text (e.g. "idle in transaction", "Sleep", "suspended"). */
  state: string | null;
  /** The running (or last run) SQL. */
  query: string | null;
  /** Duration of the current statement or state (ms). */
  durationMs: number | null;
  /** Duration of the open transaction (ms); null if none. */
  transactionMs: number | null;
  /** Wait reason (lock, I/O …). */
  wait: string | null;
  /** Ids of the sessions blocking this session. */
  blockedBy: string[];
  /** Connection opened by this app (Tiger Database Studio); null if unknown. */
  ownApp: boolean | null;
}

export interface ActivitySnapshot {
  sessions: ActivitySession[];
  /** Supported operations. */
  canCancel: boolean;
  canTerminate: boolean;
  /** Whether lock wait relationships are shown. */
  showsLocks: boolean;
  /** Note shown to the user, such as a permission restriction. */
  notice: string | null;
}

export type ActivityAction = 'cancel' | 'terminate';

// ---------------------------------------------------------------------------
// Importing data into tables (CSV / Excel) and large exports
// ---------------------------------------------------------------------------

export type ImportValue = string | number | boolean | null;

export interface ImportRowsRequest {
  /** Target table columns; each row carries values in this order. */
  columns: string[];
  rows: ImportValue[][];
  /**
   * If given, rows are inserted in this manual transaction session (all or
   * nothing); commit/rollback is up to the caller. Otherwise each request is
   * committed in its own transaction.
   */
  sessionId?: string;
}

export interface ImportRowsResponse {
  success: boolean;
  inserted: number;
  durationMs: number;
}

/** One page of an export: a table (ordered by key) or a single SELECT. */
export interface ExportPageRequest {
  schema?: string;
  table?: string;
  sql?: string;
  /** Table: primary key values of the last row read (keyset pagination). */
  after?: ImportValue[];
  /** Table without a primary key, or a query: number of rows to skip. */
  offset?: number;
  limit: number;
}

export interface ExportPageResponse {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  /** For the next page; null when finished. */
  next: { after?: ImportValue[]; offset?: number } | null;
  /**
   * Whether rows are read by primary key. If false, paging uses OFFSET;
   * rows may be repeated or missed if the table changes during the read.
   */
  keyset: boolean;
}

// ---------------------------------------------------------------------------
// Password change
// ---------------------------------------------------------------------------

export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
}

/**
 * Error body of a failed password change: `message` is the explanation,
 * `serverMessage` / `errorNumber` the database's own error.
 */
export interface PasswordChangeErrorBody {
  message: string;
  title: string;
  hint: string | null;
  serverMessage: string | null;
  errorNumber: number | null;
}

/**
 * Error body sent (HTTP 503) when a saved connection has no password in the OS
 * credential store, e.g. because the entry was removed there. The UI asks for
 * the password, saves it and retries the request.
 */
export interface PasswordRequiredErrorBody {
  statusCode: 503;
  error: 'Service Unavailable';
  code: 'PASSWORD_REQUIRED';
  message: string;
  connectionId: string;
  connectionName: string;
}
