import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { QueryResult, ResultSet, ScriptEvent } from '@tiger-database-studio/contracts';

import { QueryHistoryService } from '../queries/query-history.service';
import {
  assertSqlDriver,
  ConnectionContext,
  ConnectionContextService,
} from './connection-context.service';
import {
  DEFAULT_QUERY_OPTIONS,
  DriverSession,
  QueryOptions,
} from './database-driver.interface';
import { ExecuteScriptDto } from './dto/execute-script.dto';
import { errorPosition } from './error-position';
import { assertReadOnlySql } from './read-only';
import { RunningQueriesService } from './running-queries.service';
import { messagesOf } from './server-messages';
import {
  isBulkDml,
  isTransactionControl,
  needsAutocommit,
  needsSingleConnection,
  terminated,
} from './script-statements';
import {
  errorText,
  isConnectionLost,
  TransactionSessionsService,
} from './transaction-sessions.service';

export type EmitScriptEvent = (event: ScriptEvent) => Promise<void> | void;

/** Maximum statements / characters grouped into one request. */
const CHUNK_STATEMENTS = 500;
const CHUNK_CHARS = 512 * 1024;
/** Batched commit: once per this many statements or this much time. */
const COMMIT_EVERY_STATEMENTS = 1000;
const COMMIT_EVERY_MS = 1000;
/** Consecutive write results are sent as one event at most this often. */
const RESULT_FLUSH_MS = 100;
const SAVEPOINT = 'tiger_script';
/**
 * Synchronous drivers (better-sqlite3) block the event loop, so control is
 * yielded at this interval to let cancel and other requests through.
 */
const YIELD_EVERY_MS = 50;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface PreparedScript {
  connectionId: string;
  context: ConnectionContext;
  dto: ExecuteScriptDto;
  statements: string[];
  /** Reason the script runs as a single unit, if any. */
  batchReason: string | null;
  /** Connection reserved for a script in auto-commit mode. */
  session: DriverSession | null;
  /** Releases the dedicated connection counter. */
  releaseSlot: () => void;
}

const asSet = (result: QueryResult): ResultSet => ({
  columns: result.columns,
  rows: result.rows,
  rowCount: result.rowCount,
  truncated: result.truncated,
});

const rolledBackByServer = (error: unknown) =>
  Boolean(
    (error as { transactionRolledBack?: boolean } | null)
      ?.transactionRolledBack,
  );

/**
 * Runs a script statement by statement and streams the result of each one.
 *
 * - All statements run on the same connection (SET, temporary tables and USE persist).
 * - Auto-commit: each successful statement is committed. On PostgreSQL and
 *   SQLite every statement runs in a savepoint, so commits are batched;
 *   consecutive INSERT/UPDATE/DELETE statements are sent together in one
 *   request, and if the group fails it is rolled back and rerun one by one
 *   (so the failing statement is known exactly).
 * - Manual: statements run in the tab's transaction session and are not committed.
 * - A script that manages its own transaction (BEGIN/COMMIT) runs as a single
 *   unit in auto-commit mode; inserting commits would change its meaning.
 */
@Injectable()
export class ScriptRunnerService {
  private readonly logger = new Logger(ScriptRunnerService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly runningQueries: RunningQueriesService,
    private readonly history: QueryHistoryService,
    private readonly sessions: TransactionSessionsService,
  ) {}

  /** Checks before streaming starts: failures become normal HTTP responses. */
  async prepare(
    connectionId: string,
    dto: ExecuteScriptDto,
  ): Promise<PreparedScript> {
    const statements = statementTexts(dto.sql, dto.statements);
    const context = await this.contextService.resolve(connectionId);
    assertSqlDriver(context.driver, 'Statement-by-statement scripts');
    const { connection, password, driver } = context;

    assertReadOnlySql(connection, dto.sql);

    const manual = Boolean(dto.sessionId);
    const batchReason = manual
      ? null
      : statements.some(isTransactionControl)
        ? 'The script manages its own transactions, so it ran as a single batch.'
        : statements.some((sql) => needsSingleConnection(connection.type, sql))
          ? 'The script attaches databases, so it ran as a single batch.'
          : null;

    let session: DriverSession | null = null;
    let releaseSlot = () => undefined as void;
    if (!manual && !batchReason && driver.openSession) {
      // A pool connection is held for the duration of the script and counts toward the limit.
      releaseSlot = this.sessions.reserveDedicated(connection.id, connection.type);
      try {
        session = await driver.openSession(connection, password);
      } catch (error) {
        releaseSlot();
        throw error;
      }
    }

    return { connectionId, context, dto, statements, batchReason, session, releaseSlot };
  }

