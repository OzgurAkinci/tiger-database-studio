import type { StatementReview } from './sqlSafety.ts';

/**
 * MongoDB helpers for the query editor. The service parses and runs the
 * commands; this file only builds commands and reviews them before a run.
 */

const PLAIN_NAME = /^[A-Za-z_$][\w$]*$/;

/** Names that would be read as a database method in `db.<name>.…`. */
const RESERVED = new Set(['getCollection', 'getSiblingDB', 'runCommand', 'adminCommand']);

/** `db.users` or `db.getCollection("order-items")` for names that are not plain identifiers. */
export function mongoCollectionRef(collection: string): string {
  return PLAIN_NAME.test(collection) && !RESERVED.has(collection)
    ? `db.${collection}`
    : `db.getCollection(${JSON.stringify(collection)})`;
}

/**
 * Starting command for a collection in the editor: filter, projection, sort and
 * limit ready to fill in. Empty values change nothing (limit 0 = no limit; the
 * result is still capped by the row limit).
 */
export function mongoFindCommand(collection: string): string {
  return `${mongoCollectionRef(collection)}.find({})\n.projection({})\n.sort({})\n.limit(0)`;
}

const WRITE_METHODS: Record<string, StatementReview['kind']> = {
  updateOne: 'update',
  updateMany: 'update',
  replaceOne: 'update',
  findOneAndUpdate: 'update',
  findOneAndReplace: 'update',
  deleteOne: 'delete',
  deleteMany: 'delete',
  findOneAndDelete: 'delete',
};

/** Index after the bracketed text that starts at `open` (strings and comments skipped). */
function closingIndex(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === "'") {
      index++;
      while (index < text.length && text[index] !== char) {
        if (text[index] === '\\') index++;
        index++;
      }
    } else if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
    } else if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 1;
    } else if (char === '(' || char === '[' || char === '{') {
      depth++;
    } else if (char === ')' || char === ']' || char === '}') {
      depth--;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

/** Text of the first argument inside `(…)` starting at `open`; null if there is none. */
function firstArgument(text: string, open: number): string | null {
  const close = closingIndex(text, open);
  const inner = text.slice(open + 1, close - 1);
  let depth = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === '"' || char === "'") {
      index = closingString(inner, index);
    } else if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') depth--;
    else if (char === ',' && depth === 0) return inner.slice(0, index).trim() || null;
  }
  return inner.trim() || null;
}

function closingString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== text[start]) {
    if (text[index] === '\\') index++;
    index++;
  }
  return index;
}

/** `{}` or `{ }`: matches every document. */
const isEmptyFilter = (filter: string | null) => filter === null || /^\{\s*\}$/.test(filter);

