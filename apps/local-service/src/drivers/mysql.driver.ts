
import { Logger } from '@nestjs/common';
import { createConnection, createPool } from 'mysql2/promise';
import type {
  ConnectionOptions,
  FieldPacket,
  Pool,
  PoolConnection,
  PoolOptions,
} from 'mysql2/promise';

import { ConnectionProfile } from '../connections/connections.service';
import type { ActivityAction, ActivitySnapshot, ServerMessage } from '@tiger-database-studio/contracts';
import {
  type ActivityRow,
  integerId,
  MYSQL_ACTIVITY_FALLBACK_SQL,
  MYSQL_ACTIVITY_SQL,
  MYSQL_LOCK_WAIT_SQL,
  mysqlActivity,
} from './activity';
import { acquireWithTimeout, EDIT_LOCK_TIMEOUT_MS, POOL_SIZE } from './connection-limits';
import {
  DriverSession,
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchemaObject,
  ExplainPlanNode,
  ExplainResult,
  ParameterizedStatement,
  SchemaColumnRow,
  DatabaseSchema,
  DatabaseTable,
  QueryOptions,
  QueryResult,
  assertAffectedRows,
  groupCompletionRows,
} from './database-driver.interface';
import { mysqlTypeName, typeList } from './column-types';
import { readSet, withResultSets, writeSet } from './result-sets';
import { MAX_SERVER_MESSAGES, ServerMessageCollector, withMessages } from './server-messages';
import { buildIndexDdl } from './ddl-builders';
import { describeMySqlPasswordError, PasswordChangeError } from './password-change';
import { mysqlDialect } from './sql-dialects';
import {
  isBlankSql,
  splitSqlSegments,
  stripTrailingSemicolons,
} from './sql-splitter';
import { PoolRegistry } from './pool-registry';
import { resolveSsl } from './ssl-options';

type StatementResult = {
  rows: Record<string, unknown>[];
  fields: FieldPacket[] | undefined;
  affectedRows: number;
};

function isResultSetHeader(value: unknown): value is { affectedRows: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'affectedRows' in value
  );
}

/** Warnings reported by the statements' OK packets (`SHOW WARNINGS` lists them). */
export function warningCount(result: unknown): number {
  const items = Array.isArray(result) ? result : [result];
  return items.reduce<number>((sum, item) => {
    if (!isResultSetHeader(item) || !('warningStatus' in item)) return sum;
    return sum + (Number((item as { warningStatus?: unknown }).warningStatus) || 0);
  }, 0);
}

/** A `SHOW WARNINGS` row as a server message (Error rows belong to the failure itself). */
export function mysqlWarningMessage(row: Record<string, unknown>): ServerMessage | null {
  const level = String(row.Level ?? '');
  if (level === 'Error') return null;
  return {
    level: level === 'Note' ? 'notice' : 'warning',
    text: String(row.Message ?? ''),
    ...(row.Code != null && { code: String(row.Code) }),
  };
}

/**
 * With `multipleStatements` enabled, mysql2 returns results and fields as
 * per-statement arrays when several statements are sent.
 */
export function normalizeResults(
  result: unknown,
  fields: unknown,
): StatementResult[] {
  const isMulti =
    Array.isArray(fields) &&
    fields.some((item) => item === undefined || Array.isArray(item));

  const toStatement = (
    item: unknown,
    itemFields: FieldPacket[] | undefined,
  ): StatementResult =>
    isResultSetHeader(item)
      ? { rows: [], fields: undefined, affectedRows: item.affectedRows }
      : {
          rows: (Array.isArray(item) ? item : []) as Record<string, unknown>[],
          fields: itemFields,
          affectedRows: 0,
        };

  if (!isMulti) {
    return [toStatement(result, fields as FieldPacket[] | undefined)];
  }

  const results = result as unknown[];
  const fieldSets = fields as Array<FieldPacket[] | undefined>;

  return results.map((item, index) => toStatement(item, fieldSets[index]));
}

