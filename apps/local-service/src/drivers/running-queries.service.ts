
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import type { CancelQueryResponse } from '@tiger-database-studio/contracts';

interface RunningQuery {
  connectionId: string;
  supportsCancel: boolean;
  cancel: (() => Promise<void>) | null;
  cancelRequested: boolean;
}

export interface RunningQueryHandle {
  /** Passed to the driver's `onCancelAvailable` callback. */
  setCancel(cancel: () => Promise<void>): void;
  /** Whether the user requested cancellation of this query. */
  readonly cancelRequested: boolean;
  /** Must be called when the query finishes (successfully or not). */
  finish(): void;
}

/**
 * Tracks and cancels running queries by the client-provided `queryId`.
 */
@Injectable()
export class RunningQueriesService {
  private readonly logger = new Logger(RunningQueriesService.name);

  private readonly running = new Map<string, RunningQuery>();

  start(
    queryId: string,
    connectionId: string,
    supportsCancel: boolean,
  ): RunningQueryHandle {
    if (this.running.has(queryId)) {
      throw new ConflictException('A query with this id is already running.');
    }

    const entry: RunningQuery = {
      connectionId,
      supportsCancel,
      cancel: null,
      cancelRequested: false,
    };

    this.running.set(queryId, entry);

    return {
      setCancel: (cancel) => {
        entry.cancel = cancel;

        // If cancellation was requested before the driver started the query, apply it immediately.
        if (entry.cancelRequested) {
          void this.invoke(queryId, entry);
        }
      },
      get cancelRequested() {
        return entry.cancelRequested;
      },
      finish: () => {
        if (this.running.get(queryId) === entry) {
          this.running.delete(queryId);
        }
      },
    };
  }

  async cancel(queryId: string): Promise<CancelQueryResponse> {
    const entry = this.running.get(queryId);

    if (!entry) {
      return {
        success: true,
        cancelled: false,
        message: 'Query is not running.',
      };
    }

    // Scripts stop before the next statement (even if the driver cannot cancel).
    entry.cancelRequested = true;

    if (!entry.supportsCancel) {
      return {
        success: false,
        cancelled: false,
        message:
          'Queries on this database type cannot be interrupted; a script stops after the current statement.',
      };
    }

    if (!entry.cancel) {
      return {
        success: true,
        cancelled: true,
        message: 'Cancellation requested.',
      };
    }

    const sent = await this.invoke(queryId, entry);

    return {
      success: sent,
      cancelled: sent,
      message: sent
        ? 'Cancellation sent to the database.'
        : 'Cancellation could not be sent.',
    };
  }

  /** Cancels every running query of a connection (e.g. before disconnecting). */
  async cancelConnection(connectionId: string): Promise<void> {
    await Promise.all(
      [...this.running]
        .filter(([, entry]) => entry.connectionId === connectionId)
        .map(([queryId]) => this.cancel(queryId)),
    );
  }

  private async invoke(queryId: string, entry: RunningQuery): Promise<boolean> {
    try {
      await entry.cancel?.();
      this.logger.log(`Query ${queryId} cancelled.`);
      return true;
    } catch (error) {
      this.logger.warn(
        `Query ${queryId} could not be cancelled: ${String(error)}`,
      );
      return false;
    }
  }
}
