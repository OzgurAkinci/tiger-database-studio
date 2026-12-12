
import Database from 'better-sqlite3';

import { ConnectionProfile } from '../connections/connections.service';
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
import type { ResultSet } from '@tiger-database-studio/contracts';
import { typeList } from './column-types';
import { withResultSets, writeSet } from './result-sets';
import { formatDdl } from './ddl-format';
import { sqliteDialect } from './sql-dialects';
import { qualifyTableNames } from './sql-qualify';
import { PoolRegistry } from './pool-registry';

import {
  isBlankSql,
  splitSqlSegments,
  stripTrailingSemicolons,
} from './sql-splitter';

const MULTIPLE_STATEMENTS = /more than one statement/i;
const INCOMPLETE_INPUT = /incomplete input/i;
/** Transaction control at the start of a statement (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT, RELEASE). */
const TRANSACTION_CONTROL =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** `instanceof Error` is unreliable across realms (e.g. Jest); read the message directly. */
const errorText = (error: unknown) =>
  String((error as { message?: unknown })?.message ?? error);

/**
 * Reads rows one by one and stops at the limit, so large tables are not
 * loaded into memory in full.
 */
function readRows(
  statement: Database.Statement,
  parameters: unknown[],
  maxRows: number,
) {
  const rows: Record<string, unknown>[] = [];
  let truncated = false;

  for (const row of statement.iterate(...(parameters as any[]))) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }

    rows.push(row as Record<string, unknown>);
  }

  const columnTypes = typeList(statement.columns().map((column) => column.type));
  return {
    columns: statement.columns().map((column) => column.name),
    // Declared type of the source column (null for expressions).
    ...(columnTypes && { columnTypes }),
    rows,
    truncated,
  };
}

export class SqliteDriver implements DatabaseDriver {
  readonly dialect = sqliteDialect;

  /** better-sqlite3 is synchronous; a running query cannot be interrupted. */
  readonly supportsCancel = false;
  /**
   * For SQLite, a single handle kept open per connection instead of a pool.
   */
  private readonly handles = new PoolRegistry<Database.Database>(
    async (db) => {
      if (db.open) {
        db.close();
      }
    },
  );

  private getDatabase(
    connection: ConnectionProfile,
  ): Promise<Database.Database> {
    return this.handles.get(connection, null, async () => {
      if (!connection.database) {
        throw new Error('SQLite database file path is required.');
      }

      const db = new Database(connection.database, {
        readonly: false,
        fileMustExist: true,
        // Wait time on a locked database (busy timeout).
        timeout: 10_000,
      });

      db.pragma('foreign_keys = ON');

      return db;
    });
  }

  async testConnection(
    connection: ConnectionProfile,
    _password: string | null,
  ): Promise<void> {
    const db = await this.getDatabase(connection);

    db.prepare('SELECT 1').get();
  }

  /**
   * Note: better-sqlite3 is synchronous and cannot interrupt a running query,
   * so `timeoutMs` is not applied to SQLite.
   */
  async executeQuery(
    connection: ConnectionProfile,
    _password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    return this.runOn(await this.getDatabase(connection), connection, sql, parameters, options);
  }

