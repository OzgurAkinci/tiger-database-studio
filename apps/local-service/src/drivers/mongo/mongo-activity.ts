import type { ActivitySession, ActivitySnapshot } from '@tiger-database-studio/contracts';

import { APP_NAME } from '../activity';
import { toPlain } from './mongo-values';

/**
 * Activity Monitor for MongoDB: the `currentOp` command lists the running
 * operations. Operations can be stopped with `killOp`; MongoDB cannot end a
 * client connection from another one, so there is no "terminate".
 */

type Operation = Record<string, unknown>;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const micros = (value: unknown): number | null => {
  const number = Number(value);
  return value === undefined || value === null || !Number.isFinite(number) ? null : Math.round(number / 1000);
};

/** Short text of the operation's command. */
function commandText(operation: Operation): string | null {
  const command = operation.command ?? operation.originatingCommand;
  if (!command || typeof command !== 'object') return null;
  const { lsid: _session, $clusterTime: _clock, $db: _db, $readPreference: _preference, ...rest } =
    command as Record<string, unknown>;
  const result = JSON.stringify(toPlain(rest));
  return result.length > 2000 ? `${result.slice(0, 1999)}…` : result;
}

/** Whether the operation is this monitor's own currentOp. */
const isMonitor = (operation: Operation) =>
  Boolean((operation.command as Record<string, unknown> | undefined)?.currentOp) ||
  (operation.command as Record<string, unknown> | undefined)?.aggregate === 1;

export function mongoActivity(operations: Operation[], notice: string | null): ActivitySnapshot {
  const sessions = operations
    // Internal server threads (replication, TTL monitor…) have no client.
    .filter((operation) => (operation.client || operation.client_s || operation.effectiveUsers) && !isMonitor(operation))
    .map((operation): ActivitySession => {
      const users = Array.isArray(operation.effectiveUsers) ? (operation.effectiveUsers as Operation[]) : [];
      const application = text(operation.appName);
      const namespace = text(operation.ns);
      const waiting = operation.waitingForLock === true || operation.waitingForFlowControl === true;
      const transaction = operation.transaction as Operation | undefined;

      return {
        id: String(operation.opid),
        user: text(users[0]?.user),
        database: namespace ? namespace.split('.')[0] : null,
        client: text(operation.client) ?? text(operation.client_s),
        application,
        status: operation.active === false ? (transaction ? 'idleInTransaction' : 'idle') : waiting ? 'waiting' : 'active',
        state: [text(operation.op), namespace].filter(Boolean).join(' ') || null,
        query: commandText(operation),
        durationMs: micros(operation.microsecs_running),
        transactionMs: micros(transaction?.timeOpenMicros),
        wait:
          operation.waitingForLock === true
            ? 'lock'
            : operation.waitingForFlowControl === true
              ? 'flow control'
              : null,
        blockedBy: [],
        ownApp: application ? application.includes(APP_NAME) : null,
      };
    });

  const rank = { waiting: 0, active: 1, idleInTransaction: 2, other: 3, idle: 4 } as const;
  sessions.sort((a, b) => rank[a.status] - rank[b.status] || (b.durationMs ?? 0) - (a.durationMs ?? 0));

  return {
    sessions,
    canCancel: true,
    canTerminate: false,
    showsLocks: false,
    notice: notice ?? 'MongoDB lists running operations; "Cancel" stops an operation with killOp.',
  };
}
