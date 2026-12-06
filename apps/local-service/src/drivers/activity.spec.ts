import {
  clickhouseActivity,
  integerId,
  mssqlActivity,
  mysqlActivity,
  oracleActivity,
  oracleSessionId,
  postgresActivity,
} from './activity';

describe('activity monitor mapping', () => {
  it('maps PostgreSQL sessions, lock waits and hidden queries', () => {
    const snapshot = postgresActivity([
      { pid: 10, user_name: 'app', state: 'idle', query: 'SELECT 1', duration_ms: '5000', transaction_ms: null, blocked_by: [], application_name: 'psql' },
      { pid: 11, state: 'idle in transaction', query: 'UPDATE t SET a = 1', duration_ms: '60000', transaction_ms: '61000', blocked_by: [], application_name: 'TUKAKA Database Studio' },
      { pid: 12, state: 'active', query: 'ALTER TABLE t ADD b int', wait_event_type: 'Lock', wait_event: 'relation', duration_ms: '3000', blocked_by: [11] },
      { pid: 13, state: 'active', query: '<insufficient privilege>', duration_ms: '10', blocked_by: [] },
    ]);

    expect(snapshot.sessions.map((s) => [s.id, s.status])).toEqual([
      ['12', 'waiting'],
      ['13', 'active'],
      ['11', 'idleInTransaction'],
      ['10', 'idle'],
    ]);
    const waiting = snapshot.sessions[0];
    expect(waiting).toMatchObject({ blockedBy: ['11'], wait: 'Lock: relation', durationMs: 3000 });
    expect(snapshot.sessions[2]).toMatchObject({ transactionMs: 61000, ownApp: true });
    expect(snapshot.sessions[1].query).toBeNull();
    expect(snapshot.notice).toMatch(/hidden/);
  });

  it('maps MySQL threads with InnoDB lock waits', () => {
    const rows = [
      { id: 5, user_name: 'root', host: '10.0.0.2:5000', db: 'shop', command: 'Sleep', time: 40, state: '', info: null, transaction_ms: '41000' },
      { id: 6, user_name: 'root', command: 'Query', time: 7, state: 'updating', info: 'UPDATE orders SET x = 1', transaction_ms: '7000' },
      { id: 7, user_name: 'web', command: 'Sleep', time: 1, state: '', info: null, transaction_ms: null },
    ];
    const snapshot = mysqlActivity(rows, [{ waiting: 6, blocking: 5 }], false);

    expect(snapshot.sessions.map((s) => [s.id, s.status, s.blockedBy])).toEqual([
      ['6', 'waiting', ['5']],
      ['5', 'idleInTransaction', []],
      ['7', 'idle', []],
    ]);
    expect(snapshot.sessions[1]).toMatchObject({ durationMs: 40000, client: '10.0.0.2:5000' });
    expect(snapshot.showsLocks).toBe(true);
    expect(mysqlActivity(rows, null, true).notice).toMatch(/PROCESS privilege/);
  });

  it('maps SQL Server sessions', () => {
    const snapshot = mssqlActivity([
      { session_id: 51, request_status: 'suspended', wait_type: 'LCK_M_X', blocking_session_id: 52, duration_ms: 9000, query: 'UPDATE t SET a = 1' },
      { session_id: 52, request_status: null, session_status: 'sleeping', transaction_ms: 20000, program_name: 'TUKAKA Database Studio' },
    ]);
    expect(snapshot.sessions.map((s) => [s.id, s.status, s.blockedBy])).toEqual([
      ['51', 'waiting', ['52']],
      ['52', 'idleInTransaction', []],
    ]);
    expect(snapshot.sessions[1].ownApp).toBe(true);
    expect(snapshot.canCancel).toBe(false);
  });

  it('maps Oracle sessions and resolves blockers to sid,serial#', () => {
    const snapshot = oracleActivity([
      { sid: 20, serial: 300, status: 'ACTIVE', wait_class: 'Application', event: 'enq: TX - row lock contention', blocking_session: 21, last_call_et: 12, sql_text: 'UPDATE t SET a = 1' },
      { sid: 21, serial: 7, status: 'INACTIVE', wait_class: 'Idle', event: 'SQL*Net message from client', transaction_ms: 50000, last_call_et: 30 },
    ]);
    expect(snapshot.sessions.map((s) => [s.id, s.status, s.blockedBy, s.wait])).toEqual([
      ['20,300', 'waiting', ['21,7'], 'enq: TX - row lock contention'],
      ['21,7', 'idleInTransaction', [], null],
    ]);
  });

  it('lists ClickHouse queries without its own', () => {
    const snapshot = clickhouseActivity([
      { query_id: 'q1', user: 'default', elapsed: 1.5, query: 'SELECT count() FROM hits', read_rows: '1000', memory_usage: '1048576' },
      { query_id: 'q2', elapsed: 0, query: '/* tukaka-activity */ SELECT …' },
    ]);
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]).toMatchObject({ id: 'q1', durationMs: 1500, state: '1,000 rows read · 1 MB' });
    expect(snapshot.canTerminate).toBe(false);
  });

  it('accepts only well-formed session ids', () => {
    expect(integerId('123')).toBe(123);
    expect(() => integerId('1; DROP TABLE t')).toThrow(/Invalid/);
    expect(oracleSessionId('12,345')).toBe('12,345');
    expect(() => oracleSessionId("12,3' IMMEDIATE")).toThrow(/Invalid/);
  });
});
