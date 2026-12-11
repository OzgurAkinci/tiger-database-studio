import type { ActivitySession, DatabaseType } from '@tiger-database-studio/contracts';

/** Databases supported by the Activity Monitor. */
const ACTIVITY_TYPES: ReadonlySet<DatabaseType> = new Set([
  'postgresql',
  'mysql',
  'mariadb',
  'mssql',
  'oracle',
  'clickhouse',
  'mongodb',
]);

export const supportsActivity = (type: DatabaseType | null | undefined) =>
  Boolean(type && ACTIVITY_TYPES.has(type));

/** Sessions directly blocked by each session. */
export function blockedSessions(sessions: ActivitySession[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const session of sessions) {
    for (const blocker of session.blockedBy) {
      result.set(blocker, [...(result.get(blocker) ?? []), session.id]);
    }
  }
  return result;
}

/**
 * Sessions at the head of a lock chain: they block others but are not blocked
 * themselves. These are usually the ones to look at.
 */
export function leadBlockers(sessions: ActivitySession[]): Set<string> {
  const blocking = blockedSessions(sessions);
  return new Set(
    sessions.filter((session) => blocking.has(session.id) && session.blockedBy.length === 0).map((s) => s.id),
  );
}

/** Number of sessions blocked by a session (including indirectly). */
export function blockedCount(id: string, blocking: Map<string, string[]>): number {
  const seen = new Set<string>();
  const stack = [...(blocking.get(id) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    if (seen.has(next) || next === id) continue;
    seen.add(next);
    stack.push(...(blocking.get(next) ?? []));
  }
  return seen.size;
}

export interface ActivityFilter {
  hideIdle: boolean;
  search: string;
}

/** Hides idle sessions (except those blocking others) and filters by text. */
export function filterSessions(sessions: ActivitySession[], filter: ActivityFilter): ActivitySession[] {
  const blocking = blockedSessions(sessions);
  const needle = filter.search.trim().toLowerCase();
  return sessions.filter((session) => {
    if (filter.hideIdle && session.status === 'idle' && !blocking.has(session.id)) return false;
    if (!needle) return true;
    return [session.id, session.user, session.database, session.client, session.application, session.query, session.state]
      .some((value) => value?.toLowerCase().includes(needle));
  });
}

export function activityCounts(sessions: ActivitySession[]) {
  const blocking = blockedSessions(sessions);
  return {
    total: sessions.length,
    active: sessions.filter((s) => s.status === 'active').length,
    waiting: sessions.filter((s) => s.status === 'waiting' || s.blockedBy.length > 0).length,
    idleInTransaction: sessions.filter((s) => s.status === 'idleInTransaction').length,
    blocking: blocking.size,
  };
}

/** 850 ms, 12 s, 4 min 3 s, 2 h 5 min, 3 d 4 h */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export const STATUS_LABELS: Record<ActivitySession['status'], string> = {
  active: 'Running',
  waiting: 'Waiting',
  idleInTransaction: 'Idle in transaction',
  idle: 'Idle',
  other: 'Other',
};
