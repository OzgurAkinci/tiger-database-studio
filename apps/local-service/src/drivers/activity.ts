/**
 * Activity Monitor: veritabanındaki oturumlar, çalışan sorgular ve kilit
 * beklemeleri. Her veritabanı için sorgu ve satırları ortak biçime çeviren
 * fonksiyonlar burada; sürücüler bunları kendi izleme bağlantılarıyla çalıştırır
 * (havuz dolu olduğunda da çalışsın diye ayrı, tek bağlantılık bir havuz).
 */
import type { ActivitySession, ActivitySnapshot } from '@tukaka/contracts';

export type ActivityRow = Record<string, unknown>;

/** Uygulamanın bağlantılara verdiği ad (PostgreSQL application_name, SQL Server appName). */
export const APP_NAME = 'TUKAKA Database Studio';

/** Sürücülerin döndürdüğü sayı/metin değerini metne çevirir. */
const scalar = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'bigint' ? String(value) : '';

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const result = scalar(value).trim();
  return result === '' ? null : result;
};

const number = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const result = Number(value);
  return Number.isFinite(result) ? Math.max(0, Math.round(result)) : null;
};

/** Oturum kimliği yalnızca rakamlardan oluşmalı (SQL'e yerleştirilmeden önce). */
export function integerId(id: string): number {
  if (!/^\d{1,10}$/.test(id)) throw new Error(`Invalid session id: ${id}`);
  return Number(id);
}

/** Çalışanlar önce, sonra uzun süreliler. */
function sorted(sessions: ActivitySession[]): ActivitySession[] {
  const rank = { waiting: 0, active: 1, idleInTransaction: 2, other: 3, idle: 4 } as const;
  return sessions.sort(
    (a, b) => rank[a.status] - rank[b.status] || (b.durationMs ?? 0) - (a.durationMs ?? 0),
  );
}

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

export const POSTGRES_ACTIVITY_SQL = `/* tukaka-activity */
SELECT pid,
       usename AS user_name,
       datname AS database_name,
       COALESCE(host(client_addr), CASE WHEN client_port = -1 THEN 'local socket' END) AS client,
       application_name,
       state,
       query,
       wait_event_type,
       wait_event,
       (EXTRACT(EPOCH FROM clock_timestamp() - CASE WHEN state = 'active' THEN query_start ELSE state_change END) * 1000)::bigint AS duration_ms,
       (EXTRACT(EPOCH FROM clock_timestamp() - xact_start) * 1000)::bigint AS transaction_ms,
       pg_blocking_pids(pid) AS blocked_by
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid()
   AND backend_type = 'client backend'`;

const HIDDEN_QUERY = '<insufficient privilege>';

export function postgresActivity(rows: ActivityRow[]): ActivitySnapshot {
  let hidden = false;
  const sessions = rows.map((row): ActivitySession => {
    const state = text(row.state);
    const blockedBy = (Array.isArray(row.blocked_by) ? row.blocked_by : []).map(String);
    const query = text(row.query);
    if (query === HIDDEN_QUERY) hidden = true;
    const application = text(row.application_name);
    return {
      id: String(row.pid),
      user: text(row.user_name),
      database: text(row.database_name),
      client: text(row.client),
      application,
      status:
        state === 'active'
          ? blockedBy.length || row.wait_event_type === 'Lock'
            ? 'waiting'
            : 'active'
          : state?.startsWith('idle in transaction')
            ? 'idleInTransaction'
            : state === 'idle'
              ? 'idle'
              : 'other',
      state,
      query: query === HIDDEN_QUERY ? null : query,
      durationMs: number(row.duration_ms),
      transactionMs: number(row.transaction_ms),
      // Boştaki oturumun "Client: ClientRead" beklemesi bilgi taşımaz.
      wait:
        row.wait_event && (state === 'active' || row.wait_event_type !== 'Client')
          ? `${text(row.wait_event_type)}: ${text(row.wait_event)}`
          : null,
      blockedBy,
      ownApp: application?.startsWith(APP_NAME) ?? false,
    };
  });

  return {
    sessions: sorted(sessions),
    canCancel: true,
    canTerminate: true,
    showsLocks: true,
    notice: hidden
      ? "Queries of other users' sessions are hidden. A superuser or a member of pg_read_all_stats sees them."
      : null,
  };
}

// ---------------------------------------------------------------------------
// MySQL / MariaDB
// ---------------------------------------------------------------------------

export const MYSQL_ACTIVITY_SQL = `/* tukaka-activity */
SELECT p.ID AS id, p.USER AS user_name, p.HOST AS host, p.DB AS db, p.COMMAND AS command,
       p.TIME AS time, p.STATE AS state, p.INFO AS info,
       TIMESTAMPDIFF(MICROSECOND, t.trx_started, NOW(6)) DIV 1000 AS transaction_ms
  FROM information_schema.PROCESSLIST p
  LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID
 WHERE p.ID <> CONNECTION_ID() AND p.COMMAND <> 'Daemon'`;

