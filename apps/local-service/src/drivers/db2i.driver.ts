
import { randomUUID } from 'node:crypto';

import { ConnectionProfile } from '../connections/connections.service';
import {
  DriverSession,
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ExplainResult,
  groupCompletionRows,
  ParameterizedStatement,
  QueryOptions,
  QueryResult,
  SchemaColumnRow,
} from './database-driver.interface';
import type { ResultSet } from '@tukaka/contracts';
import { buildIndexDdl, buildSequenceDdl, buildTableDdl } from './ddl-builders';
import { describeIbmiPasswordError, PasswordChangeError } from './password-change';
import { withResultSets, writeSet } from './result-sets';
import { JdbcBridge, type JdbcQueryResult } from './jdbc/jdbc-bridge';
import { PoolRegistry } from './pool-registry';
import { db2iDialect } from './sql-dialects';
import { splitOracleScript, stripTrailingSemicolons } from './sql-splitter';

type Row = Record<string, unknown>;

/** jt400 default database server ports (found through the port mapper). */
const DEFAULT_PORTS = new Set([8471, 9471]);

/** System libraries are hidden in the explorer (except QGPL). */
const SYSTEM_SCHEMA_FILTER = `(SCHEMA_NAME NOT LIKE 'Q%' OR SCHEMA_NAME = 'QGPL') AND SCHEMA_NAME NOT LIKE 'SYS%'`;

export interface Db2iJdbcConfig {
  url: string;
  properties: Record<string, string>;
}

/**
 * Commonly confused IBM i ports that are not the database host server.
 * Connecting to them makes jt400 fail the handshake with a meaningless error
 * (e.g. reading a Telnet reply as a length: NegativeArraySizeException).
 */
const WRONG_PORTS: Record<number, string> = {
  23: '5250 Telnet (green screen)',
  992: '5250 Telnet over TLS',
  446: 'DRDA (used by Db2 Connect, not by jt400)',
  448: 'DRDA over TLS',
  449: 'the host server port mapper',
};

const MISSING_MEMBER = /\bSQL0204\b.*\btype \*MEM not found/i;

/** Whether the error comes from reading a file without members (see Db2iDriver.isEmptyTableError). */
export function isMissingMemberError(error: unknown): boolean {
  return MISSING_MEMBER.test(error instanceof Error ? error.message : String(error));
}

/**
 * jt400 JDBC URL and connection properties.
 *
 * `database` is the default library (SQL schema). A default port is not written
 * into the URL; jt400 finds the right server port through the port mapper (449).
 */
export function db2iJdbcConfig(connection: ConnectionProfile): Db2iJdbcConfig {
  if (!connection.host) {
    throw new Error('Invalid IBM i connection configuration: host is required.');
  }

  const wrongPort = connection.port ? WRONG_PORTS[connection.port] : undefined;

  if (wrongPort) {
    throw new Error(
      `Port ${connection.port} is ${wrongPort}, not the database host server. ` +
        'Use the default 8471 (9471 with TLS); jt400 then finds the server through the port mapper.',
    );
  }

  const secure = ['require', 'verify-ca', 'verify-full'].includes(connection.ssl_mode);
  const port =
    connection.port && !DEFAULT_PORTS.has(connection.port) ? `:${connection.port}` : '';
  const library = connection.database?.trim();

  return {
    url: `jdbc:as400://${connection.host}${port}${library ? `/${library}` : ''}`,
    properties: {
      // LIB.TABLE (SQL) naming, not system naming (LIB/FILE).
      naming: 'sql',
      // Keep jt400 from opening a graphical sign-on dialog when the password is missing.
      prompt: 'false',
      errors: 'full',
      'date format': 'iso',
      'time format': 'iso',
      // Show CCSID 65535 fields as text.
      'translate binary': 'true',
      // Make setQueryTimeout use real cancellation instead of an estimated time limit.
      'query timeout mechanism': 'cancel',
      'secure': secure ? 'true' : 'false',
      'application name': 'TUKAKA Database Studio',
    },
  };
}

const DELIMITED_ALIAS = /\bAS\s+"([^"]+)"/gi;