  async run(
    script: PreparedScript,
    emit: EmitScriptEvent,
    signal: AbortSignal,
  ): Promise<void> {
    const { connectionId, context, dto } = script;
    const { connection, driver } = context;
    const handle = dto.queryId
      ? this.runningQueries.start(
          dto.queryId,
          connectionId,
          driver.supportsCancel,
        )
      : null;
    const onAbort = () => {
      if (dto.queryId)
        void this.runningQueries.cancel(dto.queryId).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort);

    const options: QueryOptions = {
      maxRows: dto.maxRows ?? DEFAULT_QUERY_OPTIONS.maxRows,
      timeoutMs: dto.timeoutMs ?? DEFAULT_QUERY_OPTIONS.timeoutMs,
      schema: dto.schema,
      onCancelAvailable: handle
        ? (cancel) => handle.setCancel(cancel)
        : undefined,
    };
    const stopped = () => signal.aborted || Boolean(handle?.cancelRequested);

    try {
      const outcome = script.batchReason
        ? await this.runBatch(script, options, emit, stopped)
        : await this.runStatements(script, options, emit, stopped);

      this.recordHistory({
        connectionId,
        connectionName: connection.name,
        sql: dto.sql,
        status: outcome.status === 'success' ? 'success' : 'error',
        errorMessage:
          outcome.error ??
          (outcome.status === 'cancelled'
            ? 'Script was cancelled.'
            : undefined),
        rowCount: outcome.rowCount,
        durationMs: outcome.durationMs,
      });
      this.logger.log(
        `Script finished (${outcome.status}). Connection: ${connection.name}, Statements: ${outcome.executed}/${script.statements.length}, Failed: ${outcome.failed}, Duration: ${outcome.durationMs}ms`,
      );
    } finally {
      signal.removeEventListener('abort', onAbort);
      handle?.finish();
      await script.session?.close().catch((error: unknown) => {
        this.logger.warn(
          `Script session could not be closed: ${errorText(error)}`,
        );
      });
      script.releaseSlot();
    }
  }

  // -------------------------------------------------------------------------

  private async runBatch(
    script: PreparedScript,
    options: QueryOptions,
    emit: EmitScriptEvent,
    stopped: () => boolean,
  ): Promise<Outcome> {
    const { context, dto, statements } = script;
    const { connection, password, driver } = context;
    const total = statements.length;
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);

    await emit({
      type: 'start',
      total,
      mode: 'batch',
      reason: script.batchReason ?? undefined,
    });

