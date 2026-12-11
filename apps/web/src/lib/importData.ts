/**
 * Import: maps file columns to table columns and converts values to a form
 * suitable for the target column type.
 */

import type { DatabaseColumn, ImportValue } from '@tiger-database-studio/contracts';

import type { FileCell } from './tabularFile.ts';

export type ColumnFamily = 'number' | 'boolean' | 'date' | 'text';

export function columnFamily(dataType: string): ColumnFamily {
  const type = dataType.toLowerCase();
  if (/interval|point|polygon|json|xml/.test(type)) return 'text';
  if (/^(tinyint\(1\)|bit|bool|boolean)(?![a-z0-9])/.test(type)) return 'boolean';
  if (/int|serial|numeric|decimal|number|float|double|real|money|dec\b/.test(type)) return 'number';
  if (/date|time/.test(type)) return 'date';
  return 'text';
}

/** Name normalization for matching: lowercase, Turkish letters folded, no separators. */
export function normalizeName(name: string): string {
  return name
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * File column index for each table column (null if no match). Exact name
 * first, then the normalized name; by position if there is no header.
 */
export function autoMap(
  headers: string[],
  columns: DatabaseColumn[],
  hasHeader: boolean,
): Array<number | null> {
  if (!hasHeader) {
    return columns.map((_, index) => (index < headers.length ? index : null));
  }
  const used = new Set<number>();
  const pick = (index: number) => {
    used.add(index);
    return index;
  };
  return columns.map((column) => {
    const exact = headers.findIndex((header, index) => !used.has(index) && header === column.name);
    if (exact >= 0) return pick(exact);
    const target = normalizeName(column.name);
    const loose = headers.findIndex((header, index) => !used.has(index) && normalizeName(header) === target);
    return loose >= 0 ? pick(loose) : null;
  });
}

export interface ImportOptions {
  /** Whether empty cells in text columns become NULL. (Always NULL for other types.) */
  emptyAsNull: boolean;
  /** Comma as the decimal separator (1.234,5). */
  decimalComma: boolean;
}

export interface Converted {
  value: ImportValue;
  /** Description shown to the user when the value does not fit the target type. */
  problem?: string;
}

const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', '1', 'evet', 'e', 'on']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', '0', 'hayır', 'hayir', 'h', 'off']);

export function convertValue(raw: FileCell | undefined, column: DatabaseColumn, options: ImportOptions): Converted {
  if (raw === null || raw === undefined) return { value: null };
  const family = columnFamily(column.dataType);

  if (typeof raw === 'string' && raw.trim() === '') {
    return { value: family === 'text' && !options.emptyAsNull ? raw : null };
  }

  switch (family) {
    case 'number': {
      if (typeof raw === 'number') return { value: raw };
      if (typeof raw === 'boolean') return { value: raw ? 1 : 0 };
      let text = raw.trim().replace(/\s/g, '');
      text = options.decimalComma ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '');
      if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) {
        return { value: raw, problem: `"${raw}" is not a number` };
      }
      const number = Number(text);
      const integer = /^[-+]?\d+$/.test(text);
      // Large integers and decimals that cannot be converted to a number losslessly
      // are sent as text (no precision loss); the database converts them itself.
      const exact = integer ? Number.isSafeInteger(number) : String(number) === text.replace(/^\+/, '');
      return { value: exact ? number : text };
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return { value: raw };
      if (typeof raw === 'number') return raw === 0 || raw === 1 ? { value: raw === 1 } : { value: raw, problem: `${raw} is not a boolean` };
      const word = raw.trim().toLocaleLowerCase('tr');
      if (TRUE_WORDS.has(word)) return { value: true };
      if (FALSE_WORDS.has(word)) return { value: false };
      return { value: raw, problem: `"${raw}" is not a boolean` };
    }
    case 'date':
      return { value: typeof raw === 'string' ? raw.trim() : raw };
    default:
      return { value: typeof raw === 'string' ? raw : String(raw) };
  }
}

export interface Mapping {
  column: DatabaseColumn;
  source: number;
}

/** Converts a file row into values in the order of the mapped columns. */
export function convertRow(row: FileCell[], mappings: Mapping[], options: ImportOptions): Converted[] {
  return mappings.map(({ column, source }) => convertValue(row[source], column, options));
}

/**
 * Chunk size: keeps the request body reasonable (rows × columns ≈ 50k values),
 * at most 2000 rows.
 */
export function batchSize(columnCount: number): number {
  return Math.max(50, Math.min(2000, Math.floor(50_000 / Math.max(1, columnCount))));
}

/** Guesses the decimal separator across rows: comma if "1,5" occurs and "1.5" does not. */
export function guessDecimalComma(rows: FileCell[][]): boolean {
  let comma = 0;
  let dot = 0;
  for (const row of rows.slice(0, 200)) {
    for (const cell of row) {
      if (typeof cell !== 'string') continue;
      if (/^-?\d{1,3}(\.\d{3})*,\d+$/.test(cell.trim())) comma++;
      else if (/^-?\d+\.\d+$/.test(cell.trim())) dot++;
    }
  }
  return comma > 0 && comma > dot;
}