  /**
   * Manual transaction session: a separate connection to the file is opened and
   * a transaction is started with BEGIN. The write lock stays on this
   * connection until commit; writes from other connections (Data Viewer, other
   * applications) wait until the lock is released.
   */
  async openSession(connection: ConnectionProfile, _password: string | null): Promise<DriverSession> {
    if (!connection.database) throw new Error('SQLite database file path is required.');

    const db = new Database(connection.database, { readonly: false, fileMustExist: true, timeout: 10_000 });
    db.pragma('foreign_keys = ON');

    // Change counter at the start of the transaction: unchanged means the transaction is clean.
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    let changesAtBegin = 0;
    const begin = () => {
      db.exec('BEGIN');
      changesAtBegin = changes();
    };
    begin();

    const ensureTransaction = () => {
      if (db.open && !db.inTransaction) begin();
    };

    return {
      execute: async (sql, parameters, options) => {
        try {
          return await this.runOn(db, connection, sql, parameters, options);
        } finally {
          ensureTransaction();
        }
      },
      commit: async () => {
        if (db.inTransaction) db.exec('COMMIT');
        ensureTransaction();
      },
      rollback: async () => {
        if (db.inTransaction) db.exec('ROLLBACK');
        ensureTransaction();
      },
      endIfClean: async () => {
        // A transaction that has read holds a shared lock on the file and blocks
        // writes from other connections, so it is released when there are no changes.
        if (!db.open || !db.inTransaction || changes() !== changesAtBegin) return;
        db.exec('COMMIT');
        ensureTransaction();
      },
      close: async () => {
        if (!db.open) return;
        try {
          if (db.inTransaction) db.exec('ROLLBACK');
        } finally {
          db.close();
        }
      },
    };
  }

  private async runOn(
    db: Database.Database,
    connection: ConnectionProfile,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    const _password = null;

    // SQLite has no per-session default schema: if an attached database (ATTACH)
    // is selected, unqualified table names are redirected to it.
    if (options.schema && options.schema !== 'main') {
      const tables = await this.getTables(connection, _password, options.schema);
      sql = qualifyTableNames(
        sql,
        options.schema,
        tables.map((table) => table.name),
        this.dialect.quoteIdentifier,
      );
    }

    const startedAt = performance.now();

    let statement: Database.Statement;

    try {
      statement = db.prepare(sql);
    } catch (error) {
      if (
        parameters.length === 0 &&
        MULTIPLE_STATEMENTS.test(errorText(error))
      ) {
        return this.executeScript(db, sql, options, startedAt);
      }

      throw error;
    }

    if (!statement.reader) {
      const writeResult = statement.run(...(parameters as any[]));

      return {
        columns: [],
        rows: [],
        rowCount: writeResult.changes,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: false,
        statementCount: 1,
      };
    }

    const { columns, columnTypes, rows, truncated } = readRows(
      statement,
      parameters,
      options.maxRows,
    );

    return {
      columns,
      ...(columnTypes && { columnTypes }),
      rows,
      rowCount: rows.length,
      durationMs: Math.round(performance.now() - startedAt),
      truncated,
      statementCount: 1,
    };
  }

  /**
   * Runs parameterless scripts with several statements one statement at a time.
   *
   * Returns the rows of the last read statement (SELECT), or the total affected
   * row count if there is none. Unless the script contains its own transaction
   * control (BEGIN/COMMIT), it runs in a single transaction and is rolled back
   * entirely on error.
   */
  private executeScript(
    db: Database.Database,
    sql: string,
    options: QueryOptions,
    startedAt: number,
  ): QueryResult {
    const segments = splitSqlSegments(sql);
    const managesTransaction = segments.some((segment) =>
      TRANSACTION_CONTROL.test(segment),
    );

    const run = (): QueryResult => {
      let pending = '';
      let statementCount = 0;
      let changes = 0;
      let lastRead: {
        columns: string[];
        columnTypes?: Array<string | null>;
        rows: Record<string, unknown>[];
        truncated: boolean;
      } | null = null;
      const sets: ResultSet[] = [];

      for (const segment of segments) {
        pending += segment;

        if (isBlankSql(pending)) {
          pending = '';
          continue;
        }

        let statement: Database.Statement;

        try {
          statement = db.prepare(pending);
        } catch (error) {
          // Incomplete statement, such as a trigger body: join it with the next part.
          if (INCOMPLETE_INPUT.test(errorText(error))) {
            continue;
          }

          throw error;
        }

        pending = '';
        statementCount++;

        if (statement.reader) {
          lastRead = readRows(statement, [], options.maxRows);
          sets.push({ ...lastRead, rowCount: lastRead.rows.length });
        } else {
          const changed = statement.run().changes;
          changes += changed;
          sets.push(writeSet(changed));
        }
      }

      if (!isBlankSql(pending)) {
        // The loop ended but the statement is still incomplete: report SQLite's own error.
        db.prepare(pending);
      }

      const durationMs = Math.round(performance.now() - startedAt);

      return withResultSets(
        lastRead
          ? {
              ...lastRead,
              rowCount: lastRead.rows.length,
              durationMs,
              statementCount,
            }
          : {
              columns: [],
              rows: [],
              rowCount: changes,
              durationMs,
              truncated: false,
              statementCount,
            },
        sets,
      );
    };

    return db.inTransaction || managesTransaction
      ? run()
      : db.transaction(run)();
  }

