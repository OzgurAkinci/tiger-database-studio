import { useRef, useState } from 'react';

import type { DatabaseType, ExportPageRequest } from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import { AlertTriangle, CheckCircle2, Download, Loader2 } from '../icons';
import {
  exportFileName,
  openExportTarget,
  serializer,
  STREAM_FORMATS,
  type StreamFormat,
} from '../lib/streamExport';
import Modal, { labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

/** Rows read per request. */
const PAGE_SIZE = 5000;

export type ExportSource = { schema: string; table: string } | { sql: string; schema?: string | null };

interface ExportAllDialogProps {
  connectionId: string;
  source: ExportSource;
  fileBaseName: string;
  /** Target table name for the SQL INSERT format. */
  tableName?: string | null;
  databaseType: DatabaseType | null;
  onClose: () => void;
}

type Outcome = { kind: 'success' | 'error' | 'cancelled'; message: string };

export default function ExportAllDialog({
  connectionId,
  source,
  fileBaseName,
  tableName,
  databaseType,
  onClose,
}: ExportAllDialogProps) {
  const [format, setFormat] = useState<StreamFormat>('csv');
  const [running, setRunning] = useState(false);
  const [written, setWritten] = useState(0);
  const [rate, setRate] = useState<number | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const isTable = 'table' in source;
  const sqlFormatTable = tableName ?? (isTable ? `${source.schema}.${source.table}` : null);

  const run = async () => {
    const target = await openExportTarget(exportFileName(fileBaseName, format), format);
    if (!target) return;

    const controller = new AbortController();
    abortRef.current = controller;
    const writer = serializer(format, { tableName: sqlFormatTable, databaseType });
    const began = performance.now();
    setRunning(true);
    setOutcome(null);
    setWarning(null);
    setWritten(0);
    setRate(null);

    let rowsWritten = 0;
    let columns: string[] | null = null;
    let page: Pick<ExportPageRequest, 'after' | 'offset'> = {};

    try {
      for (;;) {
        const response = await connectionsApi.exportPage(
          connectionId,
          {
            ...(isTable
              ? { schema: source.schema, table: source.table }
              : { sql: source.sql, ...(source.schema && { schema: source.schema }) }),
            ...page,
            limit: PAGE_SIZE,
          },
          controller.signal,
        );

        if (columns === null) {
          columns = response.columns;
          await target.write(writer.start(columns));
          if (isTable && !response.keyset) {
            setWarning(
              'This table has no primary key, so it is read page by page with OFFSET. Rows changed while exporting may be missed or repeated.',
            );
          }
        }
        if (response.rows.length > 0) {
          await target.write(writer.rows(columns, response.rows, rowsWritten === 0));
          rowsWritten += response.rows.length;
          setWritten(rowsWritten);
          setRate(Math.round(rowsWritten / Math.max(0.001, (performance.now() - began) / 1000)));
        }
        if (!response.next) break;
        page = response.next;
      }

      await target.write(writer.end());
      await target.close();
      const seconds = (performance.now() - began) / 1000;
      setOutcome({
        kind: 'success',
        message: `Exported ${rowsWritten.toLocaleString()} row(s) in ${seconds.toFixed(1)} s${
          target.streaming ? '.' : '. The file was downloaded.'
        }`,
      });
    } catch (error) {
      await target.abort().catch(() => undefined);
      const cancelled = error instanceof DOMException && error.name === 'AbortError';
      setOutcome({
        kind: cancelled ? 'cancelled' : 'error',
        message: cancelled
          ? 'Export cancelled; the partial file was discarded.'
          : `${errorMessage(error, 'Export failed.')}\nThe partial file was discarded.`,
      });
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };


  return (
    <Modal
      title={isTable ? `Export Entire Table` : 'Export All Rows'}
      subtitle={
        isTable
          ? `${source.schema}.${source.table} · no row limit, written to the file page by page`
          : 'Runs the query again without the row limit and writes every row to the file'
      }
      icon={<Download size={18} />}
      onClose={() => {
        if (running) abortRef.current?.abort();
        else onClose();
      }}
      widthClass="max-w-[520px]"
      footer={
        running ? (
          <>
            <span className="mr-auto flex items-center gap-2 text-xs tabular-nums text-gray-400">
              <Loader2 size={13} className="animate-spin" />
              {written.toLocaleString()} rows written
              {rate !== null && ` · ${rate.toLocaleString()} rows/s`}
            </span>
            <button type="button" onClick={() => abortRef.current?.abort()} className={secondaryButtonClass}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={onClose} className={secondaryButtonClass}>
              {outcome?.kind === 'success' ? 'Close' : 'Cancel'}
            </button>
            <button type="button" onClick={() => void run()} className={primaryButtonClass}>
              Choose File & Export
            </button>
          </>
        )
      }
    >
      <div className="space-y-4 p-5">
        <div>
          <span className={labelClass}>Format</span>
          <div className="flex gap-2">
            {STREAM_FORMATS.map((item) => (
              <button
                key={item.format}
                type="button"
                disabled={running}
                onClick={() => setFormat(item.format)}
                className={`rounded-md border px-3 py-1.5 text-xs ${
                  format === item.format
                    ? 'border-blue-500 bg-blue-500/10 text-blue-300'
                    : 'border-(--c-343a46) text-gray-400 hover:text-gray-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-gray-500">
            Rows are read {PAGE_SIZE.toLocaleString()} at a time and written straight to the file, so even very large
            tables do not fill memory. Excel is not offered here: it is limited to about one million rows; use CSV,
            which Excel opens directly.
          </p>
          {!isTable && (
            <p className="mt-2 text-[11px] text-gray-500">
              Only a single SELECT can be exported this way. Add an ORDER BY to get a stable order between pages.
            </p>
          )}
        </div>

        {warning && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            {warning}
          </div>
        )}

        {outcome && (
          <div
            className={`flex items-start gap-2 whitespace-pre-wrap rounded-md border px-3 py-2 text-xs ${
              outcome.kind === 'success'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : outcome.kind === 'cancelled'
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                  : 'border-red-500/30 bg-red-500/10 text-red-300'
            }`}
          >
            {outcome.kind === 'success' ? (
              <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
            ) : (
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            )}
            <span className="min-w-0 break-words">{outcome.message}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
