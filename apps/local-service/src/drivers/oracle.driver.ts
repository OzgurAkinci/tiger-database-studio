
import { Logger } from '@nestjs/common';
import oracledb from 'oracledb';
import type { Connection, Pool } from 'oracledb';
import { randomBytes } from 'node:crypto';

import { ConnectionProfile } from '../connections/connections.service';
import type { ActivityAction, ActivitySnapshot } from '@tiger-database-studio/contracts';
import { type ActivityRow, ORACLE_ACTIVITY_SQL, oracleActivity, oracleSessionId } from './activity';
import { ACQUIRE_TIMEOUT_MS, EDIT_STATEMENT_TIMEOUT_MS, POOL_SIZE } from './connection-limits';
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
import { buildIndexDdl, buildSequenceDdl, buildTableDdl } from './ddl-builders';
import { formatDdl } from './ddl-format';
import { describeOraclePasswordError, PasswordChangeError } from './password-change';
import type { ResultSet } from '@tiger-database-studio/contracts';
import { typeList } from './column-types';
import { readSet, withResultSets, writeSet } from './result-sets';
import { attachMessages, ServerMessageCollector, withMessages } from './server-messages';
import { PoolRegistry } from './pool-registry';
import { oracleDialect } from './sql-dialects';
import { splitOracleScript, stripTrailingSemicolons } from './sql-splitter';

type Row = Record<string, unknown>;

// Return CLOB/NCLOB columns as text instead of streams (Lob).
oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB];

/** After a timeout the connection is unusable and is not returned to the pool. */
const CALL_TIMEOUT = /DPI-1067|NJS-123|call timeout/i;

/**
 * Reads up to `:max` DBMS_OUTPUT lines as one newline-separated CLOB, then
 * turns DBMS_OUTPUT off so a pooled connection does not keep buffering.
 * `:more` is 1 when lines were left unread.
 */
const READ_OUTPUT_SQL = `DECLARE
  l_line VARCHAR2(32767);
  l_status INTEGER;
  l_count PLS_INTEGER := 0;
  l_text CLOB;
BEGIN
  :more := 0;
  LOOP
    DBMS_OUTPUT.GET_LINE(l_line, l_status);
    EXIT WHEN l_status <> 0;
    IF l_count >= :max THEN
      :more := 1;
      EXIT;
    END IF;
    l_text := l_text || l_line || CHR(10);
    l_count := l_count + 1;
  END LOOP;
  DBMS_OUTPUT.DISABLE;
  :text := l_text;
END;`;

/** Turns DBMS_OUTPUT on for a run; false if the package cannot be used. */
async function enableOutput(conn: oracledb.Connection): Promise<boolean> {
  try {
    await conn.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;');
    return true;
  } catch {
    return false;
  }
}

/** Moves the DBMS_OUTPUT lines of the run into `output`. Never throws. */
async function readOutput(conn: oracledb.Connection, output: ServerMessageCollector): Promise<void> {
  try {
    const result = await conn.execute<unknown>(READ_OUTPUT_SQL, {
      more: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      max: { dir: oracledb.BIND_IN, type: oracledb.NUMBER, val: Math.max(0, output.room) },
      text: { dir: oracledb.BIND_OUT, type: oracledb.CLOB },
    });
    const binds = result.outBinds as { more: number | null; text: oracledb.Lob | null };
    if (binds.text) {
      const text = String(await binds.text.getData());
      binds.text.destroy();
      for (const line of text.replace(/\n$/, '').split('\n')) output.add({ level: 'output', text: line });
    }
    if (binds.more) output.markCut();
  } catch {
    // Output is best effort: the query result matters more.
  }
}

/**
 * Easy Connect string: `[tcps://]host:port/service?…`.
 * `database` is the service name (e.g. FREEPDB1, ORCLPDB1).
 */
export function oracleConnectString(connection: ConnectionProfile): string {
  const secure = ['require', 'verify-ca', 'verify-full'].includes(connection.ssl_mode);
  const params = ['connect_timeout=10'];

  if (secure) {
    params.push(`ssl_server_dn_match=${connection.ssl_mode === 'verify-full' ? 'true' : 'false'}`);
  }

  return `${secure ? 'tcps://' : ''}${connection.host}:${connection.port}/${connection.database}?${params.join('&')}`;
}

