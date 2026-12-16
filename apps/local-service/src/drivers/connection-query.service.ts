import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { ExecuteQueryResponse } from '@tiger-database-studio/contracts';

import { QueryHistoryService } from '../queries/query-history.service';
import { ConnectionContextService } from './connection-context.service';
import {
  DEFAULT_QUERY_OPTIONS,
  QueryOptions,
} from './database-driver.interface';
import { ExecuteQueryDto } from './dto/execute-query.dto';
import { errorPosition } from './error-position';
import { assertReadOnlySql } from './read-only';
import { RunningQueriesService } from './running-queries.service';
import { messagesOf } from './server-messages';
import { TransactionSessionsService } from './transaction-sessions.service';

@Injectable()
export class ConnectionQueryService {
  private readonly logger = new Logger(ConnectionQueryService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly runningQueries: RunningQueriesService,
    private readonly history: QueryHistoryService,
    private readonly sessions: TransactionSessionsService,
  ) {}

  async executeQuery(
    connectionId: string,
    dto: ExecuteQueryDto,
  ): Promise<ExecuteQueryResponse> {
    const context = await this.contextService.resolve(connectionId);
    const { connection, password, driver } = context;

    assertReadOnlySql(connection, dto.sql);

    const handle = dto.queryId
      ? this.runningQueries.start(
          dto.queryId,
          connectionId,
          driver.supportsCancel,
        )
      : null;

    const options: QueryOptions = {
      maxRows: dto.maxRows ?? DEFAULT_QUERY_OPTIONS.maxRows,
      timeoutMs: dto.timeoutMs ?? DEFAULT_QUERY_OPTIONS.timeoutMs,
      schema: dto.schema,
      onCancelAvailable: handle
        ? (cancel) => handle.setCancel(cancel)
        : undefined,
    };

    const startedAt = performance.now();

    try {
      let transaction: ExecuteQueryResponse['transaction'];
      let result;

      if (dto.sessionId) {
        // Manual transaction: runs on the dedicated session without committing.
        ({ result, state: transaction } = await this.sessions.execute(
          dto.sessionId,
          context,
          dto.sql,
          dto.parameters ?? [],
          options,
        ));
      } else {
        result = await driver.executeQuery(
          connection,
          password,
          dto.sql,
          dto.parameters ?? [],
          options,
        );
      }

      this.contextService.markConnected(connectionId);

      if (!dto.skipHistory)
        this.recordHistory({
          connectionId,
          connectionName: connection.name,
          sql: dto.sql,
          status: 'success',
          rowCount: result.rowCount,
          durationMs: result.durationMs,
        });

      this.logger.log(
        `Query executed successfully. Connection: ${connection.name}, Duration: ${result.durationMs}ms, Rows: ${result.rowCount}${result.truncated ? ' (truncated)' : ''}`,
      );

      return {
        success: true,
        connectionId,
        ...result,
        ...(transaction && { transaction }),
      };
    } catch (error) {
      const message = handle?.cancelRequested
        ? 'Query was cancelled.'
        : error instanceof Error
          ? error.message
          : 'Query execution failed.';

      if (!dto.skipHistory)
        this.recordHistory({
          connectionId,
          connectionName: connection.name,
          sql: dto.sql,
          status: 'error',
          errorMessage: message,
          durationMs: Math.round(performance.now() - startedAt),
        });

      this.logger.warn(
        `Query execution failed. Connection: ${connection.name}, Error: ${message}`,
      );

      // SQL errors from the database are user errors: return 400, not 500.
      // Included when known so the editor can highlight the position.
      const position = handle?.cancelRequested
        ? null
        : errorPosition(error, dto.sql);
      // Server output sent before the failure (e.g. RAISE NOTICE before RAISE EXCEPTION).
      const messages = messagesOf(error);
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message,
        ...(position && { errorPosition: position }),
        ...(messages && { messages }),
      });
    } finally {
      handle?.finish();
    }
  }

  /** A failure to record history must not affect the query result. */
  private recordHistory(
    input: Parameters<QueryHistoryService['record']>[0],
  ): void {
    try {
      this.history.record(input);
    } catch (error) {
      this.logger.warn(`Query history could not be recorded: ${String(error)}`);
    }
  }
}
