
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
import type { ResultSet } from '@tukaka/contracts';
import { withResultSets, writeSet } from './result-sets';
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
/** İfade başında transaction kontrolü (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT, RELEASE). */
const TRANSACTION_CONTROL =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** Jest gibi ayrı realm'larda `instanceof Error` güvenilmez; mesajı doğrudan oku. */
const errorText = (error: unknown) =>
  String((error as { message?: unknown })?.message ?? error);

/**
 * Satırları tek tek okuyarak limit aşıldığında durur; böylece büyük
 * tablolarda tüm sonuç belleğe alınmaz.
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

  return {
    columns: statement.columns().map((column) => column.name),
    rows,
    truncated,
  };
}

export class SqliteDriver implements DatabaseDriver {
  readonly dialect = sqliteDialect;

  /** better-sqlite3 senkron çalışır; çalışan sorgu kesilemez. */
  readonly supportsCancel = false;
  /**
   * SQLite için havuz yerine bağlantı başına tek, açık tutulan bir handle.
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
        // Kilitli veritabanında bekleme süresi (busy timeout).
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
   * Not: better-sqlite3 senkron çalışır ve çalışan bir sorguyu kesmeyi
   * desteklemez; bu nedenle `timeoutMs` SQLite için uygulanmaz.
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
   * Manual transaction oturumu: dosyaya ayrı bir bağlantı açılır ve BEGIN ile
   * transaction başlatılır. Commit edilene kadar yazma kilidi bu bağlantıda
   * kalır; başka bağlantıların (Data Viewer, diğer uygulamalar) yazmaları
   * kilit kalkana kadar bekler.
   */
  async openSession(connection: ConnectionProfile, _password: string | null): Promise<DriverSession> {
    if (!connection.database) throw new Error('SQLite database file path is required.');

    const db = new Database(connection.database, { readonly: false, fileMustExist: true, timeout: 10_000 });
    db.pragma('foreign_keys = ON');

    // Transaction başındaki değişiklik sayacı: değişmediyse transaction temizdir.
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
        // Okuma yapılmış bir transaction dosyada paylaşımlı kilit tutar ve
        // başka bağlantıların yazmasını engeller: değişiklik yoksa bırakılır.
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

    // SQLite'ta oturum düzeyinde varsayılan şema yoktur: eklenmiş (ATTACH)
    // bir veritabanı seçildiyse nitelenmemiş tablo adları ona yönlendirilir.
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

    const { columns, rows, truncated } = readRows(
      statement,
      parameters,
      options.maxRows,
    );

    return {
      columns,
      rows,
      rowCount: rows.length,
      durationMs: Math.round(performance.now() - startedAt),
      truncated,
      statementCount: 1,
    };
  }

  /**
   * Birden fazla ifade içeren parametresiz betikleri ifade ifade çalıştırır.
   *
   * Son okuma ifadesinin (SELECT) satırları döner; okuma yoksa toplam
   * etkilenen satır sayısı döner. Betik kendi transaction kontrolünü
   * (BEGIN/COMMIT) içermiyorsa tek transaction içinde çalışır ve hata olursa
   * tamamı geri alınır.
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
          // Tetikleyici gövdesi gibi yarım kalmış ifade: sonraki parçayla birleştir.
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
        // Döngü bitti ama ifade hâlâ eksik: SQLite'ın kendi hatasını ver.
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

    // Schema adını SQL identifier olarak güvenli şekilde kaçır.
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

    // Schema ve tablo isimlerini SQL identifier olarak güvenli şekilde kaçır.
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

    // INTEGER PRIMARY KEY (rowid) için ayrı bir indeks kaydı yoktur.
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
        // `to` boşsa hedef tablonun birincil anahtarı kastedilir.
        key.referencedColumns.push(row.to ?? '(primary key)');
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

    return rows.length > 0 ? rows.map((row) => `${row.sql};`).join('\n\n') : null;
  }

  async getRoutines(): Promise<DatabaseRoutine[]> {
    // SQLite'ta kalıcı fonksiyon/prosedür yoktur.
    return [];
  }

  async getRoutineDefinition(): Promise<string> {
    throw new Error('SQLite does not support stored routines.');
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

    // prepare() tek ifadeye izin verir; ikinci bir ifade hata verir.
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

  release(connectionId: string): Promise<void> {
    return this.handles.release(connectionId);
  }

  releaseAll(): Promise<void> {
    return this.handles.releaseAll();
  }
}
