import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ConnectionEventsService } from '../connections/connection-events.service';
import { transactionEffect } from './read-only';
import { SqliteDriver } from './sqlite.driver';
import { makeProfile } from './test-helpers';
import { TransactionSessionsService } from './transaction-sessions.service';

describe('transactionEffect', () => {
  it.each([
    ['SELECT 1', { reset: false, writes: 0 }],
    ['UPDATE t SET a = 1; DELETE FROM t', { reset: false, writes: 2 }],
    ['UPDATE t SET a = 1; COMMIT', { reset: true, writes: 0 }],
    ['COMMIT; INSERT INTO t VALUES (1)', { reset: true, writes: 1 }],
    ['ROLLBACK TO SAVEPOINT a', { reset: false, writes: 0 }],
    ['BEGIN; SET x = 1; SAVEPOINT a; RELEASE SAVEPOINT a', { reset: false, writes: 0 }],
    ['CREATE TABLE x (a int)', { reset: false, writes: 1 }],
    ['SELECT * FROM t FOR SHARE', { reset: false, writes: 1 }],
    ['SELECT * FROM t LOCK IN SHARE MODE', { reset: false, writes: 1 }],
    ['SELECT * FROM t FOR UPDATE', { reset: false, writes: 1 }],
    ['SAVEPOINT a; SELECT 1', { pins: true }],
    ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', { pins: true }],
    ['SAVEPOINT a; COMMIT', { reset: true, pins: false }],
    ["SET search_path = x", { pins: false }],
  ])('%p', (sql, effect) => {
    expect(transactionEffect(sql)).toMatchObject(effect);
  });
});

describe('TransactionSessionsService (SQLite)', () => {
  const options = { maxRows: 1000, timeoutMs: 30_000 };
  const sessionId = '00000000-0000-4000-8000-000000000001';

  let directory: string;
  let driver: SqliteDriver;
  let events: ConnectionEventsService;
  let sessions: TransactionSessionsService;
  let profile: ReturnType<typeof makeProfile>;

  const context = () => ({ connection: profile, password: null, driver });
  const run = (sql: string) => sessions.execute(sessionId, context(), sql, [], options);
  /** Row count seen from outside the session (auto-commit connection). */
  const committedCount = async () =>
    (await driver.executeQuery(profile, null, 'SELECT COUNT(*) AS n FROM items', [], options)).rows[0].n;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tukaka-tx-'));
    const file = path.join(directory, 'test.sqlite');
    const seed = new Database(file);
    seed.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    seed.close();

    driver = new SqliteDriver();
    events = new ConnectionEventsService();
    sessions = new TransactionSessionsService(events);
    profile = makeProfile({ database: file });
  });

  afterEach(async () => {
    await sessions.onModuleDestroy();
    await driver.releaseAll();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('keeps changes invisible until commit', async () => {
    const { state } = await run("INSERT INTO items (name) VALUES ('a')");
    expect(state).toMatchObject({ open: true, pending: true, writeCount: 1 });
    expect(state.pendingSince).not.toBeNull();

    // The session sees it; the other connection does not.
    expect((await run('SELECT COUNT(*) AS n FROM items')).result.rows[0].n).toBe(1);
    expect(await committedCount()).toBe(0);

    expect(await sessions.commit(sessionId, profile.id)).toMatchObject({ pending: false, writeCount: 0 });
    expect(await committedCount()).toBe(1);

    // A new transaction starts after commit.
    await run("INSERT INTO items (name) VALUES ('b')");
    expect(await committedCount()).toBe(1);
  });

  it('rolls back on request and when the session ends', async () => {
    await run("INSERT INTO items (name) VALUES ('a')");
    expect(await sessions.rollback(sessionId, profile.id)).toMatchObject({ open: true, pending: false });
    expect((await run('SELECT COUNT(*) AS n FROM items')).result.rows[0].n).toBe(0);

    await run("INSERT INTO items (name) VALUES ('b')");
    expect(await sessions.end(sessionId, profile.id)).toMatchObject({ open: false, pending: false });
    expect(await committedCount()).toBe(0);
  });

  it('starts a new transaction after a COMMIT inside the SQL', async () => {
    const { state } = await run("INSERT INTO items (name) VALUES ('a'); COMMIT");
    expect(state.pending).toBe(false);
    expect(await committedCount()).toBe(1);

    await run("INSERT INTO items (name) VALUES ('b')");
    expect(await committedCount()).toBe(1);
  });

  it('rolls back when the connection profile changes', async () => {
    await run("INSERT INTO items (name) VALUES ('a')");
    events.invalidate(profile.id);
    expect(sessions.state(sessionId).open).toBe(false);

    // Rollback finishes asynchronously; once the lock is gone the other connection sees an empty table.
    await sessions.onModuleDestroy();
    expect(await committedCount()).toBe(0);
  });

  it('does not hold read locks while nothing is changed', async () => {
    const other = () => {
      const db = new Database(path.join(directory, 'test.sqlite'), { timeout: 0 });
      try {
        db.exec("INSERT INTO items (name) VALUES ('other')");
      } finally {
        db.close();
      }
    };

    // A read-only session leaves no lock on the file: others can write right away.
    await run('SELECT * FROM items');
    expect(other).not.toThrow();

    // Reading while changes are pending does not end the transaction.
    await run("INSERT INTO items (name) VALUES ('a')");
    await run('SELECT * FROM items');
    expect(other).toThrow(/locked|busy/i);
    expect(await sessions.rollback(sessionId, profile.id)).toMatchObject({ pending: false });
    expect(await committedCount()).toBe(1);
  });

  it('limits connections held by sessions and scripts', () => {
    const releases = [1, 2, 3].map(() => sessions.reserveDedicated('c1', 'postgresql'));
    expect(() => sessions.reserveDedicated('c1', 'postgresql')).toThrow(/transactions/i);
    // Other profiles and SQLite are not affected.
    expect(() => sessions.reserveDedicated('c2', 'postgresql')()).not.toThrow();
    expect(() => sessions.reserveDedicated('c1', 'sqlite')()).not.toThrow();
    releases[0]();
    expect(() => sessions.reserveDedicated('c1', 'postgresql')()).not.toThrow();
    releases.slice(1).forEach((release) => release());
  });

  it('refuses another connection’s session', async () => {
    await run('SELECT 1');
    await expect(sessions.commit(sessionId, 'other-connection')).rejects.toThrow(/another connection/);
  });
});
