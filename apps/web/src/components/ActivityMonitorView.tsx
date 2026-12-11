import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActivitySession, ActivitySnapshot, ConnectionProfile } from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import {
  activityCounts,
  blockedCount,
  blockedSessions,
  filterSessions,
  formatDuration,
  leadBlockers,
  STATUS_LABELS,
} from '../lib/activity';
import { connectionSafety } from '../lib/environments';
import { Activity, Copy, FileCode2, Loader2, Lock, RefreshCw, Search, Square, X } from '../icons';

interface ActivityMonitorViewProps {
  connectionId: string;
  connection: ConnectionProfile | undefined;
  /** Whether the tab is visible: data refreshes only while visible. */
  active: boolean;
  /**
   * Set after a disconnect: no automatic requests, since each one would open
   * the connection again. A manual refresh resumes.
   */
  paused?: boolean;
  onResume?: () => void;
  onOpenSql: (sql: string) => void;
}

const INTERVALS: Array<[number, string]> = [
  [0, 'Off'],
  [2_000, '2 s'],
  [5_000, '5 s'],
  [10_000, '10 s'],
  [30_000, '30 s'],
];

/** Transactions open longer than this are highlighted with a warning color. */
const LONG_TRANSACTION_MS = 60_000;

const STATUS_CLASS: Record<ActivitySession['status'], string> = {
  active: 'text-emerald-400',
  waiting: 'text-amber-400',
  idleInTransaction: 'text-amber-300',
  idle: 'text-gray-500',
  other: 'text-gray-400',
};

const cell = 'px-2 py-1 whitespace-nowrap';
const button =
  'flex items-center gap-1.5 rounded border border-(--c-343946) px-2 py-1 text-xs hover:bg-(--c-292e39) disabled:cursor-not-allowed disabled:opacity-40';

