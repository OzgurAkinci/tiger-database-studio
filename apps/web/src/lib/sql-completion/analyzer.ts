import { identifierText, tokenize, type Token, type TokenizerOptions } from './tokenizer.ts';

/**
 * Extracts the SQL context at the cursor: the statement, the subquery, the
 * clause (SELECT list, FROM, WHERE…), the qualifier typed before the cursor
 * (`schema.` / `alias.`) and the tables visible at that point (with aliases,
 * CTEs and derived tables).
 */

export interface NamePart {
  text: string;
  /** Quoted name: matched case-sensitively. */
  quoted: boolean;
}

export interface TableSource {
  /** `table`: database table; `cte`: WITH name; `derived`: (SELECT …) alias. */
  kind: 'table' | 'cte' | 'derived';
  schema: NamePart | null;
  name: NamePart;
  alias: NamePart | null;
  /** Known columns of a CTE/derived table. */
  columns: string[] | null;
}

/**
 * - `table`: a table name is expected (FROM, JOIN, UPDATE, INTO…).
 * - `column`: a column/expression is expected (SELECT list, WHERE, ON, SET…).
 * - `insert-columns`: the `INSERT INTO t (…)` column list.
 * - `alias`: the user is typing a new name (`AS …`); no suggestions.
 * - `keyword`: a keyword is expected (e.g. WHERE/JOIN after a table).
 */
export type ClauseKind = 'table' | 'column' | 'insert-columns' | 'alias' | 'keyword';

export interface SqlCompletionContext {
  /** Range to replace (start of the name being typed → cursor). */
  from: number;
  to: number;
  /** Unquoted form of the name being typed. */
  prefix: string;
  /** Opening character if the name starts with a quote. */
  quote: string | null;
  /** Qualifier before the cursor: `a.b.|` → [a, b]. */
  qualifier: NamePart[];
  clause: ClauseKind;
  /** Visible tables; tables of the innermost query first. */
  tables: TableSource[];
  ctes: TableSource[];
  /** `INSERT INTO t (…)` target. */
  insertTarget: TableSource | null;
}

interface Group {
  kind: 'group';
  open: Token;
  close: Token | null;
  items: Item[];
}

type Item = Token | Group;

const isGroup = (item: Item | undefined): item is Group => item !== undefined && 'open' in item;
const isToken = (item: Item | undefined): item is Token => item !== undefined && !('open' in item);

const itemFrom = (item: Item) => (isGroup(item) ? item.open.from : item.from);

const isWord = (item: Item | undefined, ...words: string[]) =>
  isToken(item) &&
  item.type === 'word' &&
  (words.length === 0 || words.includes(item.text.toUpperCase()));

const isName = (item: Item | undefined): item is Token =>
  isToken(item) && (item.type === 'word' || item.type === 'quoted');

const isPunct = (item: Item | undefined, text: string) =>
  isToken(item) && item.type === 'punct' && item.text === text;

const firstWord = (group: Group) => {
  const first = group.items[0];
  return isToken(first) && first.type === 'word' ? first.text.toUpperCase() : '';
};

const isQueryGroup = (group: Group) => ['SELECT', 'WITH'].includes(firstWord(group));

const part = (token: Token): NamePart => ({
  text: identifierText(token),
  quoted: token.type === 'quoted',
});

/** Words that cannot be an alias after a table name. */
const NOT_ALIAS = new Set([
  'APPLY', 'ARRAY', 'AS', 'CONNECT', 'CROSS', 'DEFAULT', 'EXCEPT', 'FETCH', 'FINAL', 'FOR',
  'FORCE', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IGNORE', 'INNER', 'INTERSECT', 'INTO', 'JOIN',
  'LATERAL', 'LEFT', 'LIMIT', 'MINUS', 'NATURAL', 'OFFSET', 'ON', 'OPTION', 'ORDER', 'OUTER',
  'OUTPUT', 'PARTITION', 'PIVOT', 'PREWHERE', 'QUALIFY', 'RETURNING', 'RIGHT', 'SAMPLE',
  'SELECT', 'SET', 'START', 'STRAIGHT_JOIN', 'TABLESAMPLE', 'THEN', 'UNION', 'UNPIVOT', 'USE',
  'USING', 'VALUES', 'WHEN', 'WHERE', 'WINDOW', 'WITH',
]);

