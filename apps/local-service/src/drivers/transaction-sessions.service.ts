import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import type { QueryResult, TransactionState } from '@tukaka/contracts';
import type { Subscription } from 'rxjs';

import { ConnectionEventsService } from '../connections/connection-events.service';
import type { ConnectionContext } from './connection-context.service';
import type { DriverSession, QueryOptions } from './database-driver.interface';
import { MAX_DEDICATED_CONNECTIONS } from './connection-limits';
import { transactionEffect } from './read-only';

/** Bu süre boyunca kullanılmayan oturum geri alınıp kapatılır. */
export const SESSION_IDLE_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

interface SessionEntry {
  connectionId: string;
  session: Promise<DriverSession>;
  /** Oturumdaki işlemler sırayla çalışır (tek bağlantı). */
  queue: Promise<unknown>;
  writeCount: number;
  pendingSince: Date | null;
  /** Kullanıcı savepoint / BEGIN / SET TRANSACTION kullandı: transaction kendiliğinden bitirilmez. */
  pinned: boolean;
  lastUsed: number;
  closed: boolean;
}

/**
 * Manual transaction modundaki sorgu sekmelerinin oturumları: her sekme için
 * auto-commit'i kapalı, ayrılmış bir bağlantı. Değişiklikler kullanıcı commit
 * edene kadar kalıcı olmaz; rollback, bağlantı profilinin değişmesi, uzun
 * süre kullanılmama ya da servisin kapanması değişiklikleri geri alır.
 */
@Injectable()
export class TransactionSessionsService implements OnModuleDestroy {
  private readonly logger = new Logger(TransactionSessionsService.name);
  private readonly sessions = new Map<string, SessionEntry>();
  /** Betik çalıştırıcının bağlantı başına ayırdığı bağlantı sayısı. */
  private readonly reserved = new Map<string, number>();
  private readonly subscription: Subscription;
  private readonly sweeper: NodeJS.Timeout;

  constructor(connectionEvents: ConnectionEventsService) {
    // Bağlantı değişti ya da silindi: açık transaction'lar geri alınır.
    this.subscription = connectionEvents.invalidated$.subscribe((connectionId) => {
      for (const [id, entry] of this.sessions) {
        if (entry.connectionId === connectionId) void this.close(id, 'connection changed');
      }
    });

    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  /**
   * Bağlantı için havuzdan uzun süreli bir bağlantı ayırır (betik çalıştırma);
   * dönen fonksiyon ayrımı bırakır. Sınır doluysa hata verir.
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

  /** Manual transaction oturumları ve betikler havuzu tüketmesin. */
  private assertCapacity(connectionId: string, type: string): void {
    // SQLite oturumları dosyaya ayrı bağlantı açar; havuz sınırı yoktur.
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

  /** Sorguyu oturumda çalıştırır; oturum yoksa açar. */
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
        // Hata olsa bile SQL'in bir kısmı çalışmış olabilir: yazma sayılır.
        this.track(entry, sql);
      }
      // Henüz hiç değişiklik yoksa transaction'ı bitir: okumaların tuttuğu
      // kilitler (ör. PostgreSQL'de ALTER TABLE'ı bekleten tablo kilidi)
      // kullanıcı Commit'e basmayı unutsa da açık kalmasın.
      if (entry.writeCount === 0 && !entry.pinned && session.endIfClean) {
        await session.endIfClean().catch(() => undefined);
      }
      return output;
    }).catch(async (error: unknown) => {
      if ((error as { transactionRolledBack?: boolean })?.transactionRolledBack) {
        // Sunucu transaction'ı geri aldı (ör. SQL Server XACT_ABORT).
        entry.writeCount = 0;
        entry.pendingSince = null;
        entry.pinned = false;
        throw new BadRequestException(
          `${errorText(error)}\nThe database rolled back the open transaction after this error; uncommitted changes were lost.`,
        );
      }
      if (isConnectionLost(error)) {
        const lost = entry.writeCount > 0;
        await this.close(sessionId, 'connection lost');
        throw new BadRequestException(
          `${errorText(error)}\nThe connection was lost${lost ? ' and the open transaction was rolled back' : ''}.`,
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

  /** Oturumu kapatır; commit edilmemiş değişiklikler geri alınır. */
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
        // Sekmenin bağlantısı değişti: eski oturum geri alınır.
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

  private async close(sessionId: string, reason: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed) return;

    entry.closed = true;
    this.sessions.delete(sessionId);

    if (entry.writeCount > 0) {
      this.logger.warn(`Rolling back an open transaction (${reason}).`);
    }

    // Çalışan işlem bitsin, sonra bağlantı geri alınıp bırakılsın.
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

/** Bağlantının koptuğunu gösteren hatalar: oturum artık kullanılamaz. */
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
