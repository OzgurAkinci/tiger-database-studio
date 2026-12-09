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

/** Command that lists the documents of a collection. */
export function mongoFindCommand(collection: string): string {
  return `${mongoCollectionRef(collection)}.find({})`;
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
