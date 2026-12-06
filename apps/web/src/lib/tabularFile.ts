/**
 * Reading CSV / TSV and Excel (.xlsx) for import. No extra library: xlsx is a
 * ZIP archive; compressed entries are inflated with the browser's
 * DecompressionStream('deflate-raw').
 */

import { decodeSqlBytes } from './sqlFile.ts';

export type FileCell = string | number | boolean | null;

export interface TabularSheet {
  name: string;
  rows: FileCell[][];
}

export interface TabularFile {
  name: string;
  kind: 'csv' | 'xlsx';
  /** CSV: detected encoding and delimiter. */
  encoding?: string;
  delimiter?: string;
  sheets: TabularSheet[];
}

/** Largest file that can be imported. */
export const MAX_IMPORT_FILE_BYTES = 200 * 1024 * 1024;
export const IMPORT_FILE_ACCEPT = '.csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values';

export const DELIMITERS: Array<{ value: string; label: string }> = [
  { value: ',', label: 'Comma (,)' },
  { value: ';', label: 'Semicolon (;)' },
  { value: '\t', label: 'Tab' },
  { value: '|', label: 'Pipe (|)' },
];

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** Picks the delimiter occurring most consistently outside quotes in the first lines. */
export function detectDelimiter(text: string): string {
  const lines = text.slice(0, 64 * 1024).split(/\r?\n/).filter((line) => line.trim()).slice(0, 20);
  let best = ',';
  let bestScore = 0;

  for (const { value } of DELIMITERS) {
    const counts = lines.map((line) => {
      let count = 0;
      let quoted = false;
      for (const char of line) {
        if (char === '"') quoted = !quoted;
        else if (char === value && !quoted) count++;
      }
      return count;
    });
    if (counts.length === 0 || counts[0] === 0) continue;
    const consistent = counts.filter((count) => count === counts[0]).length;
    const score = consistent * 1000 + counts[0];
    if (score > bestScore) {
      best = value;
      bestScore = score;
    }
  }
  return best;
}

/** RFC 4180 CSV: quoted fields, "" escapes, line breaks inside fields. */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const length = text.length;

  while (i < length) {
    const char = text[i];

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += char;
      i++;
      continue;
    }

    if (char === '"' && field === '') {
      quoted = true;
      i++;
    } else if (char === delimiter) {
      row.push(field);
      field = '';
      i++;
    } else if (char === '\r' || char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += char;
      i++;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Completely empty rows (e.g. at the end of the file) are skipped.
  return rows.filter((cells) => cells.length > 1 || cells[0] !== '');
}

// ---------------------------------------------------------------------------
// ZIP reading
// ---------------------------------------------------------------------------

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Extracts the files of a ZIP archive by name (store and deflate only). */
export async function unzip(bytes: Uint8Array, wanted: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory record: search backwards from the end.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('This is not a valid .xlsx file.');

  const count = view.getUint16(end + 10, true);
  let pointer = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const files = new Map<string, Uint8Array>();

  for (let index = 0; index < count; index++) {
    if (view.getUint32(pointer, true) !== 0x02014b50) throw new Error('The .xlsx file is damaged.');
    const method = view.getUint16(pointer + 10, true);
    const compressedSize = view.getUint32(pointer + 20, true);
    const nameLength = view.getUint16(pointer + 28, true);
    const extraLength = view.getUint16(pointer + 30, true);
    const commentLength = view.getUint16(pointer + 32, true);
    const localOffset = view.getUint32(pointer + 42, true);
    const name = decoder.decode(bytes.subarray(pointer + 46, pointer + 46 + nameLength));
    pointer += 46 + nameLength + extraLength + commentLength;

    if (!wanted(name)) continue;
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(start, start + compressedSize);

    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, await inflateRaw(data));
    else throw new Error(`Unsupported compression in ${name}.`);
  }
  return files;
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return String.fromCodePoint(code);
    }
    return ENTITIES[entity.toLowerCase()] ?? '';
  });
}

/** All <t> parts (rich text) inside <si> are joined; phonetics (<rPh>) are skipped. */
function textOf(xml: string): string {
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let text = '';
  for (const match of withoutPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) text += match[1];
  return unescapeXml(text);
}

