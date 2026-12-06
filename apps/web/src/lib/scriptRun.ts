import type {
  ErrorPosition,
  ExecuteQueryResponse,
  QueryResult,
  ResultSet,
  ScriptEvent,
} from '@tukaka/contracts';

import { locateError, type TextRange } from './errorLocation.ts';
import type { StatementRange } from './sqlStatements.ts';

/** Editör kenar çubuğundaki ifade durumu. */
export type StatementStatus = 'running' | 'ok' | 'error' | 'rolledBack';

export interface StatementMark {
  /** Editör metnindeki aralık. */
  from: number;
  to: number;
  status: StatementStatus;
  /** Üzerine gelince gösterilen açıklama. */
  detail?: string;
}

/**
 * Bir çalıştırmanın işaretleri. `epoch` çalıştırma kimliği, `sql` işaretlerin
 * konumlarının ait olduğu editör metni: editör metni sonradan değiştiyse
 * işaretler değişikliklerle birlikte taşınır.
 */
export interface StatementMarks {
  epoch: string;
  sql: string;
  items: StatementMark[];
}

type DoneEvent = Extract<ScriptEvent, { type: 'done' }>;

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;

const emptySet = (): ResultSet => ({ columns: [], rows: [], rowCount: 0, truncated: false });

/**
 * Betik çalıştırma olaylarını biriktirir; editör işaretlerini, sonuç
 * panelinin verisini ve hata metnini üretir.
 */
export class ScriptProgress {
  readonly total: number;
  readonly statuses: Array<StatementStatus | undefined>;
  private readonly details: string[] = [];
  private readonly sets: Array<ResultSet | undefined> = [];
  executed = 0;
  failed = 0;
  /** Sıradaki (çalışıyor sayılan) ifade. */
  private next = 0;
  private batch: QueryResult | null = null;
  done: DoneEvent | null = null;
  notice: string | null = null;
  private firstError: { index: number; message: string; position?: ErrorPosition } | null = null;

  /**
   * @param sql Çalıştırılan metin (parametreler yerleştirilmiş).
   * @param ranges İfadelerin `sql` içindeki aralıkları.
   * @param toEditor `sql` konumunu editör konumuna çevirir; null ise işaret yok.
   */
  private readonly sql: string;
  private readonly ranges: StatementRange[];
  private readonly toEditor: ((offset: number) => number) | null;

  constructor(sql: string, ranges: StatementRange[], toEditor: ((offset: number) => number) | null) {
    this.sql = sql;
    this.ranges = ranges;
    this.toEditor = toEditor;
    this.total = ranges.length;
    this.statuses = new Array(ranges.length);
  }

  apply(event: ScriptEvent): void {
    switch (event.type) {
      case 'start':
        if (event.mode === 'batch' && event.reason) this.notice = event.reason;
        break;

      case 'result':
        event.rowCounts.forEach((count, offset) => {
          const index = event.index + offset;
          this.statuses[index] = 'ok';
          this.details[index] =
            count >= 0
              ? `Statement ${index + 1}: ${plural(count, 'row')} affected`
              : `Statement ${index + 1}: done`;
          this.sets[index] = { ...emptySet(), rowCount: Math.max(0, count) };
        });
        this.advance(event.index + event.rowCounts.length, event.rowCounts.length);
        break;

      case 'rows':
        this.statuses[event.index] = 'ok';
        this.details[event.index] =
          `Statement ${event.index + 1}: ${plural(event.set.rowCount, 'row')}${event.set.truncated ? '+' : ''} returned · ${event.durationMs} ms`;
        this.sets[event.index] = event.set;
        this.advance(event.index + 1, 1);
        break;

      case 'error': {
        const index = event.index >= 0 ? event.index : this.statementAt(event.errorPosition);
        this.failed++;
        if (index === null) {
          this.firstError ??= { index: -1, message: event.message, position: event.errorPosition };
          break;
        }
        this.statuses[index] = 'error';
        this.details[index] = `Statement ${index + 1}: ${event.message.slice(0, 500)}`;
        this.sets[index] = { ...emptySet(), error: event.message };
        // Toplu çalışan betikte konum tüm metne göredir: ifadeye göre çevrilir.
        const position =
          event.index >= 0 || !event.errorPosition
            ? event.errorPosition
            : this.relativePosition(index, event.errorPosition);
        this.firstError ??= { index, message: event.message, position };
        this.advance(index + 1, 1);
        break;
      }

      case 'rolledBack':
        for (let index = event.from; index <= event.to; index++) {
          if (this.statuses[index] !== 'ok') continue;
          this.statuses[index] = 'rolledBack';
          this.details[index] = `Statement ${index + 1}: ${event.message}`;
        }
        break;

      case 'batch':
        this.batch = event.result;
        this.statuses.fill('ok');
        this.executed = this.total;
        this.next = this.total;
        break;

      case 'done':
        this.done = event;
        this.executed = event.executed;
        break;
    }
  }