/** INNODB_TRX için PROCESS yetkisi gerekir: yoksa transaction bilgisi olmadan. */
export const MYSQL_ACTIVITY_FALLBACK_SQL = `/* tukaka-activity */
SELECT p.ID AS id, p.USER AS user_name, p.HOST AS host, p.DB AS db, p.COMMAND AS command,
       p.TIME AS time, p.STATE AS state, p.INFO AS info, NULL AS transaction_ms
  FROM information_schema.PROCESSLIST p
 WHERE p.ID <> CONNECTION_ID() AND p.COMMAND <> 'Daemon'`;

/** Satır kilidi beklemeleri: MySQL 8 (sys şeması), ardından MySQL 5.7 / MariaDB. */
export const MYSQL_LOCK_WAIT_SQL = [
  `/* tukaka-activity */ SELECT waiting_pid AS waiting, blocking_pid AS blocking FROM sys.innodb_lock_waits`,
  `/* tukaka-activity */
SELECT r.trx_mysql_thread_id AS waiting, b.trx_mysql_thread_id AS blocking
  FROM information_schema.INNODB_LOCK_WAITS w
  JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id
  JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id`,
];

export function mysqlActivity(
  rows: ActivityRow[],
  lockWaits: ActivityRow[] | null,
  limited: boolean,
): ActivitySnapshot {
  const blockers = new Map<string, string[]>();
  for (const wait of lockWaits ?? []) {
    const waiting = String(wait.waiting);
    blockers.set(waiting, [...(blockers.get(waiting) ?? []), String(wait.blocking)]);
  }

  const sessions = rows.map((row): ActivitySession => {
    const id = String(row.id);
    const command = text(row.command);
    const state = text(row.state);
    const transactionMs = number(row.transaction_ms);
    const blockedBy = [...new Set(blockers.get(id) ?? [])];
    const waiting = blockedBy.length > 0 || /lock/i.test(state ?? '');
    const host = text(row.host);
    return {
      id,
      user: text(row.user_name),
      database: text(row.db),
      client: host,
      application: null,
      status:
        command === 'Sleep'
          ? transactionMs !== null
            ? 'idleInTransaction'
            : 'idle'
          : command === 'Query' || command === 'Execute'
            ? waiting
              ? 'waiting'
              : 'active'
            : 'other',
      state: [command, state].filter(Boolean).join(' · ') || null,
      query: text(row.info),
      durationMs: number(row.time) === null ? null : number(row.time)! * 1000,
      transactionMs,
      wait: waiting ? state : null,
      blockedBy,
      ownApp: null,
    };
  });

  const notes: string[] = [];
  if (limited) {
    notes.push('Your user lacks the PROCESS privilege: only your own sessions and no transaction times are shown.');
  } else if (lockWaits === null) {
    notes.push('Lock waits are not available (the sys schema or InnoDB lock tables cannot be read).');
  }

  return {
    sessions: sorted(sessions),
    canCancel: true,
    canTerminate: true,
    showsLocks: lockWaits !== null,
    notice: notes.join(' ') || null,
  };
}

// ---------------------------------------------------------------------------
// SQL Server
// ---------------------------------------------------------------------------

export const MSSQL_ACTIVITY_SQL = `/* tukaka-activity */
SELECT s.session_id,
       s.login_name,
       DB_NAME(COALESCE(r.database_id, s.database_id)) AS database_name,
       COALESCE(c.client_net_address, s.host_name) AS client,
       s.host_name,
       s.program_name,
       s.status AS session_status,
       r.status AS request_status,
       r.command,
       r.wait_type,
       r.blocking_session_id,
       COALESCE(CAST(r.total_elapsed_time AS bigint),
                CAST(DATEDIFF(SECOND, s.last_request_end_time, GETDATE()) AS bigint) * 1000) AS duration_ms,
       CAST(DATEDIFF(SECOND, tx.begin_time, GETDATE()) AS bigint) * 1000 AS transaction_ms,
       t.text AS query
  FROM sys.dm_exec_sessions s
  LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
  OUTER APPLY (SELECT TOP 1 ec.client_net_address, ec.most_recent_sql_handle
                 FROM sys.dm_exec_connections ec WHERE ec.session_id = s.session_id) c
  OUTER APPLY (SELECT MIN(at.transaction_begin_time) AS begin_time
                 FROM sys.dm_tran_session_transactions st
                 JOIN sys.dm_tran_active_transactions at ON at.transaction_id = st.transaction_id
                WHERE st.session_id = s.session_id) tx
  OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t
 WHERE s.is_user_process = 1 AND s.session_id <> @@SPID`;