export function parseSharedStrings(xml: string): string[] {
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) => textOf(match[1]));
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** styles.xml: is the cell style (s) a date format? */
export function dateStyles(xml: string): Set<number> {
  const custom = new Map<number, string>();
  for (const match of xml.matchAll(/<numFmt\s[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) {
    custom.set(Number(match[1]), unescapeXml(match[2]));
  }
  const cellXfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? '';
  const result = new Set<number>();
  [...cellXfs.matchAll(/<xf\b([^>]*)\/?>/g)].forEach((match, index) => {
    const id = Number(/numFmtId="(\d+)"/.exec(match[1])?.[1] ?? 0);
    const code = custom.get(id);
    // A date if d/m/y/h remain after removing quoted text and sections like [color].
    const isDate =
      BUILTIN_DATE_FORMATS.has(id) ||
      (code !== undefined && /[dmyh]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')));
    if (isDate) result.add(index);
  });
  return result;
}

/** Converts an Excel serial date (1900 system) to ISO text. */
export function excelDate(serial: number): string {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  const iso = new Date(ms).toISOString();
  if (Number.isInteger(serial)) return iso.slice(0, 10);
  return iso.slice(0, 19).replace('T', ' ');
}

function columnIndex(reference: string): number {
  let index = 0;
  for (const char of reference) {
    const code = char.charCodeAt(0);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

export function parseSheet(xml: string, shared: string[], dates: Set<number>): FileCell[][] {
  const rows: FileCell[][] = [];
  const data = /<sheetData[^>]*>([\s\S]*)<\/sheetData>/.exec(xml)?.[1] ?? '';

  for (const rowMatch of data.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(/\br="(\d+)"/.exec(rowMatch[1])?.[1] ?? rows.length + 1);
    const cells: FileCell[] = [];

    for (const cell of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attributes = cell[1];
      const body = cell[2] ?? '';
      const reference = /\br="([A-Z]+)\d+"/.exec(attributes)?.[1];
      const index = reference ? columnIndex(reference) : cells.length;
      const type = /\bt="(\w+)"/.exec(attributes)?.[1];
      const style = Number(/\bs="(\d+)"/.exec(attributes)?.[1] ?? -1);
      const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value: FileCell = null;

      if (type === 's') value = raw === undefined ? null : (shared[Number(raw)] ?? null);
      else if (type === 'inlineStr') value = textOf(body);
      else if (type === 'str' || type === 'e') value = raw === undefined ? null : unescapeXml(raw);
      else if (type === 'b') value = raw === '1';
      else if (raw !== undefined) {
        const number = Number(raw);
        value = Number.isFinite(number) ? (dates.has(style) ? excelDate(number) : number) : unescapeXml(raw);
      }

      while (cells.length < index) cells.push(null);
      cells[index] = value;
    }

    // Empty rows are kept so row numbers match the file.
    while (rows.length < rowNumber - 1) rows.push([]);
    rows.push(cells);
  }

  // Trailing empty rows are dropped.
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => cell === null || cell === '')) rows.pop();
  return rows;
}

export async function readXlsx(bytes: Uint8Array): Promise<TabularSheet[]> {
  const files = await unzip(
    bytes,
    (name) =>
      name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/styles.xml' ||
      /^xl\/worksheets\/[^/]+\.xml$/.test(name),
  );
  const decoder = new TextDecoder();
  const text = (name: string) => {
    const data = files.get(name);
    return data ? decoder.decode(data) : '';
  };

  const shared = parseSharedStrings(text('xl/sharedStrings.xml'));
  const dates = dateStyles(text('xl/styles.xml'));
  const relations = new Map<string, string>();
  for (const match of text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(match[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(match[1])?.[1];
    if (id && target) {
      const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
      relations.set(id, path);
    }
  }

  const sheets: TabularSheet[] = [];
  for (const match of text('xl/workbook.xml').matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = unescapeXml(/\bname="([^"]*)"/.exec(match[1])?.[1] ?? `Sheet${sheets.length + 1}`);
    const id = /\br:id="([^"]+)"/.exec(match[1])?.[1];
    const path = id ? relations.get(id) : undefined;
    const xml = path ? text(path) : '';
    if (xml) sheets.push({ name, rows: parseSheet(xml, shared, dates) });
  }

  if (sheets.length === 0) throw new Error('No worksheets were found in this file.');
  return sheets;
}

// ---------------------------------------------------------------------------

export async function readTabularFile(file: File, delimiter?: string): Promise<TabularFile> {
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    throw new Error(`${file.name} is ${(file.size / 1024 / 1024).toFixed(0)} MB; files up to 200 MB can be imported.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());

  // ZIP signature: Excel.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return { name: file.name, kind: 'xlsx', sheets: await readXlsx(bytes) };
  }
  if (/\.xls$/i.test(file.name)) {
    throw new Error('Old .xls files are not supported. Save the file as .xlsx or .csv in Excel.');
  }

  const decoded = decodeSqlBytes(bytes);
  const chosen = delimiter ?? (/\.tsv$/i.test(file.name) ? '\t' : detectDelimiter(decoded.text));
  return {
    name: file.name,
    kind: 'csv',
    encoding: decoded.encoding,
    delimiter: chosen,
    sheets: [{ name: file.name, rows: parseCsv(decoded.text, chosen) }],
  };
}
