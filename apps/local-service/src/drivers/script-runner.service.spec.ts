import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Subject } from 'rxjs';

import type { QueryResult, ScriptEvent } from '@tiger-database-studio/contracts';

import type { ConnectionEventsService } from '../connections/connection-events.service';
import type { QueryHistoryService } from '../queries/query-history.service';
import type { ConnectionContextService } from './connection-context.service';
import { RunningQueriesService } from './running-queries.service';
import { attachMessages, withMessages } from './server-messages';
import { ScriptRunnerService, statementTexts } from './script-runner.service';
import { SqliteDriver } from './sqlite.driver';
import { makeProfile } from './test-helpers';
import { TransactionSessionsService } from './transaction-sessions.service';

/** Splits statements after `;` (good enough for tests). */
function ranges(sql: string): number[] {
  const result: number[] = [];
  const pattern = /[^;]+;?/g;
  for (const match of sql.matchAll(pattern)) {
    const text = match[0];
    const lead = text.length - text.trimStart().length;
    if (!text.trim()) continue;
    result.push(match.index + lead, match.index + text.trimEnd().length);
  }
  return result;
}

describe('ScriptRunnerService (SQLite)', () => {
  let directory: string;
  let file: string;
  let driver: SqliteDriver;
  let sessions: TransactionSessionsService;
  let runner: ScriptRunnerService;
  const recorded: unknown[] = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tiger-script-'));
    file = path.join(directory, 'test.sqlite');
    const seed = new Database(file);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    seed.close();

    driver = new SqliteDriver();
    const profile = makeProfile({ database: file });
    const context = { connection: profile, password: null, driver };
    const contextService = {
      resolve: async () => context,
      markConnected: () => undefined,
    } as unknown as ConnectionContextService;
    const history = {
      record: (input: unknown) => recorded.push(input),
    } as unknown as QueryHistoryService;
    sessions = new TransactionSessionsService({
      invalidated$: new Subject<string>(),
    } as unknown as ConnectionEventsService);
    runner = new ScriptRunnerService(
      contextService,
      new RunningQueriesService(),
      history,
      sessions,
    );
    recorded.length = 0;
  });

  afterEach(async () => {
    await sessions.onModuleDestroy();
    await driver.releaseAll();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function run(sql: string, extra: Record<string, unknown> = {}) {
    const events: ScriptEvent[] = [];
    const script = await runner.prepare(makeProfile().id, {
      sql,
      statements: ranges(sql),
      ...extra,
    } as never);
    await runner.run(
      script,
      (event) => void events.push(event),
      new AbortController().signal,
    );
    return events;
  }

  const count = () => {
    const db = new Database(file, { readonly: true });
    try {
      return (db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number })
        .n;
    } finally {
      db.close();
    }
  };

  /** Status per statement: ok / error. */
  function statuses(events: ScriptEvent[]): Record<number, string> {
    const result: Record<number, string> = {};
    for (const event of events) {
      if (event.type === 'result')
        event.rowCounts.forEach((_, k) => (result[event.index + k] = 'ok'));
      if (event.type === 'rows') result[event.index] = 'ok';
      if (event.type === 'error') result[event.index] = 'error';
    }
    return result;
  }

  it('sends server output before each statement result or error', async () => {
    // SQLite has no server output: the driver calls are wrapped to add some.
    const wrap =
      <A extends unknown[]>(run: (...args: A) => Promise<QueryResult>) =>
      async (...args: A) => {
        const sql = String(args.find((arg) => typeof arg === 'string' && /SELECT/i.test(arg)) ?? '');
        try {
          const result = await run(...args);
          return /SELECT/i.test(sql) ? withMessages(result, [{ level: 'output' as const, text: `ran ${sql.trim()}` }]) : result;
        } catch (error) {
          attachMessages(error, [{ level: 'notice', text: 'before failure' }]);
          throw error;
        }
      };
    const executeQuery = driver.executeQuery.bind(driver);
    jest.spyOn(driver, 'executeQuery').mockImplementation(wrap(executeQuery));
    const openSession = driver.openSession.bind(driver);
    jest.spyOn(driver, 'openSession').mockImplementation(async (...args) => {
      const session = await openSession(...args);
      return { ...session, execute: wrap(session.execute.bind(session)) };
    });

    const events = await run('SELECT 1 AS one; SELECT * FROM missing; SELECT 2 AS two;', { onError: 'continue' });
    const order = events
      .filter((event) => event.type !== 'start' && event.type !== 'done')
      .map((event) =>
        event.type === 'messages'
          ? `${event.index}:${event.messages.map((m) => m.text).join('|')}`
          : `${'index' in event ? event.index : '-'}:${event.type}`,
      );
    expect(order).toEqual([
      '0:ran SELECT 1 AS one;',
      '0:rows',
      '1:before failure',
      '1:error',
      '2:ran SELECT 2 AS two;',
      '2:rows',
    ]);
  });

  it('runs statements one by one and reports each result', async () => {
    const sql =
      "INSERT INTO t (name) VALUES ('a'); INSERT INTO t (name) VALUES ('b'); UPDATE t SET name = 'c'; SELECT * FROM t ORDER BY id;";
    const events = await run(sql);

    expect(events[0]).toEqual({ type: 'start', total: 4, mode: 'statements' });
    expect(statuses(events)).toEqual({ 0: 'ok', 1: 'ok', 2: 'ok', 3: 'ok' });
    const rows = events.find((event) => event.type === 'rows');
    expect(rows).toMatchObject({
      index: 3,
      set: { columns: ['id', 'name'], rowCount: 2 },
    });
    const writes = events
      .filter((event) => event.type === 'result')
      .flatMap((event) => event.rowCounts);
    expect(writes).toEqual([1, 1, 2]);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'success',
      executed: 4,
      failed: 0,
      rowCount: 4,
    });
    expect(count()).toBe(2);
    expect(recorded).toHaveLength(1);
  });

  it('stops at the failing statement and keeps the earlier ones (auto-commit)', async () => {
    const values = Array.from(
      { length: 30 },
      (_, i) => `INSERT INTO t (id, name) VALUES (${i + 1}, 'x');`,
    );
    // Statement 21 violates the primary key: the group is rolled back and rerun one by one.
    values[20] = "INSERT INTO t (id, name) VALUES (1, 'dup');";
    const events = await run(values.join('\n'));

    const status = statuses(events);
    expect(Object.keys(status)).toHaveLength(21);
    expect(status[19]).toBe('ok');
    expect(status[20]).toBe('error');
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      index: 20,
      message: expect.stringMatching(/UNIQUE constraint failed/),
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'error',
      executed: 21,
      failed: 1,
    });
    expect(count()).toBe(20);
  });

  it('continues after errors when asked', async () => {
    const sql =
      "INSERT INTO t (id, name) VALUES (1, 'a'); INSERT INTO nope VALUES (1); INSERT INTO t (id, name) VALUES (2, 'b');";
    const events = await run(sql, { onError: 'continue' });

    expect(statuses(events)).toEqual({ 0: 'ok', 1: 'error', 2: 'ok' });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'error',
      executed: 3,
      failed: 1,
    });
    expect(count()).toBe(2);
  });

  it('runs scripts that manage their own transactions as a single batch', async () => {
    const sql = "BEGIN; INSERT INTO t (name) VALUES ('a'); COMMIT;";
    const events = await run(sql);

    expect(events[0]).toMatchObject({ type: 'start', mode: 'batch' });
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'success' });
    expect(count()).toBe(1);
  });

  it('keeps changes uncommitted in manual transaction mode', async () => {
    const sessionId = '00000000-0000-4000-8000-0000000000aa';
    const events = await run(
      "INSERT INTO t (name) VALUES ('a'); INSERT INTO t (name) VALUES ('b');",
      {
        sessionId,
      },
    );

    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'success',
      transaction: { open: true, pending: true },
    });
    expect(count()).toBe(0);
    await sessions.commit(sessionId, makeProfile().id);
    expect(count()).toBe(2);
  });

  it('validates statement ranges', () => {
    expect(statementTexts('SELECT 1; SELECT 2;', [0, 9, 10, 19])).toEqual([
      'SELECT 1;',
      'SELECT 2;',
    ]);
    expect(() => statementTexts('SELECT 1;', [0, 50])).toThrow(/invalid/);
    expect(() => statementTexts('SELECT 1;', [5, 2])).toThrow(/invalid/);
    expect(() => statementTexts('SELECT 1;', [0])).toThrow(/pairs/);
  });
});
