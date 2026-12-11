/**
 * Re-indents DDL produced by database generators (Oracle DBMS_METADATA, IBM i
 * QSYS2.GENERATE_SQL, ClickHouse system.tables, SQLite sqlite_master). Their
 * output mixes tabs, odd indentation and line breaks, or comes on one line.
 *
 * Only statements whose layout is fully understood are rewritten: CREATE TABLE
 * (one column or constraint per line), ALTER TABLE, CREATE INDEX, COMMENT/LABEL
 * ON and a few single-line statements. Everything else (views, triggers,
 * routines, statements with comments) keeps its text and is only dedented.
 * String literals and quoted identifiers are never changed.
 */

type TokenKind = 'space' | 'word' | 'string' | 'ident' | 'lineComment' | 'blockComment' | 'open' | 'close' | 'comma' | 'semi' | 'other';

interface Token {
  kind: TokenKind;
  text: string;
}

export interface DdlFormatOptions {
  /** String literals use backslash escapes (ClickHouse, MySQL). */
  backslashEscapes?: boolean;
}

const INDENT = '  ';

function tokenize(text: string, options: DdlFormatOptions): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  const readQuoted = (close: string, backslash: boolean) => {
    let j = i + 1;
    while (j < text.length) {
      if (backslash && text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text[j] === close) {
        if (text[j + 1] === close) {
          j += 2;
          continue;
        }
        return j + 1;
      }
      j++;
    }
    return text.length;
  };

  while (i < text.length) {
    const ch = text[i];
    let end: number;
    let kind: TokenKind;

    if (/\s/.test(ch)) {
      end = i + 1;
      while (end < text.length && /\s/.test(text[end])) end++;
      kind = 'space';
    } else if (ch === '-' && text[i + 1] === '-') {
      end = text.indexOf('\n', i);
      if (end < 0) end = text.length;
      kind = 'lineComment';
    } else if (ch === '/' && text[i + 1] === '*') {
      end = text.indexOf('*/', i + 2);
      end = end < 0 ? text.length : end + 2;
      kind = 'blockComment';
    } else if (ch === "'") {
      end = readQuoted("'", options.backslashEscapes === true);
      kind = 'string';
    } else if (ch === '"' || ch === '`') {
      end = readQuoted(ch, false);
      kind = 'ident';
    } else if (ch === '[') {
      end = readQuoted(']', false);
      kind = 'ident';
    } else if (ch === '(') {
      end = i + 1;
      kind = 'open';
    } else if (ch === ')') {
      end = i + 1;
      kind = 'close';
    } else if (ch === ',') {
      end = i + 1;
      kind = 'comma';
    } else if (ch === ';') {
      end = i + 1;
      kind = 'semi';
    } else if (/[\w$#@]/.test(ch)) {
      end = i + 1;
      while (end < text.length && /[\w$#@]/.test(text[end])) end++;
      kind = 'word';
    } else {
      end = i + 1;
      kind = 'other';
    }

    tokens.push({ kind, text: text.slice(i, end) });
    i = end;
  }

  return tokens;
}

/** A token with whether whitespace preceded it in the source. */
interface Item {
  token: Token;
  spaced: boolean;
}

function items(tokens: Token[]): Item[] {
  const result: Item[] = [];
  let spaced = false;
  for (const token of tokens) {
    if (token.kind === 'space') {
      spaced = true;
      continue;
    }
    result.push({ token, spaced });
    spaced = false;
  }
  return result;
}

const upper = (item: Item | undefined) => (item?.token.kind === 'word' ? item.token.text.toUpperCase() : '');

/** Keywords written with a space before their parenthesis: PRIMARY KEY (ID). */
const SPACE_BEFORE_PAREN = new Set(['KEY', 'UNIQUE', 'CHECK', 'IN', 'AS', 'ON', 'INCLUDE', 'TABLE', 'COLUMN']);

/** Renders items on one line with normalized spacing around punctuation. */
function flat(list: Item[]): string {
  let out = '';
  list.forEach((item, index) => {
    const previous = list[index - 1];
    const { kind } = item.token;
    let space: boolean;

    if (index === 0) space = false;
    else if (kind === 'comma' || kind === 'close' || kind === 'semi') space = false;
    else if (previous.token.kind === 'open') space = false;
    else if (kind === 'open') space = item.spaced || SPACE_BEFORE_PAREN.has(upper(previous));
    else space = item.spaced;

    out += (space ? ' ' : '') + item.token.text;
  });
  return out;
}

/** Splits items at depth-0 tokens of a kind (commas, semicolons). */
function splitTopLevel(list: Item[], kind: TokenKind): Item[][] {
  const parts: Item[][] = [[]];
  let depth = 0;
  for (const item of list) {
    if (item.token.kind === 'open') depth++;
    if (item.token.kind === 'close') depth = Math.max(0, depth - 1);
    if (depth === 0 && item.token.kind === kind) {
      parts.push([]);
      continue;
    }
    parts[parts.length - 1].push(item);
  }
  return parts;
}

/** Index of the depth-0 parenthesis matching the one at `open`. */
function matchingClose(list: Item[], open: number): number {
  let depth = 0;
  for (let index = open; index < list.length; index++) {
    if (list[index].token.kind === 'open') depth++;
    if (list[index].token.kind === 'close' && --depth === 0) return index;
  }
  return -1;
}

/** Renders items on lines, breaking before depth-0 words accepted by `breakBefore`. */
function broken(list: Item[], breakBefore: (list: Item[], index: number) => boolean, indent: string): string {
  const lines: Item[][] = [[]];
  let depth = 0;
  list.forEach((item, index) => {
    if (item.token.kind === 'open') depth++;
    if (item.token.kind === 'close') depth = Math.max(0, depth - 1);
    if (depth === 0 && index > 0 && lines[lines.length - 1].length > 0 && breakBefore(list, index)) {
      lines.push([]);
    }
    lines[lines.length - 1].push(item);
  });
  return lines.map((line, index) => (index === 0 ? '' : indent) + flat(line)).join('\n');
}

/** Table options after the column list, each on its own line (ClickHouse, Oracle, IBM i, Db2). */
const TABLE_CLAUSES = new Set([
  'ENGINE', 'PARTITION', 'ORDER', 'PRIMARY', 'SAMPLE', 'TTL', 'SETTINGS', 'COMMENT',
  'RCDFMT', 'ORGANIZATION', 'TABLESPACE', 'LOB', 'IN', 'INDEX', 'LONG', 'DISTRIBUTE', 'ORGANIZE', 'COMPRESS',
]);

/** "(" list as one element per line: CREATE TABLE, LABEL ON COLUMN … ( … ). */
function listLayout(list: Item[], open: number, tailClauses: boolean): string | null {
  const close = matchingClose(list, open);
  if (close < 0) return null;

  const header = flat(list.slice(0, open));
  const elements = splitTopLevel(list.slice(open + 1, close), 'comma').filter((part) => part.length > 0);
  if (elements.length === 0) return null;

  const tail = list.slice(close + 1);
  let tailText = '';
  if (tail.length > 0) {
    tailText = tailClauses
      ? broken(tail, (items, index) => TABLE_CLAUSES.has(upper(items[index])) && !isContinuation(items, index), '')
      : flat(tail);
  }

  const body = elements.map((element) => INDENT + flat(element)).join(',\n');
  const tailLines = tailText.split('\n');
  // The first clause stays on the closing line when it is short (IBM i RCDFMT, Oracle USING INDEX).
  const closing = tailText ? (tailLines.length === 1 && tailText.length <= 40 ? `) ${tailText}` : `)\n${tailText}`) : ')';
  return `${header} (\n${body}\n${closing}`;
}

/** Oracle "USING INDEX" belongs to the constraint before it, not a new clause. */
function isContinuation(list: Item[], index: number): boolean {
  return upper(list[index]) === 'INDEX' && upper(list[index - 1]) === 'USING';
}

/** Leading words of a statement, upper case. */
function leadingWords(list: Item[], count: number): string[] {
  return list.slice(0, count).map(upper);
}

const VERBATIM_HEADS = /^(CREATE( OR REPLACE)?( FORCE| NOFORCE| EDITIONABLE| NONEDITIONABLE| MATERIALIZED| RECURSIVE| TEMP| TEMPORARY)* (VIEW|TRIGGER|PROCEDURE|FUNCTION|PACKAGE|TYPE|MASK|PERMISSION|DICTIONARY|LIVE|WINDOW)\b)/;

/** Formats one statement (without its terminator); null keeps the source text. */
function formatStatement(list: Item[]): string | null {
  if (list.length === 0) return null;
  if (list.some((item) => item.token.kind === 'lineComment')) return null;

  const words = leadingWords(list, 8);
  const head = words.join(' ');
  if (VERBATIM_HEADS.test(head) || words.includes('BEGIN')) return null;

  // CREATE [OR REPLACE] [GLOBAL TEMPORARY …] TABLE name (…): one element per line.
  const tableAt = words.indexOf('TABLE');
  if (words[0] === 'CREATE' && tableAt > 0) {
    const open = list.findIndex((item) => item.token.kind === 'open');
    const beforeOpen = open < 0 ? list : list.slice(0, open);
    // CREATE TABLE … AS (SELECT …) / AS SELECT: the query keeps its layout.
    if (beforeOpen.some((item) => upper(item) === 'AS' || upper(item) === 'LIKE')) return null;
    if (open < 0) return null;
    return listLayout(list, open, true);
  }

  if (words[0] === 'ALTER' && words[1] === 'TABLE') {
    return broken(
      list,
      (items, index) => {
        const word = upper(items[index]);
        if (['ADD', 'DROP', 'MODIFY', 'REFERENCES'].includes(word)) return index >= 3;
        if (word === 'ALTER') return index > 0;
        return word === 'ON' && ['DELETE', 'UPDATE'].includes(upper(items[index + 1]));
      },
      INDENT,
    );
  }

  // LABEL ON COLUMN t (a IS '…', b IS '…') / COMMENT ON COLUMN t (…).
  if ((words[0] === 'LABEL' || words[0] === 'COMMENT') && words[1] === 'ON') {
    const open = list.findIndex((item) => item.token.kind === 'open');
    if (open > 0 && !list.slice(0, open).some((item) => upper(item) === 'IS')) {
      return listLayout(list, open, false) ?? flat(list);
    }
    return flat(list);
  }

  const singleLine =
    (words[0] === 'CREATE' && ['INDEX', 'SEQUENCE', 'ALIAS', 'SYNONYM'].some((word) => words.slice(1, 5).includes(word))) ||
    ['GRANT', 'REVOKE', 'SET'].includes(words[0]);
  return singleLine ? flat(list) : null;
}

/** Removes the common leading indentation and trailing spaces of a block. */
export function dedent(text: string): string {
  const lines = text.replace(/\t/g, '    ').split('\n').map((line) => line.trimEnd());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const indents = lines.filter((line) => line.trim()).map((line) => /^ */.exec(line)![0].length);
  const common = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(common)).join('\n');
}

/** Normalizes the layout of generated DDL; see the module comment. */
export function formatDdl(text: string | null | undefined, options: DdlFormatOptions = {}): string {
  if (!text) return text ?? '';

  const tokens = tokenize(text, options);
  const out: string[] = [];

  // Statement boundaries (depth-0 semicolons) as token ranges.
  let start = 0;
  let depth = 0;
  const ranges: Array<{ from: number; to: number; terminated: boolean }> = [];
  tokens.forEach((token, index) => {
    if (token.kind === 'open') depth++;
    if (token.kind === 'close') depth = Math.max(0, depth - 1);
    if (token.kind === 'semi' && depth === 0) {
      ranges.push({ from: start, to: index, terminated: true });
      start = index + 1;
    }
  });
  if (tokens.slice(start).some((token) => token.kind !== 'space')) {
    ranges.push({ from: start, to: tokens.length, terminated: false });
  }

  for (let r = 0; r < ranges.length; r++) {
    const range = ranges[r];
    const statementTokens = tokens.slice(range.from, range.to);
    const list = items(statementTokens);
    if (list.length === 0) continue;

    // Compound statements (BEGIN … END with inner semicolons) cannot be split
    // safely: the rest of the text is kept as it is.
    const words = leadingWords(list, 8);
    if (VERBATIM_HEADS.test(words.join(' ')) || list.some((item) => upper(item) === 'BEGIN')) {
      const rest = tokens.slice(range.from).map((token) => token.text).join('');
      out.push(dedent(rest));
      break;
    }

    const formatted = formatStatement(list);
    const body = formatted ?? dedent(statementTokens.map((token) => token.text).join(''));
    out.push(range.terminated ? `${body};` : body);
  }

  return out.join('\n\n');
}
