import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import type { QueryResult, TransactionState } from '@tiger-database-studio/contracts';
import type { Subscription } from 'rxjs';

import { ConnectionEventsService } from '../connections/connection-events.service';
import type { ConnectionContext } from './connection-context.service';
import type { DriverSession, QueryOptions } from './database-driver.interface';
import { MAX_DEDICATED_CONNECTIONS } from './connection-limits';
import { transactionEffect } from './read-only';
import { attachMessages, messagesOf } from './server-messages';

/** Sessions unused for this long are rolled back and closed. */
export const SESSION_IDLE_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

interface SessionEntry {
  connectionId: string;
  session: Promise<DriverSession>;
  /** Operations in a session run sequentially (single connection). */
  queue: Promise<unknown>;
  writeCount: number;
  pendingSince: Date | null;
  /** The user used SAVEPOINT / BEGIN / SET TRANSACTION: the transaction is not ended automatically. */
  pinned: boolean;
  lastUsed: number;
  closed: boolean;
}

/**
 * Sessions of query tabs in manual transaction mode: one dedicated connection
 * with auto-commit off per tab. Changes are not persisted until the user
 * commits; rollback, a change to the connection profile, long inactivity or a
 * service shutdown roll them back.
 */
/** The replacement error keeps the server output attached to the original one. */
function keepMessages<T>(original: unknown, replacement: T): T {
  attachMessages(replacement, messagesOf(original) ?? []);
  return replacement;
}

@Injectable()
export class TransactionSessionsService implements OnModuleDestroy {
  private readonly logger = new Logger(TransactionSessionsService.name);
  private readonly sessions = new Map<string, SessionEntry>();
  /** Number of connections reserved by the script runner per connection profile. */
  private readonly reserved = new Map<string, number>();
  private readonly subscription: Subscription;
  private readonly sweeper: NodeJS.Timeout;

  constructor(connectionEvents: ConnectionEventsService) {
    // The connection changed or was deleted: open transactions are rolled back.
    this.subscription = connectionEvents.invalidated$.subscribe((connectionId) => {
      void this.closeConnection(connectionId, 'connection changed');
    });

    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  /**
   * Reserves a long-lived pool connection for a connection profile (script
   * execution); the returned function releases it. Throws when the limit is reached.
   */
  reserveDedicated(connectionId: string, type: string): () => void {
    this.assertCapacity(connectionId, type);
    this.reserved.set(connectionId, (this.reserved.get(connectionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.reserved.get(connectionId) ?? 1) - 1;
      if (count > 0) this.reserved.set(connectionId, count);
      else this.reserved.delete(connectionId);
    };
  }

  /** Keeps manual transaction sessions and scripts from exhausting the pool. */
  private assertCapacity(connectionId: string, type: string): void {
    // SQLite sessions open a separate connection to the file; there is no pool limit.
    if (type === 'sqlite') return;
    let used = this.reserved.get(connectionId) ?? 0;
    for (const entry of this.sessions.values()) {
      if (entry.connectionId === connectionId && !entry.closed) used++;
    }
    if (used >= MAX_DEDICATED_CONNECTIONS) {
      throw new ConflictException(
        `${used} tabs already hold their own connection to this database (open manual transactions or running scripts). ` +
          'Commit or roll back one of them, or wait for a script to finish. ' +
          'The rest of the connections are kept free so that browsing and other queries are never blocked.',
      );
    }
  }

  state(sessionId: string): TransactionState {
    const entry = this.sessions.get(sessionId);
    return {
      sessionId,
      open: Boolean(entry && !entry.closed),
      pending: Boolean(entry && entry.writeCount > 0),
      pendingSince: entry?.pendingSince?.toISOString() ?? null,
      writeCount: entry?.writeCount ?? 0,
    };
  }

  /** Runs the query in the session, opening the session if needed. */
  async execute(
    sessionId: string,
    context: ConnectionContext,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<{ result: QueryResult; state: TransactionState }> {
    const entry = await this.entryFor(sessionId, context);

    const result = await this.enqueue(entry, async () => {
      const session = await entry.session;
      let output: QueryResult;
      try {
        output = await session.execute(sql, parameters, options);
      } finally {
        // Part of the SQL may have run even on error, so it counts as a write.
        this.track(entry, sql);
      }
      // End the transaction if there are no changes yet, so locks held by reads
      // (e.g. a PostgreSQL table lock blocking ALTER TABLE) do not stay open
      // when the user forgets to press Commit.
      if (entry.writeCount === 0 && !entry.pinned && session.endIfClean) {
        await session.endIfClean().catch(() => undefined);
      }
      return output;
    }).catch(async (error: unknown) => {
      if ((error as { transactionRolledBack?: boolean })?.transactionRolledBack) {
        // The server rolled back the transaction (e.g. SQL Server XACT_ABORT).
        entry.writeCount = 0;
        entry.pendingSince = null;
        entry.pinned = false;
        throw keepMessages(
          error,
          new BadRequestException(
            `${errorText(error)}\nThe database rolled back the open transaction after this error; uncommitted changes were lost.`,
          ),
        );
      }
      if (isConnectionLost(error)) {
        const lost = entry.writeCount > 0;
        await this.close(sessionId, 'connection lost');
        throw keepMessages(
          error,
          new BadRequestException(
            `${errorText(error)}\nThe connection was lost${lost ? ' and the open transaction was rolled back' : ''}.`,
          ),
        );
      }
      throw error;
    });

    return { result, state: this.state(sessionId) };
  }

  async commit(sessionId: string, connectionId: string): Promise<TransactionState> {
    const entry = this.existing(sessionId, connectionId);
    if (!entry) return this.state(sessionId);

    await this.enqueue(entry, async () => (await entry.session).commit());
    entry.writeCount = 0;
    entry.pendingSince = null;
    entry.pinned = false;
    return this.state(sessionId);
  }

  async rollback(sessionId: string, connectionId: string): Promise<TransactionState> {
    const entry = this.existing(sessionId, connectionId);
    if (!entry) return this.state(sessionId);

    await this.enqueue(entry, async () => (await entry.session).rollback());
    entry.writeCount = 0;
    entry.pendingSince = null;
    entry.pinned = false;
    return this.state(sessionId);
  }

  /** Closes the session; uncommitted changes are rolled back. */
  async end(sessionId: string, connectionId: string): Promise<TransactionState> {
    if (this.existing(sessionId, connectionId)) await this.close(sessionId, 'ended by user');
    return this.state(sessionId);
  }

  async onModuleDestroy(): Promise<void> {
    this.subscription.unsubscribe();
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id, 'service shutting down')));
  }