interface PlanRow {
  id: number;
  parentId: number | null;
  operation: string;
  options: string | null;
  objectName: string | null;
  cost: number | null;
  cardinality: number | null;
  accessPredicates: string | null;
  filterPredicates: string | null;
}

/** Converts PLAN_TABLE rows (ID/PARENT_ID) into a tree. */
export function planRowsToNodes(rows: PlanRow[]): ExplainPlanNode[] {
  const nodes = new Map<number, ExplainPlanNode>();
  const roots: ExplainPlanNode[] = [];

  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const label = [row.operation, row.options].filter(Boolean).join(' ');
    const details = [
      row.accessPredicates ? `access: ${row.accessPredicates}` : null,
      row.filterPredicates ? `filter: ${row.filterPredicates}` : null,
    ].filter(Boolean);

    const node: ExplainPlanNode = {
      id: String(row.id),
      label: row.objectName ? `${label} ${row.objectName}` : label,
      detail: details.length ? details.join(' · ') : null,
      cost: row.cost,
      rows: row.cardinality,
      children: [],
    };

    nodes.set(row.id, node);

    const parent = row.parentId !== null ? nodes.get(row.parentId) : undefined;

    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  return roots;
}

/** Result column type from oracledb metadata (e.g. `VARCHAR2(30)`, `NUMBER(10,2)`). */
function oracleTypeName(column: { dbTypeName?: string; byteSize?: number; precision?: number; scale?: number }): string | null {
  const name = column.dbTypeName;
  if (!name) return null;
  if (/^(N?VARCHAR2|N?CHAR|RAW)$/.test(name) && column.byteSize) return `${name}(${column.byteSize})`;
  if (name === 'NUMBER' && column.precision) {
    return column.scale ? `NUMBER(${column.precision},${column.scale})` : `NUMBER(${column.precision})`;
  }
  return name;
}

export class OracleDriver implements DatabaseDriver {
  private readonly logger = new Logger(OracleDriver.name);

  readonly dialect = oracleDialect;

  readonly supportsCancel = true;

  private readonly pools = new PoolRegistry<Pool>((pool) => pool.close(0));

  private getPool(connection: ConnectionProfile, password: string | null) {
    return this.pools.get(connection, password, () => this.createPool(connection, password, POOL_SIZE));
  }

  private async createPool(connection: ConnectionProfile, password: string | null, size: number) {
    if (!connection.host || !connection.port || !connection.username) {
      throw new Error('Invalid Oracle connection configuration.');
    }

    const pool = await oracledb.createPool({
      user: connection.username,
      password: password ?? '',
      connectString: oracleConnectString(connection),
      poolMin: 0,
      poolMax: size,
      poolIncrement: 1,
      poolTimeout: 60,
      // Connection acquire limit while the pool is full (default 60 s).
      queueTimeout: ACQUIRE_TIMEOUT_MS,
    });

    // Validate the connection details when the pool is created.
    const probe = await pool.getConnection();
    await probe.close();

    return pool;
  }

  async changePassword(connection: ConnectionProfile, currentPassword: string, newPassword: string): Promise<void> {
    const user = connection.username ?? '';
    const attributes = { user, password: currentPassword, connectString: oracleConnectString(connection) };
    let conn: Connection | null = null;

    try {
      try {
        // A separate connection with the typed password, which also verifies it.
        conn = await oracledb.getConnection(attributes);
      } catch (error) {
        // ORA-28001: the password has expired; Oracle allows changing it while signing in.
        if ((error as { errorNum?: number }).errorNum !== 28001) throw error;
        conn = await oracledb.getConnection({ ...attributes, newPassword });
        return;
      }

      // The driver's password change call: no SQL text with the passwords in it.
      await conn.changePassword(user, currentPassword, newPassword);
    } catch (error) {
      throw new PasswordChangeError(describeOraclePasswordError(error, user));
    } finally {
      await conn?.close().catch(() => undefined);
    }
  }

  /** Single-connection pool for the Activity Monitor (works even when the main pool is full). */
  private readonly monitorPools = new PoolRegistry<Pool>((pool) => pool.close(0));