/**
 * Gives result columns the names of the query's delimited aliases (AS "name").
 *
 * Some IBM i systems do not report such an alias as written: with the Turkish
 * CCSID 1026, where the double quote is a variant character, the label can
 * come back with its quotes ("name") or in upper case. Labels are compared
 * without quotes and case, so the catalog queries read the same keys on every
 * system.
 */
export function alignAliasKeys<T extends Row>(sql: string, rows: Row[]): T[] {
  const aliases = new Map<string, string>();
  for (const match of sql.matchAll(DELIMITED_ALIAS)) aliases.set(match[1].toUpperCase(), match[1]);
  if (aliases.size === 0 || rows.length === 0) return rows as T[];

  const rename = new Map<string, string>();
  for (const key of Object.keys(rows[0])) {
    const bare = key.length >= 2 && key.startsWith('"') && key.endsWith('"') ? key.slice(1, -1) : key;
    const alias = aliases.get(bare.toUpperCase());
    if (alias !== undefined && alias !== key) rename.set(key, alias);
  }
  if (rename.size === 0) return rows as T[];

  return rows.map(
    (row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [rename.get(key) ?? key, value])) as T,
  );
}

/** Plan visualization is not available through SQL on IBM i. */
const EXPLAIN_UNSUPPORTED =
  'EXPLAIN is not available for IBM i over JDBC. Use Visual Explain in IBM i Access Client Solutions.';

export class Db2iDriver implements DatabaseDriver {
  readonly dialect = db2iDialect;

  readonly supportsCancel = true;

  /**
   * Source physical files (QDDSSRC, QRPGLESRC…) and other multi-member files are
   * read from the first member through SQL; without members SQL0204
   * "*FIRST in *N type *MEM not found" is returned, meaning there is no data.
   */
  isEmptyTableError(error: unknown): boolean {
    return isMissingMemberError(error);
  }

  private readonly pools: PoolRegistry<string>;

  /**
   * @param custom User-defined jt400 version (Drivers); the bundled one if absent.
   * @param ownsBridge If the bridge belongs to this driver, releaseAll stops it too.
   */
  constructor(
    private readonly bridge: JdbcBridge = new JdbcBridge(),
    private readonly custom: { jars: string[]; driverClass: string | null } | null = null,
    private readonly ownsBridge = true,
  ) {
    this.pools = new PoolRegistry<string>((handle) =>
      this.bridge.close(handle).then(() => undefined),
    );
  }

  private getHandle(connection: ConnectionProfile, password: string | null) {
    return this.pools.get(connection, password, async () => {
      const { url, properties } = db2iJdbcConfig(connection);
      const { handle } = await this.bridge.open({
        url,
        user: connection.username,
        password,
        properties,
        driverClass: this.custom?.driverClass || 'com.ibm.as400.access.AS400JDBCDriver',
        ...(this.custom && { jars: this.custom.jars }),
      });
      return handle;
    });
  }

  private async rows<T extends Row>(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    params: unknown[] = [],
    maxRows = 100_000,
  ): Promise<T[]> {
    const handle = await this.getHandle(connection, password);
    const result = await this.bridge.query({ handle, sql, params, maxRows, timeoutSeconds: 60 });
    return alignAliasKeys<T>(sql, result.rows);
  }

