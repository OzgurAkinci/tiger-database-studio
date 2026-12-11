
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type {
  ApplyChangesResponse,
  ErDiagramResponse,
  ErTable,
  ExplainResponse,
  ObjectDefinitionResponse,
  RoutineDefinitionResponse,
  RoutinesResponse,
  RowChange,
  SchemaObjectsResponse,
  SchemaSnapshotResponse,
  SchemaSnapshotTable,
  TableDetailsResponse,
  TableRelationsResponse,
} from '@tiger-database-studio/contracts';

import type { ConnectionProfile } from '../connections/connections.service';
import { QueryHistoryService } from '../queries/query-history.service';
import { assertSqlDriver, ConnectionContextService } from './connection-context.service';
import type { DatabaseDriver } from './database-driver.interface';
import {
  ApplyChangesDto,
  ExplainDto,
  ObjectDefinitionDto,
  RoutineDefinitionDto,
} from './dto/schema-objects.dto';
import { renderStatement } from './sql-dialects';
import {
  buildRowChangeStatements,
  RowChangeError,
} from './table-data/row-changes';
import { assertReadOnlySql, assertWritable } from './read-only';

/** Maximum number of tables shown in the ER diagram. */
const MAX_ER_TABLES = 150;

/** Maximum number of tables in a schema comparison. */
const MAX_SNAPSHOT_TABLES = 2000;
/** Indexes (one query per table) are not read above this many tables. */
const MAX_SNAPSHOT_INDEX_TABLES = 300;
/** Maximum number of index queries running at once. */
const SNAPSHOT_CONCURRENCY = 4;

