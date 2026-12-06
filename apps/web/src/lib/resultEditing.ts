/**
 * Sorgu sonucunu yerinde düzenleme: sonuç tek bir tablodan geliyorsa ve
 * birincil anahtar kolonlarını içeriyorsa hangi kolonların o tabloya
 * yazılabileceğini bulur. Belirsiz durumlarda (ifade, takma ad, birleştirme)
 * kolon salt okunur kalır; yanlış kolona yazmaktansa düzenlemeyi kapatmak
 * tercih edilir.
 */

import type { DatabaseColumn } from '@tukaka/contracts';

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[(?:[^\]]|\]\])+\]|[\p{L}_#@$][\p{L}\p{N}_#@$]*)`;

export function unquoteIdentifier(part: string): string {
  const first = part[0];
  if (first === '"') return part.slice(1, -1).replace(/""/g, '"');
  if (first === '`') return part.slice(1, -1).replace(/``/g, '`');
  if (first === '[') return part.slice(1, -1).replace(/]]/g, ']');
  return part;
}

const isQuoted = (part: string) => /^["`[]/.test(part);

/** `a.b.c` gibi nitelenmiş adı parçalarına ayırır (tırnaklar korunarak). */
export function splitQualified(name: string): string[] {
  return [...name.matchAll(new RegExp(IDENT, 'gu'))].map((match) => match[0]);
}

/** Yorumları ve metin sabitlerinin içeriğini boşlukla değiştirir (konumlar korunur). */
function blankOut(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (match) =>
    match.startsWith("'") ? `'${' '.repeat(match.length - 2)}'` : ' '.repeat(match.length),
  );
}

export interface SelectList {
  /** `*` ya da `t.*` var: tablonun tüm kolonları olduğu gibi gelir. */
  star: boolean;
  /** Olduğu gibi seçilen kolonlar (adı değiştirilmeden). */
  plain: string[];
  /** İfade ya da yeniden adlandırma ile üretilen çıktı adları (yazılamaz). */
  derived: string[];
}

/**
 * SELECT listesini çözümler. Anlaşılamayan bir yapı varsa null döner
 * (çağıran düzenlemeyi kapatır).
 */
