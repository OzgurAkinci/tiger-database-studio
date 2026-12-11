import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type {
  DatabaseType,
  ExportPageResponse,
  ImportRowsResponse,
  ImportValue,
} from '@tiger-database-studio/contracts';

import { assertSqlDriver, ConnectionContextService } from '../connection-context.service';
import type { ConnectionContext } from '../connection-context.service';
import type { QueryOptions } from '../database-driver.interface';
import { ExportPageDto, ImportRowsDto } from '../dto/table-transfer.dto';
import { assertWritable, findWriteStatement } from '../read-only';
import { isBlankSql, splitSqlSegments, stripTrailingSemicolons } from '../sql-splitter';
import { errorText, TransactionSessionsService } from '../transaction-sessions.service';
import { buildBulkInsert, BulkInsertError, type BulkInsertLimits } from './bulk-insert';

/** Parameter / row limit of a single INSERT statement, per database. */
const INSERT_LIMITS: Partial<Record<DatabaseType, BulkInsertLimits>> = {
  // Limits of 2100 parameters and 1000 rows per VALUES.
  mssql: { maxParameters: 2000, maxRows: 1000 },
  // The UNION ALL form parses slowly for long statements.
  oracle: { maxParameters: 1000, maxRows: 100 },
  db2i: { maxParameters: 2000, maxRows: 500 },
  db2: { maxParameters: 2000, maxRows: 500 },
  sqlite: { maxParameters: 10000, maxRows: 1000 },
};
const DEFAULT_LIMITS: BulkInsertLimits = { maxParameters: 30000, maxRows: 1000 };

const TRANSFER_TIMEOUT_MS = 120_000;

const isScalar = (value: unknown): value is ImportValue =>
  value === null ||
  typeof value === 'string' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  typeof value === 'boolean';

/**
 * Bulk loading from CSV / Excel into a table and paged export of large tables.
 */
@Injectable()
export class TableTransferService {
  private readonly logger = new Logger(TableTransferService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly sessions: TransactionSessionsService,
  ) {}