/** Runs the tasks with at most `limit` of them in flight. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const isScalar = (value: unknown) =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';

@Injectable()
export class SchemaObjectsService {
  private readonly logger = new Logger(SchemaObjectsService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly history: QueryHistoryService,
  ) {}

  async getTableDetails(
    connectionId: string,
    schema: string,
    table: string,
  ): Promise<TableDetailsResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);

    return this.upstream('Table details', async () => {
      const [indexes, foreignKeys, ddl] = await Promise.all([
        driver.getIndexes(connection, password, schema, table),
        driver.getForeignKeys(connection, password, schema, table),
        driver.getTableDdl(connection, password, schema, table),
      ]);

      return {
        success: true,
        connectionId,
        schema,
        table,
        indexes,
        foreignKeys,
        ddl,
      };
    });
  }

  /**
   * Foreign keys of a table: the tables it references and the tables (in the
   * same schema) that reference it.
   */
  async getTableRelations(
    connectionId: string,
    schema: string,
    table: string,
  ): Promise<TableRelationsResponse> {
    const { connection, password, driver } = await this.contextService.resolve(connectionId);

    return this.upstream('Table relations', async () => {
      const all = await driver.getForeignKeys(connection, password, schema);
      return {
        outgoing: all.filter((key) => key.table === table),
        incoming: all
          .filter((key) => key.referencedSchema === schema && key.referencedTable === table)
          .map((key) => ({ ...key, schema })),
      };
    });
  }

  async getRoutines(
    connectionId: string,
    schema: string,
  ): Promise<RoutinesResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);

    return this.upstream('Routines', async () => ({
      success: true,
      connectionId,
      schema,
      routines: await driver.getRoutines(connection, password, schema),
    }));
  }

  async getRoutineDefinition(
    connectionId: string,
    schema: string,
    routineId: string,
    dto: RoutineDefinitionDto,
  ): Promise<RoutineDefinitionResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);

    return this.upstream('Routine definition', async () => ({
      success: true,
      connectionId,
      definition: await driver.getRoutineDefinition(connection, password, schema, {
        id: routineId,
        name: dto.name,
        type: dto.type,
      }),
    }));
  }

  /** Indexes, sequences, triggers and synonyms; empty for databases without them. */
  async getSchemaObjects(connectionId: string, schema: string): Promise<SchemaObjectsResponse> {
    const { connection, password, driver } = await this.contextService.resolve(connectionId);

    return this.upstream('Schema objects', async () => ({
      success: true,
      connectionId,
      schema,
      objects: (await driver.getSchemaObjects?.(connection, password, schema)) ?? [],
    }));
  }

  async getObjectDefinition(
    connectionId: string,
    schema: string,
    dto: ObjectDefinitionDto,
  ): Promise<ObjectDefinitionResponse> {
    const { connection, password, driver } = await this.contextService.resolve(connectionId);

    if (!driver.getObjectDefinition) {
      throw new BadRequestException(`${dto.type} definitions are not supported for this database.`);
    }

    const read = driver.getObjectDefinition.bind(driver);
    return this.upstream('Object definition', async () => ({
      success: true,
      connectionId,
      definition: await read(connection, password, schema, {
        name: dto.name,
        type: dto.type,
        table: dto.table ?? null,
      }),
    }));
  }

  async explain(connectionId: string, dto: ExplainDto): Promise<ExplainResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);

    // Forms such as EXPLAIN ANALYZE may actually execute the statement.
    assertReadOnlySql(connection, dto.sql);

    try {
      const plan = await driver.explain(connection, password, dto.sql, dto.schema);

      return { success: true, connectionId, ...plan };
    } catch (error) {
      // A plan failure is usually an error in the query itself.
      throw new BadRequestException(errorText(error));
    }
  }

  /**
   * Structure of a schema for comparison: tables, columns, foreign keys and
   * (when the table count is reasonable) indexes.
   */
  async getSchemaSnapshot(
    connectionId: string,
    schema: string,
  ): Promise<SchemaSnapshotResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);
    assertSqlDriver(driver, 'Schema comparison');

    return this.upstream('Schema snapshot', async () => {
      const [allTables, columns, foreignKeys] = await Promise.all([
        driver.getTables(connection, password, schema),
        driver.getSchemaColumns(connection, password, schema),
        driver.getForeignKeys(connection, password, schema),
      ]);

      const tables = [...allTables]
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_SNAPSHOT_TABLES);
      const names = new Set(tables.map((table) => table.name));

      const columnsByTable = new Map<string, SchemaSnapshotTable['columns']>();
      for (const column of columns) {
        if (!names.has(column.table)) continue;
        const list = columnsByTable.get(column.table) ?? [];
        list.push({
          name: column.name,
          dataType: column.dataType,
          nullable: column.nullable,
          isPrimaryKey: column.isPrimaryKey,
        });
        columnsByTable.set(column.table, list);
      }

      const baseTables = tables.filter((table) => table.type === 'table');
      const indexesIncluded = baseTables.length <= MAX_SNAPSHOT_INDEX_TABLES;
      const indexes = new Map<string, SchemaSnapshotTable['indexes']>();
      if (indexesIncluded) {
        const lists = await mapLimited(baseTables, SNAPSHOT_CONCURRENCY, (table) =>
          driver
            .getIndexes(connection, password, schema, table.name)
            .catch(() => null),
        );
        baseTables.forEach((table, index) => indexes.set(table.name, lists[index]));
      }

      return {
        success: true,
        connectionId,
        schema,
        databaseType: connection.type,
        tables: tables.map((table) => ({
          name: table.name,
          type: table.type,
          columns: columnsByTable.get(table.name) ?? [],
          indexes: indexes.get(table.name) ?? null,
        })),
        foreignKeys: foreignKeys.filter((key) => names.has(key.table)),
        truncated: allTables.length > tables.length,
        indexesIncluded,
      };
    });
  }

  async getErDiagram(
    connectionId: string,
    schema: string,
  ): Promise<ErDiagramResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);
    assertSqlDriver(driver, 'The ER diagram');

    return this.upstream('ER diagram', async () => {
      const [tables, columns, foreignKeys] = await Promise.all([
        driver.getTables(connection, password, schema),
        driver.getSchemaColumns(connection, password, schema),
        driver.getForeignKeys(connection, password, schema),
      ]);

      // Tables with relationships come first, so they are kept when the limit is exceeded.
      const related = new Set(
        foreignKeys.flatMap((key) => [key.table, key.referencedTable]),
      );
      const selected = [...tables]
        .sort((a, b) => Number(related.has(b.name)) - Number(related.has(a.name)))
        .slice(0, MAX_ER_TABLES);
      const selectedNames = new Set(selected.map((table) => table.name));

      const fkColumns = new Set(
        foreignKeys.flatMap((key) => key.columns.map((column) => `${key.table}.${column}`)),
      );

      const columnsByTable = new Map<string, ErTable['columns']>();

      for (const column of columns) {
        if (!selectedNames.has(column.table)) continue;

        const list = columnsByTable.get(column.table) ?? [];
        list.push({
          name: column.name,
          dataType: column.dataType,
          nullable: column.nullable,
          isPrimaryKey: column.isPrimaryKey,
          isForeignKey: fkColumns.has(`${column.table}.${column.name}`),
        });
        columnsByTable.set(column.table, list);
      }

      return {
        success: true,
        connectionId,
        schema,
        tables: selected
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((table) => ({
            name: table.name,
            type: table.type,
            columns: columnsByTable.get(table.name) ?? [],
          })),
        relationships: foreignKeys.filter(
          (key) =>
            selectedNames.has(key.table) &&
            key.referencedSchema === schema &&
            selectedNames.has(key.referencedTable),
        ),
        truncated: tables.length > selected.length,
      };
    });
  }

  async applyChanges(
    connectionId: string,
    schema: string,
    table: string,
    dto: ApplyChangesDto,
  ): Promise<ApplyChangesResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);
    if (!driver.applyTableChanges) assertSqlDriver(driver, 'Row editing');

    if (!dto.dryRun) assertWritable(connection);

    if (driver.applyTableChanges) {
      return this.applyDriverChanges(connectionId, connection, password, driver, schema, table, dto);
    }

    const changes = dto.changes.map((change): RowChange => {
      const values = change.values ?? {};
      const key = change.key ?? {};

      if (![...Object.values(values), ...Object.values(key)].every(isScalar)) {
        throw new BadRequestException(
          'Cell values must be text, numbers, booleans or NULL.',
        );
      }

      return change.type === 'insert'
        ? { type: 'insert', values }
        : change.type === 'update'
          ? { type: 'update', key, values }
          : { type: 'delete', key };
    });

    const columns = await this.upstream('Table columns', () =>
      driver.getColumns(connection, password, schema, table),
    );

    if (columns.length === 0) {
      throw new NotFoundException(`Table ${schema}.${table} not found.`);
    }

    let statements;

    try {
      statements = buildRowChangeStatements(
        driver.dialect,
        schema,
        table,
        columns,
        changes,
      );
    } catch (error) {
      if (error instanceof RowChangeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    const previews = statements.map((statement) =>
      renderStatement(driver.dialect, statement.sql, statement.parameters),
    );

    if (dto.dryRun) {
      return { success: true, statements: previews, affectedRows: null };
    }

    const startedAt = performance.now();

    try {
      const affectedRows = await driver.executeInTransaction(
        connection,
        password,
        statements,
      );

      this.recordHistory(connectionId, connection.name, previews, 'success', null, startedAt);

      return { success: true, statements: previews, affectedRows };
    } catch (error) {
      const message = errorText(error);

      this.recordHistory(connectionId, connection.name, previews, 'error', message, startedAt);
      this.logger.warn(`Row changes failed on ${schema}.${table}: ${message}`);

      throw new BadRequestException(message);
    }
  }

  /**
   * Row changes for drivers without SQL (MongoDB): the driver converts the
   * values to the document types and returns its own preview text.
   */
  private async applyDriverChanges(
    connectionId: string,
    connection: ConnectionProfile,
    password: string | null,
    driver: DatabaseDriver,
    schema: string,
    table: string,
    dto: ApplyChangesDto,
  ): Promise<ApplyChangesResponse> {
    const changes = dto.changes.map((change): RowChange =>
      change.type === 'insert'
        ? { type: 'insert', values: change.values ?? {} }
        : change.type === 'update'
          ? { type: 'update', key: change.key ?? {}, values: change.values ?? {} }
          : { type: 'delete', key: change.key ?? {} },
    );
    const startedAt = performance.now();

    try {
      const result = await driver.applyTableChanges!(connection, password, schema, table, changes, dto.dryRun === true);
      if (!dto.dryRun) {
        this.recordHistory(connectionId, connection.name, result.statements, 'success', null, startedAt);
      }
      return { success: true, ...result };
    } catch (error) {
      const message = errorText(error);
      if (!dto.dryRun) {
        this.recordHistory(connectionId, connection.name, [], 'error', message, startedAt);
        this.logger.warn(`Row changes failed on ${schema}.${table}: ${message}`);
      }
      throw new BadRequestException(message);
    }
  }

  private recordHistory(
    connectionId: string,
    connectionName: string,
    statements: string[],
    status: 'success' | 'error',
    errorMessage: string | null,
    startedAt: number,
  ) {
    try {
      this.history.record({
        connectionId,
        connectionName,
        sql: statements.map((statement) => `${statement};`).join('\n'),
        status,
        errorMessage,
        rowCount: status === 'success' ? statements.length : null,
        durationMs: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      this.logger.warn(`Query history could not be recorded: ${errorText(error)}`);
    }
  }

  /** Reports target database errors as 502. */
  private async upstream<T>(operation: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;

      const message = errorText(error);
      this.logger.warn(`${operation} failed: ${message}`);
      throw new BadGatewayException(message);
    }
  }
}

function errorText(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error);
}