/** Fields of EXPLAIN FORMAT=JSON output that are not traversed as child nodes. */
const MYSQL_PLAN_SKIP = new Set([
  'cost_info',
  'used_columns',
  'possible_keys',
  'used_key_parts',
  'ref',
  'key',
  'key_length',
  'attached_condition',
  'message',
  'select_id',
  'filtered',
]);

let mysqlPlanCounter = 0;

const planText = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value);

/**
 * Converts MySQL/MariaDB EXPLAIN FORMAT=JSON output into the common plan tree.
 */
export function mysqlPlanToNode(
  value: Record<string, unknown>,
  name = 'query_block',
): ExplainPlanNode {
  if (name === 'query_block' && value.query_block) {
    return mysqlPlanToNode(value.query_block as Record<string, unknown>, name);
  }

  const cost = value.cost_info as Record<string, string> | undefined;
  const table = value.table_name as string | undefined;

  const details = [
    value.key ? `key ${planText(value.key)}` : null,
    value.attached_condition ? `filter: ${planText(value.attached_condition)}` : null,
    value.message ? planText(value.message) : null,
  ].filter(Boolean);

  const children: ExplainPlanNode[] = [];

  for (const [key, child] of Object.entries(value)) {
    if (MYSQL_PLAN_SKIP.has(key) || child === null || typeof child !== 'object') {
      continue;
    }

    const items = Array.isArray(child) ? child : [child];

    for (const item of items) {
      if (item === null || typeof item !== 'object') continue;

      const record = item as Record<string, unknown>;

      // nested_loop: [{ table: {...} }, ...]
      if (record.table && typeof record.table === 'object' && Object.keys(record).length === 1) {
        children.push(mysqlPlanToNode(record.table as Record<string, unknown>, 'table'));
      } else {
        children.push(mysqlPlanToNode(record, key));
      }
    }
  }

  const costValue = Number(cost?.query_cost ?? cost?.prefix_cost ?? cost?.read_cost);
  const rowsValue = Number(
    value.rows_examined_per_scan ?? value.rows_produced_per_join ?? value.rows,
  );

  return {
    id: String(++mysqlPlanCounter),
    label: table
      ? `${planText(value.access_type ?? 'scan').toUpperCase()} ${table}`
      : name.replace(/_/g, ' '),
    detail: details.length ? details.join(' · ') : null,
    cost: Number.isFinite(costValue) ? costValue : null,
    rows: Number.isFinite(rowsValue) ? rowsValue : null,
    children,
  };
}

/** Settings the pool was created with (used to open a separate connection for cancel). */
const poolOptions = new WeakMap<Pool, PoolOptions>();

/**
 * A full mysql2 pool waits indefinitely: the wait is limited, and a connection
 * that arrives later is released back to the pool.
 */
const acquire = (pool: Pool) =>
  acquireWithTimeout(
    () => pool.getConnection(),
    (poolConnection) => poolConnection.release(),
  );

/** Cancels a running query through a short-lived connection outside the pool. */
async function killQuery(pool: Pool, threadId: number): Promise<void> {
  const options = poolOptions.get(pool);
  if (!options) {
    await pool.query('KILL QUERY ?', [threadId]);
    return;
  }
  // Pool-specific settings are invalid for a single connection (mysql2 warns).
  const {
    connectionLimit: _limit,
    maxIdle: _maxIdle,
    idleTimeout: _idle,
    queueLimit: _queue,
    waitForConnections: _wait,
    ...single
  } = options;
  const killer = await createConnection({ ...(single as ConnectionOptions), connectTimeout: 5_000 });
  try {
    await killer.query('KILL QUERY ?', [threadId]);
  } finally {
    await killer.end().catch(() => undefined);
  }
}

export class MySqlDriver implements DatabaseDriver {
  private readonly logger = new Logger(MySqlDriver.name);

  readonly dialect = mysqlDialect;

  readonly supportsCancel = true;

