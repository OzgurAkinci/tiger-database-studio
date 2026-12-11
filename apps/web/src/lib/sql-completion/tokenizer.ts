import type { DatabaseType } from '@tiger-database-studio/contracts';

/**
 * Lightweight SQL tokenizer for autocompletion. Not a full parser; it handles
 * incomplete text while typing (unclosed quotes/parentheses) without errors
 * and reports each token's position in the document.
 */

export type TokenType =
  | 'word'
  | 'quoted'
  | 'string'
  | 'comment'
  | 'number'
  | 'param'
  | 'punct'
  | 'space';

export interface Token {
  type: TokenType;
  text: string;
  from: number;
  to: number;
  /** String/quoted name/comment that ends without a closing character. */
  unterminated?: boolean;
}

export interface TokenizerOptions {
  /** Whether `"` quotes names (true) or strings (MySQL default: false). */
  doubleQuoteIsIdentifier: boolean;
  backtickIdentifiers: boolean;
  bracketIdentifiers: boolean;
  /** PostgreSQL `$tag$ … $tag$` strings. */
  dollarQuotes: boolean;
  /** MySQL: `#` line comments and `\` escapes in strings. */
  hashComments: boolean;
  backslashEscapes: boolean;
}

export function tokenizerOptions(type: DatabaseType | null | undefined): TokenizerOptions {
  const mysqlLike = type === 'mysql' || type === 'mariadb';

  return {
    doubleQuoteIsIdentifier: !mysqlLike,
    backtickIdentifiers: mysqlLike || type === 'sqlite' || type === 'clickhouse',
    bracketIdentifiers: type === 'mssql' || type === 'sqlite',
    dollarQuotes: type === 'postgresql',
    hashComments: mysqlLike,
    backslashEscapes: mysqlLike || type === 'clickhouse',
  };
}

const WORD_START = /[\p{L}_@#]/u;
const WORD_PART = /[\p{L}\p{N}_$#@]/u;

export function tokenize(sql: string, options: TokenizerOptions): Token[] {
  const tokens: Token[] = [];
  const length = sql.length;
  let index = 0;

  const push = (type: TokenType, end: number, unterminated = false) => {
    tokens.push({
      type,
      text: sql.slice(index, end),
      from: index,
      to: end,
      ...(unterminated && { unterminated: true }),
    });
    index = end;
  };

  /** Finds the closing character; a doubled closing character (and optionally `\`) is an escape. */
  const scanQuoted = (open: number, close: string, backslash: boolean): [number, boolean] => {
    let cursor = open;
    while (cursor < length) {
      const char = sql[cursor];
      if (backslash && char === '\\') {
        cursor += 2;
        continue;
      }
      if (char === close) {
        if (sql[cursor + 1] === close) {
          cursor += 2;
          continue;
        }
        return [cursor + 1, false];
      }
      cursor++;
    }
    return [length, true];
  };

  while (index < length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < length && /\s/.test(sql[end])) end++;
      push('space', end);
      continue;
    }

    if ((char === '-' && next === '-') || (options.hashComments && char === '#')) {
      const newline = sql.indexOf('\n', index);
      push('comment', newline === -1 ? length : newline);
      continue;
    }

    if (char === '/' && next === '*') {
      const close = sql.indexOf('*/', index + 2);
      if (close === -1) push('comment', length, true);
      else push('comment', close + 2);
      continue;
    }

    if (char === "'") {
      const [end, open] = scanQuoted(index + 1, "'", options.backslashEscapes);
      push('string', end, open);
      continue;
    }

    // Strings with N'…', E'…', X'…', B'…' prefixes.
    if (/[NnEeXxBb]/.test(char) && next === "'" && !WORD_PART.test(sql[index - 1] ?? '')) {
      const [end, open] = scanQuoted(index + 2, "'", options.backslashEscapes || /[Ee]/.test(char));
      push('string', end, open);
      continue;
    }

    if (char === '"') {
      const [end, open] = scanQuoted(index + 1, '"', !options.doubleQuoteIsIdentifier && options.backslashEscapes);
      push(options.doubleQuoteIsIdentifier ? 'quoted' : 'string', end, open);
      continue;
    }

    if (char === '`' && options.backtickIdentifiers) {
      const [end, open] = scanQuoted(index + 1, '`', false);
      push('quoted', end, open);
      continue;
    }

    if (char === '[' && options.bracketIdentifiers) {
      const [end, open] = scanQuoted(index + 1, ']', false);
      push('quoted', end, open);
      continue;
    }

    if (char === '$' && options.dollarQuotes) {
      const tag = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(index, index + 64));
      if (tag) {
        const close = sql.indexOf(tag[0], index + tag[0].length);
        if (close === -1) push('string', length, true);
        else push('string', close + tag[0].length);
        continue;
      }
    }

    // Parameters: $1, :name, ?
    if ((char === '$' && /\d/.test(next ?? '')) || (char === ':' && WORD_START.test(next ?? '') && sql[index - 1] !== ':')) {
      let end = index + 1;
      while (end < length && WORD_PART.test(sql[end])) end++;
      push('param', end);
      continue;
    }

    if (/\d/.test(char) || (char === '.' && /\d/.test(next ?? '') && !WORD_PART.test(sql[index - 1] ?? ''))) {
      let end = index + 1;
      while (end < length && /[\d.eE_xXa-fA-F]/.test(sql[end])) end++;
      push('number', end);
      continue;
    }

    if (WORD_START.test(char)) {
      let end = index + 1;
      while (end < length && WORD_PART.test(sql[end])) end++;
      push('word', end);
      continue;
    }

    push('punct', index + 1);
  }

  return tokens;
}

/** Content of a quoted name (`"a""b"` → `a"b`, `[x]]y]` → `x]y`). */
export function identifierText(token: Pick<Token, 'type' | 'text' | 'unterminated'>): string {
  if (token.type !== 'quoted') return token.text;

  const open = token.text[0];
  const close = open === '[' ? ']' : open;
  const inner = token.text.slice(1, token.unterminated ? undefined : -1);
  return inner.split(close + close).join(close);
}