  async importRows(
    connectionId: string,
    schema: string,
    table: string,
    dto: ImportRowsDto,
  ): Promise<ImportRowsResponse> {
    const context = await this.contextService.resolve(connectionId);
    assertSqlDriver(context.driver, 'Importing data');
    const { connection, password, driver } = context;
    assertWritable(connection);

    if (!dto.rows.every((row) => Array.isArray(row) && row.every(isScalar))) {
      throw new BadRequestException('Values must be text, numbers, booleans or NULL.');
    }
    if (dto.sessionId && !driver.openSession) {
      throw new BadRequestException(
        'This database does not support transactions; import the rows batch by batch instead.',
      );
    }

    const startedAt = performance.now();

    try {
      const tableColumns = await driver.getColumns(connection, password, schema, table);
      if (tableColumns.length === 0) {
        throw new NotFoundException(`Table ${schema}.${table} not found.`);
      }

      let statements;
      try {
        statements = buildBulkInsert(
          driver.dialect,
          schema,
          table,
          tableColumns.map((column) => column.name),
          dto.columns,
          dto.rows,
          INSERT_LIMITS[connection.type] ?? DEFAULT_LIMITS,
        );
      } catch (error) {
        if (error instanceof BulkInsertError) throw new BadRequestException(error.message);
        throw error;
      }

      if (dto.sessionId) {
        const options: QueryOptions = { maxRows: 1, timeoutMs: TRANSFER_TIMEOUT_MS };
        for (const statement of statements) {
          await this.sessions.execute(
            dto.sessionId,
            context,
            statement.sql,
            statement.parameters,
            options,
          );
        }
      } else {
        await driver.executeInTransaction(connection, password, statements);
      }

      return {
        success: true,
        inserted: dto.rows.length,
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = errorText(error);
      this.logger.warn(`Import into ${schema}.${table} failed: ${message}`);
      throw new BadRequestException(message);
    }
  }

  async exportPage(connectionId: string, dto: ExportPageDto): Promise<ExportPageResponse> {
    const context = await this.contextService.resolve(connectionId);
    assertSqlDriver(context.driver, 'Exporting all rows');

    try {
      if (dto.sql !== undefined) return await this.queryPage(context, dto, dto.sql);
      if (dto.schema && dto.table) return await this.tablePage(context, dto, dto.schema, dto.table);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new BadRequestException(errorText(error));
    }
    throw new BadRequestException('Give either a table or a SQL query to export.');
  }

  private async tablePage(
    { connection, password, driver }: ConnectionContext,
    dto: ExportPageDto,
    schema: string,
    table: string,
  ): Promise<ExportPageResponse> {
    const columns = await driver.getColumns(connection, password, schema, table);
    if (columns.length === 0) throw new NotFoundException(`Table ${schema}.${table} not found.`);

    const dialect = driver.dialect;
    const quote = dialect.quoteIdentifier;
    const tableRef = `${quote(schema)}.${quote(table)}`;
    // In ClickHouse the "primary key" is a sorting key and is not unique.
    const primaryKey =
      connection.type === 'clickhouse'
        ? []
        : columns.filter((column) => column.isPrimaryKey).map((column) => column.name);
    const options: QueryOptions = { maxRows: dto.limit, timeoutMs: TRANSFER_TIMEOUT_MS };

    if (primaryKey.length === 0 || dto.offset !== undefined) {
      const offset = dto.offset ?? 0;
      const result = await driver.executeQuery(
        connection,
        password,
        `SELECT * FROM ${tableRef}${dialect.paginate(dto.limit, offset, false)}`,
        [],
        options,
      );
      return {
        columns: result.columns,
        rows: result.rows,
        next: result.rows.length < dto.limit ? null : { offset: offset + result.rows.length },
        keyset: false,
      };
    }

    // Keyset sayfalama: (k1 > v1) OR (k1 = v1 AND k2 > v2) OR ...
    const parameters: unknown[] = [];
    let where = '';
    if (dto.after) {
      if (dto.after.length !== primaryKey.length) {
        throw new BadRequestException('The export position does not match the primary key.');
      }
      const after = dto.after;
      const groups = primaryKey.map((name, index) => {
        const parts = primaryKey.slice(0, index).map((previous, previousIndex) => {
          parameters.push(after[previousIndex]);
          return `${quote(previous)} = ${dialect.placeholder(parameters.length)}`;
        });
        parameters.push(after[index]);
        parts.push(`${quote(name)} > ${dialect.placeholder(parameters.length)}`);
        return `(${parts.join(' AND ')})`;
      });
      where = ` WHERE ${groups.join(' OR ')}`;
    }

    const result = await driver.executeQuery(
      connection,
      password,
      `SELECT * FROM ${tableRef}${where} ORDER BY ${primaryKey.map(quote).join(', ')}${dialect.paginate(dto.limit, 0, true)}`,
      parameters,
      options,
    );

    const last = result.rows.at(-1);
    let next: ExportPageResponse['next'] = null;
    if (last && result.rows.length >= dto.limit) {
      const values = primaryKey.map((name) => last[name]);
      if (!values.every(isKeyValue)) {
        throw new BadRequestException(
          'The primary key values of this table cannot be used to page through it.',
        );
      }
      next = { after: values.map(keyValue) };
    }

    return { columns: result.columns, rows: result.rows, next, keyset: true };
  }

  private async queryPage(
    { connection, password, driver }: ConnectionContext,
    dto: ExportPageDto,
    sql: string,
  ): Promise<ExportPageResponse> {
    const statements = splitSqlSegments(sql).filter((segment) => !isBlankSql(segment));
    if (statements.length !== 1) {
      throw new BadRequestException('Only a single SELECT statement can be exported.');
    }
    const write = findWriteStatement(sql);
    if (write) {
      throw new BadRequestException(`Only a SELECT can be exported (${write}).`);
    }

    const offset = dto.offset ?? 0;
    const inner = stripTrailingSemicolons(statements[0]);
    const result = await driver.executeQuery(
      connection,
      password,
      `SELECT * FROM (${inner}) tiger_export${driver.dialect.paginate(dto.limit, offset, false)}`,
      [],
      {
        maxRows: dto.limit,
        timeoutMs: TRANSFER_TIMEOUT_MS,
        ...(dto.schema && { schema: dto.schema }),
      },
    );

    return {
      columns: result.columns,
      rows: result.rows,
      next: result.rows.length < dto.limit ? null : { offset: offset + result.rows.length },
      keyset: false,
    };
  }
}

const isKeyValue = (value: unknown) =>
  value instanceof Date || typeof value === 'bigint' || isScalar(value);

/** Converts a key value to a form that fits JSON and the next request's parameters. */
const keyValue = (value: unknown): ImportValue =>
  value instanceof Date
    ? value.toISOString()
    : typeof value === 'bigint'
      ? value.toString()
      : (value as ImportValue);