    try {
      const result = await driver.executeQuery(
        connection,
        password,
        dto.sql,
        [],
        options,
      );
      if (result.messages)
        await emit({ type: 'messages', index: -1, messages: result.messages });
      const sets = result.resultSets;
      let rowCount = 0;

      if (sets?.length === total) {
        // The driver returned per-statement results: mark each statement individually.
        const writes = new ResultBuffer(emit);
        for (const [index, set] of sets.entries()) {
          if (set.columns.length > 0) {
            await writes.flush();
            await emit({ type: 'rows', index, set, durationMs: 0 });
          } else {
            rowCount += Math.max(0, set.rowCount);
            await writes.add(index, set.rowCount, 0);
          }
        }
        await writes.flush();
      } else {
        rowCount = result.columns.length > 0 ? 0 : result.rowCount;
        await emit({ type: 'batch', result });
      }

      const outcome: Outcome = {
        status: 'success',
        executed: total,
        failed: 0,
        rowCount,
        durationMs: elapsed(),
      };
      await emit({ type: 'done', ...outcome });
      return outcome;
    } catch (error) {
      const cancelled = stopped();
      const message = cancelled ? 'Script was cancelled.' : errorText(error);
      if (!cancelled) {
        const position = errorPosition(error, dto.sql);
        const messages = messagesOf(error);
        if (messages) await emit({ type: 'messages', index: -1, messages });
        await emit({
          type: 'error',
          index: -1,
          message,
          ...(position && { errorPosition: position }),
          durationMs: elapsed(),
        });
      }
      const outcome: Outcome = {
        status: cancelled ? 'cancelled' : 'error',
        executed: 0,
        failed: cancelled ? 0 : 1,
        rowCount: 0,
        durationMs: elapsed(),
        error: message,
      };
      await emit({ type: 'done', ...outcome });
      return outcome;
    }
  }

  private async runStatements(
    script: PreparedScript,
    options: QueryOptions,
    emit: EmitScriptEvent,
    stopped: () => boolean,
  ): Promise<Outcome> {
    const { context, dto, statements, session } = script;
    const { connection, password, driver } = context;
    const type = connection.type;
    const total = statements.length;
    const manual = Boolean(dto.sessionId);
    const startedAt = performance.now();
    const now = () => performance.now();

    // --- Runner -----------------------------------------------------------
    const exec = (sql: string): Promise<QueryResult> =>
      manual
        ? this.sessions
            .execute(dto.sessionId!, context, sql, [], options)
            .then(({ result }) => result)
        : session
          ? session.execute(sql, [], options)
          : driver.executeQuery(connection, password, sql, [], options);
    const pooled = (sql: string) =>
      driver.executeQuery(connection, password, sql, [], options);

    const transactional = manual || session !== null;
    const fastPath = type === 'postgresql' || type === 'sqlite';
    // The PostgreSQL session already wraps each run in a savepoint; for SQLite we do it.
    const explicitSavepoint = transactional && type === 'sqlite';
    const chunking = transactional && fastPath;
    const batchedCommit = !manual && session !== null && fastPath;

    /** On error, undoes only its own effect. */
    const atomic = async (sql: string): Promise<QueryResult> => {
      if (!explicitSavepoint) return exec(sql);
      await exec(`SAVEPOINT ${SAVEPOINT}`);
      try {
        const result = await exec(sql);
        await exec(`RELEASE ${SAVEPOINT}`);
        return result;
      } catch (error) {
        try {
          await exec(`ROLLBACK TO ${SAVEPOINT}`);
          await exec(`RELEASE ${SAVEPOINT}`);
        } catch {
          // No savepoint: the database rolled back the whole transaction.
          throw Object.assign(
            error instanceof Error ? error : new Error(errorText(error)),
            {
              transactionRolledBack: true,
            },
          );
        }
        throw error;
      }
    };

    // --- State ------------------------------------------------------------
    const writes = new ResultBuffer(emit);
    const send = async (event: ScriptEvent) => {
      await writes.flush();
      await emit(event);
    };
    let executed = 0;
    let failed = 0;
    let affected = 0;
    let status: Outcome['status'] = 'success';
    let fatal: string | null = null;
    let firstError: string | null = null;

    /** First uncommitted statement (auto-commit). */
    let uncommittedFrom = 0;
    let sinceCommit = 0;
    let lastCommit = now();

    const commit = async (next: number) => {
      if (!session || manual) return;
      if (sinceCommit === 0) {
        uncommittedFrom = next;
        return;
      }
      try {
        await session.commit();
      } catch (error) {
        await send({
          type: 'rolledBack',
          from: uncommittedFrom,
          to: next - 1,
          message: `Changes could not be committed: ${errorText(error)}`,
        });
        throw error;
      }
      sinceCommit = 0;
      lastCommit = now();
      uncommittedFrom = next;
    };

    const succeeded = async (next: number, count: number) => {
      executed += count;
      sinceCommit += count;
      if (!batchedCommit) return commit(next);
      if (
        sinceCommit >= COMMIT_EVERY_STATEMENTS ||
        now() - lastCommit >= COMMIT_EVERY_MS
      ) {
        await commit(next);
      }
    };

    /** Server output of the statement (group) at `index`, before its result. */
    const sendMessages = async (
      index: number,
      messages: QueryResult['messages'],
    ) => {
      if (messages?.length) await send({ type: 'messages', index, messages });
    };

    const report = async (
      index: number,
      set: ResultSet,
      durationMs: number,
    ) => {
      if (set.columns.length > 0) {
        await send({ type: 'rows', index, set, durationMs });
      } else {
        affected += Math.max(0, set.rowCount);
        await writes.add(index, set.rowCount, durationMs);
      }
    };

    await emit({ type: 'start', total, mode: 'statements' });

    let index = 0;
    let noChunkBefore = 0;

    try {
      let lastYield = now();
      while (index < total) {
        if (now() - lastYield >= YIELD_EVERY_MS) {
          await yieldToEventLoop();
          lastYield = now();
        }
        if (stopped()) {
          status = 'cancelled';
          break;
        }

        // --- Grouped data modification statements ----------------------------
        if (
          chunking &&
          index >= noChunkBefore &&
          isBulkDml(statements[index])
        ) {
          let end = index + 1;
          let size = statements[index].length;
          while (
            end < total &&
            end - index < CHUNK_STATEMENTS &&
            size < CHUNK_CHARS &&
            isBulkDml(statements[end])
          ) {
            size += statements[end].length;
            end++;
          }

          if (end - index > 1) {
            const count = end - index;
            const chunkStarted = now();
            try {
              const result = await atomic(
                statements.slice(index, end).map(terminated).join('\n'),
              );
              const each = Math.round((now() - chunkStarted) / count);
              await sendMessages(index, result.messages);
              const sets = result.resultSets ?? [asSet(result)];
              if (sets.length === count) {
                for (const [offset, set] of sets.entries())
                  await report(index + offset, set, each);
              } else {
                // The driver returned no per-statement counts.
                affected += Math.max(0, result.rowCount);
                for (let offset = 0; offset < count; offset++)
                  await writes.add(index + offset, -1, each);
              }
              index = end;
              await succeeded(index, count);
              continue;
            } catch (error) {
              if (stopped()) {
                status = 'cancelled';
                break;
              }
              if (isConnectionLost(error) || rolledBackByServer(error)) {
                if (
                  rolledBackByServer(error) &&
                  batchedCommit &&
                  index > uncommittedFrom
                ) {
                  await send({
                    type: 'rolledBack',
                    from: uncommittedFrom,
                    to: index - 1,
                    message:
                      'The database rolled back the transaction; these changes were lost.',
                  });
                }
                throw error;
              }
              // The group was rolled back: run one by one to find the failing statement.
              noChunkBefore = end;
              continue;
            }
          }
        }

        // --- Single statement --------------------------------------------
        const sql = statements[index];
        const outside = Boolean(session) && needsAutocommit(type, sql);
        if (outside) await commit(index);

        const started = now();
        try {
          const result = outside ? await pooled(sql) : await atomic(sql);
          const durationMs = Math.round(now() - started);
          const sets = result.resultSets;
          await sendMessages(index, result.messages);

          if (sets && sets.length > 1) {
            // The range contained several statements (e.g. T-SQL without semicolons).
            const lastRead = sets
              .filter((set) => set.columns.length > 0)
              .at(-1);
            if (lastRead) await report(index, lastRead, durationMs);
            else
              await report(
                index,
                {
                  ...asSet(result),
                  rowCount: sets.reduce((sum, set) => sum + set.rowCount, 0),
                },
                durationMs,
              );
          } else {
            await report(index, asSet(result), durationMs);
          }

          index++;
          if (outside) {
            executed++;
            if (sinceCommit === 0) uncommittedFrom = index;
          } else {
            await succeeded(index, 1);
          }
        } catch (error) {
          if (stopped()) {
            status = 'cancelled';
            break;
          }

          const message = errorText(error);
          const position = errorPosition(error, sql);
          firstError ??= `Statement ${index + 1}: ${message}`;
          failed++;
          executed++;
          await sendMessages(index, messagesOf(error));
          await send({
            type: 'error',
            index,
            message,
            ...(position && { errorPosition: position }),
            durationMs: Math.round(now() - started),
          });

          if (
            rolledBackByServer(error) &&
            batchedCommit &&
            index > uncommittedFrom
          ) {
            await send({
              type: 'rolledBack',
              from: uncommittedFrom,
              to: index - 1,
              message:
                'The database rolled back the transaction after this error; these changes were lost.',
            });
          }
          if (rolledBackByServer(error)) {
            sinceCommit = 0;
            uncommittedFrom = index + 1;
          }
          if (isConnectionLost(error)) {
            status = 'error';
            fatal = message;
            break;
          }
          // For drivers without savepoints, clear the failed statement's trace
          // (earlier ones are already committed).
          if (session && !batchedCommit)
            await session.rollback().catch(() => undefined);

          index++;
          if (dto.onError !== 'continue') {
            status = 'error';
            break;
          }
        }
      }

      await writes.flush();
      // Successful statements persist even if stopped or failed (auto-commit).
      await commit(index);
    } catch (error) {
      await writes.flush().catch(() => undefined);
      status = 'error';
      fatal = errorText(error);
    }

    if (status === 'success' && failed > 0) status = 'error';

    const outcome: Outcome = {
      status,
      executed,
      failed,
      rowCount: affected,
      durationMs: Math.round(now() - startedAt),
      error: fatal ?? firstError ?? undefined,
    };

    await Promise.resolve(
      emit({
        type: 'done',
        status: outcome.status,
        executed,
        failed,
        rowCount: affected,
        durationMs: outcome.durationMs,
        ...(manual && { transaction: this.sessions.state(dto.sessionId!) }),
        ...(fatal && { message: fatal }),
      }),
    ).catch(() => undefined);
    return outcome;
  }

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

