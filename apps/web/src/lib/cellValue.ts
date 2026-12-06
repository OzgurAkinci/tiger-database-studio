import { formatCellValue, isSerializedBuffer } from './format.ts';

/**
 * Helpers for result grid selections: selection summary (count, sum,
 * average…), display in the cell detail panel (JSON, XML, binary, images) and
 * TSV clipboard copy.
 */

// ---------------------------------------------------------------------------
// Selection summary
// ---------------------------------------------------------------------------

export interface SelectionStats {
  /** Number of selected cells. */
  cells: number;
  /** Number of non-NULL cells. */
  count: number;
  /** Number of numeric cells (sum/average are computed from them). */
  numeric: number;
  sum: number | null;
  avg: number | null;
  min: number | string | null;
  max: number | string | null;
  distinct: number;
}

const NUMERIC_TEXT = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/** The number, if convertible (including values returned as text, such as PostgreSQL numeric). */
export function numericValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && NUMERIC_TEXT.test(value.trim())) return Number(value);
  return null;
}

export function selectionStats(values: unknown[]): SelectionStats {
  let count = 0;
  let numeric = 0;
  let sum = 0;
  let minNumber = Infinity;
  let maxNumber = -Infinity;
  let minText: string | null = null;
  let maxText: string | null = null;
  const distinct = new Set<string>();

  for (const value of values) {
    if (value === null || value === undefined) continue;
    count++;
    const text = formatCellValue(value);
    distinct.add(text);

    const number = numericValue(value);
    if (number !== null) {
      numeric++;
      sum += number;
      if (number < minNumber) minNumber = number;
      if (number > maxNumber) maxNumber = number;
    } else {
      if (minText === null || text < minText) minText = text;
      if (maxText === null || text > maxText) maxText = text;
    }
  }

  // Numeric min/max if all values are numbers; otherwise a text comparison.
  const allNumeric = numeric > 0 && numeric === count;
  return {
    cells: values.length,
    count,
    numeric,
    sum: numeric > 0 ? sum : null,
    avg: numeric > 0 ? sum / numeric : null,
    min: allNumeric ? minNumber : count > 0 && numeric === 0 ? minText : null,
    max: allNumeric ? maxNumber : count > 0 && numeric === 0 ? maxText : null,
    distinct: distinct.size,
  };
}

/** Short display for summary numbers (at most 6 decimals). */
export function formatStat(value: number | string | null): string {
  if (value === null) return '—';
  if (typeof value === 'string') return value.length > 40 ? `${value.slice(0, 39)}…` : value;
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 });
}

// ---------------------------------------------------------------------------
// Clipboard copy
// ---------------------------------------------------------------------------

function tsvField(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = formatCellValue(value);
  // Excel-compatible: fields containing tabs, newlines or quotes are quoted.
  return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toTsv(
  rows: Record<string, unknown>[],
  columns: string[],
  withHeader = false,
): string {
  const lines = rows.map((row) => columns.map((column) => tsvField(row[column])).join('\t'));
  if (withHeader) lines.unshift(columns.map((column) => tsvField(column)).join('\t'));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Cell detail
// ---------------------------------------------------------------------------

export type CellKind = 'null' | 'boolean' | 'number' | 'json' | 'xml' | 'binary' | 'text';

export interface CellDetail {
  kind: CellKind;
  /** Text to display (indented if needed). */
  text: string;
  /** Length of the raw text (characters). */
  length: number;
  lines: number;
  /** Binary data: byte count and detected image type. */
  bytes?: Uint8Array;
  imageMime?: string;
}

/** Forms in which drivers return binary data: a JSON-serialized Buffer or hex text starting with \x / 0x. */
export function binaryBytes(value: unknown): Uint8Array | null {
  if (isSerializedBuffer(value)) return Uint8Array.from(value.data);
  if (typeof value === 'string') {
    const match = /^(?:\\x|0x)([0-9a-fA-F]*)$/.exec(value);
    if (match && match[1].length % 2 === 0 && match[1].length > 0) {
      const hex = match[1];
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return bytes;
    }
  }
  return null;
}

const IMAGE_SIGNATURES: Array<[string, number[]]> = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/bmp', [0x42, 0x4d]],
];

export function imageMime(bytes: Uint8Array): string | undefined {
  for (const [mime, signature] of IMAGE_SIGNATURES) {
    if (signature.every((byte, index) => bytes[index] === byte)) return mime;
  }
  // WEBP: "RIFF" .... "WEBP"
  if (
    bytes.length > 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

/** Hex dump: 16 bytes per line, offset + hex + ASCII. */
export function hexDump(bytes: Uint8Array, limit = 4096): string {
  const lines: string[] = [];
  const shown = bytes.subarray(0, limit);
  for (let offset = 0; offset < shown.length; offset += 16) {
    const chunk = shown.subarray(offset, offset + 16);
    const hex = [...chunk].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
    const ascii = [...chunk].map((byte) => (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.')).join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  if (bytes.length > limit) lines.push(`… ${(bytes.length - limit).toLocaleString()} more bytes`);
  return lines.join('\n');
}

/** Simple XML indentation (whitespace between tags is dropped). */
export function prettyXml(xml: string, indent = '  '): string {
  const tokens = xml.replace(/>\s+</g, '><').split(/(<[^>]+>)/).filter((part) => part.trim() !== '');
  let depth = 0;
  const lines: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('</')) {
      depth = Math.max(0, depth - 1);
      lines.push(indent.repeat(depth) + token);
    } else if (token.startsWith('<')) {
      const selfClosing = token.endsWith('/>') || token.startsWith('<?') || token.startsWith('<!');
      // Keep <a>text</a> on one line.
      const text = tokens[i + 1];
      const close = tokens[i + 2];
      if (!selfClosing && text && !text.startsWith('<') && close?.startsWith('</')) {
        lines.push(indent.repeat(depth) + token + text + close);
        i += 2;
        continue;
      }
      lines.push(indent.repeat(depth) + token);
      if (!selfClosing) depth++;
    } else {
      lines.push(indent.repeat(depth) + token.trim());
    }
  }
  return lines.join('\n');
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function describeCell(value: unknown): CellDetail {
  const make = (kind: CellKind, text: string, raw = text): CellDetail => ({
    kind,
    text,
    length: raw.length,
    lines: raw === '' ? 0 : raw.split('\n').length,
  });

  if (value === null || value === undefined) return make('null', 'NULL', '');
  if (typeof value === 'boolean') return make('boolean', String(value));
  if (typeof value === 'number' || typeof value === 'bigint') return make('number', String(value));

  const bytes = binaryBytes(value);
  if (bytes) {
    return {
      ...make('binary', hexDump(bytes), ''),
      length: bytes.length,
      lines: 0,
      bytes,
      imageMime: imageMime(bytes),
    };
  }

  if (typeof value === 'object') {
    const raw = JSON.stringify(value);
    return make('json', JSON.stringify(value, null, 2), raw);
  }

  const text = formatCellValue(value);
  const json = parseJson(text);
  if (json !== undefined) return make('json', JSON.stringify(json, null, 2), text);
  if (/^\s*<[?!A-Za-z][\s\S]*>\s*$/.test(text)) return make('xml', prettyXml(text.trim()), text);
  if (numericValue(text) !== null) return make('number', text);
  return make('text', text);
}