  async getSchemas(
    connection: ConnectionProfile,
    _password: string | null,
  ): Promise<DatabaseSchema[]> {
    const db = await this.getDatabase(connection);

    const rows = db.prepare('PRAGMA database_list').all() as Array<{
      name: string;
    }>;

    return rows
      .filter((row) => row.name !== 'temp')
      .map((row) => ({
        name: row.name,
      }));
  }

  async getTables(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    const db = await this.getDatabase(connection);

    // Safely escape the schema name as an SQL identifier.
    const escapedSchema = schema.replace(/"/g, '""');

    const rows = db
      .prepare(
        `
        SELECT
          name,
          type
        FROM "${escapedSchema}".sqlite_master
        WHERE type IN ('table', 'view')
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name
      `,
      )
      .all() as Array<{
      name: string;
      type: 'table' | 'view';
    }>;

    return rows.map((row) => ({
      name: row.name,
      schema,
      type: row.type,
    }));
  }

  async getColumns(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const db = await this.getDatabase(connection);

    // Safely escape the schema and table names as SQL identifiers.
    const escapedSchema = schema.replace(/"/g, '""');
    const escapedTable = table.replace(/"/g, '""');

    const columns = db
      .prepare(`PRAGMA "${escapedSchema}".table_info("${escapedTable}")`)
      .all() as Array<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;

    const foreignKeys = db
      .prepare(`PRAGMA "${escapedSchema}".foreign_key_list("${escapedTable}")`)
      .all() as Array<{
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string;
    }>;

    const foreignKeyColumns = new Set(
      foreignKeys.map((foreignKey) => foreignKey.from),
    );

    return columns.map((column) => ({
      name: column.name,
      dataType: column.type || 'BLOB',
      nullable: column.notnull === 0 && column.pk === 0,
      defaultValue: column.dflt_value,
      isPrimaryKey: column.pk > 0,
      isForeignKey: foreignKeyColumns.has(column.name),
      position: column.cid + 1,
    }));
  }

  async getCompletionData(
    connection: ConnectionProfile,
    _password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    const db = await this.getDatabase(connection);

    const schemas = (
      db.prepare('PRAGMA database_list').all() as Array<{ name: string }>
    )
      .map((row) => row.name)
      .filter((name) => name !== 'temp');

    const rows: Array<{ schema: string; table: string; column: string }> = [];

    outer: for (const schema of schemas) {
      const escapedSchema = schema.replace(/"/g, '""');

      const tables = db
        .prepare(
          `
          SELECT name FROM "${escapedSchema}".sqlite_master
          WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
          ORDER BY name
        `,
        )
        .all() as Array<{ name: string }>;

      for (const { name } of tables) {
        const columns = db
          .prepare(
            `PRAGMA "${escapedSchema}".table_info("${name.replace(/"/g, '""')}")`,
          )
          .all() as Array<{ name: string }>;

        for (const column of columns) {
          rows.push({ schema, table: name, column: column.name });

          if (rows.length > maxColumns) {
            break outer;
          }
        }
      }
    }

    return {
      defaultSchema: 'main',
      ...groupCompletionRows(rows, maxColumns),
    };
  }

  private listTables(db: Database.Database, schema: string): string[] {
    return (
      db
        .prepare(
          `SELECT name FROM ${this.dialect.quoteIdentifier(schema)}.sqlite_master
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
           ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
  }

  async getIndexes(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const db = await this.getDatabase(connection);
    const quote = this.dialect.quoteIdentifier;

    const list = db
      .prepare(`PRAGMA ${quote(schema)}.index_list(${quote(table)})`)
      .all() as Array<{ name: string; unique: number; origin: string }>;

    const indexes: DatabaseIndex[] = list.map((index) => ({
      name: index.name,
      unique: index.unique === 1,
      primary: index.origin === 'pk',
      columns: (
        db
          .prepare(`PRAGMA ${quote(schema)}.index_info(${quote(index.name)})`)
          .all() as Array<{ name: string | null }>
      ).map((column) => column.name ?? '(expression)'),
    }));

    // INTEGER PRIMARY KEY (rowid) has no separate index entry.
    if (!indexes.some((index) => index.primary)) {
      const pkColumns = (
        db
          .prepare(`PRAGMA ${quote(schema)}.table_info(${quote(table)})`)
          .all() as Array<{ name: string; pk: number }>
      )
        .filter((column) => column.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((column) => column.name);

      if (pkColumns.length > 0) {
        indexes.unshift({
          name: 'PRIMARY KEY',
          columns: pkColumns,
          unique: true,
          primary: true,
        });
      }
    }

    return indexes;
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    const db = await this.getDatabase(connection);
    const quote = this.dialect.quoteIdentifier;
    const tables = table ? [table] : this.listTables(db, schema);

    return tables.flatMap((tableName) => {
      const rows = db
        .prepare(`PRAGMA ${quote(schema)}.foreign_key_list(${quote(tableName)})`)
        .all() as Array<{ id: number; seq: number; table: string; from: string; to: string | null }>;

      const keys = new Map<number, DatabaseForeignKey>();
      // `REFERENCES other` without columns points to the primary key of the other table.
      const primaryKeys = new Map<string, string[]>();
      const primaryKeyOf = (target: string) => {
        let columns = primaryKeys.get(target);
        if (!columns) {
          columns = (
            db.prepare(`PRAGMA ${quote(schema)}.table_info(${quote(target)})`).all() as Array<{
              name: string;
              pk: number;
            }>
          )
            .filter((column) => column.pk > 0)
            .sort((a, b) => a.pk - b.pk)
            .map((column) => column.name);
          primaryKeys.set(target, columns);
        }
        return columns;
      };

      for (const row of rows.sort((a, b) => a.id - b.id || a.seq - b.seq)) {
        const key = keys.get(row.id) ?? {
          name: `fk_${tableName}_${row.id}`,
          table: tableName,
          columns: [],
          referencedSchema: schema,
          referencedTable: row.table,
          referencedColumns: [],
        };

        key.columns.push(row.from);
        key.referencedColumns.push(row.to ?? primaryKeyOf(row.table)[row.seq] ?? 'rowid');
        keys.set(row.id, key);
      }

      return [...keys.values()];
    });
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    const db = await this.getDatabase(connection);
    const quote = this.dialect.quoteIdentifier;

    return this.listTables(db, schema).flatMap((tableName) =>
      (
        db
          .prepare(`PRAGMA ${quote(schema)}.table_info(${quote(tableName)})`)
          .all() as Array<{ name: string; type: string; notnull: number; pk: number }>
      ).map((column) => ({
        table: tableName,
        name: column.name,
        dataType: column.type || 'BLOB',
        nullable: column.notnull === 0 && column.pk === 0,
        isPrimaryKey: column.pk > 0,
        isForeignKey: false,
      })),
    );
  }

  async getTableDdl(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const db = await this.getDatabase(connection);

    const rows = db
      .prepare(
        `SELECT type, sql FROM ${this.dialect.quoteIdentifier(schema)}.sqlite_master
         WHERE tbl_name = ? AND sql IS NOT NULL
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
      )
      .all(table) as Array<{ type: string; sql: string }>;

    return rows.length > 0 ? rows.map((row) => formatDdl(`${row.sql};`)).join('\n\n') : null;
  }

  async getRoutines(): Promise<DatabaseRoutine[]> {
    // SQLite has no persistent functions or procedures.
    return [];
  }

  async getRoutineDefinition(): Promise<string> {
    throw new Error('SQLite does not support stored routines.');
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const db = await this.getDatabase(connection);
    const rows = db
      .prepare(
        `SELECT name, type, tbl_name AS "table" FROM ${this.dialect.quoteIdentifier(schema)}.sqlite_master
         WHERE type IN ('index', 'trigger') ORDER BY type, name`,
      )
      .all() as Array<{ name: string; type: 'index' | 'trigger'; table: string }>;

    return rows.map((row) => ({ name: row.name, schema, type: row.type, table: row.table }));
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    _password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    if (object.type !== 'trigger' && object.type !== 'index') {
      throw new Error(`SQLite has no ${object.type} objects.`);
    }

    const db = await this.getDatabase(connection);
    const row = db
      .prepare(
        `SELECT sql FROM ${this.dialect.quoteIdentifier(schema)}.sqlite_master WHERE type = ? AND name = ?`,
      )
      .get(object.type, object.name) as { sql: string | null } | undefined;

    if (!row) throw new Error(`${object.type === 'index' ? 'Index' : 'Trigger'} ${object.name} not found.`);
    // Indexes created for PRIMARY KEY / UNIQUE constraints have no statement of their own.
    if (!row.sql) return `-- ${object.name} is created automatically for a PRIMARY KEY or UNIQUE constraint of ${object.table ?? 'the table'}.`;

    return `${row.sql};`;
  }

  async explain(
    connection: ConnectionProfile,
    _password: string | null,
    sql: string,
    schema?: string,
  ): Promise<ExplainResult> {
    const db = await this.getDatabase(connection);

    if (schema && schema !== 'main') {
      const tables = await this.getTables(connection, _password, schema);
      sql = qualifyTableNames(
        sql,
        schema,
        tables.map((table) => table.name),
        this.dialect.quoteIdentifier,
      );
    }

    // prepare() allows a single statement; a second statement raises an error.
    const rows = db
      .prepare(`EXPLAIN QUERY PLAN ${stripTrailingSemicolons(sql)}`)
      .all() as Array<{ id: number; parent: number; detail: string }>;

    const nodes = new Map<number, ExplainPlanNode>();
    const roots: ExplainPlanNode[] = [];

    for (const row of rows) {
      const node: ExplainPlanNode = {
        id: String(row.id),
        label: row.detail,
        detail: null,
        cost: null,
        rows: null,
        children: [],
      };

      nodes.set(row.id, node);
      (nodes.get(row.parent)?.children ?? roots).push(node);
    }

    return {
      nodes: roots,
      raw: rows.map((row) => `${row.id}\t${row.parent}\t${row.detail}`).join('\n'),
    };
  }

  async executeInTransaction(
    connection: ConnectionProfile,
    _password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]> {
    const db = await this.getDatabase(connection);

    return db.transaction(() =>
      statements.map((statement, index) => {
        const { changes } = db
          .prepare(statement.sql)
          .run(...(statement.parameters as any[]));
        assertAffectedRows(statement, changes, index);
        return changes;
      }),
    )();
  }

  /** Connections with an open pool / handle. */
  openConnections(): string[] {
    return this.handles.openKeys();
  }

  release(connectionId: string): Promise<void> {
    return this.handles.release(connectionId);
  }

  releaseAll(): Promise<void> {
    return this.handles.releaseAll();
  }
}