  private advance(next: number, count: number) {
    this.executed += count;
    this.next = Math.max(this.next, next);
  }

  /** Tüm metne göre hata konumunun düştüğü ifade. */
  private statementAt(position: ErrorPosition | undefined): number | null {
    const located = position ? locateError(this.sql, position) : null;
    if (!located) return null;
    let found: number | null = null;
    for (let index = 0; index < this.ranges.length && this.ranges[index].from <= located.from; index++) {
      found = index;
    }
    return found;
  }

  private relativePosition(index: number, position: ErrorPosition): ErrorPosition | undefined {
    const located = locateError(this.sql, position);
    if (!located) return undefined;
    return { offset: located.from - this.ranges[index].from };
  }

  /** Editör işaretleri. `running`: sıradaki ifade çalışıyor gösterilir. */
  marks(running: boolean): StatementMark[] {
    const toEditor = this.toEditor;
    if (!toEditor) return [];
    const items: StatementMark[] = [];
    for (let index = 0; index < this.total; index++) {
      const status = this.statuses[index] ?? (running && index === this.next ? 'running' : undefined);
      if (!status) continue;
      const range = this.ranges[index];
      items.push({
        from: toEditor(range.from),
        to: toEditor(range.to),
        status,
        detail: status === 'running' ? `Statement ${index + 1}: running…` : this.details[index],
      });
    }
    return items;
  }

  /** İlk hatanın editördeki aralığı (konum bilinmiyorsa ifadenin ilk satırı). */
  errorRange(): TextRange | null {
    const error = this.firstError;
    if (!error || error.index < 0 || !this.toEditor) return null;
    const range = this.ranges[error.index];
    const text = this.sql.slice(range.from, range.to);
    const located = error.position ? locateError(text, error.position) : null;
    if (located) {
      return {
        from: this.toEditor(range.from + located.from),
        to: Math.max(this.toEditor(range.from + located.from) + 1, this.toEditor(range.from + located.to)),
      };
    }
    const lineEnd = text.indexOf('\n');
    return { from: this.toEditor(range.from), to: this.toEditor(range.from + (lineEnd === -1 ? text.length : lineEnd)) };
  }

  /** Sonuç paneli için birleşik yanıt. */
  result(connectionId: string): ExecuteQueryResponse | null {
    const done = this.done;
    const perStatement = this.sets.length > 0;

    if (this.batch && !perStatement) {
      return {
        ...this.batch,
        success: true,
        connectionId,
        durationMs: done?.durationMs ?? this.batch.durationMs,
        statementCount: this.total,
      };
    }
    if (!perStatement) return null;

    const list = Array.from({ length: this.sets.length }, (_, index) => this.sets[index] ?? emptySet());
    const lastRead = [...list].reverse().find((set) => set.columns.length > 0 && !set.error);

    return {
      success: this.failed === 0 && (!done || done.status === 'success'),
      connectionId,
      columns: lastRead?.columns ?? [],
      rows: lastRead?.rows ?? [],
      rowCount: lastRead ? lastRead.rowCount : (done?.rowCount ?? 0),
      durationMs: done?.durationMs ?? 0,
      truncated: lastRead?.truncated ?? false,
      statementCount: this.executed,
      ...(list.length > 1 && { resultSets: list }),
      ...(done?.transaction && { transaction: done.transaction }),
    };
  }

  /** Mesajlar paneli için hata metni; hata yoksa null. */
  errorText(): string | null {
    const done = this.done;
    if (done?.message) return done.message;
    const error = this.firstError;
    if (!error) return null;

    const where = error.index >= 0 ? `Statement ${error.index + 1} of ${this.total.toLocaleString()}: ` : '';
    const lines = [
      this.failed > 1
        ? `${plural(this.failed, 'statement')} failed. First error — ${where}${error.message}`
        : `${where}${error.message}`,
    ];
    const notRun = this.total - this.executed;
    if (done && done.status !== 'cancelled' && notRun > 0) {
      lines.push(`Execution stopped; ${plural(notRun, 'statement')} after it did not run.`);
    }
    return lines.join('\n');
  }

  /** Bilgi notu (toplu çalışma nedeni, durdurma). */
  summaryNotice(): string | null {
    if (this.done?.status === 'cancelled') {
      return `Stopped after ${this.executed.toLocaleString()} of ${plural(this.total, 'statement')}.`;
    }
    return this.notice;
  }
}
