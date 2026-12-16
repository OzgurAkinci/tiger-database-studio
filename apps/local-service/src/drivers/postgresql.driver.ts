
import { Logger } from '@nestjs/common';
import { Client, Pool, types as pgTypes } from 'pg';
import type {
  PoolConfig,
  PoolClient,
  QueryConfig,
  QueryResult as PgQueryResult,
} from 'pg';

import { ConnectionProfile } from '../connections/connections.service';
import type { ActivityAction, ActivitySnapshot, ServerMessage } from '@tiger-database-studio/contracts';
import { APP_NAME, integerId, POSTGRES_ACTIVITY_SQL, postgresActivity } from './activity';
import { EDIT_LOCK_TIMEOUT_MS, EDIT_STATEMENT_TIMEOUT_MS, POOL_SIZE } from './connection-limits';
import {
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchemaObject,
  DriverSession,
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
import { buildSequenceDdl } from './ddl-builders';
import { describePostgresPasswordError, PasswordChangeError } from './password-change';
import { md5PasswordHash, scramSha256Verifier } from './password-hash';
import { pgTypeName, typeList } from './column-types';
import { readSet, withResultSets, writeSet } from './result-sets';
import { attachMessages, ServerMessageCollector, withMessages } from './server-messages';
import { postgresDialect } from './sql-dialects';
import { stripTrailingSemicolons } from './sql-splitter';

/** Plan node in EXPLAIN (FORMAT JSON) output (fields in use). */
interface PgPlan {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'CTE Name'?: string;
  'Join Type'?: string;
  'Hash Cond'?: string;
  'Merge Cond'?: string;
  'Index Cond'?: string;
  'Join Filter'?: string;
  Filter?: string;
  'Sort Key'?: string[];
  'Total Cost'?: number;
  'Plan Rows'?: number;
  Plans?: PgPlan[];
}
import { PoolRegistry } from './pool-registry';
import { resolveSsl } from './ssl-options';

const NO_SSL_SUPPORT = /does not support SSL/i;

/**
 * search_path for the default schema: the selected schema first, then public
 * (where extension functions and shared tables usually live).
 */
export function postgresSearchPath(schema: string): string {
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  return schema === 'public' ? quote(schema) : `${quote(schema)}, public`;
}

/** Settings the pool was created with (used to open a separate connection for cancel). */
const poolConfigs = new WeakMap<Pool, PoolConfig>();

/**
 * Date types without a time zone are read as the database's text: node-pg
 * would convert them to a local-time `Date`, shifting a `date` to the previous
 * day in UTC (2000-01-02 → 2000-01-01T22:00:00Z). The display format is set in the UI.
 */
const DATE_OID = 1082;
const TIMESTAMP_OID = 1114;
const TEXT_DATE_TYPES = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === DATE_OID || oid === TIMESTAMP_OID
      ? (value: string) => value
      : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
};

/** Cancels a running query through a short-lived connection outside the pool. */
/** Fields of a pg notice that become a server message. */
interface PgNotice {
  severity?: string;
  code?: string;
  message?: string;
  detail?: string;
  hint?: string;
  where?: string;
}

/** `RAISE NOTICE`, warnings and other non-error messages as server messages. */
export function pgNoticeMessage(notice: PgNotice): ServerMessage {
  const severity = (notice.severity ?? '').toUpperCase();
  const level: ServerMessage['level'] = severity.startsWith('DEBUG')
    ? 'debug'
    : severity === 'WARNING'
      ? 'warning'
      : severity === 'INFO'
        ? 'info'
        : severity === 'LOG'
          ? 'log'
          : 'notice';
  const text = [
    notice.message ?? '',
    ...(notice.detail ? [`DETAIL: ${notice.detail}`] : []),
    ...(notice.hint ? [`HINT: ${notice.hint}`] : []),
  ].join('\n');
  return {
    level,
    text,
    ...(notice.code && { code: notice.code }),
    ...(notice.where && { source: notice.where }),
  };
}

