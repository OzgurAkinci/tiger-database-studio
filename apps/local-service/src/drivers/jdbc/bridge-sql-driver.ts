import { randomUUID } from 'node:crypto';

import type { ResultSet } from '@tiger-database-studio/contracts';
import type { ConnectionProfile } from '../../connections/connections.service';
import type {
  DriverSession,
  ParameterizedStatement,
  QueryOptions,
  QueryResult,
} from '../database-driver.interface';
import { PoolRegistry } from '../pool-registry';
import { withResultSets, writeSet } from '../result-sets';
import { splitOracleScript, stripTrailingSemicolons } from '../sql-splitter';
import { JdbcBridge, type JdbcQueryResult } from './jdbc-bridge';

type Row = Record<string, unknown>;

/** JDBC URL, connection properties and driver class for a connection. */
export interface BridgeConnectionConfig {
  url: string;
  properties: Record<string, string>;
  driverClass: string;
}

/** Jar files and driver class of a user-defined driver (Drivers). */
export interface BridgeDriverJars {
  jars: string[];
  driverClass: string | null;
}

/**
 * Shared query execution for the Db2 family drivers that run on the Java JDBC
 * bridge with their own catalog queries (IBM i, Db2 for LUW).
 *
 * Scripts are split like Oracle scripts: SQL PL blocks (BEGIN…END, CREATE
 * PROCEDURE…) end with a line containing only "/", and trailing ";" are removed.
 */
export abstract class BridgeSqlDriver {
  readonly supportsCancel = true;

  private readonly pools: PoolRegistry<string>;

  /**
   * @param custom User-defined driver jars (Drivers); the bundled classpath if absent.
   * @param ownsBridge If the bridge belongs to this driver, releaseAll stops it too.
   */
  constructor(
    protected readonly bridge: JdbcBridge,
    protected readonly custom: BridgeDriverJars | null,
    private readonly ownsBridge: boolean,
  ) {
    this.pools = new PoolRegistry<string>((handle) =>
      this.bridge.close(handle).then(() => undefined),
    );
  }

  /** URL, properties and default driver class; throws for an invalid configuration. */
  protected abstract connectionConfig(connection: ConnectionProfile): BridgeConnectionConfig;

  /** Adjusts catalog query rows before they are returned (e.g. alias names). */
  protected mapRows<T extends Row>(_sql: string, rows: Row[]): T[] {
    return rows as T[];
  }

  protected getHandle(connection: ConnectionProfile, password: string | null): Promise<string> {
    return this.pools.get(connection, password, async () => {
      const { url, properties, driverClass } = this.connectionConfig(connection);
      const { handle } = await this.bridge.open({
        url,
        user: connection.username,
        password,
        properties,
        driverClass: this.custom?.driverClass || driverClass,
        ...(this.custom && { jars: this.custom.jars }),
      });
      return handle;
    });
  }

  /** Runs a catalog query and returns its rows. */
  protected async rows<T extends Row>(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    params: unknown[] = [],
    maxRows = 100_000,
  ): Promise<T[]> {
    const handle = await this.getHandle(connection, password);
    const result = await this.bridge.query({ handle, sql, params, maxRows, timeoutSeconds: 60 });
    return this.mapRows<T>(sql, result.rows);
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
              ...(result.columnTypes?.some(Boolean) && { columnTypes: result.columnTypes }),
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
        ...(last!.columnTypes?.some(Boolean) && { columnTypes: last!.columnTypes }),
        rows: last!.rows,
        rowCount: isRead ? last!.rows.length : affected,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: last!.truncated,
        statementCount: statements.length,
      },
      sets,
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

  async releaseAll(): Promise<void> {
    await this.pools.releaseAll();
    if (this.ownsBridge) this.bridge.stop();
  }
}