/** FROM listesini bitiren anahtar kelimeler. */
const FROM_LIST_END = new Set([
  'EXCEPT', 'FETCH', 'FOR', 'GROUP', 'HAVING', 'INTERSECT', 'LIMIT', 'MINUS', 'OFFSET', 'ORDER',
  'PREWHERE', 'QUALIFY', 'RETURNING', 'SELECT', 'SET', 'UNION', 'VALUES', 'WHERE', 'WINDOW',
]);

/** Clause-starting keywords and the expected content. */
const CLAUSES: Record<string, 'table-list' | 'table' | 'column' | 'stop'> = {
  SELECT: 'column',
  FROM: 'table-list',
  JOIN: 'table',
  UPDATE: 'table',
  INTO: 'table',
  TABLE: 'table',
  USING: 'table',
  ON: 'column',
  WHERE: 'column',
  PREWHERE: 'column',
  BY: 'column',
  HAVING: 'column',
  QUALIFY: 'column',
  SET: 'column',
  RETURNING: 'column',
  VALUES: 'stop',
  LIMIT: 'stop',
  OFFSET: 'stop',
  FETCH: 'stop',
  WINDOW: 'stop',
};

// ---------------------------------------------------------------------------
// Parenthesis tree
// ---------------------------------------------------------------------------

function buildTree(tokens: Token[]): Item[] {
  const root: Item[] = [];
  const stack: Group[] = [];

  for (const token of tokens) {
    const target = stack.length > 0 ? stack[stack.length - 1].items : root;

    if (token.type === 'punct' && token.text === '(') {
      const group: Group = { kind: 'group', open: token, close: null, items: [] };
      target.push(group);
      stack.push(group);
    } else if (token.type === 'punct' && token.text === ')' && stack.length > 0) {
      stack.pop()!.close = token;
    } else {
      target.push(token);
    }
  }

  return root;
}

/** Groups containing the cursor, outermost first. */
function groupPath(items: Item[], pos: number): Group[] {
  const path: Group[] = [];
  let current = items;

  for (;;) {
    const inner = current.find(
      (item): item is Group =>
        isGroup(item) && item.open.to <= pos && (item.close === null || pos <= item.close.from),
    );
    if (!inner) return path;
    path.push(inner);
    current = inner.items;
  }
}

// ---------------------------------------------------------------------------
// Query scope: tables, CTEs
// ---------------------------------------------------------------------------

interface ScopeInfo {
  tables: TableSource[];
  ctes: TableSource[];
  /** `INSERT INTO t (…)`: target and column list group. */
  insert: { target: TableSource; columns: Group | null } | null;
}

/** Reads an `a.b.c` chain; [parts, next index]. */
function readChain(items: Item[], start: number): [Token[], number] {
  const parts: Token[] = [];
  let i = start;

  if (!isName(items[i])) return [parts, i];
  parts.push(items[i] as Token);
  i++;

  while (isPunct(items[i], '.') && isName(items[i + 1])) {
    parts.push(items[i + 1] as Token);
    i += 2;
  }

  return [parts, i];
}

/** Optional `[AS] alias`; [alias, next index]. */
function readAlias(items: Item[], start: number): [NamePart | null, number] {
  let i = start;
  const explicit = isWord(items[i], 'AS');
  if (explicit) i++;

  const candidate = items[i];
  if (isName(candidate) && (candidate.type === 'quoted' || !NOT_ALIAS.has(candidate.text.toUpperCase()))) {
    // Column list after an alias: `t AS x(a, b)`.
    const next = isGroup(items[i + 1]) ? i + 2 : i + 1;
    return [part(candidate), next];
  }

  return [null, explicit ? i : start];
}