  /**
   * Changes the user profile password through the IBM i sign-on server
   * (jt400 AS400.changePassword), which verifies the current password and
   * also works when it has expired.
   */
  async changePassword(connection: ConnectionProfile, currentPassword: string, newPassword: string): Promise<void> {
    const user = connection.username ?? '';
    try {
      await this.bridge.request('changePassword', {
        host: connection.host,
        user,
        currentPassword,
        newPassword,
        secure: ['require', 'verify-ca', 'verify-full'].includes(connection.ssl_mode),
        ...(this.custom && { jars: this.custom.jars }),
      });
    } catch (error) {
      throw new PasswordChangeError(describeIbmiPasswordError(error, user));
    }
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await this.rows(connection, password, 'SELECT 1 AS "ok" FROM SYSIBM.SYSDUMMY1');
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
    // SQL PL blocks (BEGIN…END, CREATE PROCEDURE…) end with a "/" line;
    // Db2 for i does not accept a trailing ";".
    const statements = splitOracleScript(sql).map(stripTrailingSemicolons);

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
      sets.push(
        result.columns.length > 0
          ? {
              columns: result.columns,
              rows: result.rows,
              rowCount: result.rows.length,
              truncated: result.truncated,
            }
          : writeSet(result.affected),
      );

      // Keep the read result if there is one.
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
        rows: last!.rows,
        rowCount: isRead ? last!.rows.length : affected,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: last!.truncated,
        statementCount: statements.length,
      },
      sets,
    );
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    return this.rows<DatabaseSchema & Row>(
      connection,
      password,
      `SELECT SCHEMA_NAME AS "name" FROM QSYS2.SYSSCHEMAS
       WHERE ${SYSTEM_SCHEMA_FILTER} OR SCHEMA_NAME = CURRENT SCHEMA
       ORDER BY SCHEMA_NAME`,
    );
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    // T: SQL table, P: physical file, V: view, L: logical file, M: MQT.
    const rows = await this.rows<{ name: string; type: string }>(
      connection,
      password,
      `SELECT TABLE_NAME AS "name", TABLE_TYPE AS "type" FROM QSYS2.SYSTABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('T', 'P', 'V', 'L', 'M')
       ORDER BY TABLE_NAME`,
      [schema],
    );

    return rows.map((row) => ({
      name: row.name,
      schema,
      type: row.type === 'V' || row.type === 'L' ? 'view' : 'table',
    }));
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    // Db2 for i SELECT listesinde EXISTS kabul etmez (SQL0104); anahtar
    // columns are taken with a LEFT JOIN from a grouped subquery.
    const rows = await this.rows<Row>(
      connection,
      password,
      `
        SELECT
          c.COLUMN_NAME AS "name",
          c.DATA_TYPE ||
            CASE
              WHEN c.DATA_TYPE IN ('CHAR', 'VARCHAR', 'GRAPHIC', 'VARGRAPHIC', 'BINARY', 'VARBINARY')
                THEN '(' || TRIM(CHAR(c.LENGTH)) || ')'
              WHEN c.DATA_TYPE IN ('DECIMAL', 'NUMERIC')
                THEN '(' || TRIM(CHAR(c.LENGTH)) || ',' || TRIM(CHAR(COALESCE(c.NUMERIC_SCALE, 0))) || ')'
              ELSE ''
            END AS "dataType",
          c.IS_NULLABLE AS "nullable",
          c.COLUMN_DEFAULT AS "defaultValue",
          c.ORDINAL_POSITION AS "position",
          COALESCE(kx.IS_PK, 0) AS "isPrimaryKey",
          COALESCE(kx.IS_FK, 0) AS "isForeignKey"
        FROM QSYS2.SYSCOLUMNS c
        LEFT JOIN (
          SELECT
            kc.COLUMN_NAME,
            MAX(CASE WHEN k.CONSTRAINT_TYPE = 'PRIMARY KEY' THEN 1 ELSE 0 END) AS IS_PK,
            MAX(CASE WHEN k.CONSTRAINT_TYPE = 'FOREIGN KEY' THEN 1 ELSE 0 END) AS IS_FK
          FROM QSYS2.SYSCST k
          JOIN QSYS2.SYSKEYCST kc
            ON kc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND kc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ?
            AND k.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY')
          GROUP BY kc.COLUMN_NAME
        ) kx ON kx.COLUMN_NAME = c.COLUMN_NAME
        WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
        ORDER BY c.ORDINAL_POSITION
      `,
      [schema, table, schema, table],
    );

    return rows.map((row) => ({
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: row.nullable === 'Y',
      defaultValue: typeof row.defaultValue === 'string' ? row.defaultValue.trim() || null : null,
      isPrimaryKey: Number(row.isPrimaryKey) === 1,
      isForeignKey: Number(row.isForeignKey) === 1,
      position: Number(row.position),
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
      'SELECT CURRENT SCHEMA AS "name" FROM SYSIBM.SYSDUMMY1',
    );

    const limit = Math.max(1, Math.floor(maxColumns)) + 1;
    const rows = await this.rows<{ schema: string; table: string; column: string }>(
      connection,
      password,
      `SELECT TABLE_SCHEMA AS "schema", TABLE_NAME AS "table", COLUMN_NAME AS "column"
       FROM QSYS2.SYSCOLUMNS
       WHERE TABLE_SCHEMA IN (
         SELECT SCHEMA_NAME FROM QSYS2.SYSSCHEMAS
         WHERE ${SYSTEM_SCHEMA_FILTER} OR SCHEMA_NAME = CURRENT SCHEMA
       )
       ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
       FETCH FIRST ${limit} ROWS ONLY`,
      [],
      limit,
    );

    return { defaultSchema: current?.name ?? null, ...groupCompletionRows(rows, maxColumns) };
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const constraints = await this.rows<{ name: string; type: string; column: string }>(
      connection,
      password,
      `SELECT k.CONSTRAINT_NAME AS "name", k.CONSTRAINT_TYPE AS "type", kc.COLUMN_NAME AS "column"
       FROM QSYS2.SYSCST k
       JOIN QSYS2.SYSKEYCST kc
         ON kc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND kc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE')
       ORDER BY k.CONSTRAINT_TYPE, k.CONSTRAINT_NAME, kc.ORDINAL_POSITION`,
      [schema, table],
    );

    const indexes = await this.rows<{ name: string; unique: string; column: string }>(
      connection,
      password,
      `SELECT i.INDEX_NAME AS "name", i.IS_UNIQUE AS "unique", k.COLUMN_NAME AS "column"
       FROM QSYS2.SYSINDEXES i
       JOIN QSYS2.SYSKEYS k ON k.INDEX_SCHEMA = i.INDEX_SCHEMA AND k.INDEX_NAME = i.INDEX_NAME
       WHERE i.TABLE_SCHEMA = ? AND i.TABLE_NAME = ?
       ORDER BY i.INDEX_NAME, k.ORDINAL_POSITION`,
      [schema, table],
    );

    const result = new Map<string, DatabaseIndex>();

    for (const row of constraints) {
      const entry = result.get(row.name) ?? {
        name: row.name,
        columns: [],
        unique: true,
        primary: row.type === 'PRIMARY KEY',
      };
      entry.columns.push(row.column);
      result.set(row.name, entry);
    }

    for (const row of indexes) {
      const key = `index:${row.name}`;
      const entry = result.get(key) ?? {
        name: row.name,
        columns: [],
        // U: unique, V: unique among non-NULL values, D: duplicates allowed.
        unique: row.unique === 'U' || row.unique === 'V',
        primary: false,
      };
      entry.columns.push(row.column);
      result.set(key, entry);
    }

    return [...result.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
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
          c.CONSTRAINT_NAME AS "name",
          c.TABLE_NAME AS "table",
          kc.COLUMN_NAME AS "column",
          u.TABLE_SCHEMA AS "referencedSchema",
          u.TABLE_NAME AS "referencedTable",
          ukc.COLUMN_NAME AS "referencedColumn"
        FROM QSYS2.SYSCST c
        JOIN QSYS2.SYSREFCST r
          ON r.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        JOIN QSYS2.SYSKEYCST kc
          ON kc.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND kc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        JOIN QSYS2.SYSCST u
          ON u.CONSTRAINT_SCHEMA = r.UNIQUE_CONSTRAINT_SCHEMA AND u.CONSTRAINT_NAME = r.UNIQUE_CONSTRAINT_NAME
        JOIN QSYS2.SYSKEYCST ukc
          ON ukc.CONSTRAINT_SCHEMA = u.CONSTRAINT_SCHEMA AND ukc.CONSTRAINT_NAME = u.CONSTRAINT_NAME
          AND ukc.ORDINAL_POSITION = kc.ORDINAL_POSITION
        WHERE c.CONSTRAINT_TYPE = 'FOREIGN KEY' AND c.TABLE_SCHEMA = ?
          ${table ? 'AND c.TABLE_NAME = ?' : ''}
        ORDER BY c.TABLE_NAME, c.CONSTRAINT_NAME, kc.ORDINAL_POSITION
      `,
      table ? [schema, table] : [schema],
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
          c.TABLE_NAME AS "table",
          c.COLUMN_NAME AS "name",
          c.DATA_TYPE AS "dataType",
          c.IS_NULLABLE AS "nullable",
          CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS "isPrimaryKey"
        FROM QSYS2.SYSCOLUMNS c
        LEFT JOIN (
          SELECT k.TABLE_NAME, kc.COLUMN_NAME
          FROM QSYS2.SYSCST k
          JOIN QSYS2.SYSKEYCST kc
            ON kc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND kc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.CONSTRAINT_TYPE = 'PRIMARY KEY' AND k.TABLE_SCHEMA = ?
        ) pk ON pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
        WHERE c.TABLE_SCHEMA = ?
        ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION
      `,
      [schema, schema],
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
      'SELECT TABLE_TYPE AS "type" FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [schema, table],
    );

    if (!object) return null;

    const objectType = object.type === 'V' ? 'VIEW' : object.type === 'L' ? 'INDEX' : 'TABLE';

    if (objectType === 'TABLE') {
      // Constraints are part of the table's DDL; indexes over it are added with
      // ADDITIONAL_INDEX_OPTION, which older releases do not have.
      const text =
        (await this.generateSql(connection, password, schema, table, 'TABLE', ", ADDITIONAL_INDEX_OPTION => '1'")) ??
        (await this.generateSql(connection, password, schema, table, 'TABLE'));
      if (text) return text;

      // On older releases or without authority, build it from the catalog.
      const [columns, indexes, foreignKeys] = await Promise.all([
        this.getColumns(connection, password, schema, table),
        this.getIndexes(connection, password, schema, table),
        this.getForeignKeys(connection, password, schema, table),
      ]);

      return buildTableDdl(this.dialect, schema, table, { columns, indexes, foreignKeys });
    }

    return this.generateSql(connection, password, schema, table, objectType);
  }

  /**
   * IBM's built-in DDL generator (QSYS2.GENERATE_SQL), which returns the result
   * line by line (SRCDTA); null when it fails (older release, no authority).
   */
  private async generateSql(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    name: string,
    type: string,
    options = '',
  ): Promise<string | null> {
    try {
      const lines = await this.rows<Row>(
        connection,
        password,
        `CALL QSYS2.GENERATE_SQL(
           DATABASE_OBJECT_NAME => ?, DATABASE_OBJECT_LIBRARY_NAME => ?,
           DATABASE_OBJECT_TYPE => ?, CREATE_OR_REPLACE_OPTION => '1', HEADER_OPTION => '0'${options})`,
        [name, schema, type],
      );

      const text = lines
        .map((line) => {
          const value = Object.values(line)[0];
          return typeof value === 'string' ? value.trimEnd() : '';
        })
        .join('\n')
        .trim();

      return text || null;
    } catch {
      return null;
    }
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const rows = await this.rows<{ name: string; type: DatabaseSchemaObject['type']; table: string | null }>(
      connection,
      password,
      `SELECT SEQUENCE_NAME AS "name", 'sequence' AS "type", CAST(NULL AS VARCHAR(258)) AS "table"
       FROM QSYS2.SYSSEQUENCES WHERE SEQUENCE_SCHEMA = ?
       UNION ALL
       SELECT TRIGGER_NAME, 'trigger', EVENT_OBJECT_TABLE FROM QSYS2.SYSTRIGGERS WHERE TRIGGER_SCHEMA = ?
       UNION ALL
       SELECT INDEX_NAME, 'index', TABLE_NAME FROM QSYS2.SYSINDEXES WHERE INDEX_SCHEMA = ?
       UNION ALL
       SELECT TABLE_NAME, 'synonym', BASE_TABLE_SCHEMA CONCAT '.' CONCAT BASE_TABLE_NAME
       FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'A'
       ORDER BY 2, 1`,
      [schema, schema, schema, schema],
    );

    return rows.map((row) => ({ name: row.name, schema, type: row.type, table: row.table ?? null }));
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    const type = object.type === 'synonym' ? 'ALIAS' : object.type.toUpperCase();
    const generated = await this.generateSql(connection, password, schema, object.name, type);
    if (generated) return generated;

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
        `SELECT DATA_TYPE AS "type", START AS "start", INCREMENT AS "increment", MINIMUM_VALUE AS "min",
                MAXIMUM_VALUE AS "max", CACHE AS "cache", CYCLE_OPTION AS "cycle"
         FROM QSYS2.SYSSEQUENCES WHERE SEQUENCE_SCHEMA = ? AND SEQUENCE_NAME = ?`,
        [schema, object.name],
      );
      if (!row) throw new Error(`Sequence ${name} not found.`);

      return buildSequenceDdl(this.dialect, schema, object.name, {
        dataType: typeof row.type === 'string' ? row.type.trim() : null,
        start: row.start,
        increment: row.increment,
        minValue: row.min,
        maxValue: row.max,
        cache: Number(row.cache) || 1,
        cycle: String(row.cycle).trim() === 'YES',
      });
    }

    if (object.type === 'synonym') {
      const [row] = await this.rows<{ schema: string; table: string }>(
        connection,
        password,
        `SELECT BASE_TABLE_SCHEMA AS "schema", BASE_TABLE_NAME AS "table"
         FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'A'`,
        [schema, object.name],
      );
      if (!row) throw new Error(`Alias ${name} not found.`);

      return `CREATE ALIAS ${name} FOR ${quote(row.schema)}.${quote(row.table)};`;
    }

    // External (program) triggers have no SQL source; describe them instead.
    const [row] = await this.rows<Row>(
      connection,
      password,
      `SELECT EVENT_OBJECT_SCHEMA AS "tableSchema", EVENT_OBJECT_TABLE AS "table", ACTION_TIMING AS "timing",
              EVENT_MANIPULATION AS "event", TRIGGER_PROGRAM_LIBRARY AS "programLibrary",
              TRIGGER_PROGRAM_NAME AS "program", ACTION_STATEMENT AS "body"
       FROM QSYS2.SYSTRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?`,
      [schema, object.name],
    );
    if (!row) throw new Error(`Trigger ${name} not found.`);

    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    if (text(row.body)) {
      return `CREATE OR REPLACE TRIGGER ${name}\n  ${text(row.timing)} ${text(row.event)} ON ${quote(text(row.tableSchema))}.${quote(text(row.table))}\n${text(row.body)};`;
    }
    return `-- External trigger ${name}: ${text(row.timing)} ${text(row.event)} on ${text(row.tableSchema)}.${text(row.table)}, program ${text(row.programLibrary)}/${text(row.program)}`;
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    const rows = await this.rows<{ id: string; name: string; type: string }>(
      connection,
      password,
      `SELECT SPECIFIC_NAME AS "id", ROUTINE_NAME AS "name", ROUTINE_TYPE AS "type"
       FROM QSYS2.SYSROUTINES
       WHERE ROUTINE_SCHEMA = ?
       ORDER BY ROUTINE_NAME, SPECIFIC_NAME`,
      [schema],
    );

    return rows.map((row) => ({
      id: row.id,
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
    const [row] = await this.rows<{ definition: string | null; body: string; external: string | null }>(
      connection,
      password,
      `SELECT ROUTINE_DEFINITION AS "definition", ROUTINE_BODY AS "body", EXTERNAL_NAME AS "external"
       FROM QSYS2.SYSROUTINES
       WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = ?`,
      [schema, routine.id],
    );

    if (!row) throw new Error('Routine not found.');

    if (row.definition) {
      const kind = routine.type === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
      return `-- ${kind} ${schema}.${routine.name} (body)\n${row.definition}`;
    }

    return `-- ${routine.name} is an external routine (${row.body}).\n-- Program: ${row.external ?? 'unknown'}`;
  }

  async explain(): Promise<ExplainResult> {
    throw new Error(EXPLAIN_UNSUPPORTED);
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    const handle = await this.getHandle(connection, password);

    // Requires commitment control: tables must be journaled.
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

  async releaseAll(): Promise<void> {
    await this.pools.releaseAll();
    if (this.ownsBridge) this.bridge.stop();
  }
}
