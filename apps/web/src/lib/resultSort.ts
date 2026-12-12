import type { SortDirection } from '@tiger-database-studio/contracts';

import { formatCellValue } from './format.ts';

/**
 * Client-side sorting of loaded result rows (query results), by value type.
 *
 * Databases return some numbers as text (PostgreSQL bigint/numeric, MySQL
 * DECIMAL) and dates as ISO text, so a plain text sort would put "10" before
 * "9". The comparison is chosen from the column's declared type when known,
 * otherwise from the values. NULLs always go last, the sort is stable.
 */
export type SortKind = 'number' | 'date' | 'boolean' | 'text';

const NUMERIC_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}(:?\d{2})?)?)?$/;
const INTEGER_TEXT = /^[+-]?\d+$/;

/** Comparison kind for a declared column type (e.g. `varchar(20)`, `int8`); null when unknown. */
export function declaredSortKind(type: string | null | undefined): SortKind | null {
  if (!type) return null;
  const t = type.toLowerCase();
  if (/\bbool|^bit$/.test(t)) return 'boolean';
  if (/char|text|string|clob|uuid|uniqueidentifier|json|xml|enum|name|interval|graphic|binary|blob|bytea|raw|point|geometry|geography|inet|cidr/.test(t)) {
    return 'text';
  }
  if (/date|time/.test(t)) return 'date';
  if (/int|numeric|decimal|number|float|double|real|money|serial|\bdec\b/.test(t)) return 'number';
  return null;
}

const isNull = (value: unknown) => value === null || value === undefined;

/** Comparison kind inferred from the values (non-null values only). */
export function inferSortKind(values: Iterable<unknown>): SortKind {
  let number = true;
  let boolean = true;
  let date = true;
  let any = false;
  for (const value of values) {
    if (isNull(value)) continue;
    any = true;
    const type = typeof value;
    if (!(type === 'number' || type === 'bigint' || (type === 'string' && NUMERIC_TEXT.test((value as string).trim())))) {
      number = false;
    }
    if (type !== 'boolean') boolean = false;
    if (!(value instanceof Date || (type === 'string' && ISO_DATE.test((value as string).trim())))) date = false;
    if (!number && !boolean && !date) return 'text';
  }
  if (!any) return 'text';
  return number ? 'number' : boolean ? 'boolean' : date ? 'date' : 'text';
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function asText(value: unknown): string {
  return typeof value === 'string' ? value : formatCellValue(value);
}

function compareText(a: unknown, b: unknown): number {
  const left = asText(a);
  const right = asText(b);
  return collator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && NUMERIC_TEXT.test(value.trim())) return Number(value);
  return Number.NaN;
}

function compareNumber(a: unknown, b: unknown): number {
  const left = asNumber(a);
  const right = asNumber(b);
  const leftNaN = Number.isNaN(left);
  const rightNaN = Number.isNaN(right);
  // Values that are not numbers go after the numbers (sorted as text).
  if (leftNaN || rightNaN) return leftNaN && rightNaN ? compareText(a, b) : leftNaN ? 1 : -1;
  if (left !== right) return left < right ? -1 : 1;
  // Large integers lose precision as doubles: compare them exactly.
  const leftText = String(a).trim();
  const rightText = String(b).trim();
  if (leftText !== rightText && INTEGER_TEXT.test(leftText) && INTEGER_TEXT.test(rightText)) {
    const exact = BigInt(leftText) - BigInt(rightText);
    return exact < 0n ? -1 : exact > 0n ? 1 : 0;
  }
  return 0;
}

function asTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    // "YYYY-MM-DD HH:MM:SS" (no zone) is read as local time, like the grid shows it.
    return Date.parse(value.includes('T') || !value.includes(' ') ? value : value.replace(' ', 'T'));
  }
  return Number.NaN;
}

function compareDate(a: unknown, b: unknown): number {
  const left = asTime(a);
  const right = asTime(b);
  // Values that cannot be parsed (e.g. time-of-day "12:30:00") sort as text.
  if (Number.isNaN(left) || Number.isNaN(right)) return compareText(a, b);
  return left - right || compareText(a, b);
}

function compareBoolean(a: unknown, b: unknown): number {
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return compareNumber(a, b);
}

const COMPARE: Record<SortKind, (a: unknown, b: unknown) => number> = {
  number: compareNumber,
  date: compareDate,
  boolean: compareBoolean,
  text: compareText,
};

/**
 * Row indexes sorted by the column. `indexes` are the rows to sort (e.g. the
 * rows left by the search filter); ties keep their original order.
 */
export function sortRowIndexes(
  rows: ReadonlyArray<Record<string, unknown>>,
  indexes: readonly number[],
  column: string,
  direction: SortDirection,
  declaredType?: string | null,
): number[] {
  const kind = declaredSortKind(declaredType) ?? inferSortKind(indexes.map((index) => rows[index]?.[column]));
  const compare = COMPARE[kind];
  const sign = direction === 'desc' ? -1 : 1;
  return [...indexes].sort((x, y) => {
    const a = rows[x]?.[column];
    const b = rows[y]?.[column];
    const aNull = isNull(a);
    const bNull = isNull(b);
    // NULLs last in both directions.
    if (aNull || bNull) return aNull && bNull ? x - y : aNull ? 1 : -1;
    return sign * compare(a, b) || x - y;
  });
}
