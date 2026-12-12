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
  /** The value as stored (unindented), for the Raw view and copying. */
  raw: string;
  /** Parsed JSON (json kind), for the tree view. */
  json?: unknown;
  /** XML whose root is <svg>: previewable as an image. */
  svg?: boolean;
  /** Length of the raw text (characters). */
  length: number;
  lines: number;
  /** Binary data: byte count and detected image type. */
  bytes?: Uint8Array;
  imageMime?: string;
  /** Binary data that is valid UTF-8 text. */
  utf8?: string;
  /** How the binary value arrived: hex text, a serialized buffer, or base64 text (MongoDB, data: URLs). */
  encoding?: 'hex' | 'buffer' | 'base64';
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
  ['image/x-icon', [0x00, 0x00, 0x01, 0x00]],
];

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));

export function imageMime(bytes: Uint8Array): string | undefined {
  for (const [mime, signature] of IMAGE_SIGNATURES) {
    if (signature.every((byte, index) => bytes[index] === byte)) return mime;
  }
  // WEBP: "RIFF" .... "WEBP"
  if (bytes.length > 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  // AVIF: ISO-BMFF box "ftyp" with an avif/avis brand.
  if (bytes.length > 12 && ascii(bytes, 4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(bytes, 8, 12))) return 'image/avif';
  // SVG stored as bytes.
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(ascii(bytes, 0, Math.min(bytes.length, 512)))) {
    return 'image/svg+xml';
  }
  return undefined;
}

function decodeBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

const DATA_URL = /^data:([a-z]+\/[a-z0-9.+-]+)?(?:;[a-z-]+=[^;,]*)*;base64,([A-Za-z0-9+/\s]*={0,2})$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Images sent as base64 text: data: URLs, and plain base64 (how MongoDB binary
 * values arrive) whose bytes start with an image signature. Other base64 text
 * stays text: it cannot be told apart from ordinary words reliably.
 */
export function base64Image(text: string): { bytes: Uint8Array; mime: string } | null {
  const trimmed = text.trim();
  const dataUrl = DATA_URL.exec(trimmed);
  if (dataUrl) {
    const bytes = decodeBase64(dataUrl[2].replace(/\s+/g, ''));
    const mime = bytes && (imageMime(bytes) ?? (dataUrl[1]?.toLowerCase().startsWith('image/') ? dataUrl[1].toLowerCase() : undefined));
    return bytes && mime ? { bytes, mime } : null;
  }
  if (trimmed.length < 24 || trimmed.length % 4 !== 0 || !BASE64.test(trimmed)) return null;
  // Check the signature on the first bytes before decoding everything.
  const head = decodeBase64(trimmed.slice(0, 24));
  if (!head || !imageMime(head)) return null;
  const bytes = decodeBase64(trimmed);
  const mime = bytes && imageMime(bytes);
  return bytes && mime ? { bytes, mime } : null;
}

/** The bytes as text, when they are valid UTF-8 without control characters (other than tabs and line breaks). */
export function utf8Text(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0 || bytes.length > 4 * 1024 * 1024) return undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return undefined;
    }
    return text;
  } catch {
    return undefined;
  }
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
};

/** File name for saving a cell value: the column name with an extension for its content. */
export function cellFileName(column: string, detail: CellDetail): string {
  const base =
    [...column]
      .map((char) => (char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? '_' : char))
      .join('')
      .replace(/_+/g, '_')
      .trim() || 'value';
  const extension =
    detail.kind === 'binary'
      ? (detail.imageMime && MIME_EXTENSIONS[detail.imageMime]) || (detail.utf8 !== undefined ? 'txt' : 'bin')
      : detail.kind === 'json'
        ? 'json'
        : detail.kind === 'xml'
          ? detail.svg
            ? 'svg'
            : 'xml'
          : 'txt';
  return `${base}.${extension}`;
}

// ---------------------------------------------------------------------------
// Syntax highlighting
// ---------------------------------------------------------------------------

export type TokenKind = 'key' | 'string' | 'number' | 'literal' | 'punct' | 'tag' | 'attr' | 'comment' | 'text';

export interface Token {
  kind: TokenKind;
  text: string;
}

