import { useEffect, useRef, useState } from 'react';
import { Download } from '../icons';

import type { DatabaseType } from '@tiger-database-studio/contracts';

import { downloadResult, EXPORT_FORMATS, type ExportFormat } from '../lib/export';

interface ExportMenuProps {
  fileBaseName: string;
  columns: string[];
  rows: Record<string, unknown>[];
  disabled?: boolean;
  /** SQL INSERT export: table name. */
  tableName?: string | null;
  databaseType?: DatabaseType | null;
  /** Writes all rows to a file without a row limit (large export). */
  onExportAll?: () => void;
  exportAllLabel?: string;
}

export default function ExportMenu({
  fileBaseName,
  columns,
  rows,
  disabled,
  tableName,
  databaseType,
  onExportAll,
  exportAllLabel = 'Export all rows…',
}: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const close = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const exportAs = (format: ExportFormat) => {
    downloadResult(fileBaseName, format, columns, rows, { tableName, databaseType });
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        title="Export"
        disabled={disabled && !onExportAll}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1 hover:text-white disabled:opacity-40 disabled:hover:text-inherit"
      >
        <Download size={15} />
      </button>

      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-52 overflow-hidden rounded-md border border-(--c-343a46) bg-(--c-1c2029) py-1 shadow-xl">
          <div className="px-3 py-1.5 text-[10px] uppercase tracking-wider text-gray-500">
            Export {rows.length} rows
          </div>
          {/* SQL INSERT statements mean nothing for MongoDB documents. */}
          {EXPORT_FORMATS.filter(({ format }) => format !== 'sql' || databaseType !== 'mongodb').map(({ format, label }) => (
            <button
              key={format}
              type="button"
              disabled={disabled}
              onClick={() => exportAs(format)}
              className="block w-full px-3 py-2 text-left text-xs text-gray-300 hover:bg-(--c-292e39) disabled:opacity-40 disabled:hover:bg-transparent"
            >
              {label}
            </button>
          ))}
          {onExportAll && (
            <>
              <div className="my-1 border-t border-(--c-343a46)" />
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onExportAll();
                }}
                title="No row limit: rows are read page by page and streamed to the file"
                className="block w-full px-3 py-2 text-left text-xs text-blue-300 hover:bg-(--c-292e39)"
              >
                {exportAllLabel}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