  // -------------------------------------------------------------------------

  private existing(sessionId: string, connectionId: string): SessionEntry | null {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed) return null;
    if (entry.connectionId !== connectionId) {
      throw new BadRequestException('This transaction belongs to another connection.');
    }
    entry.lastUsed = Date.now();
    return entry;
  }

  private async entryFor(sessionId: string, context: ConnectionContext): Promise<SessionEntry> {
    const { connection, password, driver } = context;
    const current = this.sessions.get(sessionId);

    if (current && !current.closed) {
      if (current.connectionId !== connection.id) {
        // The tab's connection changed: the old session is rolled back.
        await this.close(sessionId, 'tab switched connection');
      } else {
        current.lastUsed = Date.now();
        return current;
      }
    }

    if (!driver.openSession) {
      throw new BadRequestException(
        'This database does not support transactions. Switch the tab to auto-commit.',
      );
    }

    this.assertCapacity(connection.id, connection.type);

    const entry: SessionEntry = {
      connectionId: connection.id,
      session: driver.openSession(connection, password),
      queue: Promise.resolve(),
      writeCount: 0,
      pendingSince: null,
      pinned: false,
      lastUsed: Date.now(),
      closed: false,
    };

    this.sessions.set(sessionId, entry);
    entry.session.catch(() => {
      if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
    });

    await entry.session;
    return entry;
  }

  private enqueue<T>(entry: SessionEntry, task: () => Promise<T>): Promise<T> {
    const run = entry.queue.then(() => {
      if (entry.closed) throw new BadRequestException('The transaction was closed.');
      entry.lastUsed = Date.now();
      return task();
    });
    entry.queue = run.catch(() => undefined);
    return run;
  }

  private track(entry: SessionEntry, sql: string): void {
    const effect = transactionEffect(sql);
    if (effect.reset) {
      entry.writeCount = 0;
      entry.pendingSince = null;
      entry.pinned = false;
    }
    if (effect.pins) entry.pinned = true;
    if (effect.writes > 0) {
      entry.writeCount += effect.writes;
      entry.pendingSince ??= new Date();
    }
  }

  /**
   * Closes every session of a connection; uncommitted changes are rolled back.
   * Returns the number of sessions that had pending changes.
   */
  async closeConnection(connectionId: string, reason: string): Promise<number> {
    const entries = [...this.sessions].filter(
      ([, entry]) => entry.connectionId === connectionId && !entry.closed,
    );
    const pending = entries.filter(([, entry]) => entry.writeCount > 0).length;

    await Promise.all(entries.map(([id]) => this.close(id, reason)));
    return pending;
  }

  private async close(sessionId: string, reason: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed) return;

    entry.closed = true;
    this.sessions.delete(sessionId);

    if (entry.writeCount > 0) {
      this.logger.warn(`Rolling back an open transaction (${reason}).`);
    }

    // Let the running operation finish, then roll back and release the connection.
    await entry.queue;
    try {
      await (await entry.session).close();
    } catch (error) {
      this.logger.warn(`Closing a transaction session failed: ${errorText(error)}`);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, entry] of this.sessions) {
      if (now - entry.lastUsed > SESSION_IDLE_MS) void this.close(id, 'idle timeout');
    }
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Errors indicating a lost connection: the session is no longer usable. */
export function isConnectionLost(error: unknown): boolean {
  const { code, fatal } = (error ?? {}) as { code?: unknown; fatal?: unknown };
  if (fatal === true) return true;
  if (typeof code === 'string' && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ESOCKET', 'ECONNCLOSED'].includes(code)) {
    return true;
  }
  return /Connection terminated|connection is closed|transaction session is closed|connection of this transaction was lost|JDBC bridge (exited|stopped|is not running)|NJS-003|NJS-500|DPI-1080|ORA-03113|ORA-03114|SQLSTATE 08|08S01|08003|08006/i.test(
    errorText(error),
  );
}