  private readonly pools = new PoolRegistry<Pool>((pool) => pool.end());

  private getPool(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<Pool> {
    return this.pools.get(connection, password, () =>
      this.createPool(connection, password),
    );
  }

  /** Single-connection pool for the Activity Monitor (works even when the main pool is full). */
  private readonly monitorPools = new PoolRegistry<Pool>((pool) => pool.end());

  private monitorPool(connection: ConnectionProfile, password: string | null): Promise<Pool> {
    return this.monitorPools.get(connection, password, async () => {
      const options = poolOptions.get(await this.getPool(connection, password));
      if (!options) throw new Error('MySQL connection settings are not available.');
      return createPool({ ...options, connectionLimit: 1, maxIdle: 1 });
    });
  }

  private async monitorQuery(pool: Pool, sql: string): Promise<ActivityRow[]> {
    const poolConnection = await acquire(pool);
    try {
      const [rows] = await poolConnection.query({ sql, timeout: 15_000 });
      return rows as ActivityRow[];
    } finally {
      poolConnection.release();
    }
  }

  async changePassword(connection: ConnectionProfile, currentPassword: string, newPassword: string): Promise<void> {
    const user = connection.username ?? '';
    let pool: Pool | null = null;

    try {
      // A separate pool with the typed password, which also verifies it.
      pool = await this.createPool(connection, currentPassword);

      const [rows] = await pool.query('SELECT VERSION() AS version');
      const version = String((rows as Array<{ version: string }>)[0]?.version ?? '');
      const [major = 0, minor = 0, patch = 0] = (/(\d+)\.(\d+)\.(\d+)/.exec(version) ?? [])
        .slice(1)
        .map(Number);
      const atLeast = (a: number, b: number, c: number) =>
        major !== a ? major > a : minor !== b ? minor > b : patch >= c;

      // The values are escaped by the client; the server masks passwords of
      // ALTER USER in its logs. REPLACE (MySQL 8.0.13+) makes the server
      // verify the current password as well, as password_require_current asks.
      if (/mariadb/i.test(version)) {
        await pool.query('ALTER USER CURRENT_USER() IDENTIFIED BY ?', [newPassword]);
      } else if (atLeast(8, 0, 13)) {
        await pool.query('ALTER USER USER() IDENTIFIED BY ? REPLACE ?', [newPassword, currentPassword]);
      } else if (atLeast(5, 7, 6)) {
        await pool.query('ALTER USER USER() IDENTIFIED BY ?', [newPassword]);
      } else {
        await pool.query('SET PASSWORD = PASSWORD(?)', [newPassword]);
      }
    } catch (error) {
      throw new PasswordChangeError(describeMySqlPasswordError(error, user));
    } finally {
      await pool?.end().catch(() => undefined);
    }
  }

  async getActivity(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot> {
    const pool = await this.monitorPool(connection, password);

    let rows: ActivityRow[];
    let limited = false;
    try {
      rows = await this.monitorQuery(pool, MYSQL_ACTIVITY_SQL);
    } catch {
      // INNODB_TRX requires the PROCESS privilege.
      rows = await this.monitorQuery(pool, MYSQL_ACTIVITY_FALLBACK_SQL);
      limited = true;
    }

    let lockWaits: ActivityRow[] | null = null;
    if (!limited) {
      for (const sql of MYSQL_LOCK_WAIT_SQL) {
        try {
          lockWaits = await this.monitorQuery(pool, sql);
          break;
        } catch {
          // Version or privilege issue: try the next source.
        }
      }
    }

    return mysqlActivity(rows, lockWaits, limited);
  }

  async activityAction(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void> {
    const pool = await this.monitorPool(connection, password);
    const id = integerId(sessionId);
    await this.monitorQuery(pool, action === 'cancel' ? `KILL QUERY ${id}` : `KILL ${id}`);
  }

  private async createPool(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<Pool> {
    if (!connection.host || !connection.port || !connection.username) {
      throw new Error('Invalid MySQL connection configuration.');
    }

    const { tls, allowFallback } = resolveSsl(connection.ssl_mode);

    const build = (ssl: typeof tls) => {
      const options: PoolOptions = {
        host: connection.host!,
        port: connection.port!,
        database: connection.database,
        user: connection.username!,
        password: password ?? '',
        ssl: ssl ? (ssl as PoolOptions['ssl']) : undefined,
        connectTimeout: 10_000,
        connectionLimit: POOL_SIZE,
        maxIdle: POOL_SIZE,
        idleTimeout: 60_000,
        enableKeepAlive: true,
        multipleStatements: true,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
      };
      const pool = createPool(options);
      poolOptions.set(pool, options);

      pool.on('connection', (poolConnection) => {
        poolConnection.on('error', (error: Error) => {
          this.logger.warn(
            `MySQL connection error (${connection.name}): ${error.message}`,
          );
        });
      });

      return pool;
    };

    const verify = async (pool: Pool) => {
      const poolConnection = await acquire(pool);
      poolConnection.release();
    };

    const pool = build(tls);

    try {
      await verify(pool);
      return pool;
    } catch (error) {
      await pool.end().catch(() => undefined);

      const code = (error as { code?: string }).code;

      if (tls && allowFallback && code === 'HANDSHAKE_NO_SSL_SUPPORT') {
        const plainPool = build(false);

        try {
          await verify(plainPool);
        } catch (plainError) {
          await plainPool.end().catch(() => undefined);
          throw plainError;
        }

        return plainPool;
      }

      throw error;
    }
  }

  private async withConnection<T>(
    connection: ConnectionProfile,
    password: string | null,
    work: (poolConnection: PoolConnection) => Promise<T>,
  ): Promise<T> {
    const pool = await this.getPool(connection, password);
    const poolConnection = await acquire(pool);

    try {
      return await work(poolConnection);
    } finally {
      poolConnection.release();
    }
  }

  async testConnection(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<void> {
    await this.withConnection(connection, password, (poolConnection) =>
      poolConnection.query('SELECT 1'),
    );
  }

  async executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    const pool = await this.getPool(connection, password);
    const poolConnection = await acquire(pool);
    let destroyConnection = false;

    // The default schema changes the connection's session; it is restored afterwards.
    const schemaChanged = Boolean(options.schema && options.schema !== connection.database);

    try {
      return await this.runOn(pool, poolConnection, connection, sql, parameters, options, false);
    } catch (error) {
      if ((error as { fatal?: boolean }).fatal) destroyConnection = true;
      throw error;
    } finally {
      if (!destroyConnection) {
        // Roll back any transaction left open.
        await poolConnection.query('ROLLBACK').catch(() => {
          destroyConnection = true;
        });
      }

      if (!destroyConnection && schemaChanged) {
        // A connection returned to the pool must be on the profile's database; without
        // a profile database (USE cannot be undone) the connection is closed.
        if (connection.database) {
          await poolConnection
            .query(`USE ${this.dialect.quoteIdentifier(connection.database)}`)
            .catch(() => {
              destroyConnection = true;
            });
        } else {
          destroyConnection = true;
        }
      }

      if (destroyConnection) {
        poolConnection.destroy();
      } else {
        poolConnection.release();
      }
    }
  }

  /**
   * Runs the query on the given connection. Errors that leave the connection
   * unusable are thrown with `fatal: true`.
   */
  private async runOn(
    pool: Pool,
    poolConnection: PoolConnection,
    connection: ConnectionProfile,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
    session: boolean,
  ): Promise<QueryResult> {
    const startedAt = performance.now();
    let active = true;

    if (options.onCancelAvailable) {
      const threadId = poolConnection.threadId;

      // Cancel is sent from a separate short-lived connection, so it works even
      // when the pool is full of long-running queries.
      options.onCancelAvailable(async () => {
        if (active) await killQuery(pool, threadId);
      });
    }

    try {
      const target =
        options.schema && options.schema !== connection.database
          ? options.schema
          : session
            ? connection.database
            : null;
      if (target) {
        await poolConnection.query(`USE ${this.dialect.quoteIdentifier(target)}`);
      }

      const [result, fields] = await poolConnection.query(
        { sql, timeout: options.timeoutMs },
        parameters as any[],
      );

      const durationMs = Math.round(performance.now() - startedAt);

      // Warnings (also from SIGNAL SQLSTATE '01…' in routines) are listed only when reported.
      const output = new ServerMessageCollector();
      if (warningCount(result) > 0) {
        const [rows] = await poolConnection
          .query(`SHOW WARNINGS LIMIT ${MAX_SERVER_MESSAGES}`)
          .catch(() => [[]] as unknown as [unknown]);
        for (const row of (Array.isArray(rows) ? rows : []) as Record<string, unknown>[]) {
          const message = mysqlWarningMessage(row);
          if (message) output.add(message);
        }
      }

      const results = normalizeResults(result, fields);

      const statement =
        [...results].reverse().find((item) => item.fields?.length) ??
        results[results.length - 1];

      const isRead = Boolean(statement.fields?.length);
      const rows = statement.rows.slice(0, options.maxRows);

      const summary = withResultSets(
        {
          columns: statement.fields?.map((field) => field.name) ?? [],
          ...(isRead && { columnTypes: typeList(statement.fields!.map(mysqlTypeName)) }),
          rows,
          rowCount: isRead ? rows.length : statement.affectedRows,
          durationMs,
          truncated: statement.rows.length > rows.length,
          statementCount: results.length,
        },
        results.map((item) =>
          item.fields?.length
            ? readSet(
                item.fields.map((field) => field.name),
                item.rows,
                options.maxRows,
                typeList(item.fields.map(mysqlTypeName)),
              )
            : writeSet(item.affectedRows),
        ),
      );
      return withMessages(summary, output.list());
    } catch (error) {
      const { code } = error as { code?: string };

      if (code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
        // A client-side timeout does not stop the query on the server;
        // kill it from another connection. The connection is no longer usable.
        await pool
          .query('KILL QUERY ?', [poolConnection.threadId])
          .catch(() => undefined);

        throw Object.assign(
          new Error(`Query timed out after ${options.timeoutMs} ms and was cancelled.`),
          { fatal: true },
        );
      }

      throw error;
    } finally {
      active = false;
    }
  }

  /**
   * Manual transaction session: with `autocommit = 0` every statement joins an
   * open transaction; a new one starts automatically after COMMIT/ROLLBACK.
   * Note: DDL (CREATE, ALTER, DROP…) commits implicitly in MySQL.
   */
  async openSession(connection: ConnectionProfile, password: string | null): Promise<DriverSession> {
    const pool = await this.getPool(connection, password);
    const poolConnection = await acquire(pool);

    try {
      await poolConnection.query('SET autocommit = 0');
    } catch (error) {
      poolConnection.destroy();
      throw error;
    }

    return {
      execute: (sql, parameters, options) =>
        this.runOn(pool, poolConnection, connection, sql, parameters, options, true),
      commit: async () => {
        await poolConnection.query('COMMIT');
      },
      rollback: async () => {
        await poolConnection.query('ROLLBACK');
      },
      // The caller has determined there are no changes (no write statement ran):
      // COMMIT releases the metadata locks held by reads. Otherwise an
      // open SELECT blocks other sessions' ALTER TABLE (and every query
      // queued behind it).
      endIfClean: async () => {
        await poolConnection.query('COMMIT');
      },
      close: async () => {
        try {
          await poolConnection.query('ROLLBACK');
          await poolConnection.query('SET autocommit = 1');
          if (connection.database) {
            await poolConnection.query(`USE ${this.dialect.quoteIdentifier(connection.database)}`);
          }
          poolConnection.release();
        } catch {
          poolConnection.destroy();
        }
      },
    };
  }

  async getSchemas(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DatabaseSchema[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.query(`
        SELECT
          SCHEMA_NAME AS name
        FROM information_schema.SCHEMATA
        WHERE SCHEMA_NAME NOT IN (
          'information_schema',
          'mysql',
          'performance_schema',
          'sys'
        )
        ORDER BY SCHEMA_NAME
      `);

      return rows as DatabaseSchema[];
    });
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT
            TABLE_NAME AS name,
            TABLE_SCHEMA AS \`schema\`,
            CASE
              WHEN TABLE_TYPE = 'VIEW' THEN 'view'
              ELSE 'table'
            END AS type
          FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ?
            AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
          ORDER BY TABLE_NAME
        `,
        [schema],
      );

      return rows as DatabaseTable[];
    });
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT
            c.COLUMN_NAME AS name,
            c.COLUMN_TYPE AS dataType,
            (c.IS_NULLABLE = 'YES') AS nullable,
            c.COLUMN_DEFAULT AS defaultValue,

            (c.COLUMN_KEY = 'PRI') AS isPrimaryKey,

            EXISTS (
              SELECT 1
              FROM information_schema.KEY_COLUMN_USAGE kcu
              WHERE kcu.TABLE_SCHEMA = c.TABLE_SCHEMA
                AND kcu.TABLE_NAME = c.TABLE_NAME
                AND kcu.COLUMN_NAME = c.COLUMN_NAME
                AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
            ) AS isForeignKey,

            c.ORDINAL_POSITION AS position,
            NULLIF(c.COLUMN_COMMENT, '') AS comment

          FROM information_schema.COLUMNS c

          WHERE c.TABLE_SCHEMA = ?
            AND c.TABLE_NAME = ?

          ORDER BY c.ORDINAL_POSITION
        `,
        [schema, table],
      );

      return (rows as Array<{
        name: string;
        dataType: string;
        nullable: number;
        defaultValue: string | null;
        isPrimaryKey: number;
        isForeignKey: number;
        position: number;
        comment: string | null;
      }>).map((row) => ({
        name: row.name,
        dataType: row.dataType,
        nullable: Boolean(row.nullable),
        defaultValue: row.defaultValue,
        isPrimaryKey: Boolean(row.isPrimaryKey),
        isForeignKey: Boolean(row.isForeignKey),
        position: Number(row.position),
        comment: row.comment ?? null,
      }));
    });
  }

  async getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.query(
        `
          SELECT
            TABLE_SCHEMA AS \`schema\`,
            TABLE_NAME AS \`table\`,
            COLUMN_NAME AS \`column\`
          FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA NOT IN (
            'information_schema',
            'mysql',
            'performance_schema',
            'sys'
          )
          ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
          LIMIT ?
        `,
        [maxColumns + 1],
      );

