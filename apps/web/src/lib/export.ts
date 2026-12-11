import type { DatabaseType } from '@tiger-database-studio/contracts';

import { toInsertStatements, toMarkdown } from './resultFormats';
import { toXlsx } from './xlsx';

function csvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }

  const text =
    typeof value === 'object' && !(value instanceof Date)
      ? JSON.stringify(value)
      : String(value);

  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(
  columns: string[],
  rows: Record<string, unknown>[],
): string {
  const lines = [
    columns.map(csvCell).join(','),
    ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(',')),
  ];

  return lines.join('\r\n');
}

export function toJson(
  columns: string[],
  rows: Record<string, unknown>[],
): string {
  // Preserve column order.
  const ordered = rows.map((row) =>
    Object.fromEntries(columns.map((column) => [column, row[column] ?? null])),
  );

  return JSON.stringify(ordered, null, 2);
}

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'sql' | 'md';

export const EXPORT_FORMATS: Array<{ format: ExportFormat; label: string }> = [
  { format: 'csv', label: 'CSV (.csv)' },
  { format: 'xlsx', label: 'Excel (.xlsx)' },
  { format: 'json', label: 'JSON (.json)' },
  { format: 'sql', label: 'SQL INSERT (.sql)' },
  { format: 'md', label: 'Markdown (.md)' },
];

export interface ExportOptions {
  /** Table name used in INSERT statements. */
  tableName?: string | null;
  databaseType?: DatabaseType | null;
}

function exportContent(
  format: ExportFormat,
  columns: string[],
  rows: Record<string, unknown>[],
  fileBaseName: string,
  options: ExportOptions,
): { content: BlobPart; type: string } {
  switch (format) {
    case 'csv':
      // BOM: lets Excel open UTF-8 (e.g. Turkish characters) correctly.
      return { content: `\uFEFF${toCsv(columns, rows)}`, type: 'text/csv;charset=utf-8' };
    case 'json':
      return { content: toJson(columns, rows), type: 'application/json' };
    case 'xlsx':
      return {
        content: toXlsx(columns, rows, fileBaseName) as Uint8Array<ArrayBuffer>,
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      };
    case 'sql':
      return {
        content: `${toInsertStatements(options.tableName || 'table_name', columns, rows, options.databaseType ?? null)}\n`,
        type: 'application/sql;charset=utf-8',
      };
    case 'md':
      return { content: `${toMarkdown(columns, rows)}\n`, type: 'text/markdown;charset=utf-8' };
  }
}

export function downloadResult(
  fileBaseName: string,
  format: ExportFormat,
  columns: string[],
  rows: Record<string, unknown>[],
  options: ExportOptions = {},
): void {
  const { content, type } = exportContent(format, columns, rows, fileBaseName, options);
  const blob = new Blob([content], { type });

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = `${fileBaseName.replace(/[^\w.-]+/g, '_')}.${format}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
