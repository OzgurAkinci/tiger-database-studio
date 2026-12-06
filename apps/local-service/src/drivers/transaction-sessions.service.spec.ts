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
  ])('%p', (sql, effect) => {
    expect(transactionEffect(sql)).toEqual(effect);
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
  /** Oturum dışından (auto-commit bağlantısı) görülen satır sayısı. */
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

    // Oturumun kendisi görür, diğer bağlantı görmez.
    expect((await run('SELECT COUNT(*) AS n FROM items')).result.rows[0].n).toBe(1);
    expect(await committedCount()).toBe(0);

    expect(await sessions.commit(sessionId, profile.id)).toMatchObject({ pending: false, writeCount: 0 });
    expect(await committedCount()).toBe(1);

    // Commit sonrası yeni transaction başlar.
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

    // Geri alma asenkron biter; kilit kalkınca diğer bağlantı boş tabloyu görür.
    await sessions.onModuleDestroy();
    expect(await committedCount()).toBe(0);
  });

  it('refuses another connection’s session', async () => {
    await run('SELECT 1');
    await expect(sessions.commit(sessionId, 'other-connection')).rejects.toThrow(/another connection/);
  });
});