/**
 * Column names produced by the SELECT list (for derived tables and CTEs).
 * Known names are still returned if it contains `*`.
 */
export function selectListNames(items: Item[]): string[] {
  const start = items.findIndex((item) => isWord(item, 'SELECT'));
  if (start === -1) return [];

  const names: string[] = [];
  let segment: Item[] = [];

  const flush = () => {
    const last = segment[segment.length - 1];
    const beforeLast = segment[segment.length - 2];

    if (isName(last)) {
      const implicitAlias =
        segment.length >= 2 &&
        !isPunct(beforeLast, '.') &&
        (isWord(beforeLast, 'AS') || !isToken(beforeLast) || beforeLast.type !== 'punct');

      if (segment.length === 1 || isPunct(beforeLast, '.') || implicitAlias) {
        names.push(identifierText(last));
      }
    }

    segment = [];
  };

  for (let i = start + 1; i < items.length; i++) {
    const item = items[i];

    if (segment.length === 0 && isWord(item, 'DISTINCT', 'ALL')) continue;
    if (segment.length === 0 && isWord(item, 'TOP')) {
      i++;
      continue;
    }
    if (isWord(item, 'FROM', 'INTO', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'HAVING')) {
      break;
    }
    if (isPunct(item, ',')) {
      flush();
      continue;
    }
    segment.push(item);
  }

  flush();
  return [...new Set(names)];
}

function parseScope(items: Item[]): ScopeInfo {
  const info: ScopeInfo = { tables: [], ctes: [], insert: null };

  const addTable = (chain: Token[], alias: NamePart | null) => {
    const parts = chain.map(part);
    info.tables.push({
      kind: 'table',
      schema: parts.length >= 2 ? parts[parts.length - 2] : null,
      name: parts[parts.length - 1],
      alias,
      columns: null,
    });
  };

  /** Reads a single table item; returns the next index. */
  const readTableItem = (start: number, keyword: string): number => {
    let i = start;

    while (isWord(items[i], 'LATERAL', 'ONLY')) i++;

    const item = items[i];

    if (isGroup(item)) {
      if (isQueryGroup(item)) {
        const [alias, next] = readAlias(items, i + 1);
        if (alias) {
          info.tables.push({
            kind: 'derived',
            schema: null,
            name: alias,
            alias,
            columns: selectListNames(item.items),
          });
        }
        return next;
      }

      // Parenthesized join: FROM (a JOIN b ON …)
      const inner = parseScope(item.items);
      info.tables.push(...inner.tables);
      return i + 1;
    }

    const [chain, afterChain] = readChain(items, i);
    if (chain.length === 0) return i;

    if (isGroup(items[afterChain])) {
      if (keyword === 'INTO') {
        // INSERT INTO t (columns)
        const [alias] = readAlias(items, afterChain + 1);
        addTable(chain, alias);
        info.insert = { target: info.tables[info.tables.length - 1], columns: items[afterChain] as Group };
        return afterChain + 1;
      }

      // Table-valued function: FROM fn(…) x — columns unknown.
      const [, next] = readAlias(items, afterChain + 1);
      return next;
    }

    const [alias, next] = readAlias(items, afterChain);
    addTable(chain, alias);

    if (keyword === 'INTO' && !info.insert) {
      info.insert = { target: info.tables[info.tables.length - 1], columns: null };
    }

    return next;
  };

  // The FROM list may continue with commas after JOINs: FROM a JOIN b ON …, c
  let inFromList = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    if (inFromList && isPunct(item, ',')) {
      i = readTableItem(i + 1, 'FROM') - 1;
      continue;
    }

    if (!isToken(item) || item.type !== 'word') continue;

    const word = item.text.toUpperCase();

    if (FROM_LIST_END.has(word)) inFromList = false;

    if (word === 'WITH' && i === 0) {
      i = readCtes(items, i + 1, info.ctes) - 1;
      continue;
    }

    if (word === 'FROM') {
      inFromList = true;
      i = readTableItem(i + 1, word) - 1;
      continue;
    }

    if (word === 'USING' && isGroup(items[i + 1]) && !isQueryGroup(items[i + 1] as Group)) {
      continue; // JOIN … USING (columns)
    }

    if (['JOIN', 'UPDATE', 'INTO', 'USING'].includes(word) || (word === 'TABLE' && i > 0)) {
      i = readTableItem(i + 1, word) - 1;
      continue;
    }

    // SQL Server: DELETE t WHERE …
    if (word === 'DELETE' && isName(items[i + 1]) && !isWord(items[i + 1], 'FROM')) {
      i = readTableItem(i + 1, word) - 1;
    }
  }

  return info;
}