async function cancelBackend(pool: Pool, backendPid: number): Promise<void> {
  const config = poolConfigs.get(pool);
  if (!config) {
    await pool.query('SELECT pg_cancel_backend($1)', [backendPid]);
    return;
  }
  const client = new Client({ ...config, connectionTimeoutMillis: 5_000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('SELECT pg_cancel_backend($1)', [backendPid]);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export class PostgreSqlDriver implements DatabaseDriver {
  private readonly logger = new Logger(PostgreSqlDriver.name);

  readonly dialect = postgresDialect;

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
      // Validated settings of the main pool (including the SSL fallback).
      const config = poolConfigs.get(await this.getPool(connection, password));
      if (!config) throw new Error('PostgreSQL connection settings are not available.');
      const pool = new Pool({
        ...config,
        max: 1,
        idleTimeoutMillis: 60_000,
        statement_timeout: 15_000,
        application_name: `${APP_NAME} (monitor)`,
      });
      pool.on('error', (error) => {
        this.logger.warn(`Idle PostgreSQL monitor error (${connection.name}): ${error.message}`);
      });
      return pool;
    });
  }

  async changePassword(connection: ConnectionProfile, currentPassword: string, newPassword: string): Promise<void> {
    const user = connection.username ?? '';
    let pool: Pool | null = null;

    try {
      // A separate pool with the typed password, which also verifies it.
      pool = await this.createPool(connection, currentPassword);

      const { rows } = await pool.query<{ role: string; encryption: string }>(
        "SELECT current_user AS role, current_setting('password_encryption') AS encryption",
      );
      const role = rows[0]?.role ?? user;
      // Hashed on this side like `psql \password`, so the password itself
      // never reaches the server (or its statement log).
      const secret =
        rows[0]?.encryption === 'scram-sha-256'
          ? scramSha256Verifier(newPassword)
          : md5PasswordHash(newPassword, role);

      await pool.query(`ALTER ROLE ${this.dialect.quoteIdentifier(role)} PASSWORD '${secret}'`);
    } catch (error) {
      throw new PasswordChangeError(describePostgresPasswordError(error, user));
    } finally {
      await pool?.end().catch(() => undefined);
    }
  }

  async getActivity(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot> {
    const pool = await this.monitorPool(connection, password);
    const result = await pool.query(POSTGRES_ACTIVITY_SQL);
    return postgresActivity(result.rows);
  }

  async activityAction(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void> {
    const pool = await this.monitorPool(connection, password);
    const fn = action === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend';
    const result = await pool.query(`SELECT ${fn}($1) AS ok`, [integerId(sessionId)]);
    if (result.rows[0]?.ok !== true) {
      throw new Error(
        'The session could not be signalled: it has ended, or your user may not signal it ' +
          '(the same role, a superuser or pg_signal_backend is required).',
      );
    }
  }

  private async createPool(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<Pool> {
    if (!connection.host || !connection.port || !connection.username) {
      throw new Error('Invalid PostgreSQL connection configuration.');
    }

    if (!password) {
      throw new Error('PostgreSQL password is required.');
    }

    const { tls, allowFallback } = resolveSsl(connection.ssl_mode);

    const build = (ssl: typeof tls) => {
      const config: PoolConfig = {
        host: connection.host!,
        port: connection.port!,
        database: connection.database,
        user: connection.username!,
        password,
        ssl,
        max: POOL_SIZE,
        idleTimeoutMillis: 60_000,
        connectionTimeoutMillis: 10_000,
        application_name: 'Tiger Database Studio',
        types: TEXT_DATE_TYPES,
      };
      const pool = new Pool(config);
      poolConfigs.set(pool, config);

      // An error on an idle client (e.g. the server restarted) would crash
      // the whole service if not handled.
      pool.on('error', (error) => {
        this.logger.warn(
          `Idle PostgreSQL client error (${connection.name}): ${error.message}`,
        );
      });

      return pool;
    };

    const pool = build(tls);

    try {
      // Validate the SSL settings by opening the first connection here.
      const client = await pool.connect();
      client.release();
      return pool;
    } catch (error) {
      await pool.end().catch(() => undefined);

      if (
        tls &&
        allowFallback &&
        error instanceof Error &&
        NO_SSL_SUPPORT.test(error.message)
      ) {
        const plainPool = build(false);
        const client = await plainPool.connect().catch(async (plainError) => {
          await plainPool.end().catch(() => undefined);
          throw plainError;
        });
        client.release();
        return plainPool;
      }

      throw error;
    }
  }

  private async withClient<T>(
    connection: ConnectionProfile,
    password: string | null,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const pool = await this.getPool(connection, password);
    const client = await pool.connect();

    try {
      return await work(client);
    } finally {
      client.release();
    }
  }

  async testConnection(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<void> {
    await this.withClient(connection, password, (client) =>
      client.query('SELECT 1'),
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
    const client = await pool.connect();
    let destroyClient = false;

    try {
      return await this.runOn(pool, client, sql, parameters, options, false);
    } finally {
      // A connection returned to the pool must be as clean as a new one:
      // open transactions are rolled back and session settings are reset.
      try {
        await client.query('ROLLBACK');
        await client.query('DISCARD ALL');
      } catch {
        destroyClient = true;
      }

      client.release(destroyClient);
    }
  }

  /**
   * Runs the query on the given connection. In `session` mode (manual
   * transaction) the search path is reset when no default schema is selected;
   * in pool mode the connection is cleaned up every time anyway.
   */
  private async runOn(
    pool: Pool,
    client: PoolClient,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
    session: boolean,
  ): Promise<QueryResult> {
    const startedAt = performance.now();
    let active = true;
    // RAISE NOTICE and warnings arrive before the query completes.
    const output = new ServerMessageCollector();
    const onNotice = (notice: PgNotice) => output.add(pgNoticeMessage(notice));
    client.on('notice', onNotice);

    try {
      await client.query(
        `SET statement_timeout = ${Math.max(0, Math.floor(options.timeoutMs))}`,
      );

      if (options.schema) {
        await client.query("SELECT set_config('search_path', $1, false)", [
          postgresSearchPath(options.schema),
        ]);
      } else if (session) {
        await client.query('RESET search_path');
      }

      const backendPid = (client as unknown as { processID?: number })
        .processID;

      if (backendPid && options.onCancelAvailable) {
        // Cancel is sent from a separate short-lived connection, so it works even
        // when the pool is full of long-running queries.
        options.onCancelAvailable(async () => {
          if (active) await cancelBackend(pool, backendPid);
        });
      }

      // Queries without parameters use the "simple query" protocol and may contain
      // several statements; pg then returns an array.
      const raw: PgQueryResult | PgQueryResult[] =
        parameters.length > 0
          ? await client.query(sql, parameters as unknown[])
          : await (client.query(sql) as Promise<
              PgQueryResult | PgQueryResult[]
            >);

      const durationMs = Math.round(performance.now() - startedAt);

      const results = Array.isArray(raw) ? raw : [raw];

      // Show the last statement's result, preferring the last one that returns columns.
      const result =
        [...results].reverse().find((item) => item.fields?.length > 0) ??
        results[results.length - 1];

      const fields = result?.fields ?? [];
      const allRows = (result?.rows ?? []) as Record<string, unknown>[];
      const isRead = fields.length > 0;
      const rows = allRows.slice(0, options.maxRows);

      const summary = withResultSets(
        {
          columns: fields.map((field) => field.name),
          ...(isRead && { columnTypes: typeList(fields.map(pgTypeName)) }),
          rows,
          rowCount: isRead ? rows.length : (result?.rowCount ?? 0),
          durationMs,
          truncated: allRows.length > rows.length,
          statementCount: results.length,
        },
        results.map((item) =>
          item.fields?.length > 0
            ? readSet(
                item.fields.map((field) => field.name),
                item.rows as Record<string, unknown>[],
                options.maxRows,
                typeList(item.fields.map(pgTypeName)),
              )
            : writeSet(item.rowCount ?? 0),
        ),
      );
      return withMessages(summary, output.list());
    } catch (error) {
      attachMessages(error, output.list());
      throw error;
    } finally {
      client.off('notice', onNotice);
      active = false;
    }
  }

  /**
   * Manual transaction session. Every run happens inside a savepoint, so a
   * failing query only undoes its own effect and the open transaction does not
   * become "aborted". If the SQL itself contains COMMIT/ROLLBACK, a new
   * transaction is started afterwards.
   */
  async openSession(connection: ConnectionProfile, password: string | null): Promise<DriverSession> {
    const pool = await this.getPool(connection, password);
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
    } catch (error) {
      client.release(true);
      throw error;
    }

    // PostgreSQL only warns if a transaction is already open.
    const ensureTransaction = () => client.query('BEGIN').catch(() => undefined);

    return {
      execute: async (sql, parameters, options) => {
        await client.query('SAVEPOINT tiger_run').catch(() => undefined);
        try {
          const result = await this.runOn(pool, client, sql, parameters, options, true);
          await client.query('RELEASE SAVEPOINT tiger_run').catch(() => undefined);
          return result;
        } catch (error) {
          await client
            .query('ROLLBACK TO SAVEPOINT tiger_run; RELEASE SAVEPOINT tiger_run')
            .catch(() => undefined);
          throw error;
        } finally {
          await ensureTransaction();
        }
      },
      commit: async () => {
        await client.query('COMMIT');
        await ensureTransaction();
      },
      endIfClean: async () => {
        // Without an assigned transaction id no rows were written and no row
        // locks were taken. Isolation levels other than READ COMMITTED are left
        // alone (the user may want a consistent snapshot). Runs inside a savepoint
        // so a failure does not break the transaction.
        let clean = false;
        try {
          const results = (await client.query(
            "SAVEPOINT tiger_probe; SELECT txid_current_if_assigned() IS NULL AND current_setting('transaction_isolation') = 'read committed' AS clean; RELEASE SAVEPOINT tiger_probe",
          )) as unknown as PgQueryResult[];
          clean = (results[1]?.rows[0] as { clean?: boolean } | undefined)?.clean === true;
        } catch {
          await client
            .query('ROLLBACK TO SAVEPOINT tiger_probe; RELEASE SAVEPOINT tiger_probe')
            .catch(() => undefined);
          return;
        }
        if (!clean) return;
        // No writes: COMMIT only releases locks (SET settings are kept).
        await client.query('COMMIT');
        await ensureTransaction();
      },
      rollback: async () => {
        await client.query('ROLLBACK');
        await ensureTransaction();
      },
      close: async () => {
        try {
          await client.query('ROLLBACK');
          await client.query('DISCARD ALL');
          client.release();
        } catch {
          client.release(true);
        }
      },
    };
  }

  async getSchemas(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DatabaseSchema[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query(`
        SELECT
          schema_name AS name
        FROM information_schema.schemata
        WHERE schema_name NOT IN (
          'pg_catalog',
          'information_schema'
        )
        AND schema_name NOT LIKE 'pg_toast%'
        ORDER BY schema_name
      `);

      return result.rows as DatabaseSchema[];
    });
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query(
        `
          SELECT
            table_name AS name,
            table_schema AS schema,
            CASE
              WHEN table_type = 'VIEW' THEN 'view'
              ELSE 'table'
            END AS type
          FROM information_schema.tables
          WHERE table_schema = $1
            AND table_type IN ('BASE TABLE', 'VIEW')
          ORDER BY table_name
        `,
        [schema],
      );

      return result.rows as DatabaseTable[];
    });
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query(
        `
          SELECT
            c.column_name AS name,
            c.data_type AS "dataType",
            (c.is_nullable = 'YES') AS nullable,
            c.column_default AS "defaultValue",

            EXISTS (
              SELECT 1
              FROM information_schema.table_constraints tc
              INNER JOIN information_schema.key_column_usage kcu
                ON tc.constraint_name = kcu.constraint_name
                AND tc.constraint_schema = kcu.constraint_schema
                AND tc.table_schema = kcu.table_schema
                AND tc.table_name = kcu.table_name
              WHERE tc.constraint_type = 'PRIMARY KEY'
                AND tc.table_schema = c.table_schema
                AND tc.table_name = c.table_name
                AND kcu.column_name = c.column_name
            ) AS "isPrimaryKey",

            EXISTS (
              SELECT 1
              FROM information_schema.table_constraints tc
              INNER JOIN information_schema.key_column_usage kcu
                ON tc.constraint_name = kcu.constraint_name
                AND tc.constraint_schema = kcu.constraint_schema
                AND tc.table_schema = kcu.table_schema
                AND tc.table_name = kcu.table_name
              WHERE tc.constraint_type = 'FOREIGN KEY'
                AND tc.table_schema = c.table_schema
                AND tc.table_name = c.table_name
                AND kcu.column_name = c.column_name
            ) AS "isForeignKey",

            c.ordinal_position AS position,

            -- ordinal_position is the column's attnum.
            pg_catalog.col_description(
              format('%I.%I', c.table_schema, c.table_name)::regclass,
              c.ordinal_position::int
            ) AS comment

          FROM information_schema.columns c

          WHERE c.table_schema = $1
            AND c.table_name = $2

          ORDER BY c.ordinal_position
        `,
        [schema, table],
      );

      return result.rows.map((row) => ({
        name: row.name,
        dataType: row.dataType,
        nullable: row.nullable,
        defaultValue: row.defaultValue,
        isPrimaryKey: row.isPrimaryKey,
        isForeignKey: row.isForeignKey,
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
    return this.withClient(connection, password, async (client) => {
      const current = await client.query<{ name: string }>(
        'SELECT current_schema() AS name',
      );

      const result = await client.query<{
        schema: string;
        table: string;
        column: string;
      }>(
        `
          SELECT
            table_schema AS schema,
            table_name AS "table",
            column_name AS "column"
          FROM information_schema.columns
          WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
            AND table_schema NOT LIKE 'pg_toast%'
          ORDER BY table_schema, table_name, ordinal_position
          LIMIT $1
        `,
        [maxColumns + 1],
      );

      return {
        defaultSchema: current.rows[0]?.name ?? null,
        ...groupCompletionRows(result.rows, maxColumns),
      };
    });
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query<DatabaseIndex>(
        `
          SELECT
            i.relname AS name,
            ix.indisunique AS unique,
            ix.indisprimary AS primary,
            array_agg(COALESCE(a.attname::text, '(expression)') ORDER BY k.ord) AS columns
          FROM pg_index ix
          JOIN pg_class t ON t.oid = ix.indrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          JOIN pg_class i ON i.oid = ix.indexrelid
          JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
          LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
          WHERE n.nspname = $1 AND t.relname = $2
          GROUP BY i.relname, ix.indisunique, ix.indisprimary
          ORDER BY ix.indisprimary DESC, i.relname
        `,
        [schema, table],
      );

      return result.rows;
    });
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query<DatabaseForeignKey>(
        `
          SELECT
            c.conname AS name,
            cl.relname AS "table",
            rn.nspname AS "referencedSchema",
            rc.relname AS "referencedTable",
            ARRAY(
              SELECT a.attname::text
              FROM unnest(c.conkey) WITH ORDINALITY k(num, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
              ORDER BY k.ord
            ) AS columns,
            ARRAY(
              SELECT a.attname::text
              FROM unnest(c.confkey) WITH ORDINALITY k(num, ord)
              JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num
              ORDER BY k.ord
            ) AS "referencedColumns"
          FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          JOIN pg_class rc ON rc.oid = c.confrelid
          JOIN pg_namespace rn ON rn.oid = rc.relnamespace
          WHERE c.contype = 'f'
            AND n.nspname = $1
            AND ($2::text IS NULL OR cl.relname = $2)
          ORDER BY cl.relname, c.conname
        `,
        [schema, table ?? null],
      );

      return result.rows;
    });
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query<SchemaColumnRow>(
        `
          SELECT
            c.table_name AS "table",
            c.column_name AS name,
            c.data_type AS "dataType",
            (c.is_nullable = 'YES') AS nullable,
            EXISTS (
              SELECT 1
              FROM information_schema.table_constraints tc
              JOIN information_schema.key_column_usage kcu
                ON tc.constraint_name = kcu.constraint_name
                AND tc.constraint_schema = kcu.constraint_schema
                AND tc.table_name = kcu.table_name
              WHERE tc.constraint_type = 'PRIMARY KEY'
                AND tc.table_schema = c.table_schema
                AND tc.table_name = c.table_name
                AND kcu.column_name = c.column_name
            ) AS "isPrimaryKey",
            false AS "isForeignKey"
          FROM information_schema.columns c
          WHERE c.table_schema = $1
          ORDER BY c.table_name, c.ordinal_position
        `,
        [schema],
      );

      return result.rows;
    });
  }

  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    return this.withClient(connection, password, async (client) => {
      const relation = await client.query<{ oid: number; relkind: string }>(
        `
          SELECT c.oid, c.relkind
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2
        `,
        [schema, table],
      );

      const target = relation.rows[0];

      if (!target) return null;

      const quote = this.dialect.quoteIdentifier;
      const tableRef = `${quote(schema)}.${quote(table)}`;

      if (target.relkind === 'v' || target.relkind === 'm') {
        const view = await client.query<{ definition: string }>(
          'SELECT pg_get_viewdef($1::oid, true) AS definition',
          [target.oid],
        );
        const kind = target.relkind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW';

        return `CREATE ${kind} ${tableRef} AS\n${view.rows[0]?.definition.trim() ?? ''}`;
      }

      const columns = await client.query<{
        name: string;
        type: string;
        notnull: boolean;
        default: string | null;
        identity: string;
      }>(
        `
          SELECT
            a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS notnull,
            pg_get_expr(d.adbin, d.adrelid) AS default,
            a.attidentity AS identity
          FROM pg_attribute a
          LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum
        `,
        [target.oid],
      );

      const constraints = await client.query<{ name: string; definition: string }>(
        `
          SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition
          FROM pg_constraint
          WHERE conrelid = $1
          ORDER BY contype = 'p' DESC, conname
        `,
        [target.oid],
      );

      const indexes = await client.query<{ definition: string }>(
        `
          SELECT pg_get_indexdef(i.indexrelid) AS definition
          FROM pg_index i
          WHERE i.indrelid = $1
            AND NOT EXISTS (
              SELECT 1 FROM pg_constraint c
              WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x')
            )
          ORDER BY 1
        `,
        [target.oid],
      );

      const lines = [
        ...columns.rows.map((column) => {
          const parts = [`  ${quote(column.name)} ${column.type}`];

          if (column.identity === 'a') parts.push('GENERATED ALWAYS AS IDENTITY');
          else if (column.identity === 'd') parts.push('GENERATED BY DEFAULT AS IDENTITY');
          else if (column.default !== null) parts.push(`DEFAULT ${column.default}`);

          if (column.notnull) parts.push('NOT NULL');

          return parts.join(' ');
        }),
        ...constraints.rows.map(
          (constraint) => `  CONSTRAINT ${quote(constraint.name)} ${constraint.definition}`,
        ),
      ];

      // Table and column comments (COMMENT ON …).
      const comments = await client.query<{ name: string | null; comment: string }>(
        `
          SELECT NULL AS name, obj_description($1::oid, 'pg_class') AS comment
          UNION ALL
          SELECT a.attname, col_description(a.attrelid, a.attnum)
          FROM pg_attribute a
          WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
        `,
        [target.oid],
      );
      const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
      const commentLines = comments.rows
        .filter((row) => row.comment !== null)
        .map((row) =>
          row.name === null
            ? `COMMENT ON TABLE ${tableRef} IS ${literal(row.comment)};`
            : `COMMENT ON COLUMN ${tableRef}.${quote(row.name)} IS ${literal(row.comment)};`,
        );

      return [
        `CREATE TABLE ${tableRef} (\n${lines.join(',\n')}\n);`,
        ...indexes.rows.map((index) => `${index.definition};`),
        ...(commentLines.length > 0 ? [commentLines.join('\n')] : []),
      ].join('\n\n');
    });
  }

  async getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query<DatabaseRoutine>(
        `
          SELECT
            p.oid::text AS id,
            p.proname AS name,
            n.nspname AS schema,
            CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END AS type,
            pg_get_function_identity_arguments(p.oid) AS arguments,
            CASE WHEN p.prokind = 'p' THEN NULL ELSE pg_get_function_result(p.oid) END AS "returnType"
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1
            AND p.prokind IN ('f', 'p')
            -- Hide functions that belong to extensions.
            AND NOT EXISTS (
              SELECT 1 FROM pg_depend d
              WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
            )
          ORDER BY p.proname, p.oid
        `,
        [schema],
      );

      return result.rows;
    });
  }

  async getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string> {
    if (!/^\d+$/.test(routine.id)) {
      throw new Error('Invalid routine id.');
    }

    return this.withClient(connection, password, async (client) => {
      const result = await client.query<{ definition: string }>(
        `
          SELECT pg_get_functiondef(p.oid) AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.oid = $1::oid AND n.nspname = $2
        `,
        [routine.id, schema],
      );

      const definition = result.rows[0]?.definition;

      if (!definition) throw new Error('Routine not found.');

      return definition;
    });
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    return this.withClient(connection, password, async (client) => {
      const result = await client.query<{ name: string; type: DatabaseSchemaObject['type']; table: string | null }>(
        `
          SELECT c.relname AS name, 'sequence' AS type, NULL AS "table"
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind = 'S'
          UNION ALL
          SELECT t.tgname, 'trigger', c.relname
          FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND NOT t.tgisinternal
          UNION ALL
          SELECT indexname, 'index', tablename FROM pg_indexes WHERE schemaname = $1
          ORDER BY 2, 1, 3
        `,
        [schema],
      );

      return result.rows.map((row) => ({ ...row, schema }));
    });
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    return this.withClient(connection, password, async (client) => {
      if (object.type === 'sequence') {
        const result = await client.query<{
          type: string;
          start: string;
          increment: string;
          min: string;
          max: string;
          cache: string;
          cycle: boolean;
        }>(
          `
            SELECT format_type(s.seqtypid, NULL) AS type, s.seqstart AS start, s.seqincrement AS increment,
                   s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle
            FROM pg_sequence s
            JOIN pg_class c ON c.oid = s.seqrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relname = $2
          `,
          [schema, object.name],
        );
        const row = result.rows[0];
        if (!row) throw new Error(`Sequence ${schema}.${object.name} not found.`);

        return buildSequenceDdl(this.dialect, schema, object.name, {
          dataType: row.type,
          start: row.start,
          increment: row.increment,
          minValue: row.min,
          maxValue: row.max,
          cache: row.cache,
          cycle: row.cycle,
        });
      }

      if (object.type === 'index') {
        const result = await client.query<{ definition: string }>(
          'SELECT indexdef AS definition FROM pg_indexes WHERE schemaname = $1 AND indexname = $2',
          [schema, object.name],
        );
        const definition = result.rows[0]?.definition;
        if (!definition) throw new Error(`Index ${schema}.${object.name} not found.`);
        return `${definition};`;
      }

      if (object.type === 'trigger') {
        const result = await client.query<{ definition: string; function: string | null }>(
          `
            SELECT pg_get_triggerdef(t.oid, true) AS definition, pg_get_functiondef(t.tgfoid) AS function
            FROM pg_trigger t
            JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND t.tgname = $2 AND ($3::text IS NULL OR c.relname = $3)
            ORDER BY c.relname
            LIMIT 1
          `,
          [schema, object.name, object.table],
        );
        const row = result.rows[0];
        if (!row) throw new Error(`Trigger ${object.name} not found.`);

        // The trigger function holds the trigger's logic, so it is shown too.
        return [`${row.definition};`, ...(row.function ? [row.function.trim()] : [])].join('\n\n');
      }

      throw new Error('PostgreSQL has no synonyms.');
    });
  }

  async explain(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    schema?: string,
  ): Promise<ExplainResult> {
    return this.withClient(connection, password, async (client) => {
      await client.query('SET statement_timeout = 30000');

      if (schema) {
        await client.query("SELECT set_config('search_path', $1, false)", [
          postgresSearchPath(schema),
        ]);
      }

      try {
        // The "extended" protocol does not allow multiple statements, so a second
        // statement appended after EXPLAIN never runs.
        // `queryMode` is supported in pg 8.x but missing from @types/pg.
        const config = {
          text: `EXPLAIN (FORMAT JSON) ${stripTrailingSemicolons(sql)}`,
          values: [],
          queryMode: 'extended',
        } as QueryConfig;
        const result = await client.query(config);

        const raw = result.rows[0]?.['QUERY PLAN'] as unknown;
        const plans = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{
          Plan: PgPlan;
        }>;

        let counter = 0;
        const toNode = (plan: PgPlan): ExplainPlanNode => {
          const target = plan['Relation Name'] ?? plan['Index Name'] ?? plan['CTE Name'];
          const details = [
            plan['Index Name'] && plan['Relation Name'] ? `index ${plan['Index Name']}` : null,
            plan['Join Type'] ? `${plan['Join Type']} join` : null,
            plan['Hash Cond'] ?? plan['Merge Cond'] ?? plan['Index Cond'] ?? plan['Join Filter'] ?? null,
            plan['Filter'] ? `filter: ${plan['Filter']}` : null,
            plan['Sort Key'] ? `sort: ${plan['Sort Key'].join(', ')}` : null,
          ].filter(Boolean);

          return {
            id: String(++counter),
            label: target ? `${plan['Node Type']} on ${target}` : plan['Node Type'],
            detail: details.length ? details.join(' · ') : null,
            cost: plan['Total Cost'] ?? null,
            rows: plan['Plan Rows'] ?? null,
            children: (plan.Plans ?? []).map(toNode),
          };
        };

        return {
          nodes: plans.map((entry) => toNode(entry.Plan)),
          raw: JSON.stringify(plans, null, 2),
        };
      } finally {
        await client.query('RESET statement_timeout').catch(() => undefined);
        if (schema) await client.query('RESET search_path').catch(() => undefined);
      }
    });
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    return this.withClient(connection, password, async (client) => {
      await client.query('BEGIN');

      try {
        // Do not wait forever for a locked row (SET LOCAL ends with the transaction).
        await client.query(
          `SET LOCAL lock_timeout = ${EDIT_LOCK_TIMEOUT_MS}; SET LOCAL statement_timeout = ${EDIT_STATEMENT_TIMEOUT_MS}`,
        );
        const affected: number[] = [];

        for (const [index, statement] of statements.entries()) {
          const result = await client.query(statement.sql, statement.parameters);
          assertAffectedRows(statement, result.rowCount ?? 0, index);
          affected.push(result.rowCount ?? 0);
        }

        await client.query('COMMIT');
        return affected;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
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
