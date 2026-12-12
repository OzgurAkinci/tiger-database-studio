import { randomUUID } from 'node:crypto';

import type { ConnectionProfile } from '../../connections/connections.service';
import type { JdbcDriverRuntime } from '../../jdbc-drivers/jdbc-drivers.service';
import {
  DriverSession,
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseTable,
  ExplainResult,
  groupCompletionRows,
  ParameterizedStatement,
  QueryOptions,
  QueryResult,
  SchemaColumnRow,
  SqlDialect,
} from '../database-driver.interface';
import type { JdbcDatabaseType, ResultSet } from '@tiger-database-studio/contracts';
import { buildTableDdl } from '../ddl-builders';
import { withResultSets, writeSet } from '../result-sets';
import { PoolRegistry } from '../pool-registry';
import {
  clickhouseDialect,
  db2Dialect,
  db2iDialect,
  mssqlDialect,
  mysqlDialect,
  oracleDialect,
  postgresDialect,
  sqliteDialect,
} from '../sql-dialects';
import {
  isBlankSql,
  splitOracleScript,
  splitSqlSegments,
  stripTrailingSemicolons,
} from '../sql-splitter';
import { JdbcBridge, type JdbcQueryResult } from './jdbc-bridge';

const DIALECTS: Record<JdbcDatabaseType, SqlDialect> = {
  postgresql: postgresDialect,
  mysql: mysqlDialect,
  mariadb: mysqlDialect,
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
  clickhouse: clickhouseDialect,
  oracle: oracleDialect,
  db2i: db2iDialect,
  db2: db2Dialect,
};

/** System schemas hidden in the explorer. */
const HIDDEN_SCHEMAS: Partial<Record<ConnectionProfile['type'], RegExp>> = {
  postgresql: /^(pg_toast|pg_temp_\d+|pg_toast_temp_\d+)$/,
  mssql: /^(db_\w+|guest|INFORMATION_SCHEMA|sys)$/,
  clickhouse: /^(INFORMATION_SCHEMA|information_schema|system)$/,
};

type Row = Record<string, unknown>;

interface MetaResult<T> {
  mode: 'schema' | 'catalog' | 'none';
  rows: T[];
}

/** Fills the URL template placeholders with the connection details. */
export function buildJdbcUrl(template: string, connection: ConnectionProfile): string {
  const values: Record<string, string> = {
    host: connection.host ?? '',
    port: connection.port ? String(connection.port) : '',
    database: connection.database ?? '',
    user: connection.username ?? '',
  };

  return template.replace(/\{(host|port|database|user)\}/g, (_, key: string) => values[key]);
}

const ROUTINE_DEFINITION_UNAVAILABLE =
  'Routine definitions are not available through a custom JDBC driver. Switch the connection to the built-in driver to view them.';

/**
 * Generic driver backed by a user-defined JDBC driver. The explorer uses JDBC
 * DatabaseMetaData instead of database-specific catalog queries; SQL syntax
 * (quoting, paging) follows the connection's database type.
 */
export class GenericJdbcDriver implements DatabaseDriver {
  readonly dialect: SqlDialect;

  readonly supportsCancel = true;

  private readonly pools: PoolRegistry<string>;

  constructor(
    private readonly bridge: JdbcBridge,
    private readonly runtime: JdbcDriverRuntime,
  ) {
    this.dialect = DIALECTS[runtime.dbType];
    this.pools = new PoolRegistry<string>((handle) =>
      this.bridge.close(handle).then(() => undefined),
    );
  }

  private getHandle(connection: ConnectionProfile, password: string | null) {
    return this.pools.get(connection, password, async () => {
      const { handle } = await this.bridge.open({
        url: buildJdbcUrl(this.runtime.urlTemplate, connection),
        user: connection.username,
        password,
        jars: this.runtime.jars,
        driverClass: this.runtime.driverClass ?? undefined,
      });
      return handle;
    });
  }

  private async meta<T>(
    connection: ConnectionProfile,
    password: string | null,
    kind: string,
    options: { schema?: string; table?: string; maxRows?: number } = {},
  ): Promise<MetaResult<T>> {
    const handle = await this.getHandle(connection, password);

    // In schemaless databases such as SQLite, "main" is a virtual schema.
    const schema = options.schema;

    return this.bridge.request<MetaResult<T>>('meta', {
      handle,
      kind,
      ...(schema !== undefined && { schema }),
      ...(options.table !== undefined && { table: options.table }),
      ...(options.maxRows !== undefined && { maxRows: options.maxRows }),
    });
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await this.meta(connection, password, 'info');
  }