/** `WITH [RECURSIVE] ad [(kolonlar)] AS [NOT] [MATERIALIZED] (…) [, …]` */
function readCtes(items: Item[], start: number, ctes: TableSource[]): number {
  let i = start;
  if (isWord(items[i], 'RECURSIVE')) i++;

  while (isName(items[i])) {
    const name = part(items[i] as Token);
    i++;

    let columns: string[] | null = null;
    if (isGroup(items[i])) {
      columns = (items[i] as Group).items.filter(isName).map((token) => identifierText(token));
      i++;
    }

    if (!isWord(items[i], 'AS')) break;
    i++;
    while (isWord(items[i], 'NOT', 'MATERIALIZED')) i++;

    const body = items[i];
    ctes.push({
      kind: 'cte',
      schema: null,
      name,
      alias: null,
      columns: columns ?? (isGroup(body) ? selectListNames(body.items) : null),
    });

    if (isGroup(body)) i++;
    if (!isPunct(items[i], ',')) break;
    i++;
  }

  return i;
}

// ---------------------------------------------------------------------------
// Clause
// ---------------------------------------------------------------------------

function clauseAt(items: Item[], anchor: number): ClauseKind {
  const previous = items[anchor - 1];
  if (isWord(previous, 'AS')) return 'alias';

  for (let i = anchor - 1; i >= 0; i--) {
    const item = items[i];
    if (!isToken(item) || item.type !== 'word') continue;

    const word = item.text.toUpperCase();
    const clause = CLAUSES[word];
    if (!clause) continue;

    // "BY" starts a clause only with GROUP/ORDER/PARTITION.
    if (word === 'BY' && !isWord(items[i - 1], 'GROUP', 'ORDER')) continue;
    // TABLE only in TRUNCATE/ALTER/LOCK/DROP … TABLE or the `TABLE t` statement.
    if (word === 'TABLE' && i > 0 && !isWord(items[i - 1], 'TRUNCATE', 'ALTER', 'LOCK', 'DROP', 'ANALYZE')) {
      continue;
    }

    if (clause === 'column') return 'column';
    if (clause === 'stop') return 'keyword';

    // Table name position: right after the keyword or after a comma in the FROM list.
    const between = items.slice(i + 1, anchor);
    const onlyModifiers = between.every((entry) => isWord(entry, 'LATERAL', 'ONLY'));
    if (onlyModifiers) return 'table';
    if (clause === 'table-list' && isPunct(previous, ',')) return 'table';
    return 'keyword';
  }

  return 'keyword';
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

function insideToken(token: Token, pos: number): boolean {
  if (token.from >= pos) return false;
  if (pos < token.to) return true;
  // Unclosed string/comment, or a line comment running to the end of the line.
  return pos === token.to && (token.unterminated === true || (token.type === 'comment' && !token.text.startsWith('/*')));
}

export function analyzeSql(
  doc: string,
  pos: number,
  options: TokenizerOptions,
): SqlCompletionContext | null {
  const tokens = tokenize(doc, options);

  const current = tokens.find((token) => insideToken(token, pos));
  if (current && (current.type === 'string' || current.type === 'comment')) return null;
  if (current && (current.type === 'number' || current.type === 'param')) return null;

  // Name being typed: the name ending at or containing the cursor.
  const partial =
    tokens.find(
      (token) =>
        (token.type === 'word' || token.type === 'quoted') && token.from < pos && pos <= token.to,
    ) ?? null;

  const significant = tokens.filter((token) => token.type !== 'space' && token.type !== 'comment');

  // Statement boundaries (`;`).
  let statementStart = 0;
  let statementEnd = significant.length;
  for (let i = 0; i < significant.length; i++) {
    const token = significant[i];
    if (token.type !== 'punct' || token.text !== ';') continue;
    if (token.to <= pos) statementStart = i + 1;
    else {
      statementEnd = i;
      break;
    }
  }

  const statement = significant.slice(statementStart, statementEnd);

  // Qualifier: the `name.` chain right before the cursor (or the typed name).
  const qualifierTokens: Token[] = [];
  let chainStart = partial ? partial.from : pos;
  let index = statement.findIndex((token) => token.from >= chainStart);
  if (index === -1) index = statement.length;

  for (;;) {
    const dot = statement[index - 1];
    const name = statement[index - 2];
    if (!dot || dot.type !== 'punct' || dot.text !== '.' || dot.to !== chainStart) break;
    if (!name || (name.type !== 'word' && name.type !== 'quoted') || name.to !== dot.from) break;
    qualifierTokens.unshift(name);
    chainStart = name.from;
    index -= 2;
  }

  // Scope tree from the tokens other than the typed name and qualifier.
  const tree = buildTree(statement);
  const path = groupPath(tree, pos);

  const scopes: Item[][] = [tree, ...path.filter(isQueryGroup).map((group) => group.items)];
  const innermost = scopes[scopes.length - 1];
  const innermostGroup = [...path].reverse().find(isQueryGroup) ?? null;

  // Item containing the cursor within the scope: a subgroup or the head of a chain.
  const childGroup = innermostGroup
    ? path[path.indexOf(innermostGroup) + 1]
    : path[0];
  const anchorItem = childGroup ?? null;
  let anchor = anchorItem
    ? innermost.indexOf(anchorItem)
    : innermost.findIndex((item) => itemFrom(item) >= chainStart);
  if (anchor === -1) anchor = innermost.length;

  // Scopes outermost first; visible tables innermost first.
  const parsed = scopes.map(parseScope);
  const ctes = parsed.flatMap((scope) => scope.ctes);
  const tables = [...parsed].reverse().flatMap((scope) => scope.tables);

  for (const table of tables) {
    if (table.kind !== 'table' || table.schema) continue;
    const cte = ctes.find((entry) => sameName(entry.name, table.name));
    if (cte) {
      table.kind = 'cte';
      table.columns = cte.columns;
    }
  }

  let clause = clauseAt(innermost, anchor);

  // If the cursor is in a subgroup of the scope (function arguments, IN list…).
  const innermostScope = parsed[parsed.length - 1];
  let insertTarget: TableSource | null = null;

  if (childGroup) {
    if (innermostScope.insert?.columns === childGroup) {
      clause = 'insert-columns';
      insertTarget = innermostScope.insert.target;
    } else if (isWord(innermost[anchor - 1], 'USING')) {
      clause = 'column';
    } else if (clause === 'table' || clause === 'keyword') {
      // As in `FROM fn(|)`: the arguments are columns/expressions.
      clause = clause === 'table' ? 'keyword' : clause;
    } else if (clause === 'alias') {
      clause = 'column';
    }
  }

  const prefixText = partial ? doc.slice(partial.from, pos) : '';
  const quote = partial?.type === 'quoted' ? partial.text[0] : null;

  return {
    from: partial ? partial.from : pos,
    to: pos,
    prefix: partial ? identifierText({ type: partial.type, text: prefixText, unterminated: true }) : '',
    quote,
    qualifier: qualifierTokens.map(part),
    clause,
    tables,
    ctes,
    insertTarget,
  };
}

/** Compares a typed name with a defined name (case-insensitive if unquoted). */
export function sameName(a: NamePart, b: NamePart): boolean {
  if (a.text === b.text) return true;
  if (a.quoted && b.quoted) return false;
  return a.text.toLowerCase() === b.text.toLowerCase();
}