export function mssqlActivity(rows: ActivityRow[]): ActivitySnapshot {
  const sessions = rows.map((row): ActivitySession => {
    const request = text(row.request_status);
    const blocker = number(row.blocking_session_id);
    const blockedBy = blocker ? [String(blocker)] : [];
    const waitType = text(row.wait_type);
    const transactionMs = number(row.transaction_ms);
    const program = text(row.program_name);
    return {
      id: String(row.session_id),
      user: text(row.login_name),
      database: text(row.database_name),
      client: text(row.client),
      application: program,
      status: request
        ? blockedBy.length || waitType?.startsWith('LCK')
          ? 'waiting'
          : 'active'
        : transactionMs !== null
          ? 'idleInTransaction'
          : 'idle',
      state: [request ?? text(row.session_status), text(row.command)].filter(Boolean).join(' · ') || null,
      query: text(row.query),
      durationMs: number(row.duration_ms),
      transactionMs,
      wait: waitType,
      blockedBy,
      ownApp: program === APP_NAME,
    };
  });

  return {
    sessions: sorted(sessions),
    // T-SQL'de başka bir oturumun sorgusunu iptal etmenin yolu yoktur; yalnızca KILL.
    canCancel: false,
    canTerminate: true,
    showsLocks: true,
    notice: null,
  };
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

export const ORACLE_ACTIVITY_SQL = `/* tukaka-activity */
SELECT s.sid AS "sid", s.serial# AS "serial", s.username AS "user_name", s.schemaname AS "schema_name",
       s.machine AS "machine", s.program AS "program", s.module AS "module", s.status AS "status",
       s.event AS "event", s.wait_class AS "wait_class", s.blocking_session AS "blocking_session",
       s.last_call_et AS "last_call_et",
       ROUND((SYSDATE - t.start_date) * 86400000) AS "transaction_ms",
       (SELECT q.sql_text FROM v$sql q WHERE q.sql_id = NVL(s.sql_id, s.prev_sql_id) AND ROWNUM = 1) AS "sql_text"
  FROM v$session s
  LEFT JOIN v$transaction t ON t.addr = s.taddr
 WHERE s.type = 'USER' AND s.sid <> SYS_CONTEXT('USERENV', 'SID')`;

/** "sid,serial#" biçimindeki Oracle oturum kimliği. */
export function oracleSessionId(id: string): string {
  if (!/^\d{1,10},\d{1,10}$/.test(id)) throw new Error(`Invalid session id: ${id}`);
  return id;
}

export function oracleActivity(rows: ActivityRow[]): ActivitySnapshot {
  const sessionId = (row: ActivityRow) => `${scalar(row.sid)},${scalar(row.serial)}`;
  const bySid = new Map(rows.map((row) => [scalar(row.sid), sessionId(row)]));
  const sessions = rows.map((row): ActivitySession => {
    const blocker = text(row.blocking_session);
    const blockedBy = blocker ? [bySid.get(blocker) ?? blocker] : [];
    const active = row.status === 'ACTIVE';
    const transactionMs = number(row.transaction_ms);
    const idleWait = row.wait_class === 'Idle';
    return {
      id: sessionId(row),
      user: text(row.user_name),
      database: text(row.schema_name),
      client: text(row.machine),
      application: text(row.module) ?? text(row.program),
      status: active
        ? blockedBy.length || row.wait_class === 'Application'
          ? 'waiting'
          : 'active'
        : transactionMs !== null
          ? 'idleInTransaction'
          : 'idle',
      state: text(row.status),
      query: text(row.sql_text),
      durationMs: number(row.last_call_et) === null ? null : number(row.last_call_et)! * 1000,
      transactionMs,
      wait: idleWait ? null : text(row.event),
      blockedBy,
      ownApp: null,
    };
  });

  return { sessions: sorted(sessions), canCancel: true, canTerminate: true, showsLocks: true, notice: null };
}

// ---------------------------------------------------------------------------
// ClickHouse
// ---------------------------------------------------------------------------

export const CLICKHOUSE_ACTIVITY_SQL = `/* tukaka-activity */
SELECT query_id, user, toString(address) AS address, elapsed, query, client_name, http_user_agent,
       read_rows, memory_usage
  FROM system.processes`;

export function clickhouseActivity(rows: ActivityRow[]): ActivitySnapshot {
  const sessions = rows
    // İzleyicinin kendi sorgusu.
    .filter((row) => !scalar(row.query).includes('/* tukaka-activity */'))
    .map((row): ActivitySession => {
      const application = text(row.client_name) ?? text(row.http_user_agent);
      const memory = number(row.memory_usage);
      return {
        id: String(row.query_id),
        user: text(row.user),
        database: null,
        client: text(row.address),
        application,
        status: 'active',
        state:
          `${number(row.read_rows)?.toLocaleString('en-US') ?? 0} rows read` +
          (memory ? ` · ${Math.round(memory / 1024 / 1024)} MB` : ''),
        query: text(row.query),
        durationMs: row.elapsed === null || row.elapsed === undefined ? null : Math.round(Number(row.elapsed) * 1000),
        transactionMs: null,
        wait: null,
        blockedBy: [],
        ownApp: application?.includes(APP_NAME) ?? null,
      };
    });

  return {
    sessions: sorted(sessions),
    canCancel: true,
    // ClickHouse'ta oturum yoktur; yalnızca sorgular durdurulur.
    canTerminate: false,
    showsLocks: false,
    notice: 'ClickHouse lists running queries only (no sessions or transactions).',
  };
}
