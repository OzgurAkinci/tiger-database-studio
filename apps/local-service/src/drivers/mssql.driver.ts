
import { Logger } from '@nestjs/common';
import sql from 'mssql';
import type { config as MssqlConfig, IRecordSet } from 'mssql';

import { ConnectionProfile } from '../connections/connections.service';
import type { ActivityAction, ActivitySnapshot, ServerMessage } from '@tiger-database-studio/contracts';
import { type ActivityRow, integerId, MSSQL_ACTIVITY_SQL, mssqlActivity } from './activity';
import { ACQUIRE_TIMEOUT_MS, EDIT_LOCK_TIMEOUT_MS, POOL_SIZE } from './connection-limits';
import {
  DriverSession,
  assertAffectedRows,
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ExplainPlanNode,
  ExplainResult,
  groupCompletionRows,
  ParameterizedStatement,
  QueryOptions,
  QueryResult,
  SchemaColumnRow,
} from './database-driver.interface';
import { buildIndexDdl, buildSequenceDdl } from './ddl-builders';
import { describeSqlServerPasswordError, PasswordChangeError } from './password-change';
import { typeList } from './column-types';
import { readSet, withResultSets } from './result-sets';
import { attachMessages, ServerMessageCollector, withMessages } from './server-messages';
import { PoolRegistry } from './pool-registry';
import { mssqlDialect } from './sql-dialects';
import { qualifyTableNames } from './sql-qualify';

type Row = Record<string, unknown>;

/** Maps the SSL mode to tedious encryption settings. */
function encryption(mode: string): Pick<NonNullable<MssqlConfig['options']>, 'encrypt' | 'trustServerCertificate'> {
  switch (mode) {
    case 'disable':
      return { encrypt: false, trustServerCertificate: true };
    case 'verify-ca':
    case 'verify-full':
      return { encrypt: true, trustServerCertificate: false };
    case 'require':
    case 'prefer':
    default:
      return { encrypt: true, trustServerCertificate: true };
  }
}

/**
 * `mssql` returns multiple result sets; column order is taken from the
 * `columns` metadata (object key order is not reliable).
 */
export function recordsetColumns(recordset: IRecordSet<Row> | undefined): string[] {
  if (!recordset?.columns) return [];

  return Object.values(recordset.columns)
    .sort((a, b) => a.index - b.index)
    .map((column) => column.name);
}

/** Column types of a recordset (e.g. `nvarchar(50)`, `decimal(12,2)`), in column order. */
export function recordsetColumnTypes(recordset: IRecordSet<Row> | undefined): Array<string | null> | undefined {
  if (!recordset?.columns) return undefined;
  return typeList(
    Object.values(recordset.columns)
      .sort((a, b) => a.index - b.index)
      .map((column) => {
        const declaration = (column.type as { declaration?: string } | undefined)?.declaration;
        if (!declaration) return null;
        const { length, precision, scale } = column as { length?: number; precision?: number; scale?: number };
        if (/char|binary/.test(declaration) && length !== undefined) {
          // Lengths are in bytes for n-types in some driver versions; MAX is reported as a huge or negative value.
          const size = length < 0 || length > 8000 ? 'max' : declaration.startsWith('n') && length > 4000 ? length / 2 : length;
          return `${declaration}(${size})`;
        }
        if (/decimal|numeric/.test(declaration) && precision) return `${declaration}(${precision},${scale ?? 0})`;
        return declaration;
      }),
  );
}

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

/**
 * Date types without a time zone (date, datetime, datetime2, smalldatetime,
 * time) are converted to text as stored. The driver treats them as UTC and
 * returns a `Date`, which shifted the time when the UI converted it to local
 * time. datetimeoffset is an instant and stays a `Date`. The format is ISO 8601,
 * independent of SQL Server's language setting (and safe to write back).
 */
