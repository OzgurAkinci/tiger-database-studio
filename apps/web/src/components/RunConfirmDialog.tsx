import { useEffect, useState } from 'react';

import { AlertTriangle, Loader2 } from '../icons';
import type { EnvironmentInfo } from '../lib/environments';
import type { StatementReview } from '../lib/sqlSafety';
import Modal, { secondaryButtonClass } from './Modal';

export interface RunConfirmRequest {
  /** Statements submitted for confirmation (risky ones and/or UPDATE/DELETE). */
  statements: StatementReview[];
  environment: EnvironmentInfo | null;
  /** Runs the count query and returns the first cell as a number. */
  countRows: (sql: string) => Promise<number>;
}

type Count =
  | { state: 'loading' }
  | { state: 'done'; rows: number }
  | { state: 'error'; message: string }
  | { state: 'unavailable' };

interface RunConfirmDialogProps extends RunConfirmRequest {
  onConfirm: () => void;
  onCancel: () => void;
}

const KIND_LABEL: Record<StatementReview['kind'], string> = {
  update: 'UPDATE',
  delete: 'DELETE',
  other: 'Statement',
};

export default function RunConfirmDialog({
  statements,
  environment,
  countRows,
  onConfirm,
  onCancel,
}: RunConfirmDialogProps) {
  const [counts, setCounts] = useState<Count[]>(() =>
    statements.map((item) => (item.countSql ? { state: 'loading' } : { state: 'unavailable' })),
  );

  // Counts run sequentially (so the same connection is not used concurrently).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const [index, item] of statements.entries()) {
        if (!item.countSql) continue;
        let count: Count;
        try {
          count = { state: 'done', rows: await countRows(item.countSql) };
        } catch (error) {
          count = { state: 'error', message: error instanceof Error ? error.message : 'Count failed' };
        }
        if (cancelled) return;
        setCounts((current) => current.map((value, i) => (i === index ? count : value)));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [statements, countRows]);

  const done = counts.filter((count) => count.state === 'done');
  const total = done.reduce((sum, count) => sum + count.rows, 0);
  const showTotal = statements.length > 1 && done.length > 0;
  const where = environment ? ` on a ${environment.label.toUpperCase()} connection` : '';

  return (
    <Modal
      title="Confirm Query"
      subtitle={`This query changes or deletes data${where}`}
      icon={<AlertTriangle size={18} className="text-amber-400" />}
      onClose={onCancel}
      widthClass="max-w-[620px]"
      footer={
        <>
          {showTotal && (
            <span className="mr-auto self-center text-xs text-gray-400">
              Total: <span className="tabular-nums text-gray-200">{total.toLocaleString()}</span> row(s)
              {done.length < statements.length && ' (some statements could not be counted)'}
            </span>
          )}
          <button type="button" autoFocus onClick={onCancel} className={secondaryButtonClass}>
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-[white] transition hover:bg-red-500"
          >
            Run anyway
          </button>
        </>
      }
    >
      <div className="max-h-[55vh] space-y-2 overflow-y-auto p-5">
        {environment && (
          <div
            className="mb-3 flex items-center gap-2 rounded-md border px-3 py-2 text-xs"
            style={{ borderColor: `${environment.color}66`, background: `${environment.color}14`, color: environment.color }}
          >
            <span className="font-semibold">{environment.short}</span>
            <span className="text-(--c-d1d5db)">Changes here affect {environment.label.toLowerCase()} data.</span>
          </div>
        )}

        {statements.map((item, index) => {
          const count = counts[index];
          return (
            <div key={index} className="rounded-md border border-(--c-2b303b) bg-(--c-171b24) px-3 py-2">
              <div className="flex items-center gap-2">
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    item.reason ? 'bg-red-500/15 text-red-400' : 'bg-amber-500/15 text-amber-400'
                  }`}
                >
                  {item.reason ?? KIND_LABEL[item.kind]}
                </span>
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-(--c-d1d5db)" title={item.preview}>
                  {item.preview}
                </code>
              </div>
              {item.kind !== 'other' && (
                <div className="mt-1.5 text-xs">
                  {count.state === 'loading' && (
                    <span className="flex items-center gap-1.5 text-gray-500">
                      <Loader2 size={12} className="animate-spin" /> Counting affected rows…
                    </span>
                  )}
                  {count.state === 'done' && (
                    <span className={count.rows > 0 ? 'text-amber-300' : 'text-gray-400'}>
                      Will affect{' '}
                      <span className="font-semibold tabular-nums">{count.rows.toLocaleString()}</span>{' '}
                      row(s)
                    </span>
                  )}
                  {count.state === 'error' && (
                    <span className="text-gray-500" title={count.message}>
                      Rows could not be counted: {count.message}
                    </span>
                  )}
                  {count.state === 'unavailable' && (
                    <span className="text-gray-500">
                      Row count is not available for this statement (joins, LIMIT, TOP…).
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}

        <p className="pt-1 text-[11px] text-gray-500">
          Counts are taken just before running and see committed data only; earlier statements in
          the same script are not applied first.
        </p>
      </div>
    </Modal>
  );
}
