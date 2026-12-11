
import type {
  ActivityAction,
  ActivitySnapshot,
  ConnectionProfile,
  DatabaseColumn,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ErTable,
  ExplainPlanNode,
  QueryResult,
  RowChange,
  TableFilter,
  TableSort,
} from '@tiger-database-studio/contracts';

export type {
  DatabaseColumn,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ErTable,
  ExplainPlanNode,
  QueryResult,
} from '@tiger-database-studio/contracts';

/** Parameterized statement to run inside a transaction. */
export interface ParameterizedStatement {
  sql: string;
  parameters: unknown[];
  /**
   * When set, the statement must affect exactly this many rows or the
   * transaction is rolled back (e.g. an update by primary key = 1 row).
   */
  expectedRows?: number;
}

/** expectedRows check; every driver calls it inside the transaction. */
export function assertAffectedRows(
  statement: ParameterizedStatement,
  affected: number,
  index: number,
): void {
  if (statement.expectedRows !== undefined && affected !== statement.expectedRows) {
    throw new Error(
      `Statement ${index + 1} affected ${affected} row(s) instead of ${statement.expectedRows}. ` +
        'The row may have been changed or deleted by someone else. No changes were saved.',
    );
  }
}

/** A Data Viewer page request for drivers that read tables without SQL. */
export interface TablePageRequest {
  limit: number;
  offset: number;
  sort?: TableSort;
  filters?: TableFilter[];
  includeTotal: boolean;
  timeoutMs: number;
}

export interface TablePage {
  columns: string[];
  rows: Record<string, unknown>[];
  totalCount: number | null;
  hasMore: boolean;
  /** See TableDataResponse.valueTypes. */
  valueTypes?: Array<Record<string, string>>;
}

/** Row changes applied by a driver without SQL: preview text and, when run, affected rows. */
export interface TableChangesResult {
  statements: string[];
  affectedRows: number[] | null;
}

export interface ExplainResult {
  nodes: ExplainPlanNode[];
  raw: string;
}

/** Column row for the ER diagram and schema-wide operations. */
export type SchemaColumnRow = ErTable['columns'][number] & { table: string };

export interface QueryOptions {
  /**
   * Maximum number of rows returned to the UI.
   */
  maxRows: number;
  /**
   * Query timeout in milliseconds.
   */
  timeoutMs: number;
  /**
   * Default schema. When set, unqualified table names are resolved in this
   * schema; the session setting is reset before the connection returns to the pool.
   */
  schema?: string;
  /**
   * Called by the driver once the query starts, with a function that cancels it.
   * Drivers without cancel support (SQLite) never call it.
   */
  onCancelAvailable?: (cancel: () => Promise<void>) => void;
}

export const DEFAULT_QUERY_OPTIONS = {
  maxRows: 1000,
  timeoutMs: 30_000,
} as const;

/**
 * Dedicated connection for a manually managed transaction (auto-commit off).
 * Statements are not persisted until commit or rollback. Only one operation may
 * run at a time (the caller queues them).
 */
export interface DriverSession {
  execute(sql: string, parameters: unknown[], options: QueryOptions): Promise<QueryResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** Rolls back uncommitted changes and releases the connection. */
  close(): Promise<void>;
  /**
   * Ends the transaction if it has no changes yet, releasing the locks held by
   * reads (PostgreSQL table locks, MySQL metadata locks, SQLite shared locks) and
   * the read snapshot. The next statement starts a new transaction. Does nothing
   * if there are changes or this cannot be determined. Not defined for databases
   * whose reads hold no locks (SQL Server READ COMMITTED, Oracle).
   */
  endIfClean?(): Promise<void>;
}

export interface CompletionData {
  defaultSchema: string | null;
  schemas: Record<string, Record<string, string[]>>;
  truncated: boolean;
}

/**
 * Driver-specific SQL syntax differences.
 */
export interface SqlDialect {
  /** Safely quotes an identifier (table/column name). */
  quoteIdentifier: (name: string) => string;
  /** 1-based parameter placeholder ($1 or ?). */
  placeholder: (index: number) => string;
  /** Casts an expression to text (for LIKE comparisons). */
  castToText: (expression: string) => string;
  /** Case-insensitive LIKE operator. */
  caseInsensitiveLike: string;
  /** Converts a value to an SQL literal for previews (not used for execution). */
  formatLiteral: (value: unknown) => string;
  /**
   * Syntax for inserting a row without any columns. `firstColumn` is for
   * databases whose syntax requires a column name (Oracle).
   */
  insertDefaultValues: (tableRef: string, firstColumn: string) => string;
  /**
   * Expression wrapping the parameter for case-insensitive LIKE
   * (on databases without ILIKE, e.g. Oracle: UPPER(:1)).
   */
  likeParameter?: (placeholder: string) => string;
  /**
   * Multi-row INSERT form: `values` = VALUES (..), (..) (default);
   * `union` = SELECT .. FROM DUAL UNION ALL .. (Oracle).
   */
  multiRowInsert?: 'values' | 'union';
  /** Paging: LIMIT/OFFSET or OFFSET/FETCH. */
  paginate: (limit: number, offset: number, hasOrderBy: boolean) => string;
}