  private async withMonitor<T>(
    connection: ConnectionProfile,
    password: string | null,
    work: (conn: Connection) => Promise<T>,
  ): Promise<T> {
    const pool = await this.monitorPools.get(connection, password, () => this.createPool(connection, password, 1));
    const conn = await pool.getConnection();
    conn.callTimeout = 15_000;
    try {
      return await work(conn);
    } catch (error) {
      const message = String((error as Error)?.message);
      if (/ORA-00942/.test(message)) {
        throw new Error(
          'Your user cannot read V$SESSION. Grant SELECT_CATALOG_ROLE (or SELECT on V_$SESSION, V_$SQL and V_$TRANSACTION).',
        );
      }
      if (/ORA-01031/.test(message)) {
        throw new Error('Your user needs the ALTER SYSTEM privilege to cancel queries or end sessions.');
      }
      throw error;
    } finally {
      conn.callTimeout = 0;
      await conn.close().catch(() => undefined);
    }
  }

  async getActivity(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot> {
    return this.withMonitor(connection, password, async (conn) => {
      const result = await conn.execute<ActivityRow>(ORACLE_ACTIVITY_SQL, {}, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      });
      return oracleActivity(result.rows ?? []);
    });
  }

  async activityAction(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void> {
    const id = oracleSessionId(sessionId);
    await this.withMonitor(connection, password, (conn) =>
      conn.execute(
        action === 'cancel' ? `ALTER SYSTEM CANCEL SQL '${id}'` : `ALTER SYSTEM KILL SESSION '${id}' IMMEDIATE`,
      ),
    );
  }

  private async withConnection<T>(
    connection: ConnectionProfile,
    password: string | null,
    work: (conn: Connection) => Promise<T>,
  ): Promise<T> {
    const pool = await this.getPool(connection, password);
    const conn = await pool.getConnection();

    try {
      return await work(conn);
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  /** Metadata queries: named binds, rows as objects. */
  private rows<T extends Row>(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    binds: Record<string, unknown> = {},
  ): Promise<T[]> {
    return this.withConnection(connection, password, async (conn) => {
      const result = await conn.execute<T>(sql, binds as oracledb.BindParameters, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      });
      return result.rows ?? [];
    });
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await this.rows(connection, password, 'SELECT 1 AS "ok" FROM DUAL');
  }

  async executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    const statements = this.statementsOf(sql, parameters);
    const pool = await this.getPool(connection, password);
    const conn = await pool.getConnection();
    let drop = false;

    // The default schema is a session setting; restored before the connection returns to the pool.
    let originalSchema: string | null = null;

    try {
      if (options.schema) {
        originalSchema = await this.currentSchema(conn, connection);
        await this.setSchema(conn, options.schema);
      }
      return await this.runOn(conn, statements, parameters, options, false);
    } catch (error) {
      if ((error as { fatal?: boolean }).fatal) drop = true;
      throw error;
    } finally {
      if (!drop && originalSchema) {
        await this.setSchema(conn, originalSchema).catch(() => {
          drop = true;
        });
      }

      if (drop) {
        await conn.close({ drop: true }).catch(() => undefined);
      } else {
        await conn.rollback().catch(() => undefined);
        await conn.close().catch(() => undefined);
      }
    }
  }

  private statementsOf(sql: string, parameters: unknown[]): string[] {
    const statements = splitOracleScript(sql);

    if (statements.length === 0) {
      throw new Error('SQL query cannot be empty.');
    }

    if (parameters.length > 0 && statements.length > 1) {
      throw new Error('Parameters can only be used with a single statement.');
    }

    return statements;
  }

  private async currentSchema(conn: oracledb.Connection, connection: ConnectionProfile) {
    const current = await conn.execute<[string]>(
      "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL",
    );
    return current.rows?.[0]?.[0] ?? connection.username ?? null;
  }

  private async setSchema(conn: oracledb.Connection, schema: string) {
    await conn.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${this.dialect.quoteIdentifier(schema)}`);
  }

  /**
   * Runs the statements in order and collects their DBMS_OUTPUT. A timeout
   * leaves the connection unusable, so it is thrown with `fatal: true`.
   */
  private async runOn(
    conn: oracledb.Connection,
    statements: string[],
    parameters: unknown[],
    options: QueryOptions,
    session: boolean,
  ): Promise<QueryResult> {
    // DBMS_OUTPUT lines are collected after the statements, on success and failure.
    const enabled = await enableOutput(conn);
    const output = new ServerMessageCollector();
    try {
      const result = await this.runStatements(conn, statements, parameters, options, session);
      if (enabled) await readOutput(conn, output);
      return withMessages(result, output.list());
    } catch (error) {
      // After a timeout the connection is unusable and is dropped.
      if (enabled && !(error as { fatal?: boolean }).fatal) {
        await readOutput(conn, output);
        attachMessages(error, output.list());
      }
      throw error;
    }
  }

  private async runStatements(
    conn: oracledb.Connection,
    statements: string[],
    parameters: unknown[],
    options: QueryOptions,
    session: boolean,
  ): Promise<QueryResult> {
    conn.callTimeout = options.timeoutMs;

    let active = true;

    options.onCancelAvailable?.(async () => {
      if (active) await conn.break();
    });

    const startedAt = performance.now();

    try {
      let last: QueryResult | null = null;
      let affectedTotal = 0;
      const sets: ResultSet[] = [];

      for (const statement of statements) {
        const result = await conn
          .execute<Row>(statement, parameters as oracledb.BindParameters, {
            outFormat: oracledb.OUT_FORMAT_OBJECT,
            // In auto-commit mode each statement is persisted on its own (consistent with
            // other databases); in a manual transaction a commit is awaited.
            autoCommit: !session,
            // Rows beyond the limit are never fetched from the database.
            maxRows: options.maxRows + 1,
          })
          .catch((error: unknown) => {
            // The error position (offset) is relative to this statement.
            if (error && typeof error === 'object') Object.assign(error, { statement });
            throw error;
          });

        if (result.metaData) {
          const allRows = result.rows ?? [];
          const rows = allRows.slice(0, options.maxRows);
          sets.push(
            readSet(
              result.metaData.map((column) => column.name),
              allRows,
              options.maxRows,
              typeList(result.metaData.map(oracleTypeName)),
            ),
          );

          last = {
            columns: result.metaData.map((column) => column.name),
            columnTypes: typeList(result.metaData.map(oracleTypeName)),
            rows,
            rowCount: rows.length,
            durationMs: 0,
            truncated: allRows.length > rows.length,
            statementCount: statements.length,
          };
        } else {
          affectedTotal += result.rowsAffected ?? 0;
          sets.push(writeSet(result.rowsAffected ?? 0));

          // Keep the read result if there is one; otherwise show the total affected rows.
          if (last && last.columns.length > 0) continue;

          last = {
            columns: [],
            rows: [],
            rowCount: affectedTotal,
            durationMs: 0,
            truncated: false,
            statementCount: statements.length,
          };
        }
      }

      return withResultSets(
        { ...last!, durationMs: Math.round(performance.now() - startedAt) },
        sets,
      );
    } catch (error) {
      if (CALL_TIMEOUT.test(String((error as Error)?.message))) {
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
   * Manual transaction session: statements run without autoCommit and are not
   * persisted until COMMIT or ROLLBACK. DDL commits implicitly in Oracle.
   */
  async openSession(connection: ConnectionProfile, password: string | null): Promise<DriverSession> {
    const pool = await this.getPool(connection, password);
    const conn = await pool.getConnection();
    let baseSchema: string | null;

    try {
      baseSchema = await this.currentSchema(conn, connection);
    } catch (error) {
      await conn.close({ drop: true }).catch(() => undefined);
      throw error;
    }

    return {
      execute: async (sql, parameters, options) => {
        const statements = this.statementsOf(sql, parameters);
        const schema = options.schema ?? baseSchema;
        if (schema) await this.setSchema(conn, schema);
        return this.runOn(conn, statements, parameters, options, true);
      },
      commit: () => conn.commit(),
      rollback: () => conn.rollback(),
      close: async () => {
        try {
          await conn.rollback();
          if (baseSchema) await this.setSchema(conn, baseSchema);
          await conn.close();
        } catch {
          await conn.close({ drop: true }).catch(() => undefined);
        }
      },
    };
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    return this.rows<DatabaseSchema & Row>(
      connection,
      password,
      `
        SELECT u.username AS "name"
        FROM all_users u
        WHERE u.oracle_maintained = 'N'
          AND (
            u.username = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')
            OR EXISTS (SELECT 1 FROM all_objects o WHERE o.owner = u.username)
          )
        ORDER BY u.username
      `,
    );
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    const rows = await this.rows<{ name: string; type: 'table' | 'view' }>(
      connection,
      password,
      `
        SELECT table_name AS "name", 'table' AS "type"
        FROM all_tables WHERE owner = :owner AND nested = 'NO' AND secondary = 'N'
        UNION ALL
        SELECT view_name AS "name", 'view' AS "type"
        FROM all_views WHERE owner = :owner
        ORDER BY 1
      `,
      { owner: schema },
    );

    return rows.map((row) => ({ name: row.name, schema, type: row.type }));
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const rows = await this.rows<Row>(
      connection,
      password,
      `
        SELECT
          c.column_name AS "name",
          c.data_type ||
            CASE
              WHEN c.data_type IN ('VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'RAW') THEN '(' || c.char_length || ')'
              WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL THEN '(' || c.data_precision || ',' || NVL(c.data_scale, 0) || ')'
              ELSE ''
            END AS "dataType",
          c.nullable AS "nullable",
          c.data_default AS "defaultValue",
          c.column_id AS "position",
          CASE WHEN EXISTS (
            SELECT 1 FROM all_constraints k
            JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
            WHERE k.constraint_type = 'P' AND k.owner = c.owner AND k.table_name = c.table_name
              AND kc.column_name = c.column_name
          ) THEN 1 ELSE 0 END AS "isPrimaryKey",
          CASE WHEN EXISTS (
            SELECT 1 FROM all_constraints k
            JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
            WHERE k.constraint_type = 'R' AND k.owner = c.owner AND k.table_name = c.table_name
              AND kc.column_name = c.column_name
          ) THEN 1 ELSE 0 END AS "isForeignKey",
          (
            SELECT cc.comments FROM all_col_comments cc
            WHERE cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
          ) AS "comment"
        FROM all_tab_columns c
        WHERE c.owner = :owner AND c.table_name = :tbl
        ORDER BY c.column_id
      `,
      { owner: schema, tbl: table },
    );

    return rows.map((row) => ({
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: row.nullable === 'Y',
      // DATA_DEFAULT (LONG) usually carries trailing whitespace/newlines.
      defaultValue: typeof row.defaultValue === 'string' ? row.defaultValue.trim() || null : null,
      isPrimaryKey: Number(row.isPrimaryKey) === 1,
      isForeignKey: Number(row.isForeignKey) === 1,
      position: Number(row.position),
      comment: typeof row.comment === 'string' && row.comment ? row.comment : null,
    }));
  }

  async getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    const [current] = await this.rows<{ name: string }>(
      connection,
      password,
      `SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS "name" FROM DUAL`,
    );

    const rows = await this.rows<{ schema: string; table: string; column: string }>(
      connection,
      password,
      `
        SELECT owner AS "schema", table_name AS "table", column_name AS "column"
        FROM all_tab_columns
        WHERE owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N')
        ORDER BY owner, table_name, column_id
        FETCH FIRST :n ROWS ONLY
      `,
      { n: maxColumns + 1 },
    );

    return { defaultSchema: current?.name ?? null, ...groupCompletionRows(rows, maxColumns) };
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const rows = await this.rows<{ name: string; uniqueness: string; column: string; isPrimary: number }>(
      connection,
      password,
      `
        SELECT
          i.index_name AS "name",
          i.uniqueness AS "uniqueness",
          c.column_name AS "column",
          CASE WHEN EXISTS (
            SELECT 1 FROM all_constraints k
            WHERE k.owner = i.table_owner AND k.table_name = i.table_name
              AND k.constraint_type = 'P' AND k.index_name = i.index_name
          ) THEN 1 ELSE 0 END AS "isPrimary"
        FROM all_indexes i
        JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
        WHERE i.table_owner = :owner AND i.table_name = :tbl
        ORDER BY 4 DESC, i.index_name, c.column_position
      `,
      { owner: schema, tbl: table },
    );

    const indexes = new Map<string, DatabaseIndex>();

    for (const row of rows) {
      const index = indexes.get(row.name) ?? {
        name: row.name,
        columns: [],
        unique: row.uniqueness === 'UNIQUE',
        primary: Number(row.isPrimary) === 1,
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
    const rows = await this.rows<{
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
          c.constraint_name AS "name",
          c.table_name AS "table",
          cc.column_name AS "column",
          r.owner AS "referencedSchema",
          r.table_name AS "referencedTable",
          rc.column_name AS "referencedColumn"
        FROM all_constraints c
        JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
        JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
        JOIN all_cons_columns rc
          ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = cc.position
        WHERE c.constraint_type = 'R'
          AND c.owner = :owner
          AND (:tbl IS NULL OR c.table_name = :tbl)
        ORDER BY c.table_name, c.constraint_name, cc.position
      `,
      { owner: schema, tbl: table ?? null },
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
    const rows = await this.rows<Row>(
      connection,
      password,
      `
        SELECT
          c.table_name AS "table",
          c.column_name AS "name",
          c.data_type AS "dataType",
          c.nullable AS "nullable",
          CASE WHEN pk.column_name IS NULL THEN 0 ELSE 1 END AS "isPrimaryKey"
        FROM all_tab_columns c
        LEFT JOIN (
          SELECT kc.table_name, kc.column_name
          FROM all_constraints k
          JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
          WHERE k.constraint_type = 'P' AND k.owner = :owner
        ) pk ON pk.table_name = c.table_name AND pk.column_name = c.column_name
        WHERE c.owner = :owner
        ORDER BY c.table_name, c.column_id
      `,
      { owner: schema },
    );

    return rows.map((row) => ({
      table: String(row.table),
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: row.nullable === 'Y',
      isPrimaryKey: Number(row.isPrimaryKey) === 1,
      isForeignKey: false,
    }));
  }

  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const [object] = await this.rows<{ type: string }>(
      connection,
      password,
      `SELECT object_type AS "type" FROM all_objects
       WHERE owner = :owner AND object_name = :name AND object_type IN ('TABLE', 'VIEW')`,
      { owner: schema, name: table },
    );

    if (!object) return null;

    try {
      return await this.withConnection(connection, password, async (conn) => {
        const ddl = await this.metadataDdl(conn, object.type, table, schema);
        if (object.type !== 'TABLE') return ddl;

        // GET_DDL covers the table with its constraints; indexes are separate objects.
        const indexes = await this.dependentDdl(conn, 'INDEX', table, schema);
        return [ddl, indexes].filter(Boolean).join('\n\n');
      });
    } catch (error) {
      // DBMS_METADATA needs privileges for other schemas' objects; build from the catalog.
      this.logger.debug(`DBMS_METADATA failed for ${schema}.${table}: ${String(error)}`);

      if (object.type === 'VIEW') return null;

      const [columns, indexes, foreignKeys] = await Promise.all([
        this.getColumns(connection, password, schema, table),
        this.getIndexes(connection, password, schema, table),
        this.getForeignKeys(connection, password, schema, table),
      ]);

      return buildTableDdl(this.dialect, schema, table, { columns, indexes, foreignKeys });
    }
  }

  /** DBMS_METADATA.GET_DDL without storage details, ending with a terminator. */
  private async metadataDdl(conn: Connection, type: string, name: string, owner: string): Promise<string> {
    await this.setMetadataTransforms(conn);
    const result = await conn.execute<{ ddl: string }>(
      `SELECT DBMS_METADATA.GET_DDL(:type, :name, :owner) AS "ddl" FROM DUAL`,
      { type, name, owner },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    return formatDdl(result.rows?.[0]?.ddl);
  }

  /** DDL of the table's dependent objects of a type; empty when there are none. */
  private async dependentDdl(conn: Connection, type: string, table: string, owner: string): Promise<string> {
    try {
      const result = await conn.execute<{ ddl: string }>(
        `SELECT DBMS_METADATA.GET_DEPENDENT_DDL(:type, :name, :owner) AS "ddl" FROM DUAL`,
        { type, name: table, owner },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      return formatDdl(result.rows?.[0]?.ddl);
    } catch {
      // ORA-31608: the table has no objects of this type.
      return '';
    }
  }

  private async setMetadataTransforms(conn: Connection): Promise<void> {
    // Strip storage details (TABLESPACE, STORAGE…) from the output.
    await conn.execute(`
      BEGIN
        DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SEGMENT_ATTRIBUTES', FALSE);
        DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'STORAGE', FALSE);
        DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', TRUE);
      END;
    `);
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const rows = await this.rows<{ name: string; type: DatabaseSchemaObject['type']; table: string | null }>(
      connection,
      password,
      `SELECT sequence_name AS "name", 'sequence' AS "type", NULL AS "table"
       FROM all_sequences WHERE sequence_owner = :owner
       UNION ALL
       SELECT trigger_name, 'trigger', table_name FROM all_triggers WHERE owner = :owner
       UNION ALL
       SELECT index_name, 'index', table_name FROM all_indexes WHERE owner = :owner AND index_type <> 'LOB'
       UNION ALL
       SELECT synonym_name, 'synonym', table_owner || '.' || table_name FROM all_synonyms WHERE owner = :owner
       ORDER BY 2, 1`,
      { owner: schema },
    );

    return rows.map((row) => ({ ...row, schema }));
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    try {
      const ddl = await this.withConnection(connection, password, (conn) =>
        this.metadataDdl(conn, object.type.toUpperCase(), object.name, schema),
      );
      if (ddl) return ddl;
    } catch (error) {
      // Without privileges for DBMS_METADATA, build it from the catalog.
      this.logger.debug(`DBMS_METADATA failed for ${schema}.${object.name}: ${String(error)}`);
    }

    const quote = this.dialect.quoteIdentifier;
    const name = `${quote(schema)}.${quote(object.name)}`;

    if (object.type === 'index') {
      const index = object.table
        ? (await this.getIndexes(connection, password, schema, object.table)).find((item) => item.name === object.name)
        : undefined;
      if (!index || !object.table) throw new Error(`Index ${name} not found.`);
      return buildIndexDdl(this.dialect, schema, object.table, index);
    }

    if (object.type === 'sequence') {
      const [row] = await this.rows<Row>(
        connection,
        password,
        `SELECT min_value AS "min", max_value AS "max", increment_by AS "increment", last_number AS "start",
                cache_size AS "cache", cycle_flag AS "cycle"
         FROM all_sequences WHERE sequence_owner = :owner AND sequence_name = :name`,
        { owner: schema, name: object.name },
      );
      if (!row) throw new Error(`Sequence ${name} not found.`);

      return buildSequenceDdl(this.dialect, schema, object.name, {
        start: row.start,
        increment: row.increment,
        minValue: row.min,
        maxValue: row.max,
        cache: Number(row.cache) || 1,
        cycle: row.cycle === 'Y',
      });
    }

    if (object.type === 'synonym') {
      const [row] = await this.rows<{ owner: string; table: string; link: string | null }>(
        connection,
        password,
        `SELECT table_owner AS "owner", table_name AS "table", db_link AS "link"
         FROM all_synonyms WHERE owner = :owner AND synonym_name = :name`,
        { owner: schema, name: object.name },
      );
      if (!row) throw new Error(`Synonym ${name} not found.`);

      return `CREATE SYNONYM ${name} FOR ${quote(row.owner)}.${quote(row.table)}${row.link ? `@${row.link}` : ''};`;
    }

    const [row] = await this.rows<{ description: string; body: string }>(
      connection,
      password,
      `SELECT description AS "description", trigger_body AS "body"
       FROM all_triggers WHERE owner = :owner AND trigger_name = :name`,
      { owner: schema, name: object.name },
    );
    if (!row) throw new Error(`Trigger ${name} not found.`);

    return `CREATE OR REPLACE TRIGGER ${row.description.trim()}\n${row.body.trim()}\n/`;
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    const rows = await this.rows<{ id: number; name: string; type: string }>(
      connection,
      password,
      `SELECT object_id AS "id", object_name AS "name", object_type AS "type"
       FROM all_objects
       WHERE owner = :owner AND object_type IN ('FUNCTION', 'PROCEDURE')
       ORDER BY object_name`,
      { owner: schema },
    );

    return rows.map((row) => ({
      id: String(row.id),
      name: row.name,
      schema,
      type: row.type === 'PROCEDURE' ? 'procedure' : 'function',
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
    const lines = await this.rows<{ text: string }>(
      connection,
      password,
      `SELECT text AS "text" FROM all_source
       WHERE owner = :owner AND name = :name AND type = :type
       ORDER BY line`,
      { owner: schema, name: routine.name, type: routine.type === 'procedure' ? 'PROCEDURE' : 'FUNCTION' },
    );

    if (lines.length === 0) {
      throw new Error('Routine source is not available (it may be wrapped or require privileges).');
    }

    return `CREATE OR REPLACE ${lines.map((line) => line.text).join('').trimEnd()}\n/`;
  }

  async explain(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    schema?: string,
  ): Promise<ExplainResult> {
    const statements = splitOracleScript(sql);

    if (statements.length !== 1) {
      throw new Error('EXPLAIN supports exactly one statement.');
    }

    // The id is generated on the server and can be inlined (not user input).
    const statementId = `tiger_${randomBytes(6).toString('hex')}`;

    return this.withConnection(connection, password, async (conn) => {
      conn.callTimeout = 30_000;

      let originalSchema: string | null = null;

      try {
        if (schema) {
          const current = await conn.execute<[string]>(
            "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL",
          );
          originalSchema = current.rows?.[0]?.[0] ?? connection.username ?? null;
          await conn.execute(
            `ALTER SESSION SET CURRENT_SCHEMA = ${this.dialect.quoteIdentifier(schema)}`,
          );
        }

        // EXPLAIN PLAN does NOT execute the query; it only writes the plan to PLAN_TABLE.
        await conn.execute(
          `EXPLAIN PLAN SET STATEMENT_ID = '${statementId}' FOR ${stripTrailingSemicolons(statements[0])}`,
        );

        const result = await conn.execute<PlanRow>(
          `
            SELECT
              id AS "id", parent_id AS "parentId", operation AS "operation",
              options AS "options", object_name AS "objectName", cost AS "cost",
              cardinality AS "cardinality", access_predicates AS "accessPredicates",
              filter_predicates AS "filterPredicates"
            FROM plan_table
            WHERE statement_id = :id
            ORDER BY id
          `,
          { id: statementId },
          { outFormat: oracledb.OUT_FORMAT_OBJECT },
        );

        const rows = result.rows ?? [];

        return {
          nodes: planRowsToNodes(rows),
          raw: rows
            .map(
              (row) =>
                `${row.id}\t${row.parentId ?? ''}\t${row.operation} ${row.options ?? ''} ${row.objectName ?? ''}\tcost=${row.cost ?? ''}\trows=${row.cardinality ?? ''}`,
            )
            .join('\n'),
        };
      } finally {
        // Roll back the rows written to PLAN_TABLE.
        await conn.rollback().catch(() => undefined);

        if (originalSchema) {
          await conn
            .execute(
              `ALTER SESSION SET CURRENT_SCHEMA = ${this.dialect.quoteIdentifier(originalSchema)}`,
            )
            .catch(() => conn.close({ drop: true }).catch(() => undefined));
        }
      }
    });
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    return this.withConnection(connection, password, async (conn) => {
      // Oracle has no lock wait setting: a call waiting for a locked row
      // is interrupted after this time. The connection is reset before returning to the pool.
      const previousTimeout = conn.callTimeout;
      conn.callTimeout = EDIT_STATEMENT_TIMEOUT_MS;
      try {
        const affected: number[] = [];

        for (const [index, statement] of statements.entries()) {
          const result = await conn.execute(
            statement.sql,
            statement.parameters as oracledb.BindParameters,
            { autoCommit: false },
          );
          const count = result.rowsAffected ?? 0;

          assertAffectedRows(statement, count, index);
          affected.push(count);
        }

        await conn.commit();
        return affected;
      } catch (error) {
        await conn.rollback().catch(() => undefined);
        throw error;
      } finally {
        conn.callTimeout = previousTimeout ?? 0;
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