export function parseSelectList(sql: string): SelectList | null {
  // Yorumlar ve metin sabitleri boşlukla değişir; konumlar orijinal SQL ile aynı kalır.
  const blank = blankOut(sql);
  const head = /^\s*SELECT\s+(?:(?:DISTINCT|ALL)\s+)?(?:TOP\s*\(?\s*\d+\s*\)?\s*(?:PERCENT\s+)?)?/i.exec(blank);
  if (!head) return null;

  // Üst düzeydeki ilk FROM'a kadar; parantez derinliği ve tırnaklı adlar izlenir.
  const upper = blank.toUpperCase();
  const items: string[] = [];
  let depth = 0;
  let itemStart = head[0].length;
  let end = -1;
  for (let i = head[0].length; i < blank.length; i++) {
    const char = blank[i];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === '"' || char === '`' || char === '[') {
      const next = blank.indexOf(char === '[' ? ']' : char, i + 1);
      if (next < 0) return null;
      i = next;
    } else if (char === ',' && depth === 0) {
      items.push(blank.slice(itemStart, i));
      itemStart = i + 1;
    } else if (
      depth === 0 &&
      upper.startsWith('FROM', i) &&
      /\s/.test(blank[i - 1] ?? ' ') &&
      /[\s(]/.test(blank[i + 4] ?? ' ')
    ) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  items.push(blank.slice(itemStart, end));

  const result: SelectList = { star: false, plain: [], derived: [] };
  const plain = new RegExp(`^(?:${IDENT}\\s*\\.\\s*){0,3}(${IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?$`, 'iu');
  const star = new RegExp(`^(?:(?:${IDENT}\\s*\\.\\s*){1,3})?\\*$`, 'u');
  const alias = new RegExp(`\\s(?:AS\\s+)?(${IDENT})$`, 'iu');
  const keywords = /^(?:END|NULL|TRUE|FALSE)$/i;

  for (const raw of items) {
    const item = raw.trim();
    if (!item) return null;
    if (star.test(item)) {
      result.star = true;
      continue;
    }
    const match = plain.exec(item);
    if (match && !keywords.test(match[1])) {
      const column = unquoteIdentifier(match[1]);
      const renamed = match[2] ? unquoteIdentifier(match[2]) : null;
      if (renamed && !sameName(renamed, column, isQuoted(match[2]!) || isQuoted(match[1]))) {
        result.derived.push(renamed);
      } else {
        result.plain.push(column);
      }
      continue;
    }
    // İfade: çıktı adı takma addır (yoksa veritabanının verdiği ad, ör. "upper").
    const named = alias.exec(item);
    if (named && !keywords.test(named[1])) result.derived.push(unquoteIdentifier(named[1]));
  }
  return result;
}

function sameName(a: string, b: string, exact: boolean): boolean {
  return exact ? a === b : a.toLowerCase() === b.toLowerCase();
}

export interface ResultTableName {
  schema: string | null;
  table: string;
}

/** guessTableName çıktısını (`"public"."users"`, `dbo.Orders`) şema ve tabloya ayırır. */
export function parseTableName(name: string): ResultTableName | null {
  const parts = splitQualified(name).map(unquoteIdentifier);
  if (parts.length === 0 || parts.length > 3) return null;
  return {
    schema: parts.length >= 2 ? parts[parts.length - 2] : null,
    table: parts[parts.length - 1],
  };
}

export interface EditableResult {
  /** Sonuç kolonu → tablo kolonu (yazılabilenler). */
  writable: Map<string, DatabaseColumn>;
  /** Satırı tanımlayan birincil anahtar: sonuç kolon adları, tablo sırasıyla. */
  keyColumns: string[];
  /** Tablo kolon adlarıyla birincil anahtar (API'ye gönderilen). */
  keyTableColumns: string[];
  /** Sonuç kolonu → tablo kolonu (salt okunur olanlar dahil, tip bilgisi için). */
  columnInfo: Map<string, DatabaseColumn>;
}

export type EditCheck = { ok: true; result: EditableResult } | { ok: false; reason: string };

/**
 * Sonuç kolonlarını tablonun kolonlarıyla eşler. Birincil anahtarın tamamı
 * değiştirilmeden seçilmiş olmalıdır.
 */
export function mapEditableResult(
  resultColumns: string[],
  tableColumns: DatabaseColumn[],
  select: SelectList,
): EditCheck {
  const primaryKey = tableColumns.filter((column) => column.isPrimaryKey);
  if (primaryKey.length === 0) {
    return { ok: false, reason: 'the table has no primary key' };
  }
  if (new Set(resultColumns.map((column) => column.toLowerCase())).size !== resultColumns.length) {
    return { ok: false, reason: 'the result has duplicate column names' };
  }

  const findTableColumn = (name: string) =>
    tableColumns.find((column) => column.name === name) ??
    (() => {
      const matches = tableColumns.filter((column) => column.name.toLowerCase() === name.toLowerCase());
      return matches.length === 1 ? matches[0] : undefined;
    })();

  const derived = new Set(select.derived.map((name) => name.toLowerCase()));
  const plain = new Set(select.plain.map((name) => name.toLowerCase()));
  const columnInfo = new Map<string, DatabaseColumn>();
  const writable = new Map<string, DatabaseColumn>();

  for (const name of resultColumns) {
    const column = findTableColumn(name);
    if (!column) continue;
    columnInfo.set(name, column);
    const lower = name.toLowerCase();
    if (derived.has(lower)) continue;
    if (select.star || plain.has(lower)) writable.set(name, column);
  }

  const keyColumns: string[] = [];
  for (const key of primaryKey) {
    const resultName = [...writable.entries()].find(([, column]) => column === key)?.[0];
    if (!resultName) {
      return {
        ok: false,
        reason: `include the primary key (${primaryKey.map((column) => column.name).join(', ')}) in the SELECT list`,
      };
    }
    keyColumns.push(resultName);
  }

  return {
    ok: true,
    result: {
      writable,
      keyColumns,
      keyTableColumns: primaryKey.map((column) => column.name),
      columnInfo,
    },
  };
}