function pushToken(tokens: Token[], kind: TokenKind, text: string) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) last.text += text;
  else tokens.push({ kind, text });
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)\b|([{}[\],:])|(\s+)|([^\s"{}[\],:]+)/g;

/** Tokens of JSON text for coloring; object keys are told apart from string values. */
export function highlightJson(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(JSON_TOKEN)) {
    const [, string, colon, number, literal, punct, space, other] = match;
    if (string !== undefined) {
      pushToken(tokens, colon ? 'key' : 'string', string);
      if (colon) pushToken(tokens, 'punct', colon);
    } else if (number !== undefined) pushToken(tokens, 'number', number);
    else if (literal !== undefined) pushToken(tokens, 'literal', literal);
    else if (punct !== undefined) pushToken(tokens, 'punct', punct);
    else pushToken(tokens, 'text', space ?? other ?? '');
  }
  return tokens;
}

const XML_PART = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]*>?/g;
const XML_TAG_PART = /(\s+)|([^\s=/<>?"']+)(\s*=\s*)("[^"]*"?|'[^']*'?)|([^\s=/<>?"']+)|(\/?\??>|<[/?!]?)|(.)/g;

/** Tokens of XML text for coloring: tag names, attributes, values, comments and text. */
export function highlightXml(text: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const match of text.matchAll(XML_PART)) {
    pushToken(tokens, 'text', text.slice(last, match.index));
    last = match.index + match[0].length;
    const part = match[0];
    if (part.startsWith('<!--')) {
      pushToken(tokens, 'comment', part);
      continue;
    }
    if (part.startsWith('<![CDATA[')) {
      pushToken(tokens, 'string', part);
      continue;
    }
    let named = false;
    for (const piece of part.matchAll(XML_TAG_PART)) {
      const [, space, attr, equals, value, name, punct, other] = piece;
      if (space !== undefined) pushToken(tokens, 'text', space);
      else if (attr !== undefined) {
        pushToken(tokens, 'attr', attr);
        pushToken(tokens, 'punct', equals);
        pushToken(tokens, 'string', value);
      } else if (name !== undefined) {
        // The first name is the tag; later bare names are attributes without values.
        pushToken(tokens, named ? 'attr' : 'tag', name);
        named = true;
      } else pushToken(tokens, 'punct', punct ?? other ?? '');
    }
  }
  pushToken(tokens, 'text', text.slice(last));
  return tokens;
}

/** Splits tokens into lines (a token spanning line breaks is cut), for line numbers. */
export function tokenLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (const token of tokens) {
    const parts = token.text.split('\n');
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ kind: token.kind, text: part });
    });
  }
  return lines;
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

const SVG_ROOT = /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i;

export function describeCell(value: unknown): CellDetail {
  const make = (kind: CellKind, text: string, raw = text): CellDetail => ({
    kind,
    text,
    raw,
    length: raw.length,
    lines: raw === '' ? 0 : raw.split('\n').length,
  });
  const binary = (bytes: Uint8Array, raw: string, encoding: CellDetail['encoding'], mime = imageMime(bytes)): CellDetail => ({
    ...make('binary', hexDump(bytes), raw),
    length: bytes.length,
    lines: 0,
    bytes,
    imageMime: mime,
    // An image is not shown as text, even if its bytes happen to decode (SVG is shown as XML).
    utf8: mime && mime !== 'image/svg+xml' ? undefined : utf8Text(bytes),
    encoding,
  });

  if (value === null || value === undefined) return make('null', 'NULL', '');
  if (typeof value === 'boolean') return make('boolean', String(value));
  if (typeof value === 'number' || typeof value === 'bigint') return make('number', String(value));

  const bytes = binaryBytes(value);
  if (bytes) return binary(bytes, formatCellValue(value), isSerializedBuffer(value) ? 'buffer' : 'hex');

  if (typeof value === 'object') {
    return { ...make('json', JSON.stringify(value, null, 2), JSON.stringify(value)), json: value };
  }

  const text = formatCellValue(value);
  const json = parseJson(text);
  if (json !== undefined) return { ...make('json', JSON.stringify(json, null, 2), text), json };
  if (/^\s*<[?!A-Za-z][\s\S]*>\s*$/.test(text)) {
    return { ...make('xml', prettyXml(text.trim()), text), svg: SVG_ROOT.test(text) };
  }
  const image = base64Image(text);
  if (image) return binary(image.bytes, text, 'base64', image.mime);
  if (numericValue(text) !== null) return make('number', text);
  return make('text', text);
}
