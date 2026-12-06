import type { DatabaseType } from '@tukaka/contracts';

/**
 * Parametreli sorgular: `:ad` ve `?` yer tutucuları bulunur, kullanıcının
 * girdiği değerler SQL'e literal olarak yerleştirilir. Böylece çok ifadeli
 * betiklerde ve her veritabanında aynı biçimde çalışır.
 */

export interface QueryParameter {
  /** Değerin anahtarı: `:id` için "id" (küçük harf), `?` için "?1", "?2"… */
  key: string;
  /** Görüntülenen ad: ":id" ya da "?1". */
  label: string;
  /** Yer tutucunun SQL'deki konumları. */
  ranges: Array<{ from: number; to: number }>;
}

export type ParameterType = 'auto' | 'text' | 'number' | 'null' | 'raw';

export interface ParameterValue {
  type: ParameterType;
  value: string;
}

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[\w$#]/;

/**
 * Prosedür/tetikleyici gövdeleri ve PL/SQL blokları `:new`, `:old` gibi
 * kendi değişkenlerini kullanır: bunlarda `:ad` aranmaz.
 */
const PROGRAM_BODY =
  /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?(?:TRIGGER|PROCEDURE|FUNCTION|PACKAGE|TYPE)\b|DECLARE\b|BEGIN\b)/i;

/** SQL'deki parametreleri, yorum, metin ve tırnaklı adları atlayarak bulur. */
export function findParameters(sql: string, type: DatabaseType | null): QueryParameter[] {
  const named = !PROGRAM_BODY.test(sql);
  // PostgreSQL'de ? bir JSON operatörüdür.
  const positional = type !== 'postgresql';

  const found = new Map<string, QueryParameter>();
  const add = (key: string, label: string, from: number, to: number) => {
    const existing = found.get(key);
    if (existing) existing.ranges.push({ from, to });
    else found.set(key, { key, label, ranges: [{ from, to }] });
  };

  let position = 0;
  let index = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    // Yorumlar
    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }

    // Metinler ve tırnaklı adlar
    if (char === "'" || char === '"' || char === '`') {
      index = skipQuoted(sql, index, char, type);
      continue;
    }
    if (char === '[' && type === 'mssql') {
      const end = sql.indexOf(']', index + 1);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }

    // PostgreSQL dolar tırnakları: $$ … $$, $tag$ … $tag$
    if (char === '$' && type === 'postgresql') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(index, index + 64))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, index + tag.length);
        index = end === -1 ? sql.length : end + tag.length;
        continue;
      }
    }

    if (char === ':' && named) {
      const previous = sql[index - 1] ?? '';
      // "::" (tip dönüşümü), ":=" (atama), "a:b" ve "::x" parametre değildir.
      if (
        next !== undefined &&
        IDENTIFIER_START.test(next) &&
        previous !== ':' &&
        !IDENTIFIER_PART.test(previous)
      ) {
        let end = index + 1;
        while (end < sql.length && IDENTIFIER_PART.test(sql[end])) end += 1;
        const name = sql.slice(index + 1, end);
        add(name.toLowerCase(), `:${name}`, index, end);
        index = end;
        continue;
      }
      if (next === ':') {
        index += 2;
        continue;
      }
    }

    if (char === '?' && positional) {
      position += 1;
      add(`?${position}`, `?${position}`, index, index + 1);
    }

    index += 1;
  }

  return [...found.values()];
}

function skipQuoted(sql: string, start: number, quote: string, type: DatabaseType | null): number {
  // MySQL'de metin içinde \' kaçışı geçerlidir.
  const backslash = quote === "'" && (type === 'mysql' || type === 'mariadb');
  let index = start + 1;

  while (index < sql.length) {
    const char = sql[index];
    if (backslash && char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }

  return sql.length;
}

const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/** Değeri SQL literaline çevirir; geçersiz sayıda hata fırlatır. */
export function parameterLiteral(
  parameter: ParameterValue,
  type: DatabaseType | null,
  label = 'Parameter',
): string {
  const value = parameter.value;

  switch (parameter.type) {
    case 'null':
      return 'NULL';
    case 'raw':
      if (!value.trim()) throw new Error(`${label}: SQL expression is empty.`);
      return value;
    case 'number':
      if (!NUMBER.test(value.trim())) throw new Error(`${label}: "${value}" is not a number.`);
      return value.trim();
    case 'auto':
      if (NUMBER.test(value.trim()) && !/^[-+]?0\d/.test(value.trim())) return value.trim();
      return quoteText(value, type);
    case 'text':
      return quoteText(value, type);
  }
}

function quoteText(value: string, type: DatabaseType | null) {
  let escaped = value.replace(/'/g, "''");
  if (type === 'mysql' || type === 'mariadb') escaped = escaped.replace(/\\/g, '\\\\');
  return `'${escaped}'`;
}

export interface SubstitutedSql {
  sql: string;
  /** Oluşan SQL'deki bir konumu özgün SQL'deki konuma çevirir. */
  originalOffset: (offset: number) => number;
}

/** Parametreleri değerleriyle değiştirir. */
export function substituteParameters(
  sql: string,
  parameters: QueryParameter[],
  values: Record<string, ParameterValue>,
  type: DatabaseType | null,
): SubstitutedSql {
  const replacements = parameters
    .flatMap((parameter) => {
      const value = values[parameter.key];
      if (!value) throw new Error(`No value for ${parameter.label}.`);
      const literal = parameterLiteral(value, type, parameter.label);
      return parameter.ranges.map((range) => ({ ...range, literal }));
    })
    .sort((a, b) => a.from - b.from);

  let output = '';
  let cursor = 0;
  const segments: Array<{ start: number; end: number; from: number; to: number }> = [];

  for (const replacement of replacements) {
    output += sql.slice(cursor, replacement.from);
    const start = output.length;
    output += replacement.literal;
    segments.push({ start, end: output.length, from: replacement.from, to: replacement.to });
    cursor = replacement.to;
  }
  output += sql.slice(cursor);

  return {
    sql: output,
    originalOffset: (offset) => {
      let delta = 0;
      for (const segment of segments) {
        if (offset < segment.start) break;
        // Yerleştirilen değerin içindeki konum yer tutucunun başına düşer.
        if (offset < segment.end) return segment.from;
        delta = segment.to - segment.end;
      }
      return offset + delta;
    },
  };
}
