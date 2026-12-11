
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { TableDataResponse } from '@tiger-database-studio/contracts';

import { assertSqlDriver, ConnectionContextService } from '../connection-context.service';
import { DEFAULT_QUERY_OPTIONS } from '../database-driver.interface';
import { TableDataDto } from '../dto/table-data.dto';
import { buildTableDataQuery } from './table-data-query';

const DEFAULT_PAGE_SIZE = 100;

@Injectable()
export class TableDataService {
  private readonly logger = new Logger(TableDataService.name);

  constructor(private readonly contextService: ConnectionContextService) {}

  async getRows(
    connectionId: string,
    schema: string,
    table: string,
    dto: TableDataDto,
  ): Promise<TableDataResponse> {
    const { connection, password, driver } =
      await this.contextService.resolve(connectionId);
    if (!driver.readTablePage) assertSqlDriver(driver, 'The Data Viewer');

    const limit = dto.limit ?? DEFAULT_PAGE_SIZE;
    const offset = dto.offset ?? 0;

    try {
      // Drivers without SQL (MongoDB) read the page themselves. Their documents
      // have no fixed columns, so filter and sort fields are not checked here.
      if (driver.readTablePage) {
        const startedAt = performance.now();
        const page = await driver.readTablePage(connection, password, schema, table, {
          limit,
          offset,
          sort: dto.sort,
          filters: dto.filters,
          includeTotal: dto.includeTotal !== false,
          timeoutMs: DEFAULT_QUERY_OPTIONS.timeoutMs,
        });
        return {
          success: true,
          connectionId,
          schema,
          table,
          ...page,
          limit,
          offset,
          durationMs: Math.round(performance.now() - startedAt),
        };
      }

      const tableColumns = await driver.getColumns(
        connection,
        password,
        schema,
        table,
      );

      if (tableColumns.length === 0) {
        throw new NotFoundException(`Table ${schema}.${table} not found.`);
      }

      // Verify that the sort and filter columns actually exist in the table. A
      // name differing only in case is mapped to the column (foreign key
      // metadata may spell the referenced columns differently).
      const known = new Set(tableColumns.map((column) => column.name));
      const resolve = (name: string) => {
        if (known.has(name)) return name;
        const matches = tableColumns.filter((column) => column.name.toLowerCase() === name.toLowerCase());
        return matches.length === 1 ? matches[0].name : name;
      };
      const sort = dto.sort && { column: resolve(dto.sort.column), direction: dto.sort.direction };
      const filters = dto.filters?.map((filter) => ({
        column: resolve(filter.column),
        operator: filter.operator,
        ...(filter.value !== undefined && { value: filter.value }),
      }));
      const requested = [
        ...(sort ? [sort.column] : []),
        ...(filters ?? []).map((filter) => filter.column),
      ];
      const unknown = requested.filter((name) => !known.has(name));

      if (unknown.length > 0) {
        throw new BadRequestException(
          `Unknown column(s): ${[...new Set(unknown)].join(', ')}`,
        );
      }

      const query = buildTableDataQuery(driver.dialect, {
        schema,
        table,
        limit,
        offset,
        sort,
        filters,
      });

      const options = {
        maxRows: limit + 1,
        timeoutMs: DEFAULT_QUERY_OPTIONS.timeoutMs,
      };

      const startedAt = performance.now();

      // Show an empty table for errors the driver reports as "no data to read".
      const emptyWhenNoData = async <T>(read: () => Promise<T>, empty: T): Promise<T> => {
        try {
          return await read();
        } catch (error) {
          if (driver.isEmptyTableError?.(error)) return empty;
          throw error;
        }
      };

      const data = await emptyWhenNoData(
        () =>
          driver.executeQuery(
            connection,
            password,
            query.dataSql,
            query.parameters,
            options,
          ),
        { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false, statementCount: 1 },
      );

      let totalCount: number | null = null;

      if (dto.includeTotal !== false) {
        const count = await emptyWhenNoData(
          () =>
            driver.executeQuery(
              connection,
              password,
              query.countSql,
              query.parameters,
              { ...options, maxRows: 1 },
            ),
          { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false, statementCount: 1 },
        );

        // Oracle upper-cases unquoted aliases (TOTAL); read the first value.
        totalCount = Number(Object.values(count.rows[0] ?? {})[0] ?? 0);
      }

      return {
        success: true,
        connectionId,
        schema,
        table,
        columns:
          data.columns.length > 0
            ? data.columns
            : tableColumns.map((column) => column.name),
        rows: data.rows.slice(0, limit),
        limit,
        offset,
        totalCount,
        hasMore: data.rows.length > limit,
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }

      const message = error instanceof Error ? error.message : String(error);

      this.logger.warn(
        `Table data retrieval failed. Connection: ${connection.name}, Table: ${schema}.${table}, Error: ${message}`,
      );

      throw new BadGatewayException(message);
    }
  }
}