      return {
        defaultSchema: connection.database || null,
        ...groupCompletionRows(
          rows as Array<{ schema: string; table: string; column: string }>,
          maxColumns,
        ),
      };
    });
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS columnName
          FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
          ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX
        `,
        [schema, table],
      );

      const indexes = new Map<string, DatabaseIndex>();

      for (const row of rows as Array<{
        name: string;
        nonUnique: number | string;
        columnName: string | null;
      }>) {
        const index = indexes.get(row.name) ?? {
          name: row.name,
          columns: [],
          unique: Number(row.nonUnique) === 0,
          primary: row.name === 'PRIMARY',
        };

        index.columns.push(row.columnName ?? '(expression)');
        indexes.set(row.name, index);
      }

      return [...indexes.values()];
    });
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT
            CONSTRAINT_NAME AS name,
            TABLE_NAME AS tableName,
            COLUMN_NAME AS columnName,
            REFERENCED_TABLE_SCHEMA AS referencedSchema,
            REFERENCED_TABLE_NAME AS referencedTable,
            REFERENCED_COLUMN_NAME AS referencedColumn
          FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ?
            AND REFERENCED_TABLE_NAME IS NOT NULL
            AND (? IS NULL OR TABLE_NAME = ?)
          ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
        `,
        [schema, table ?? null, table ?? null],
      );

      const keys = new Map<string, DatabaseForeignKey>();

      for (const row of rows as Array<{
        name: string;
        tableName: string;
        columnName: string;
        referencedSchema: string;
        referencedTable: string;
        referencedColumn: string;
      }>) {
        const id = `${row.tableName}.${row.name}`;
        const key = keys.get(id) ?? {
          name: row.name,
          table: row.tableName,
          columns: [],
          referencedSchema: row.referencedSchema,
          referencedTable: row.referencedTable,
          referencedColumns: [],
        };

        key.columns.push(row.columnName);
        key.referencedColumns.push(row.referencedColumn);
        keys.set(id, key);
      }

      return [...keys.values()];
    });
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT
            TABLE_NAME AS tableName,
            COLUMN_NAME AS name,
            COLUMN_TYPE AS dataType,
            (IS_NULLABLE = 'YES') AS nullable,
            (COLUMN_KEY = 'PRI') AS isPrimaryKey
          FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ?
          ORDER BY TABLE_NAME, ORDINAL_POSITION
        `,
        [schema],
      );

      return (rows as Array<{
        tableName: string;
        name: string;
        dataType: string;
        nullable: number;
        isPrimaryKey: number;
      }>).map((row) => ({
        table: row.tableName,
        name: row.name,
        dataType: row.dataType,
        nullable: Boolean(Number(row.nullable)),
        isPrimaryKey: Boolean(Number(row.isPrimaryKey)),
        isForeignKey: false,
      }));
    });
  }

  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const quote = this.dialect.quoteIdentifier;

      try {
        const [rows] = await poolConnection.query(
          `SHOW CREATE TABLE ${quote(schema)}.${quote(table)}`,
        );
        const row = (rows as Array<Record<string, string>>)[0];

        return row?.['Create Table'] ?? row?.['Create View'] ?? null;
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_NO_SUCH_TABLE') return null;
        throw error;
      }
    });
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT
            ROUTINE_NAME AS name,
            ROUTINE_SCHEMA AS \`schema\`,
            LOWER(ROUTINE_TYPE) AS type,
            DTD_IDENTIFIER AS returnType
          FROM information_schema.ROUTINES
          WHERE ROUTINE_SCHEMA = ?
          ORDER BY ROUTINE_NAME
        `,
        [schema],
      );

      return (rows as Array<Omit<DatabaseRoutine, 'id' | 'arguments'>>).map(
        (row) => ({
          ...row,
          // MySQL has no overloading; the name is unique enough.
          id: `${row.type}:${row.name}`,
          arguments: null,
        }),
      );
    });
  }

  async getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const quote = this.dialect.quoteIdentifier;
      const kind = routine.type === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
      const [rows] = await poolConnection.query(
        `SHOW CREATE ${kind} ${quote(schema)}.${quote(routine.name)}`,
      );
      const row = (rows as Array<Record<string, string | null>>)[0];
      const definition = row?.[`Create ${kind === 'PROCEDURE' ? 'Procedure' : 'Function'}`];

      if (!definition) {
        throw new Error(
          'Routine definition is not available (it may require additional privileges).',
        );
      }

      return definition;
    });
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      const [rows] = await poolConnection.execute(
        `
          SELECT TRIGGER_NAME AS name, 'trigger' AS type, EVENT_OBJECT_TABLE AS tableName
          FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA = ?
          UNION ALL
          SELECT DISTINCT INDEX_NAME, 'index', TABLE_NAME
          FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ?
          ORDER BY 2, 1, 3
        `,
        [schema, schema],
      );

      return (rows as Array<{ name: string; type: DatabaseSchemaObject['type']; tableName: string }>).map(
        (row) => ({ name: row.name, schema, type: row.type, table: row.tableName }),
      );
    });
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    if (object.type === 'index') {
      const index = (await this.getIndexes(connection, password, schema, object.table ?? '')).find(
        (item) => item.name === object.name,
      );
      if (!index || !object.table) throw new Error(`Index ${object.name} not found.`);
      return buildIndexDdl(this.dialect, schema, object.table, index);
    }
    if (object.type !== 'trigger') throw new Error(`MySQL has no ${object.type} objects.`);

    return this.withConnection(connection, password, async (poolConnection) => {
      const quote = this.dialect.quoteIdentifier;
      const [rows] = await poolConnection.query(
        `SHOW CREATE TRIGGER ${quote(schema)}.${quote(object.name)}`,
      );
      const row = (rows as Array<Record<string, string>>)[0];
      const definition = row?.['SQL Original Statement'];

      if (!definition) throw new Error(`Trigger ${object.name} not found.`);

      return `${definition};`;
    });
  }

  async explain(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    schema?: string,
  ): Promise<ExplainResult> {
    // The pool is opened with `multipleStatements`; a single statement is
    // required so that a second statement appended to EXPLAIN cannot run.
    const statements = splitSqlSegments(sql).filter((part) => !isBlankSql(part));

    if (statements.length !== 1) {
      throw new Error('EXPLAIN supports exactly one statement.');
    }

    if (schema && schema !== connection.database) {
      // USE changes the connection, so the plan is taken on a separate, single-use connection.
      const pool = await this.getPool(connection, password);
      const poolConnection = await acquire(pool);

      try {
        await poolConnection.query(`USE ${this.dialect.quoteIdentifier(schema)}`);
        return await this.explainOn(poolConnection, statements[0]);
      } finally {
        poolConnection.destroy();
      }
    }

    return this.withConnection(connection, password, (poolConnection) =>
      this.explainOn(poolConnection, statements[0]),
    );
  }

  private async explainOn(poolConnection: PoolConnection, statement: string): Promise<ExplainResult> {
    const [rows] = await poolConnection.query({
      sql: `EXPLAIN FORMAT=JSON ${stripTrailingSemicolons(statement)}`,
      timeout: 30_000,
    });

    const raw = (rows as Array<Record<string, string>>)[0]?.EXPLAIN ?? '{}';

    return {
      nodes: [mysqlPlanToNode(JSON.parse(raw) as Record<string, unknown>)],
      raw: JSON.stringify(JSON.parse(raw), null, 2),
    };
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    return this.withConnection(connection, password, async (poolConnection) => {
      // Wait limits for row locks (InnoDB) and table metadata locks;
      // reset to the defaults before the connection returns to the pool.
      const seconds = Math.ceil(EDIT_LOCK_TIMEOUT_MS / 1000);
      await poolConnection.query(
        `SET SESSION innodb_lock_wait_timeout = ${seconds}, lock_wait_timeout = ${seconds}`,
      );
      await poolConnection.beginTransaction();

      try {
        const affected: number[] = [];

        for (const [index, statement] of statements.entries()) {
          const [result] = await poolConnection.query(
            statement.sql,
            statement.parameters as any[],
          );
          const count = isResultSetHeader(result) ? result.affectedRows : 0;
          assertAffectedRows(statement, count, index);
          affected.push(count);
        }

        await poolConnection.commit();
        return affected;
      } catch (error) {
        await poolConnection.rollback().catch(() => undefined);
        throw error;
      } finally {
        await poolConnection
          .query('SET SESSION innodb_lock_wait_timeout = DEFAULT, lock_wait_timeout = DEFAULT')
          .catch(() => undefined);
      }
    });
  }

  /** Connections with an open pool / handle. */
  openConnections(): string[] {
    return [...this.pools.openKeys(), ...this.monitorPools.openKeys()];
  }

  async release(connectionId: string): Promise<void> {
    await Promise.all([this.pools.release(connectionId), this.monitorPools.release(connectionId)]);
  }

  async releaseAll(): Promise<void> {
    await Promise.all([this.pools.releaseAll(), this.monitorPools.releaseAll()]);
  }
}