interface Outcome {
  status: 'success' | 'error' | 'cancelled';
  executed: number;
  failed: number;
  rowCount: number;
  durationMs: number;
  error?: string;
}

/** Collects consecutive successful write statements into one `result` event. */
class ResultBuffer {
  private pending: {
    index: number;
    rowCounts: number[];
    durationMs: number;
  } | null = null;
  private lastFlush = performance.now();

  constructor(private readonly emit: EmitScriptEvent) {}

  async add(
    index: number,
    rowCount: number,
    durationMs: number,
  ): Promise<void> {
    const pending = this.pending;
    if (pending && pending.index + pending.rowCounts.length === index) {
      pending.rowCounts.push(rowCount);
      pending.durationMs += durationMs;
    } else {
      await this.flush();
      this.pending = { index, rowCounts: [rowCount], durationMs };
    }
    if (
      performance.now() - this.lastFlush >= RESULT_FLUSH_MS ||
      this.pending!.rowCounts.length >= 5000
    ) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    this.lastFlush = performance.now();
    if (pending) await this.emit({ type: 'result', ...pending });
  }
}

/** Validates [from, to, …] ranges and converts them to statement texts. */
export function statementTexts(sql: string, ranges: number[]): string[] {
  if (ranges.length % 2 !== 0)
    throw new BadRequestException('Statement ranges must be pairs.');
  const texts: string[] = [];
  let previous = 0;
  for (let index = 0; index < ranges.length; index += 2) {
    const from = ranges[index];
    const to = ranges[index + 1];
    if (from < previous || to <= from || to > sql.length) {
      throw new BadRequestException(
        `Statement range ${index / 2 + 1} is invalid.`,
      );
    }
    const text = sql.slice(from, to);
    if (!text.trim())
      throw new BadRequestException(`Statement ${index / 2 + 1} is empty.`);
    texts.push(text);
    previous = to;
  }
  return texts;
}