export function naiveDateText(value: Date, kind: 'date' | 'datetime' | 'time'): string {
  const date = `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
  const ms = value.getUTCMilliseconds();
  const time = `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}${
    ms ? `.${pad(ms, 3)}` : ''
  }`;
  return kind === 'date' ? date : kind === 'time' ? time : `${date}T${time}`;
}

export function naiveDates(recordset: IRecordSet<Row> | undefined): void {
  if (!recordset?.columns) return;
  const kinds = new Map<string, 'date' | 'datetime' | 'time'>();
  for (const column of Object.values(recordset.columns)) {
    const type = column.type as unknown;
    if (type === sql.Date) kinds.set(column.name, 'date');
    else if (type === sql.Time) kinds.set(column.name, 'time');
    else if (type === sql.DateTime || type === sql.DateTime2 || type === sql.SmallDateTime) {
      kinds.set(column.name, 'datetime');
    }
  }
  if (kinds.size === 0) return;
  for (const row of recordset) {
    for (const [name, kind] of kinds) {
      const value = row[name];
      if (value instanceof Date) row[name] = naiveDateText(value, kind);
    }
  }
}

interface ShowplanRow {
  NodeId: number;
  Parent: number;
  PhysicalOp: string | null;
  LogicalOp: string | null;
  Argument: string | null;
  StmtText: string;
  EstimateRows: number | null;
  TotalSubtreeCost: number | null;
  Type: string;
}

/** Converts SET SHOWPLAN_ALL rows (NodeId/Parent) into a tree. */
export function showplanToNodes(rows: ShowplanRow[]): ExplainPlanNode[] {
  const nodes = new Map<number, ExplainPlanNode>();
  const roots: ExplainPlanNode[] = [];
  let statement = 0;

  for (const row of rows) {
    // Each statement restarts its own NodeId sequence.
    if (row.Parent === 0 && !row.PhysicalOp) statement++;

    const node: ExplainPlanNode = {
      id: `${statement}:${row.NodeId}`,
      label: row.PhysicalOp
        ? row.LogicalOp && row.LogicalOp !== row.PhysicalOp
          ? `${row.PhysicalOp} (${row.LogicalOp})`
          : row.PhysicalOp
        : row.StmtText.trim().slice(0, 200),
      detail: row.PhysicalOp ? row.Argument : null,
      cost: row.TotalSubtreeCost,
      rows: row.EstimateRows,
      children: [],
    };

    nodes.set(row.NodeId, node);

    const parent = row.Parent ? nodes.get(row.Parent) : undefined;
    (parent?.children ?? roots).push(node);
  }

  return roots;
}

/** Informational message of a request (tedious `info` event). */
interface MssqlInfo {
  number?: number;
  class?: number;
  message?: string;
  procName?: string;
  lineNumber?: number;
}

/** PRINT (message number 0) is output; other informational messages keep their number. */
export function mssqlInfoMessage(info: MssqlInfo): ServerMessage {
  const print = !info.number;
  return {
    level: print ? 'output' : 'info',
    text: info.message ?? '',
    ...(!print && { code: String(info.number) }),
    ...(info.lineNumber ? { line: info.lineNumber } : {}),
    ...(info.procName ? { source: info.procName } : {}),
  };
}

export class MssqlDriver implements DatabaseDriver {
  private readonly logger = new Logger(MssqlDriver.name);

  readonly dialect = mssqlDialect;

  readonly supportsCancel = true;

  private readonly pools = new PoolRegistry<sql.ConnectionPool>((pool) => pool.close());

  private config(
    connection: ConnectionProfile,
    password: string | null,
    poolSize = POOL_SIZE,
  ): MssqlConfig {
    if (!connection.host || !connection.port || !connection.username) {
      throw new Error('Invalid SQL Server connection configuration.');
    }

    return {
      server: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.username,
      password: password ?? '',
      connectionTimeout: 10_000,
      // The query timeout is applied per request (see executeQuery).
      requestTimeout: 0,
      pool: {
        max: poolSize,
        min: 0,
        idleTimeoutMillis: 60_000,
        // Connection acquire limit while the pool is full.
        acquireTimeoutMillis: ACQUIRE_TIMEOUT_MS,
      },
      options: {
        ...encryption(connection.ssl_mode),
        appName: 'Tiger Database Studio',
      },
    };
  }

  private getPool(connection: ConnectionProfile, password: string | null) {
    return this.pools.get(connection, password, async () => {
      const pool = new sql.ConnectionPool(this.config(connection, password));

      pool.on('error', (error: Error) => {
        this.logger.warn(`SQL Server pool error (${connection.name}): ${error.message}`);
      });

      await pool.connect();
      return pool;
    });
  }

  /** Single-connection pool for the Activity Monitor (works even when the main pool is full). */
  private readonly monitorPools = new PoolRegistry<sql.ConnectionPool>((pool) => pool.close());

  private monitorPool(connection: ConnectionProfile, password: string | null) {
    return this.monitorPools.get(connection, password, async () => {
      const pool = new sql.ConnectionPool({ ...this.config(connection, password, 1), requestTimeout: 15_000 });
      pool.on('error', (error: Error) => {
        this.logger.warn(`SQL Server monitor error (${connection.name}): ${error.message}`);
      });
      await pool.connect();
      return pool;
    });
  }

  async changePassword(connection: ConnectionProfile, currentPassword: string, newPassword: string): Promise<void> {
    const login = connection.username ?? '';

    if (login.includes('\\')) {
      throw new PasswordChangeError({
        title: 'Windows login',
        message: `'${login}' is a Windows account; its password is managed by Windows or Active Directory, not by SQL Server.`,
        hint: 'Change it in Windows (Ctrl+Alt+Del → Change a password) or ask your administrator.',
        serverMessage: null,
        errorNumber: null,
      });
    }

    // A separate single connection with the typed password, which also verifies it.
    const pool = new sql.ConnectionPool(this.config(connection, currentPassword, 1));
    pool.on('error', () => undefined);

    try {
      await pool.connect();

      // Users of a contained database have their own password (ALTER USER);
      // everyone else changes the server login. authentication_type 2 = DATABASE.
      let principal: { login: string; user: string; contained: boolean } | undefined;
      try {
        [principal] = (
          await pool.request().query<{ login: string; user: string; contained: boolean }>(`
            SELECT SUSER_SNAME() AS login, USER_NAME() AS [user],
                   CAST(CASE WHEN dp.authentication_type = 2 THEN 1 ELSE 0 END AS bit) AS contained
            FROM sys.database_principals dp
            WHERE dp.principal_id = DATABASE_PRINCIPAL_ID()
          `)
        ).recordset;
      } catch {
        // Older servers without authentication_type: a server login.
      }

      // ALTER LOGIN/USER take no parameters, so the passwords are written as
      // literals. The statement is neither logged nor kept in the query history.
      const quote = this.dialect.quoteIdentifier;
      const literal = (value: string) => `N'${value.replace(/'/g, "''")}'`;
      const passwords = `WITH PASSWORD = ${literal(newPassword)} OLD_PASSWORD = ${literal(currentPassword)}`;
      const statement = principal?.contained
        ? `ALTER USER ${quote(principal.user)} ${passwords}`
        : `ALTER LOGIN ${quote(principal?.login || login)} ${passwords}`;

      await pool.request().batch(statement);
    } catch (error) {
      if (error instanceof PasswordChangeError) throw error;
      throw new PasswordChangeError(describeSqlServerPasswordError(error, login));
    } finally {
      await pool.close().catch(() => undefined);
    }
  }

  async getActivity(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot> {
    const pool = await this.monitorPool(connection, password);
    try {
      const result = await pool.request().query<ActivityRow>(MSSQL_ACTIVITY_SQL);
      return mssqlActivity(result.recordset ?? []);
    } catch (error) {
      if (/VIEW (SERVER|DATABASE) (PERFORMANCE )?STATE/i.test(String((error as Error)?.message))) {
        throw new Error(
          'Your login needs the VIEW SERVER STATE permission to list sessions (GRANT VIEW SERVER STATE TO <login>).',
        );
      }
      throw error;
    }
  }

  async activityAction(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void> {
    if (action === 'cancel') {
      throw new Error("SQL Server cannot cancel another session's query; terminate the session instead.");
    }
    const pool = await this.monitorPool(connection, password);
    await pool.request().batch(`KILL ${integerId(sessionId)}`);
  }

  private async query<T extends Row>(
    connection: ConnectionProfile,
    password: string | null,
    text: string,
    parameters: unknown[] = [],
  ): Promise<T[]> {
    const pool = await this.getPool(connection, password);
    const request = pool.request();

    parameters.forEach((value, index) => request.input(`p${index + 1}`, value));

    const result = await request.query<T>(text);
    return result.recordset ?? [];
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await this.query(connection, password, 'SELECT 1 AS ok');
  }

  async executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    text: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    const pool = await this.getPool(connection, password);
    return this.runRequest(connection, password, () => pool.request(), text, parameters, options, false);
  }

  /**
   * Runs the query in a request. In pool mode an open transaction is rolled back
   * before the connection returns to the pool; in session mode (manual transaction) it is not.
   */
  private async runRequest(
    connection: ConnectionProfile,
    password: string | null,
    newRequest: () => sql.Request,
    text: string,
    parameters: unknown[],
    options: QueryOptions,
    session: boolean,
  ): Promise<QueryResult> {
    // In SQL Server the default schema belongs to the user and cannot be changed
    // per session, so tables in the selected schema are qualified with its name.
    if (options.schema) {
      const tables = await this.getTables(connection, password, options.schema);
      text = qualifyTableNames(
        text,
        options.schema,
        tables.map((table) => table.name),
        this.dialect.quoteIdentifier,
      );
    }

    const request = newRequest();

    parameters.forEach((value, index) => request.input(`p${index + 1}`, value));

    // PRINT and informational RAISERROR (severity 10 or lower) arrive as info messages.
    const output = new ServerMessageCollector();
    request.on('info', (info: MssqlInfo) => output.add(mssqlInfoMessage(info)));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      request.cancel();
    }, options.timeoutMs);

    options.onCancelAvailable?.(async () => request.cancel());

    const startedAt = performance.now();

    try {
      // No open transaction may remain on a connection returned to the pool.
      const result = await request.query<Row>(
        session ? text : `${text}\n;IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;`,
      );

      const durationMs = Math.round(performance.now() - startedAt);
      const recordsets = (result.recordsets ?? []) as IRecordSet<Row>[];
      recordsets.forEach(naiveDates);
      const last = [...recordsets].reverse().find((set) => recordsetColumns(set).length > 0);
      const allRows = last ? [...last] : [];
      const rows = allRows.slice(0, options.maxRows);
      const affected = (result.rowsAffected ?? []).reduce((sum, count) => sum + count, 0);

      // Affected row counts (rowsAffected) do not map to statements, so only
      // result sets that return columns are listed.
      const summary = withResultSets(
        {
          columns: recordsetColumns(last),
          ...(last && { columnTypes: recordsetColumnTypes(last) }),
          rows,
          rowCount: last ? rows.length : affected,
          durationMs,
          truncated: allRows.length > rows.length,
          statementCount: Math.max(recordsets.length, result.rowsAffected?.length ?? 0) || 1,
        },
        recordsets
          .filter((set) => recordsetColumns(set).length > 0)
          .map((set) => readSet(recordsetColumns(set), [...set], options.maxRows, recordsetColumnTypes(set))),
      );
      return withMessages(summary, output.list());
    } catch (error) {
      const failure = timedOut
        ? new Error(`Query timed out after ${options.timeoutMs} ms and was cancelled.`)
        : error;
      attachMessages(failure, output.list());
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Manual transaction session (mssql Transaction). If the SQL itself commits, a
   * new transaction starts on the same connection; after a ROLLBACK or a
   * transaction the server rolled back (XACT_ABORT, "uncommittable"), the next
   * run opens a new transaction.
   */
  async openSession(connection: ConnectionProfile, password: string | null): Promise<DriverSession> {
    const pool = await this.getPool(connection, password);
    let tx: sql.Transaction | null = null;
    let aborted = false;

    const begin = async () => {
      const next = new sql.Transaction(pool);
      next.on('rollback', (wasAborted: boolean) => {
        if (wasAborted && tx === next) aborted = true;
      });
      tx = next;
      aborted = false;
      await next.begin();
    };

    const current = async (): Promise<sql.Transaction> => {
      if (!tx || aborted) await begin();
      return tx!;
    };

    await begin();

    return {
      execute: async (text, parameters, options) => {
        const transaction = await current();
        let failure: unknown = null;

        try {
          return await this.runRequest(
            connection,
            password,
            () => transaction.request(),
            text,
            parameters,
            options,
            true,
          );
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          if (!aborted) {
            const state = await transaction
              .request()
              .query<{ xact: number; count: number }>('SELECT XACT_STATE() AS xact, @@TRANCOUNT AS count')
              .then((result) => result.recordset[0])
              .catch(() => null);

            if (state?.xact === -1) {
              // Uncommittable transaction: roll back and open a new one.
              await transaction.rollback().catch(() => undefined);
              tx = null;
              if (failure && typeof failure === 'object') {
                Object.assign(failure, { transactionRolledBack: true });
              }
            } else if (state?.count === 0) {
              // The SQL committed by itself: continue on the same connection.
              await transaction.request().batch('BEGIN TRANSACTION').catch(() => undefined);
            }
          } else if (failure && typeof failure === 'object') {
            Object.assign(failure, { transactionRolledBack: true });
          }
        }
      },
      commit: async () => {
        const transaction = await current();
        await transaction.commit();
        tx = null;
        await begin();
      },
      rollback: async () => {
        const transaction = await current();
        await transaction.rollback();
        tx = null;
        await begin();
      },
      close: async () => {
        if (tx && !aborted) await tx.rollback().catch(() => undefined);
        tx = null;
      },
    };
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    return this.query<DatabaseSchema & Row>(
      connection,
      password,
      `
        SELECT s.name
        FROM sys.schemas s
        WHERE s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
          AND s.name NOT LIKE 'db[_]%'
        ORDER BY s.name
      `,
    );
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    return this.query<DatabaseTable & Row>(
      connection,
      password,
      `
        SELECT
          TABLE_NAME AS name,
          TABLE_SCHEMA AS [schema],
          CASE WHEN TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS type
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @p1
        ORDER BY TABLE_NAME
      `,
      [schema],
    );
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const rows = await this.query<Row>(
      connection,
      password,
      `
        SELECT
          c.COLUMN_NAME AS name,
          c.DATA_TYPE +
            CASE
              WHEN c.CHARACTER_MAXIMUM_LENGTH = -1 THEN '(max)'
              WHEN c.CHARACTER_MAXIMUM_LENGTH IS NOT NULL THEN '(' + CAST(c.CHARACTER_MAXIMUM_LENGTH AS varchar(10)) + ')'
              WHEN c.DATA_TYPE IN ('decimal', 'numeric') THEN '(' + CAST(c.NUMERIC_PRECISION AS varchar(10)) + ',' + CAST(c.NUMERIC_SCALE AS varchar(10)) + ')'
              ELSE ''
            END AS dataType,
          CASE WHEN c.IS_NULLABLE = 'YES' THEN 1 ELSE 0 END AS nullable,
          c.COLUMN_DEFAULT AS defaultValue,
          CASE WHEN EXISTS (
            SELECT 1
            FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
            JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
              ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA
            WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
              AND tc.TABLE_SCHEMA = c.TABLE_SCHEMA AND tc.TABLE_NAME = c.TABLE_NAME
              AND k.COLUMN_NAME = c.COLUMN_NAME
          ) THEN 1 ELSE 0 END AS isPrimaryKey,
          CASE WHEN EXISTS (
            SELECT 1
            FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
            JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
              ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA
            WHERE tc.CONSTRAINT_TYPE = 'FOREIGN KEY'
              AND tc.TABLE_SCHEMA = c.TABLE_SCHEMA AND tc.TABLE_NAME = c.TABLE_NAME
              AND k.COLUMN_NAME = c.COLUMN_NAME
          ) THEN 1 ELSE 0 END AS isForeignKey,
          c.ORDINAL_POSITION AS position,
          CAST((
            SELECT TOP 1 ep.value
            FROM sys.extended_properties ep
            WHERE ep.class = 1
              AND ep.name = 'MS_Description'
              AND ep.major_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
              AND ep.minor_id = COLUMNPROPERTY(ep.major_id, c.COLUMN_NAME, 'ColumnId')
          ) AS nvarchar(4000)) AS comment
        FROM INFORMATION_SCHEMA.COLUMNS c
        WHERE c.TABLE_SCHEMA = @p1 AND c.TABLE_NAME = @p2
        ORDER BY c.ORDINAL_POSITION
      `,
      [schema, table],
    );

    return rows.map((row) => ({
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: Boolean(row.nullable),
      defaultValue: (row.defaultValue as string | null) ?? null,
      isPrimaryKey: Boolean(row.isPrimaryKey),
      isForeignKey: Boolean(row.isForeignKey),
      position: Number(row.position),
      comment: (row.comment as string | null) ?? null,
    }));
  }

  async getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    const [current] = await this.query<{ name: string }>(
      connection,
      password,
      'SELECT SCHEMA_NAME() AS name',
    );
    const rows = await this.query<{ schema: string; table: string; column: string }>(
      connection,
      password,
      `
        SELECT TOP (@p1)
          TABLE_SCHEMA AS [schema], TABLE_NAME AS [table], COLUMN_NAME AS [column]
        FROM INFORMATION_SCHEMA.COLUMNS
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
      `,
      [maxColumns + 1],
    );

    return { defaultSchema: current?.name ?? 'dbo', ...groupCompletionRows(rows, maxColumns) };
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const rows = await this.query<{ name: string; unique: boolean; primary: boolean; column: string }>(
      connection,
      password,
      `
        SELECT i.name, i.is_unique AS [unique], i.is_primary_key AS [primary], c.name AS [column]
        FROM sys.indexes i
        JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = OBJECT_ID(QUOTENAME(@p1) + '.' + QUOTENAME(@p2))
          AND i.name IS NOT NULL AND ic.is_included_column = 0
        ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal
      `,
      [schema, table],
    );

    const indexes = new Map<string, DatabaseIndex>();

    for (const row of rows) {
      const index = indexes.get(row.name) ?? {
        name: row.name,
        columns: [],
        unique: Boolean(row.unique),
        primary: Boolean(row.primary),
      };
      index.columns.push(row.column);
      indexes.set(row.name, index);
    }

    return [...indexes.values()];
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    const rows = await this.query<{
      name: string;
      table: string;
      column: string;
      referencedSchema: string;
      referencedTable: string;
      referencedColumn: string;
    }>(
      connection,
      password,
      `
        SELECT
          fk.name,
          t.name AS [table],
          c.name AS [column],
          rs.name AS referencedSchema,
          rt.name AS referencedTable,
          rc.name AS referencedColumn
        FROM sys.foreign_keys fk
        JOIN sys.tables t ON t.object_id = fk.parent_object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
        JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
        JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
        JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
        JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE s.name = @p1 AND (@p2 IS NULL OR t.name = @p2)
        ORDER BY t.name, fk.name, fkc.constraint_column_id
      `,
      [schema, table ?? null],
    );

    const keys = new Map<string, DatabaseForeignKey>();

    for (const row of rows) {
      const id = `${row.table}.${row.name}`;
      const key = keys.get(id) ?? {
        name: row.name,
        table: row.table,
        columns: [],
        referencedSchema: row.referencedSchema,
        referencedTable: row.referencedTable,
        referencedColumns: [],
      };
      key.columns.push(row.column);
      key.referencedColumns.push(row.referencedColumn);
      keys.set(id, key);
    }

    return [...keys.values()];
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    const rows = await this.query<Row>(
      connection,
      password,
      `
        SELECT
          c.TABLE_NAME AS [table],
          c.COLUMN_NAME AS name,
          c.DATA_TYPE AS dataType,
          CASE WHEN c.IS_NULLABLE = 'YES' THEN 1 ELSE 0 END AS nullable,
          CASE WHEN k.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS isPrimaryKey
        FROM INFORMATION_SCHEMA.COLUMNS c
        LEFT JOIN (
          SELECT k.TABLE_NAME, k.COLUMN_NAME
          FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
          JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
            ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA
          WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @p1
        ) k ON k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME
        WHERE c.TABLE_SCHEMA = @p1
        ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION
      `,
      [schema],
    );

    return rows.map((row) => ({
      table: String(row.table),
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: Boolean(row.nullable),
      isPrimaryKey: Boolean(row.isPrimaryKey),
      isForeignKey: false,
    }));
  }

  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const quote = this.dialect.quoteIdentifier;
    const [object] = await this.query<{ type: string; definition: string | null }>(
      connection,
      password,
      `
        SELECT o.type, OBJECT_DEFINITION(o.object_id) AS definition
        FROM sys.objects o
        WHERE o.object_id = OBJECT_ID(QUOTENAME(@p1) + '.' + QUOTENAME(@p2))
      `,
      [schema, table],
    );

    if (!object) return null;

    // View: the definition is stored as is.
    if (object.type.trim() === 'V') return object.definition;

    // Table: SQL Server does not generate CREATE TABLE; it is built from columns and constraints.
    const [columns, indexes, foreignKeys] = await Promise.all([
      this.getColumns(connection, password, schema, table),
      this.getIndexes(connection, password, schema, table),
      this.getForeignKeys(connection, password, schema, table),
    ]);

    const lines = columns.map(
      (column) =>
        `  ${quote(column.name)} ${column.dataType}${column.nullable ? ' NULL' : ' NOT NULL'}${
          column.defaultValue ? ` DEFAULT ${column.defaultValue}` : ''
        }`,
    );

    for (const index of indexes) {
      if (index.primary) {
        lines.push(`  CONSTRAINT ${quote(index.name)} PRIMARY KEY (${index.columns.map(quote).join(', ')})`);
      }
    }

    for (const key of foreignKeys) {
      lines.push(
        `  CONSTRAINT ${quote(key.name)} FOREIGN KEY (${key.columns.map(quote).join(', ')}) REFERENCES ${quote(key.referencedSchema)}.${quote(key.referencedTable)} (${key.referencedColumns.map(quote).join(', ')})`,
      );
    }

    const tableRef = `${quote(schema)}.${quote(table)}`;
    const extraIndexes = indexes
      .filter((index) => !index.primary)
      .map(
        (index) =>
          `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${tableRef} (${index.columns.map(quote).join(', ')});`,
      );

    return [`CREATE TABLE ${tableRef} (\n${lines.join(',\n')}\n);`, ...extraIndexes].join('\n\n');
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    const rows = await this.query<{ id: number; name: string; type: string }>(
      connection,
      password,
      `
        SELECT o.object_id AS id, o.name, o.type
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE s.name = @p1 AND o.type IN ('P', 'FN', 'IF', 'TF') AND o.is_ms_shipped = 0
        ORDER BY o.name
      `,
      [schema],
    );

    return rows.map((row) => ({
      id: String(row.id),
      name: row.name,
      schema,
      type: row.type.trim() === 'P' ? 'procedure' : 'function',
      arguments: null,
      returnType: null,
    }));
  }

  async getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string> {
    const [row] = await this.query<{ definition: string | null }>(
      connection,
      password,
      `
        SELECT OBJECT_DEFINITION(o.object_id) AS definition
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE o.object_id = TRY_CAST(@p1 AS int) AND s.name = @p2
      `,
      [routine.id, schema],
    );

    if (!row?.definition) {
      throw new Error('Routine definition is not available (it may be encrypted or require permissions).');
    }

    return row.definition;
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const rows = await this.query<{ name: string; type: string; table: string | null }>(
      connection,
      password,
      `
        SELECT o.name, CASE o.type WHEN 'SO' THEN 'sequence' WHEN 'SN' THEN 'synonym' ELSE 'trigger' END AS type,
               CASE WHEN o.type = 'TR' THEN OBJECT_NAME(o.parent_object_id)
                    WHEN o.type = 'SN' THEN sn.base_object_name END AS [table]
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        LEFT JOIN sys.synonyms sn ON sn.object_id = o.object_id
        WHERE s.name = @p1 AND o.type IN ('SO', 'SN', 'TR') AND o.is_ms_shipped = 0
        UNION ALL
        SELECT i.name, 'index', t.name
        FROM sys.indexes i
        JOIN sys.tables t ON t.object_id = i.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = @p1 AND i.name IS NOT NULL AND t.is_ms_shipped = 0
        ORDER BY 2, 1
      `,
      [schema],
    );

    return rows.map((row) => ({
      name: row.name,
      schema,
      type: row.type as DatabaseSchemaObject['type'],
      table: row.table,
    }));
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    const quote = this.dialect.quoteIdentifier;
    const name = `${quote(schema)}.${quote(object.name)}`;

    if (object.type === 'sequence') {
      const [row] = await this.query<{
        type: string;
        start: unknown;
        increment: unknown;
        min: unknown;
        max: unknown;
        cycle: boolean;
        cached: boolean;
        cache: number | null;
      }>(
        connection,
        password,
        `
          SELECT TYPE_NAME(sq.user_type_id) AS type, sq.start_value AS start, sq.increment, sq.minimum_value AS min,
                 sq.maximum_value AS max, sq.is_cycling AS cycle, sq.is_cached AS cached, sq.cache_size AS cache
          FROM sys.sequences sq
          JOIN sys.schemas s ON s.schema_id = sq.schema_id
          WHERE s.name = @p1 AND sq.name = @p2
        `,
        [schema, object.name],
      );
      if (!row) throw new Error(`Sequence ${name} not found.`);

      return buildSequenceDdl(this.dialect, schema, object.name, {
        dataType: row.type,
        start: row.start,
        increment: row.increment,
        minValue: row.min,
        maxValue: row.max,
        cycle: row.cycle,
        // 1 renders NO CACHE; NULL cache_size on a cached sequence means the default size.
        cache: row.cached ? row.cache : 1,
      });
    }

    if (object.type === 'index') {
      const index = object.table
        ? (await this.getIndexes(connection, password, schema, object.table)).find((item) => item.name === object.name)
        : undefined;
      if (!index || !object.table) throw new Error(`Index ${object.name} not found.`);
      return buildIndexDdl(this.dialect, schema, object.table, index);
    }

    if (object.type === 'synonym') {
      const [row] = await this.query<{ target: string }>(
        connection,
        password,
        `
          SELECT sn.base_object_name AS target
          FROM sys.synonyms sn
          JOIN sys.schemas s ON s.schema_id = sn.schema_id
          WHERE s.name = @p1 AND sn.name = @p2
        `,
        [schema, object.name],
      );
      if (!row) throw new Error(`Synonym ${name} not found.`);

      return `CREATE SYNONYM ${name} FOR ${row.target};`;
    }

    const [row] = await this.query<{ definition: string | null }>(
      connection,
      password,
      'SELECT OBJECT_DEFINITION(OBJECT_ID(@p1)) AS definition',
      [name],
    );
    if (!row?.definition) {
      throw new Error('Trigger definition is not available (it may be encrypted or require permissions).');
    }

    return row.definition;
  }

  async explain(
    connection: ConnectionProfile,
    password: string | null,
    text: string,
    schema?: string,
  ): Promise<ExplainResult> {
    if (schema) {
      const tables = await this.getTables(connection, password, schema);
      text = qualifyTableNames(
        text,
        schema,
        tables.map((table) => table.name),
        this.dialect.quoteIdentifier,
      );
    }

    // SHOWPLAN is a session setting; all requests must run on the same connection.
    // With SHOWPLAN on, statements are NOT executed; only their plans are returned.
    const pool = new sql.ConnectionPool(this.config(connection, password, 1));

    try {
      await pool.connect();
      await pool.request().batch('SET SHOWPLAN_ALL ON');

      const result = await pool.request().batch<ShowplanRow>(text);
      const rows = ((result.recordsets ?? []) as IRecordSet<ShowplanRow>[]).flatMap((set) => [...set]);

      return {
        nodes: showplanToNodes(rows),
        raw: rows
          .map((row) => `${'  '.repeat(Math.max(0, row.Parent ? 1 : 0))}${row.StmtText}`)
          .join('\n'),
      };
    } finally {
      await pool.close().catch(() => undefined);
    }
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    const pool = await this.getPool(connection, password);
    const transaction = new sql.Transaction(pool);

    await transaction.begin();
    // Do not wait forever for a locked row; reset before the connection returns to the pool.
    const lockTimeout = (value: number) => new sql.Request(transaction).batch(`SET LOCK_TIMEOUT ${value}`);

    try {
      await lockTimeout(EDIT_LOCK_TIMEOUT_MS);
      const affected: number[] = [];

      for (const [index, statement] of statements.entries()) {
        const request = new sql.Request(transaction);
        statement.parameters.forEach((value, position) =>
          request.input(`p${position + 1}`, value),
        );

        const result = await request.query(statement.sql);
        const count = (result.rowsAffected ?? []).reduce((sum, value) => sum + value, 0);

        assertAffectedRows(statement, count, index);
        affected.push(count);
      }

      await lockTimeout(-1);
      await transaction.commit();
      return affected;
    } catch (error) {
      await lockTimeout(-1).catch(() => undefined);
      await transaction.rollback().catch(() => undefined);
      throw error;
    }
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