export interface DatabaseDriver {
  readonly dialect: SqlDialect;

  /**
   * Language of the query text (default `sql`). For `mongo` the text is mongosh
   * syntax, and SQL-based features are rejected (see assertSqlDriver).
   */
  readonly queryLanguage?: 'sql' | 'mongo';

  /** Whether running queries can be cancelled. */
  readonly supportsCancel: boolean;

  /**
   * Whether an error while reading a table means "the table has no data to read"
   * (e.g. a multi-member or source physical file without members on IBM i). If
   * so, the Data Viewer shows an empty table instead of an error.
   */
  isEmptyTableError?(error: unknown): boolean;

  /**
   * Tests the connection to the database.
   */
  testConnection(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<void>;

  /**
   * Runs an SQL query and returns its result.
   */
  executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult>;

  /**
   * Returns the schemas of the connection.
   */
  getSchemas(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DatabaseSchema[]>;

  /**
   * Returns the tables and views of a schema.
   */
  getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]>;

  /**
   * Returns the column metadata of a table.
   */
  getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]>;

  /**
   * Returns schema, table and column names for editor autocompletion.
   */
  getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData>;

  /** Indexes of the table. */
  getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]>;

  /** Foreign keys of the schema (or only of the given table). */
  getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]>;

  /** Columns of every table in the schema (for the ER diagram). */
  getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]>;

  /** CREATE statement for a table or view (null if it cannot be generated). */
  getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null>;

  /** Functions and procedures of the schema. */
  getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]>;

  /** Function/procedure definition. */
  getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string>;

  /**
   * Indexes, sequences, triggers and synonyms of the schema. Not defined for databases
   * without such objects.
   */
  getSchemaObjects?(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]>;

  /** CREATE statement of an index, sequence, trigger or synonym. */
  getObjectDefinition?(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string>;

  /**
   * Returns the query plan. The query is NOT executed (no ANALYZE) and only a
   * single statement is allowed.
   */
  explain(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    /** Default schema (see QueryOptions.schema). */
    schema?: string,
  ): Promise<ExplainResult>;

  /**
   * Runs the statements in a single transaction and returns the affected row
   * count of each. On error everything is rolled back.
   */
  executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]>;

  /**
   * Data Viewer page for drivers queried without SQL (MongoDB). When defined,
   * the service uses it instead of building a SELECT.
   */
  readTablePage?(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
    request: TablePageRequest,
  ): Promise<TablePage>;

  /**
   * Data Viewer row changes for drivers queried without SQL (MongoDB). With
   * `dryRun` only the preview is returned. Otherwise all changes are applied
   * together; an update or delete that matches no row fails the whole set.
   */
  applyTableChanges?(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
    changes: RowChange[],
    dryRun: boolean,
  ): Promise<TableChangesResult>;

  /**
   * Opens a session that is committed manually (Manual transaction mode). Not
   * defined for drivers without transactions (ClickHouse).
   */
  openSession?(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DriverSession>;

  /**
   * Changes the password of the connection's own login. Connects separately with
   * `currentPassword` (which also verifies it). Not defined for databases where
   * the app does not support it.
   */
  changePassword?(
    connection: ConnectionProfile,
    currentPassword: string,
    newPassword: string,
  ): Promise<void>;

  /**
   * Activity Monitor: sessions and lock waits in the database. Uses a separate
   * single-connection monitoring pool so it works even when the main pool is full.
   */
  getActivity?(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot>;

  /** Cancels a session's query or terminates the session. */
  activityAction?(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void>;

  /**
   * Ids of connections with an open pool / handle (may contain duplicates).
   */
  openConnections(): string[];

  /**
   * Closes the pool / open handle of the connection.
   */
  release(connectionId: string): Promise<void>;

  /**
   * Closes all pools (on service shutdown).
   */
  releaseAll(): Promise<void>;
}

/**
 * Converts flat (schema, table, column) rows into a nested structure.
 */
export function groupCompletionRows(
  rows: Array<{ schema: string; table: string; column: string }>,
  maxColumns: number,
): Pick<CompletionData, 'schemas' | 'truncated'> {
  const schemas: CompletionData['schemas'] = {};

  for (const row of rows.slice(0, maxColumns)) {
    const tables = (schemas[row.schema] ??= {});
    (tables[row.table] ??= []).push(row.column);
  }

  return { schemas, truncated: rows.length > maxColumns };
}
