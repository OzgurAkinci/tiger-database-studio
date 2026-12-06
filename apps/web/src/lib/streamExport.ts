/**
 * Büyük dışa aktarma: satırlar sayfa sayfa okunup dosyaya parça parça
 * yazılır; tüm sonuç hiçbir zaman bellekte tutulmaz (kaydetme penceresi
 * destekleniyorsa). Biçimler akışa uygun olanlardır: CSV, JSON, SQL INSERT.
 */

import type { DatabaseType } from '@tukaka/contracts';

import { plainText, toInsertStatements } from './resultFormats.ts';

type Row = Record<string, unknown>;

export type StreamFormat = 'csv' | 'json' | 'sql';

export const STREAM_FORMATS: Array<{ format: StreamFormat; label: string; mime: string }> = [
  { format: 'csv', label: 'CSV (.csv)', mime: 'text/csv' },
  { format: 'json', label: 'JSON (.json)', mime: 'application/json' },
  { format: 'sql', label: 'SQL INSERT (.sql)', mime: 'application/sql' },
];

function csvCell(value: unknown): string {
  const text = plainText(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** Sayfaları sırayla metne çeviren biçimleyici. */
export interface StreamSerializer {
  start(columns: string[]): string;
  rows(columns: string[], rows: Row[], first: boolean): string;
  end(): string;
}

export function serializer(
  format: StreamFormat,
  options: { tableName?: string | null; databaseType?: DatabaseType | null } = {},
): StreamSerializer {
  switch (format) {
    case 'csv':
      return {
        // BOM: Excel UTF-8'i (Türkçe karakterler) doğru açsın.
        start: (columns) => `\uFEFF${columns.map(csvCell).join(',')}\r\n`,
        rows: (columns, rows) =>
          rows.map((row) => `${columns.map((column) => csvCell(row[column])).join(',')}\r\n`).join(''),
        end: () => '',
      };
    case 'json':
      return {
        start: () => '[\n',
        rows: (columns, rows, first) =>
          rows
            .map(
              (row, index) =>
                `${first && index === 0 ? '' : ',\n'}  ${JSON.stringify(
                  Object.fromEntries(columns.map((column) => [column, jsonValue(row[column])])),
                )}`,
            )
            .join(''),
        end: () => '\n]\n',
      };
    case 'sql':
      return {
        start: () => '',
        rows: (columns, rows) =>
          rows.length
            ? `${toInsertStatements(options.tableName || 'table_name', columns, rows, options.databaseType ?? null)}\n`
            : '',
        end: () => '',
      };
  }
}

/** Dışa aktarma hedefi: diske akan dosya ya da (destek yoksa) indirme. */
export interface ExportTarget {
  write(text: string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  /** true: dosya diske akıyor; false: sonda tek seferde indirilecek. */
  streaming: boolean;
}

interface SaveFilePickerWindow {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<{
    createWritable(): Promise<{
      write(data: BlobPart): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    }>;
  }>;
}

/**
 * Dosya seçtirir. Vazgeçilirse null. Kaydetme penceresi yoksa parçalar
 * Blob'da toplanır ve sonda indirilir.
 */
export async function openExportTarget(fileName: string, format: StreamFormat): Promise<ExportTarget | null> {
  const spec = STREAM_FORMATS.find((item) => item.format === format)!;
  const picker = (window as Window & SaveFilePickerWindow).showSaveFilePicker;

  if (picker) {
    try {
      const handle = await picker({
        suggestedName: fileName,
        types: [{ description: spec.label, accept: { [spec.mime]: [`.${format}`] } }],
      });
      const writable = await handle.createWritable();
      return {
        streaming: true,
        write: (text) => writable.write(text),
        close: () => writable.close(),
        abort: () => writable.abort(),
      };
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return null;
      // Pencere açılamadı (izin, iframe): indirmeye düş.
    }
  }

  const parts: BlobPart[] = [];
  return {
    streaming: false,
    write: async (text) => {
      parts.push(text);
    },
    close: async () => {
      const url = URL.createObjectURL(new Blob(parts, { type: `${spec.mime};charset=utf-8` }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    abort: async () => {
      parts.length = 0;
    },
  };
}

export function exportFileName(baseName: string, format: StreamFormat): string {
  return `${baseName.replace(/[^\w.-]+/g, '_')}.${format}`;
}