/** Sessions, running queries and lock waits in the database. */
export default function ActivityMonitorView({
  connectionId,
  connection,
  active,
  paused = false,
  onResume,
  onOpenSql,
}: ActivityMonitorViewProps) {
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [interval, setIntervalMs] = useState(5_000);
  const [hideIdle, setHideIdle] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const inFlight = useRef(false);

  const safety = connectionSafety(connection);

  // The action result message disappears after a few seconds.
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [message]);

  const refresh = useCallback(async () => {
    // No new request until the previous one finishes (avoids overlap on slow servers).
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const next = await connectionsApi.getActivity(connectionId);
      setSnapshot(next);
      setError(null);
      setUpdatedAt(new Date());
    } catch (caught) {
      setError(errorMessage(caught, 'Sessions could not be loaded.'));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [connectionId]);

  // Refresh immediately when the tab opens or becomes visible again.
  useEffect(() => {
    if (!active || paused) return;
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [active, paused, refresh]);

  useEffect(() => {
    if (!active || paused || interval === 0) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, interval);
    return () => window.clearInterval(timer);
  }, [active, paused, interval, refresh]);

  const refreshNow = () => {
    // Resuming re-runs the effects above, which refresh immediately.
    if (paused) onResume?.();
    else void refresh();
  };

  const sessions = useMemo(() => snapshot?.sessions ?? [], [snapshot]);
  const blocking = useMemo(() => blockedSessions(sessions), [sessions]);
  const leaders = useMemo(() => leadBlockers(sessions), [sessions]);
  const counts = useMemo(() => activityCounts(sessions), [sessions]);
  const visible = useMemo(() => filterSessions(sessions, { hideIdle, search }), [sessions, hideIdle, search]);
  const selected = sessions.find((session) => session.id === selectedId) ?? null;

  const act = async (session: ActivitySession, action: 'cancel' | 'terminate') => {
    const production = safety.environment === 'production' ? '\n\nThis is a PRODUCTION connection.' : '';
    const own = session.ownApp ? '\n\nThis connection belongs to Tiger Database Studio itself.' : '';
    const question =
      action === 'cancel'
        ? `Cancel the running query of session ${session.id}${session.user ? ` (${session.user})` : ''}?\n\nThe session stays connected; its statement fails with a cancellation error.`
        : `Terminate session ${session.id}${session.user ? ` (${session.user})` : ''}?\n\nIts connection is closed and any uncommitted transaction is rolled back. This cannot be undone.`;
    if (!window.confirm(question + own + production)) return;

    setActing(true);
    setMessage(null);
    try {
      await connectionsApi.activityAction(connectionId, session.id, action);
      setMessage(action === 'cancel' ? `Cancel request sent to session ${session.id}.` : `Session ${session.id} terminated.`);
      await refresh();
    } catch (caught) {
      setMessage(null);
      setError(errorMessage(caught, 'The action failed.'));
    } finally {
      setActing(false);
    }
  };

  const actionBlocked = safety.readOnly
    ? 'This connection is read-only.'
    : null;

  return (
    <div className="flex h-full flex-col bg-(--c-111318) text-xs">
      {/* Toolbar */}
      <div className="flex h-11 shrink-0 items-center gap-3 whitespace-nowrap border-b border-(--c-292d36) bg-(--c-171a21) px-4">
        <Activity size={15} className="shrink-0 text-sky-400" />
        <span className="font-semibold text-(--c-e5e7eb)">Activity Monitor</span>
        <span className="min-w-0 truncate text-gray-500">{connection?.name ?? 'Unknown connection'}</span>

        <div className="ml-auto flex shrink-0 items-center gap-3">
          <label className="flex items-center gap-1.5 text-gray-400">
            <input type="checkbox" checked={hideIdle} onChange={(event) => setHideIdle(event.target.checked)} />
            Hide idle
          </label>
          <div className="flex items-center gap-1 rounded border border-(--c-343946) bg-(--c-111318) px-2">
            <Search size={12} className="text-gray-500" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filter sessions…"
              aria-label="Filter sessions"
              className="w-40 bg-transparent py-1 outline-none"
            />
          </div>
          <label className="flex items-center gap-1.5 text-gray-400">
            Auto refresh
            <select
              value={interval}
              onChange={(event) => setIntervalMs(Number(event.target.value))}
              className="rounded border border-(--c-343946) bg-(--c-111318) px-1 py-0.5"
            >
              {INTERVALS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className={button} onClick={refreshNow} disabled={loading} title="Refresh now">
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            Refresh
          </button>
        </div>
      </div>

      {/* Summary */}
      <div className="flex shrink-0 flex-wrap items-center gap-4 border-b border-(--c-292d36) px-4 py-2">
        <span>
          <strong className="text-(--c-e5e7eb)">{counts.total}</strong> sessions
        </span>
        <span className="text-emerald-400">{counts.active} running</span>
        <span className={counts.waiting ? 'text-amber-400' : 'text-gray-500'}>{counts.waiting} waiting for a lock</span>
        <span className={counts.idleInTransaction ? 'text-amber-300' : 'text-gray-500'}>
          {counts.idleInTransaction} idle in transaction
        </span>
        {counts.blocking > 0 && (
          <span className="flex items-center gap-1 text-red-400">
            <Lock size={12} /> {counts.blocking} blocking others
          </span>
        )}
        {updatedAt && <span className="ml-auto text-gray-500">Updated {updatedAt.toLocaleTimeString()}</span>}
      </div>

      {paused && (
        <div className="shrink-0 border-b border-(--c-292d36) px-4 py-1.5 text-amber-300">
          Disconnected. Auto refresh is paused; press Refresh to reconnect.
        </div>
      )}
      {snapshot?.notice && <div className="shrink-0 border-b border-(--c-292d36) px-4 py-1.5 text-gray-400">{snapshot.notice}</div>}
      {error && <div className="shrink-0 border-b border-(--c-292d36) px-4 py-1.5 text-red-400">{error}</div>}
      {message && <div className="shrink-0 border-b border-(--c-292d36) px-4 py-1.5 text-emerald-400">{message}</div>}

      {/* Sessions */}
      <div className="min-h-0 flex-1 overflow-auto">
        {!snapshot && !error ? (
          <div className="flex h-full items-center justify-center gap-2 text-gray-500">
            <Loader2 size={14} className="animate-spin" /> Loading sessions…
          </div>
        ) : (
          <table className="w-full border-collapse">
            <thead className="sticky top-0 z-10 bg-(--c-171a21) text-left text-gray-400">
              <tr>
                <th className={`${cell} font-medium`}>ID</th>
                <th className={`${cell} font-medium`}>Status</th>
                {snapshot?.showsLocks && <th className={`${cell} font-medium`}>Locks</th>}
                <th className={`${cell} font-medium`} title="Time the current statement (or the idle state) has lasted">Duration</th>
                <th className={`${cell} font-medium`} title="Age of the open transaction">Transaction</th>
                <th className={`${cell} font-medium`}>User</th>
                <th className={`${cell} font-medium`}>Database</th>
                <th className={`${cell} font-medium`}>Client / application</th>
                <th className={`${cell} font-medium`}>Wait</th>
                <th className={`${cell} w-full font-medium`}>Query</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((session) => {
                const blocks = blockedCount(session.id, blocking);
                const lead = leaders.has(session.id);
                const longTransaction = (session.transactionMs ?? 0) >= LONG_TRANSACTION_MS;
                return (
                  <tr
                    key={session.id}
                    onClick={() => setSelectedId(session.id)}
                    className={`cursor-pointer border-b border-(--c-1c2029) ${
                      session.id === selectedId
                        ? 'bg-(--c-1f2b3d)'
                        : lead
                          ? 'bg-red-500/10 hover:bg-red-500/15'
                          : 'hover:bg-(--c-1a1e27)'
                    }`}
                  >
                    <td className={`${cell} tabular-nums`}>
                      {session.id}
                      {session.ownApp && (
                        <span className="ml-1.5 rounded bg-sky-500/15 px-1 text-[9px] text-sky-300" title="Opened by Tiger Database Studio">
                          this app
                        </span>
                      )}
                    </td>
                    <td className={`${cell} ${STATUS_CLASS[session.status]}`} title={session.state ?? undefined}>
                      {STATUS_LABELS[session.status]}
                    </td>
                    {snapshot?.showsLocks && (
                      <td className={cell}>
                        {blocks > 0 && (
                          <span className="mr-2 text-red-400" title={`Sessions waiting for it: ${blocking.get(session.id)?.join(', ')}`}>
                            blocks {blocks}
                          </span>
                        )}
                        {session.blockedBy.length > 0 && (
                          <span className="text-amber-400">waits for {session.blockedBy.join(', ')}</span>
                        )}
                      </td>
                    )}
                    <td className={`${cell} tabular-nums`}>{formatDuration(session.durationMs)}</td>
                    <td className={`${cell} tabular-nums ${longTransaction ? 'text-amber-400' : ''}`}>
                      {formatDuration(session.transactionMs)}
                    </td>
                    <td className={cell}>{session.user}</td>
                    <td className={cell}>{session.database}</td>
                    <td className={`${cell} max-w-[220px] truncate`} title={[session.client, session.application].filter(Boolean).join(' · ')}>
                      {[session.client, session.application].filter(Boolean).join(' · ')}
                    </td>
                    <td className={`${cell} max-w-[180px] truncate text-gray-400`} title={session.wait ?? undefined}>
                      {session.wait}
                    </td>
                    <td className={`${cell} max-w-0 truncate font-mono text-[11px] text-gray-300`} title={session.query ?? undefined}>
                      {session.query?.replace(/\s+/g, ' ')}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {snapshot && visible.length === 0 && (
          <p className="py-8 text-center text-gray-500">
            {sessions.length === 0 ? 'No other sessions.' : 'No sessions match. Untick "Hide idle" to see idle ones.'}
          </p>
        )}
      </div>

      {/* Selected session */}
      {selected && (
        <div className="flex max-h-[45%] shrink-0 flex-col border-t border-(--c-292d36) bg-(--c-14171d)">
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2">
            <span className="font-semibold text-(--c-e5e7eb)">Session {selected.id}</span>
            <span className={STATUS_CLASS[selected.status]}>
              {STATUS_LABELS[selected.status]}
              {selected.state && selected.state.toLowerCase() !== STATUS_LABELS[selected.status].toLowerCase()
                ? ` (${selected.state})`
                : ''}
            </span>
            {selected.transactionMs !== null && <span>Transaction open for {formatDuration(selected.transactionMs)}</span>}
            {selected.blockedBy.length > 0 && (
              <span className="text-amber-400">
                Waits for{' '}
                {selected.blockedBy.map((id) => (
                  <button key={id} type="button" className="underline" onClick={() => setSelectedId(id)}>
                    {id}
                  </button>
                ))}
              </span>
            )}
            {blocking.has(selected.id) && (
              <span className="text-red-400">
                Blocks{' '}
                {blocking.get(selected.id)!.map((id, index) => (
                  <button key={id} type="button" className="underline" onClick={() => setSelectedId(id)}>
                    {index > 0 ? ', ' : ''}
                    {id}
                  </button>
                ))}
              </span>
            )}

            <div className="ml-auto flex items-center gap-2">
              {selected.query && (
                <>
                  <button type="button" className={button} onClick={() => void navigator.clipboard.writeText(selected.query!)}>
                    <Copy size={12} /> Copy SQL
                  </button>
                  <button type="button" className={button} onClick={() => onOpenSql(selected.query!)}>
                    <FileCode2 size={12} /> Open in Editor
                  </button>
                </>
              )}
              {snapshot?.canCancel && (
                <button
                  type="button"
                  className={button}
                  disabled={acting || Boolean(actionBlocked) || selected.status === 'idle'}
                  title={actionBlocked ?? 'Stop the running statement; the session stays connected'}
                  onClick={() => void act(selected, 'cancel')}
                >
                  <Square size={12} /> Cancel Query
                </button>
              )}
              {snapshot?.canTerminate && (
                <button
                  type="button"
                  className={`${button} border-red-500/40 text-red-300 hover:bg-red-500/15`}
                  disabled={acting || Boolean(actionBlocked)}
                  title={actionBlocked ?? 'Close the connection and roll back its open transaction'}
                  onClick={() => void act(selected, 'terminate')}
                >
                  <X size={12} /> Terminate Session
                </button>
              )}
              <button type="button" className="rounded p-1 hover:bg-(--c-292e39)" title="Close details" onClick={() => setSelectedId(null)}>
                <X size={13} />
              </button>
            </div>
          </div>
          <div className="grid shrink-0 grid-cols-[auto_1fr_auto_1fr] gap-x-3 gap-y-0.5 px-4 pb-2 text-gray-400">
            <span>User</span>
            <span className="text-gray-300">{selected.user ?? '—'}</span>
            <span>Database</span>
            <span className="text-gray-300">{selected.database ?? '—'}</span>
            <span>Client</span>
            <span className="text-gray-300">{selected.client ?? '—'}</span>
            <span>Application</span>
            <span className="text-gray-300">{selected.application ?? '—'}</span>
            <span>Wait</span>
            <span className="text-gray-300">{selected.wait ?? '—'}</span>
            <span>Duration</span>
            <span className="text-gray-300">{formatDuration(selected.durationMs) || '—'}</span>
          </div>
          {selected.query && (
            <pre className="min-h-0 flex-1 overflow-auto border-t border-(--c-292d36) px-4 py-2 font-mono text-[11px] whitespace-pre-wrap text-gray-200">
              {selected.query}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
