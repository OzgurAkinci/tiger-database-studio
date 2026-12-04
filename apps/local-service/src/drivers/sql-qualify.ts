/**
 * Varsayılan şemayı oturum düzeyinde destekleyemeyen veritabanları için
 * (SQL Server, SQLite), sorgu metnindeki nitelenmemiş tablo adlarının önüne
 * şema adı eklenir.
 *
 * Yalnızca tablo bekleyen yerlerdeki adlar değiştirilir (FROM, JOIN, UPDATE,
 * INTO, TABLE, DELETE ve FROM listesindeki virgüller), ve yalnızca seçilen
 * şemada gerçekten var olan tablo/view adları. Dizgeler, yorumlar, zaten
 * nitelenmiş adlar (`x.tablo`) ve fonksiyon çağrıları (`tablo(`) olduğu gibi
 * kalır.
 */

type TokenKind = 'word' | 'quoted' | 'string' | 'punct' | 'trivia';

interface Token {
  kind: TokenKind;
  text: string;
}

const TABLE_KEYWORDS = new Set(['FROM', 'JOIN', 'UPDATE', 'INTO', 'TABLE', 'DELETE']);

/** Tablo adı olarak yorumlanmaması gereken anahtar kelimeler. */
const RESERVED = new Set([
  'ALL', 'AND', 'APPLY', 'AS', 'BY', 'CASE', 'CROSS', 'DELETE', 'DISTINCT', 'EXCEPT',
  'EXISTS', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IF', 'IN', 'INNER', 'INSERT', 'INTERSECT',
  'INTO', 'IS', 'JOIN', 'LATERAL', 'LEFT', 'LIMIT', 'MERGE', 'NATURAL', 'NOT', 'NULL',
  'OFFSET', 'ON', 'ONLY', 'OR', 'ORDER', 'OUTER', 'OUTPUT', 'OVER', 'PIVOT', 'RIGHT',
  'SELECT', 'SET', 'TABLE', 'TOP', 'UNION', 'UNPIVOT', 'UPDATE', 'USING', 'VALUES',
  'WHERE', 'WINDOW', 'WITH',
]);

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  const push = (kind: TokenKind, end: number) => {
    tokens.push({ kind, text: sql.slice(index, end) });
    index = end;
  };

  /** Kapanış karakterine kadar (ikilenmiş kapanış kaçış sayılır). */
  const until = (close: string, from: number) => {
    let cursor = from;
    while (cursor < sql.length) {
      if (sql[cursor] === close) {
        if (sql[cursor + 1] === close) {
          cursor += 2;
          continue;
        }
        return cursor + 1;
      }
      cursor++;
    }
    return sql.length;
  };

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < sql.length && /\s/.test(sql[end])) end++;
      push('trivia', end);
    } else if (char === '-' && next === '-') {
      const newline = sql.indexOf('\n', index);
      push('trivia', newline === -1 ? sql.length : newline);
    } else if (char === '/' && next === '*') {
      const close = sql.indexOf('*/', index + 2);
      push('trivia', close === -1 ? sql.length : close + 2);
    } else if (char === "'") {
      push('string', until("'", index + 1));
    } else if ((char === 'N' || char === 'n' || char === 'X' || char === 'x') && next === "'") {
      push('string', until("'", index + 2));
    } else if (char === '"') {
      push('quoted', until('"', index + 1));
    } else if (char === '`') {
      push('quoted', until('`', index + 1));
    } else if (char === '[') {
      push('quoted', until(']', index + 1));
    } else if (/[\p{L}\p{N}_#@$]/u.test(char)) {
      let end = index + 1;
      while (end < sql.length && /[\p{L}\p{N}_#@$]/u.test(sql[end])) end++;
      push('word', end);
    } else {
      push('punct', index + 1);
    }
  }

  return tokens;
}

function unquote(token: Token): string {
  return token.kind === 'quoted' ? token.text.slice(1, -1) : token.text;
}

export function qualifyTableNames(
  sql: string,
  schema: string,
  tables: Iterable<string>,
  quoteIdentifier: (name: string) => string,
): string {
  const known = new Set([...tables].map((name) => name.toLowerCase()));
  if (known.size === 0) return sql;

  const tokens = tokenize(sql);
  const significant = tokens
    .map((token, position) => ({ token, position }))
    .filter(({ token }) => token.kind !== 'trivia');

  const prefix = `${quoteIdentifier(schema)}.`;
  const replaced = new Set<number>();

  // Parantez derinliği başına "FROM listesindeyiz" bilgisi.
  const fromList: boolean[] = [false];
  let expectTable = false;
  // INSERT INTO t (kolonlar) — burada "(" fonksiyon çağrısı değildir.
  let lastKeyword = '';

  significant.forEach(({ token, position }, i) => {
    const upper = token.kind === 'word' ? token.text.toUpperCase() : '';
    const depth = fromList.length - 1;

    if (token.kind === 'punct') {
      if (token.text === '(') {
        fromList.push(false);
        expectTable = false;
      } else if (token.text === ')') {
        if (fromList.length > 1) fromList.pop();
        expectTable = false;
      } else if (token.text === ',' && fromList[depth]) {
        expectTable = true;
      } else if (token.text !== '.') {
        expectTable = false;
      }
      return;
    }

    if (token.kind === 'word' && RESERVED.has(upper)) {
      lastKeyword = upper;
      expectTable = TABLE_KEYWORDS.has(upper);
      if (upper === 'FROM' || upper === 'JOIN') fromList[depth] = true;
      else if (!['AS', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'LATERAL', 'ONLY'].includes(upper)) {
        fromList[depth] = false;
      }
      return;
    }

    if (token.kind !== 'word' && token.kind !== 'quoted') {
      expectTable = false;
      return;
    }

    const previous = significant[i - 1]?.token;
    const following = significant[i + 1]?.token;

    if (
      expectTable &&
      previous?.text !== '.' &&
      following?.text !== '.' &&
      (following?.text !== '(' || lastKeyword === 'INTO') &&
      known.has(unquote(token).toLowerCase())
    ) {
      replaced.add(position);
    }

    expectTable = false;
  });

  if (replaced.size === 0) return sql;

  return tokens
    .map((token, position) => (replaced.has(position) ? prefix + token.text : token.text))
    .join('');
}