// getCollection("…") is tried first, or the match would stop at `db.getCollection(`.
const COMMAND = /\bdb((?:\s*\.\s*getCollection\s*\(\s*(?:"[^"]*"|'[^']*')\s*\)|\s*\.\s*[\w$]+)+)\s*\(/g;

/**
 * Reviews mongosh commands before a run, like reviewStatements does for SQL:
 * updates and deletes are listed (with a countDocuments command for the
 * row-count preview), and the risky ones (no filter, drop) get a reason.
 */
export function reviewMongoCommands(text: string): StatementReview[] {
  const reviews: StatementReview[] = [];

  for (const match of text.matchAll(COMMAND)) {
    const path = match[1].replace(/\s+/g, '');
    const method = path.slice(path.lastIndexOf('.') + 1);
    const target = path.slice(0, path.lastIndexOf('.'));
    const open = (match.index ?? 0) + match[0].length - 1;
    const end = closingIndex(text, open);
    const statement = text.slice(match.index, end);
    const firstLine = statement.split(/\r?\n/)[0];
    const preview = firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;

    const kind = WRITE_METHODS[method];
    if (kind) {
      const filter = firstArgument(text, open);
      reviews.push({
        kind,
        reason: method.endsWith('Many') && isEmptyFilter(filter) ? `${method}() without a filter` : null,
        preview,
        countSql: method.endsWith('Many') ? `db${target}.countDocuments(${filter ?? '{}'})` : null,
      });
    } else if (method === 'drop' || method === 'dropDatabase' || method === 'dropIndex') {
      reviews.push({ kind: 'other', reason: `${method}()`, preview, countSql: null });
    } else if (method === 'aggregate' && /\$(out|merge)\b/.test(statement)) {
      reviews.push({ kind: 'other', reason: 'aggregate() writing with $out / $merge', preview, countSql: null });
    }
  }

  return reviews;
}

/** Top-level arguments inside `(…)` starting at `open`, as text. */
function callArguments(text: string, open: number): string[] {
  const close = closingIndex(text, open);
  const inner = text.slice(open + 1, close - 1);
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === '"' || char === "'") index = closingString(inner, index);
    else if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') depth--;
    else if (char === ',' && depth === 0) {
      args.push(inner.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = inner.slice(start).trim();
  if (last || args.length > 0) args.push(last);
  return args;
}

/** Writable columns of a find() result, in the shape resultEditing uses. */
export interface MongoFindSelect {
  star: boolean;
  plain: string[];
  derived: string[];
}

export interface MongoEditableFind {
  /** From getSiblingDB("…"); null for the tab's database. */
  database: string | null;
  collection: string;
  select: MongoFindSelect;
}

/** Cursor methods that keep the documents as stored. */
const KEEPING_CURSOR_METHODS = new Set(['sort', 'limit', 'skip', 'hint', 'maxTimeMS', 'collation', 'toArray', 'pretty', 'batchSize']);

const QUOTED_NAME = /^\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*$/;

/**
 * Projection `{ a: 1, b: true, _id: 0 }` → select list. Only plain inclusion or
 * exclusion of top-level fields is understood; anything else (dotted paths,
 * $slice, expressions) returns null and the result stays read-only.
 */
function projectionSelect(projection: string | null): MongoFindSelect | null {
  if (projection === null || /^\{\s*\}$/.test(projection)) return { star: true, plain: [], derived: [] };
  const body = /^\{([^{}()[\]]*)\}$/.exec(projection.trim())?.[1];
  if (body === undefined) return null;
  const included: string[] = [];
  const excluded: string[] = [];
  for (const entry of body.split(',')) {
    if (!entry.trim()) continue;
    const match = /^\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_$][\w$]*)\s*:\s*(1|0|true|false)\s*$/.exec(entry);
    if (!match) return null;
    const quoted = QUOTED_NAME.exec(match[1]);
    const name = quoted ? (quoted[1] ?? quoted[2]) : match[1];
    if (name.includes('.') || name.startsWith('$')) return null;
    (match[2] === '1' || match[2] === 'true' ? included : excluded).push(name);
  }
  if (included.length === 0) {
    // Exclusion: the other fields come back as stored.
    return { star: true, plain: [], derived: [] };
  }
  // Inclusion; _id comes back unless excluded.
  return { star: false, plain: excluded.includes('_id') ? included : [...new Set(['_id', ...included])], derived: [] };
}

const FIND_HEAD = new RegExp(
  String.raw`^\s*db(?:\s*\.\s*getSiblingDB\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\))?\s*\.\s*` +
    String.raw`(?:getCollection\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\)|([A-Za-z_$][\w$]*))\s*\.\s*(find|findOne)\s*\(`,
);

const unquote = (text: string) => {
  const match = QUOTED_NAME.exec(text)!;
  return match[1] ?? match[2];
};

/**
 * A single `db.coll.find(filter[, projection])` (with sort/limit/skip…) whose
 * documents come back as stored: its result can be edited by _id. Returns null
 * for anything else (aggregate, several commands, projections it cannot read).
 */
export function mongoEditableFind(text: string): MongoEditableFind | null {
  const head = FIND_HEAD.exec(text);
  if (!head) return null;
  const collection = head[2] ? unquote(head[2]) : head[3];
  if (!collection || RESERVED.has(collection)) return null;

  const open = head[0].length - 1;
  const args = callArguments(text, open);
  if (args.length > 2) return null;
  let projection: string | null = args[1] ?? null;

  // The rest may only be cursor methods that keep documents as stored.
  let index = closingIndex(text, open);
  for (;;) {
    const rest = text.slice(index);
    if (/^(?:\s|;|\/\/[^\n]*|\/\*[^]*?\*\/)*$/.test(rest)) break;
    const call = /^\s*\.\s*([A-Za-z]+)\s*\(/.exec(rest);
    if (!call) return null;
    const callOpen = index + call[0].length - 1;
    if (call[1] === 'projection' || call[1] === 'project') {
      projection = callArguments(text, callOpen)[0] ?? null;
    } else if (!KEEPING_CURSOR_METHODS.has(call[1])) {
      return null;
    }
    index = closingIndex(text, callOpen);
  }

  const select = projectionSelect(projection);
  if (!select) return null;
  return { database: head[1] ? unquote(head[1]) : null, collection, select };
}
