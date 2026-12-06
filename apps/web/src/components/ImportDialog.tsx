import { useMemo, useRef, useState } from 'react';

import type { DatabaseColumn, DatabaseType } from '@tukaka/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import { AlertTriangle, CheckCircle2, Loader2, Upload } from '../icons';
import {
  autoMap,
  batchSize,
  columnFamily,
  convertRow,
  guessDecimalComma,
  type ImportOptions,
  type Mapping,
} from '../lib/importData';
import {
  DELIMITERS,
  IMPORT_FILE_ACCEPT,
  readTabularFile,
  type FileCell,
  type TabularFile,
} from '../lib/tabularFile';
import { hasFiles } from '../lib/sqlFile';
import Modal, { labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

interface ImportDialogProps {
  connectionId: string;
  schema: string;
  table: string;
  columns: DatabaseColumn[];
  databaseType: DatabaseType | null;
  onClose: () => void;
  /** İçe aktarma (kısmen de olsa) veri ekledi: tablo yenilensin. */
  onImported: () => void;
}

/** Önizlemede gösterilen satır ve sorun taramasında bakılan satır sayısı. */
const PREVIEW_ROWS = 20;
const SCAN_ROWS = 10_000;

type Progress = { done: number; total: number; rate: number | null };
type Outcome = { kind: 'success' | 'error' | 'cancelled'; message: string };

const selectClass =
  'rounded-md border border-(--c-343a46) bg-(--c-171b24) px-2 py-1.5 text-xs text-(--c-d5d8df) outline-none focus:border-blue-500';

function cellText(value: FileCell | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

export default function ImportDialog({
  connectionId,
  schema,
  table,
  columns,
  databaseType,
  onClose,
  onImported,
}: ImportDialogProps) {
  const [source, setSource] = useState<File | null>(null);
  const [file, setFile] = useState<TabularFile | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [hasHeader, setHasHeader] = useState(true);
  const [options, setOptions] = useState<ImportOptions>({ emptyAsNull: true, decimalComma: false });
  const [mapping, setMapping] = useState<Array<number | null>>([]);
  const supportsTransaction = databaseType !== 'clickhouse';
  const [atomic, setAtomic] = useState(supportsTransaction);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cancelRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const rows = useMemo(() => file?.sheets[sheetIndex]?.rows ?? [], [file, sheetIndex]);
  const width = useMemo(
    () => rows.slice(0, 200).reduce((max, row) => Math.max(max, row.length), 0),
    [rows],
  );
  const headers = useMemo(
    () =>
      Array.from({ length: width }, (_, index) =>
        hasHeader && cellText(rows[0]?.[index]).trim()
          ? cellText(rows[0][index]).trim()
          : `Column ${index + 1}`,
      ),
    [rows, width, hasHeader],
  );
  const dataRows = useMemo(() => (hasHeader ? rows.slice(1) : rows), [rows, hasHeader]);

  const mappings: Mapping[] = useMemo(
    () =>
      columns.flatMap((column, index) => {
        const source = mapping[index];
        return source === null || source === undefined ? [] : [{ column, source }];
      }),
    [columns, mapping],
  );

  const preview = useMemo(
    () => dataRows.slice(0, PREVIEW_ROWS).map((row) => convertRow(row, mappings, options)),
    [dataRows, mappings, options],
  );

  const problems = useMemo(() => {
    let count = 0;
    let first: string | null = null;
    dataRows.slice(0, SCAN_ROWS).forEach((row, rowIndex) => {
      convertRow(row, mappings, options).forEach((cell, cellIndex) => {
        if (!cell.problem) return;
        count++;
        first ??= `Row ${rowIndex + 1}, ${mappings[cellIndex].column.name}: ${cell.problem}`;
      });
    });
    return { count, first };
  }, [dataRows, mappings, options]);

  const missingRequired = columns.filter(
    (column, index) =>
      (mapping[index] === null || mapping[index] === undefined) &&
      !column.nullable &&
      column.defaultValue === null &&
      !/identity|auto_increment|serial|nextval/i.test(`${column.dataType} ${column.defaultValue ?? ''}`),
  );

  // --- Dosya okuma ---------------------------------------------------------

  const load = async (picked: File, delimiter?: string, header = hasHeader) => {
    setLoadingFile(true);
    setFileError(null);
    setOutcome(null);
    try {
      const parsed = await readTabularFile(picked, delimiter);
      const firstRows = parsed.sheets[0]?.rows ?? [];
      const firstWidth = firstRows.slice(0, 200).reduce((max, row) => Math.max(max, row.length), 0);
      const firstHeaders = Array.from({ length: firstWidth }, (_, index) => cellText(firstRows[0]?.[index]).trim());
      setSource(picked);
      setFile(parsed);
      setSheetIndex(0);
      setMapping(autoMap(firstHeaders, columns, header));
      setOptions((current) => ({ ...current, decimalComma: guessDecimalComma(firstRows) }));
    } catch (error) {
      setFileError(errorMessage(error, 'The file could not be read.'));
    } finally {
      setLoadingFile(false);
    }
  };

  const remap = (nextRows: FileCell[][], header: boolean) => {
    const nextWidth = nextRows.slice(0, 200).reduce((max, row) => Math.max(max, row.length), 0);
    setMapping(
      autoMap(
        Array.from({ length: nextWidth }, (_, index) => cellText(nextRows[0]?.[index]).trim()),
        columns,
        header,
      ),
    );
  };

  // --- İçe aktarma ---------------------------------------------------------

  const run = async () => {
    if (mappings.length === 0 || dataRows.length === 0) return;
    cancelRef.current = false;
    setRunning(true);
    setOutcome(null);

    const total = dataRows.length;
    const size = batchSize(mappings.length);
    const sessionId = atomic && supportsTransaction ? crypto.randomUUID() : undefined;
    const names = mappings.map((item) => item.column.name);
    const startedAt = performance.now();
    let done = 0;
    setProgress({ done, total, rate: null });

    const savedNote = () =>
      sessionId ? 'Nothing was saved (the transaction was rolled back).' : `${done.toLocaleString()} row(s) were saved before stopping.`;

    try {
      for (let start = 0; start < total; start += size) {
        if (cancelRef.current) {
          throw new DOMException('cancelled', 'AbortError');
        }
        const batch = dataRows
          .slice(start, start + size)
          .map((row) => convertRow(row, mappings, options).map((cell) => cell.value));
        try {
          await connectionsApi.importRows(connectionId, schema, table, {
            columns: names,
            rows: batch,
            ...(sessionId && { sessionId }),
          });
        } catch (error) {
          const first = start + 1 + (hasHeader ? 1 : 0);
          throw new Error(
            `File rows ${first.toLocaleString()}–${(first + batch.length - 1).toLocaleString()}: ${errorMessage(error, 'Import failed.')}`,
            { cause: error },
          );
        }
        done += batch.length;
        setProgress({
          done,
          total,
          rate: Math.round(done / Math.max(0.001, (performance.now() - startedAt) / 1000)),
        });
      }

      if (sessionId) {
        await connectionsApi.commitTransaction(connectionId, sessionId);
        await connectionsApi.endTransaction(connectionId, sessionId).catch(() => undefined);
      }

      const seconds = (performance.now() - startedAt) / 1000;
      setOutcome({
        kind: 'success',
        message: `Imported ${done.toLocaleString()} row(s) into ${table} in ${seconds.toFixed(1)} s.`,
      });
      onImported();
    } catch (error) {
      if (sessionId) {
        // Oturumu kapatmak commit edilmemiş her şeyi geri alır.
        await connectionsApi.endTransaction(connectionId, sessionId).catch(() => undefined);
      }
      const cancelled = error instanceof DOMException && error.name === 'AbortError';
      setOutcome({
        kind: cancelled ? 'cancelled' : 'error',
        message: `${cancelled ? 'Import cancelled.' : errorMessage(error, 'Import failed.')}\n${savedNote()}`,
      });
      if (!sessionId && done > 0) onImported();
    } finally {
      setRunning(false);
    }
  };

  const percent = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <Modal
      title={`Import Data into ${table}`}
      subtitle={`${schema}.${table} · CSV, TSV or Excel (.xlsx)`}
      icon={<Upload size={18} />}
      onClose={() => {
        if (running) cancelRef.current = true;
        else onClose();
      }}
      widthClass="max-w-[980px]"
      footer={
        <>
          {progress && (
            <div className="mr-auto flex min-w-0 flex-1 items-center gap-3">
              <div className="h-1.5 w-48 overflow-hidden rounded bg-(--c-2b303b)">
                <div className="h-full bg-blue-500 transition-all" style={{ width: `${percent}%` }} />
              </div>
              <span className="text-xs tabular-nums text-gray-400">
                {progress.done.toLocaleString()} / {progress.total.toLocaleString()} rows
                {progress.rate !== null && ` · ${progress.rate.toLocaleString()} rows/s`}
              </span>
            </div>
          )}
          {running ? (
            <button type="button" onClick={() => (cancelRef.current = true)} className={secondaryButtonClass}>
              Cancel
            </button>
          ) : (
            <>
              <button type="button" onClick={onClose} className={secondaryButtonClass}>
                {outcome?.kind === 'success' ? 'Close' : 'Cancel'}
              </button>
              {outcome?.kind !== 'success' && (
                <button
                  type="button"
                  disabled={!file || mappings.length === 0 || dataRows.length === 0 || missingRequired.length > 0}
                  onClick={() => void run()}
                  className={primaryButtonClass}
                >
                  Import {dataRows.length > 0 ? `${dataRows.length.toLocaleString()} rows` : ''}
                </button>
              )}
            </>
          )}
        </>
      }
    >
      <div
        className="space-y-4 p-5"
        onDragOver={(event) => {
          if (hasFiles(event)) event.preventDefault();
        }}
        onDrop={(event) => {
          const dropped = event.dataTransfer.files[0];
          if (!dropped || running) return;
          event.preventDefault();
          void load(dropped);
        }}
      >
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

        {/* Dosya */}
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <span className={labelClass}>File</span>
            <button
              type="button"
              disabled={running}
              onClick={() => inputRef.current?.click()}
              className={`${secondaryButtonClass} flex items-center gap-2`}
            >
              {loadingFile ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
              {source ? source.name : 'Choose file…'}
            </button>
            <input
              ref={inputRef}
              type="file"
              accept={IMPORT_FILE_ACCEPT}
              className="hidden"
              onChange={(event) => {
                const picked = event.target.files?.[0];
                event.target.value = '';
                if (picked) void load(picked);
              }}
            />
          </div>

          {file?.kind === 'csv' && source && (
            <label>
              <span className={labelClass}>Delimiter</span>
              <select
                value={file.delimiter}
                disabled={running}
                onChange={(event) => void load(source, event.target.value)}
                className={selectClass}
              >
                {DELIMITERS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {file?.kind === 'xlsx' && file.sheets.length > 1 && (
            <label>
              <span className={labelClass}>Sheet</span>
              <select
                value={sheetIndex}
                disabled={running}
                onChange={(event) => {
                  const index = Number(event.target.value);
                  setSheetIndex(index);
                  remap(file.sheets[index]?.rows ?? [], hasHeader);
                }}
                className={selectClass}
              >
                {file.sheets.map((sheet, index) => (
                  <option key={sheet.name} value={index}>
                    {sheet.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {file && (
            <div className="flex flex-wrap items-center gap-4 pb-1.5 text-xs text-gray-300">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={hasHeader}
                  disabled={running}
                  onChange={(event) => {
                    setHasHeader(event.target.checked);
                    remap(rows, event.target.checked);
                  }}
                />
                First row is a header
              </label>
              <label className="flex items-center gap-1.5" title="Empty cells in text columns become NULL (other types always do)">
                <input
                  type="checkbox"
                  checked={options.emptyAsNull}
                  disabled={running}
                  onChange={(event) => setOptions({ ...options, emptyAsNull: event.target.checked })}
                />
                Empty text → NULL
              </label>
              <label className="flex items-center gap-1.5" title="Numbers like 1.234,56">
                <input
                  type="checkbox"
                  checked={options.decimalComma}
                  disabled={running}
                  onChange={(event) => setOptions({ ...options, decimalComma: event.target.checked })}
                />
                Decimal comma
              </label>
              <span className="text-gray-500">
                {dataRows.length.toLocaleString()} rows · {width} columns
                {file.encoding && ` · ${file.encoding}`}
              </span>
            </div>
          )}
        </div>

        {fileError && (
          <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{fileError}</div>
        )}

        {!file && !fileError && (
          <div className="rounded-lg border border-dashed border-(--c-343a46) px-6 py-10 text-center text-sm text-gray-500">
            Choose a file or drop it here. The first row can hold column names; they are matched to the table columns
            automatically.
          </div>
        )}

        {file && (
          <>
            {/* Eşleme */}
            <div>
              <div className="mb-1.5 text-xs font-medium text-gray-400">Column mapping</div>
              <div className="max-h-[220px] overflow-auto rounded-md border border-(--c-2b303b)">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-(--c-171b24) text-left text-gray-500">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Table column</th>
                      <th className="px-3 py-1.5 font-medium">Type</th>
                      <th className="px-3 py-1.5 font-medium">From file column</th>
                      <th className="px-3 py-1.5 font-medium">First value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {columns.map((column, index) => {
                      const sourceIndex = mapping[index];
                      const required = missingRequired.includes(column);
                      return (
                        <tr key={column.name} className="border-t border-(--c-2b303b)">
                          <td className="px-3 py-1 text-gray-200">
                            {column.name}
                            {column.isPrimaryKey && <span className="ml-1.5 text-[10px] text-amber-400">PK</span>}
                            {required && <span className="ml-1.5 text-[10px] text-red-400">required</span>}
                          </td>
                          <td className="px-3 py-1 text-gray-500">{column.dataType}</td>
                          <td className="px-3 py-1">
                            <select
                              value={sourceIndex ?? ''}
                              disabled={running}
                              onChange={(event) =>
                                setMapping((current) =>
                                  columns.map((_, i) =>
                                    i === index
                                      ? event.target.value === ''
                                        ? null
                                        : Number(event.target.value)
                                      : (current[i] ?? null),
                                  ),
                                )
                              }
                              className={`${selectClass} w-full`}
                            >
                              <option value="">— skip —</option>
                              {headers.map((header, headerIndex) => (
                                <option key={headerIndex} value={headerIndex}>
                                  {header}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="max-w-[220px] truncate px-3 py-1 font-mono text-gray-400">
                            {sourceIndex !== null && sourceIndex !== undefined
                              ? cellText(dataRows[0]?.[sourceIndex])
                              : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Önizleme */}
            {mappings.length > 0 && (
              <div>
                <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-gray-400">
                  Preview (first {Math.min(PREVIEW_ROWS, dataRows.length)} rows, as they will be sent)
                  {problems.count > 0 && (
                    <span className="flex items-center gap-1 font-normal text-amber-400" title={problems.first ?? ''}>
                      <AlertTriangle size={12} />
                      {problems.count.toLocaleString()} value(s) may be rejected
                      {dataRows.length > SCAN_ROWS && ` in the first ${SCAN_ROWS.toLocaleString()} rows`} ·{' '}
                      {problems.first}
                    </span>
                  )}
                </div>
                <div className="max-h-[240px] overflow-auto rounded-md border border-(--c-2b303b)">
                  <table className="text-xs">
                    <thead className="sticky top-0 bg-(--c-171b24) text-left text-gray-500">
                      <tr>
                        {mappings.map(({ column }) => (
                          <th key={column.name} className="whitespace-nowrap px-3 py-1.5 font-medium">
                            {column.name}
                            <span className="ml-1 font-normal text-gray-600">{columnFamily(column.dataType)}</span>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="font-mono">
                      {preview.map((row, rowIndex) => (
                        <tr key={rowIndex} className="border-t border-(--c-2b303b)">
                          {row.map((cell, cellIndex) => (
                            <td
                              key={cellIndex}
                              title={cell.problem}
                              className={`max-w-[240px] truncate whitespace-nowrap px-3 py-1 ${
                                cell.problem
                                  ? 'bg-amber-500/10 text-amber-300'
                                  : cell.value === null
                                    ? 'italic text-gray-600'
                                    : 'text-gray-300'
                              }`}
                            >
                              {cell.value === null ? 'NULL' : String(cell.value)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Yükleme biçimi */}
            <div className="flex flex-wrap items-center gap-4 text-xs text-gray-300">
              <label className={`flex items-center gap-1.5 ${supportsTransaction ? '' : 'opacity-50'}`}>
                <input
                  type="radio"
                  checked={atomic && supportsTransaction}
                  disabled={!supportsTransaction || running}
                  onChange={() => setAtomic(true)}
                />
                All or nothing (one transaction)
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  checked={!atomic || !supportsTransaction}
                  disabled={running}
                  onChange={() => setAtomic(false)}
                />
                Commit every batch of {batchSize(Math.max(1, mappings.length)).toLocaleString()} rows
              </label>
              {missingRequired.length > 0 && (
                <span className="text-red-400">
                  Map the required column(s): {missingRequired.map((column) => column.name).join(', ')}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