  /** Splits a script into statements according to the database type. */
  private splitStatements(sql: string): string[] {
    switch (this.runtime.dbType) {
      case 'oracle':
      case 'db2i':
      case 'db2':
        return splitOracleScript(sql).map(stripTrailingSemicolons);
      case 'postgresql':
      case 'mssql':
        // These drivers handle multiple statements (and $$ / BEGIN…END bodies) themselves.
        return isBlankSql(sql) ? [] : [sql];
      default:
        return splitSqlSegments(sql)
          .filter((segment) => !isBlankSql(segment))
          .map(stripTrailingSemicolons);
    }
  }

  executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    return this.run(connection, password, sql, parameters, options, null);
  }

  /**
   * Manual transaction session: a dedicated JDBC connection with auto-commit off
   * in the bridge. Closing it rolls back uncommitted changes.
   */
  async openSession(connection: ConnectionProfile, password: string | null): Promise<DriverSession> {
    const handle = await this.getHandle(connection, password);
    const { session } = await this.bridge.begin(handle);

    return {
      execute: (sql, parameters, options) =>
        this.run(connection, password, sql, parameters, options, session),
      commit: async () => {
        await this.bridge.commit(session);
      },
      rollback: async () => {
        await this.bridge.rollback(session);
      },
      close: async () => {
        await this.bridge.end(session);
      },
    };
  }

  private async run(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
    session: string | null,
  ): Promise<QueryResult> {
    const statements = this.splitStatements(sql);

    if (statements.length === 0) {
      throw new Error('SQL query cannot be empty.');
    }

    if (parameters.length > 0 && statements.length > 1) {
      throw new Error('Parameters can only be used with a single statement.');
    }

    const handle = await this.getHandle(connection, password);
    let currentQueryId: string | null = null;
    let cancelled = false;

    options.onCancelAvailable?.(async () => {
      cancelled = true;
      if (currentQueryId) await this.bridge.cancel(currentQueryId);
    });

    const startedAt = performance.now();
    let last: JdbcQueryResult | null = null;
    let affected = 0;
    let statementCount = 0;
    const sets: ResultSet[] = [];

    for (const statement of statements) {
      if (cancelled) break;

      currentQueryId = randomUUID();

      const result = await this.bridge.query({
        handle,
        sql: statement,
        params: parameters,
        maxRows: options.maxRows,
        timeoutSeconds: Math.max(1, Math.ceil(options.timeoutMs / 1000)),
        queryId: currentQueryId,
        schema: options.schema,
        ...(session && { session }),
      });

      affected += result.affected;
      statementCount += result.statementCount;
      sets.push(
        result.columns.length > 0
          ? {
              columns: result.columns,
              ...(result.columnTypes?.some(Boolean) && { columnTypes: result.columnTypes }),
              rows: result.rows,
              rowCount: result.rows.length,
              truncated: result.truncated,
            }
          : writeSet(result.affected),
      );

      if (result.columns.length > 0 || !last || last.columns.length === 0) {
        last = result;
      }
    }

    if (cancelled) {
      throw new Error('Query was cancelled.');
    }

    const isRead = last!.columns.length > 0;

    return withResultSets(
      {
        columns: last!.columns,
        ...(last!.columnTypes?.some(Boolean) && { columnTypes: last!.columnTypes }),
        rows: last!.rows,
        rowCount: isRead ? last!.rows.length : affected,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: last!.truncated,
        statementCount,
      },
      sets,
    );
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    const { rows } = await this.meta<string>(connection, password, 'schemas');
    const hidden = HIDDEN_SCHEMAS[this.runtime.dbType];

    return rows
      .filter((name) => name && !hidden?.test(name))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name }));
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    const { rows } = await this.meta<{ name: string; type: 'table' | 'view' }>(
      connection,
      password,
      'tables',
      { schema },
    );

    return rows
      .map((row) => ({ name: row.name, schema, type: row.type }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const { rows } = await this.meta<DatabaseColumn & { table: string }>(
      connection,
      password,
      'columns',
      { schema, table },
    );

    return rows
      .filter((row) => row.table === table)
      .map(({ table: _table, ...column }) => column)
      .sort((a, b) => a.position - b.position);
  }

  async getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    const info = await this.meta<never>(connection, password, 'info');
    const currentSchema = (info as unknown as { currentSchema: string | null }).currentSchema;
    const limit = Math.max(1, Math.floor(maxColumns)) + 1;

    // Limited to the known default schema; the full catalog is too slow on large servers.
    const [{ rows: columns }, tables] = await Promise.all([
      this.meta<{ table: string; name: string }>(connection, password, 'columns', {
        ...(currentSchema && { schema: currentSchema }),
        maxRows: limit,
      }),
      currentSchema ? this.getTables(connection, password, currentSchema) : Promise.resolve(null),
    ]);

    // System tables (e.g. sqlite_schema) are not offered in autocompletion.
    const visible = tables && new Set(tables.map((table) => table.name));
    const rows = visible ? columns.filter((row) => visible.has(row.table)) : columns;
    const schemaName = currentSchema ?? '';

    return {
      defaultSchema: currentSchema,
      ...groupCompletionRows(
        rows.map((row) => ({ schema: schemaName, table: row.table, column: row.name })),
        maxColumns,
      ),
    };
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const { rows } = await this.meta<DatabaseIndex>(connection, password, 'indexes', {
      schema,
      table,
    });
    return rows;
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    const { rows, mode } = await this.meta<DatabaseForeignKey>(
      connection,
      password,
      'foreignKeys',
      { schema, ...(table !== undefined && { table }) },
    );

    // In schemaless databases the referenced schema is the virtual "main" schema too.
    return mode === 'none' ? rows.map((row) => ({ ...row, referencedSchema: schema })) : rows;
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    const [columns, tables, primaryKeys] = await Promise.all([
      this.meta<Row & { table: string; name: string; dataType: string; nullable: boolean }>(
        connection,
        password,
        'columns',
        { schema },
      ),
      this.getTables(connection, password, schema),
      this.getForeignKeys(connection, password, schema),
    ]);

    const tableNames = new Set(tables.map((item) => item.name));
    const foreign = new Set(
      primaryKeys.flatMap((fk) => fk.columns.map((column) => `${fk.table}\u0000${column}`)),
    );

    // The bulk column query has no primary key information; it is taken from each table's indexes.
    const primary = new Set<string>();
    await Promise.all(
      [...tableNames].slice(0, 200).map(async (name) => {
        const indexes = await this.getIndexes(connection, password, schema, name).catch(() => []);
        for (const index of indexes.filter((item) => item.primary)) {
          for (const column of index.columns) primary.add(`${name}\u0000${column}`);
        }
      }),
    );

    return columns.rows
      .filter((row) => tableNames.has(row.table))
      .map((row) => ({
        table: row.table,
        name: row.name,
        dataType: row.dataType,
        nullable: row.nullable,
        isPrimaryKey: primary.has(`${row.table}\u0000${row.name}`),
        isForeignKey: foreign.has(`${row.table}\u0000${row.name}`),
      }));
  }

  /**
   * Generic JDBC has no DDL generator, so tables are described from the JDBC
   * metadata (columns, keys, indexes); views have no definition there.
   */
  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const tables = await this.getTables(connection, password, schema);
    if (tables.find((item) => item.name === table)?.type !== 'table') return null;

    const [columns, indexes, foreignKeys] = await Promise.all([
      this.getColumns(connection, password, schema, table),
      this.getIndexes(connection, password, schema, table).catch(() => []),
      this.getForeignKeys(connection, password, schema, table).catch(() => []),
    ]);
    if (columns.length === 0) return null;

    return buildTableDdl(this.dialect, schema, table, { columns, indexes, foreignKeys });
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    const { rows } = await this.meta<{ name: string; type: 'function' | 'procedure'; id: string }>(
      connection,
      password,
      'routines',
      { schema },
    );

    return rows
      .map((row) => ({ ...row, schema, arguments: null, returnType: null }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getRoutineDefinition(): Promise<string> {
    return Promise.reject(new Error(ROUTINE_DEFINITION_UNAVAILABLE));
  }

  explain(): Promise<ExplainResult> {
    return Promise.reject(
      new Error('EXPLAIN is not available through a custom JDBC driver. Use the built-in driver.'),
    );
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    const handle = await this.getHandle(connection, password);

    const { affected } = await this.bridge.batch({
      handle,
      statements: statements.map((statement) => ({
        sql: statement.sql,
        params: statement.parameters,
        expectedRows: statement.expectedRows,
      })),
    });

    return affected;
  }

  /** Connections with an open pool / handle. */
  openConnections(): string[] {
    return this.pools.openKeys();
  }

  release(connectionId: string): Promise<void> {
    return this.pools.release(connectionId);
  }

  /** The bridge is shared, so only this driver's pools are closed. */
  releaseAll(): Promise<void> {
    return this.pools.releaseAll();
  }
}
