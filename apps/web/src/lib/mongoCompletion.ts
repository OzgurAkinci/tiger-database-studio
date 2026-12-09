/**
 * Autocompletion for mongosh commands. The text before the cursor is scanned
 * (strings, comments and brackets) to find what is being typed: a collection
 * after `db.`, a method, a field name or operator inside a filter, a `$field`
 * path in an aggregation string, or a shell helper such as ObjectId().
 */

export type MongoCompletionKind = 'collection' | 'method' | 'field' | 'operator' | 'helper' | 'keyword';

export interface MongoCompletionItem {
  label: string;
  kind: MongoCompletionKind;
  /** Text inserted instead of the label. */
  apply?: string;
  detail?: string;
}

/** What the cursor is on. */
export type MongoContext =
  /** After `db.`: collections and database methods. */
  | { kind: 'db'; from: number; database: string | null }
  /** After `db.coll.`: collection methods. */
  | { kind: 'collectionMethod'; from: number }
  /** After a call such as `find(…).`: cursor methods. */
  | { kind: 'cursorMethod'; from: number }
  /** A key inside an object literal (field name or operator). */
  | { kind: 'key'; from: number; target: Target | null; operators: OperatorSet }
  /** A value position: shell helpers, or an operator when `$` is typed. */
  | { kind: 'value'; from: number; target: Target | null; operators: OperatorSet }
  /** Inside a string that starts with `$`: field paths. */
  | { kind: 'fieldPath'; from: number; target: Target | null }
  /** Start of a command. */
  | { kind: 'statement'; from: number };

export type OperatorSet = 'query' | 'update' | 'stage' | 'expression';

/** The collection and method the cursor is inside. */
export interface Target {
  database: string | null;
  collection: string;
  method: string;
}

export const MONGO_COLLECTION_METHODS = [
  'find',
  'findOne',
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'count',
  'distinct',
  'getIndexes',
  'stats',
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'createIndex',
  'dropIndex',
  'drop',
  'renameCollection',
];

const DATABASE_METHODS = [
  'getCollection',
  'getSiblingDB',
  'getCollectionNames',
  'getCollectionInfos',
  'runCommand',
  'adminCommand',
  'stats',
  'createCollection',
  'createView',
  'dropDatabase',
];

const CURSOR_METHODS = ['sort', 'limit', 'skip', 'projection', 'hint', 'maxTimeMS', 'collation', 'count', 'explain'];

const OPERATORS: Record<OperatorSet, string[]> = {
  query: [
    '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or', '$nor', '$not', '$exists',
    '$type', '$regex', '$options', '$elemMatch', '$size', '$all', '$expr', '$text', '$search', '$mod',
  ],
  update: [
    '$set', '$unset', '$inc', '$mul', '$rename', '$min', '$max', '$push', '$pull', '$pullAll', '$addToSet',
    '$pop', '$each', '$currentDate', '$setOnInsert',
  ],
  stage: [
    '$match', '$group', '$project', '$sort', '$limit', '$skip', '$unwind', '$lookup', '$addFields', '$set',
    '$unset', '$count', '$facet', '$replaceRoot', '$replaceWith', '$sample', '$bucket', '$sortByCount',
    '$unionWith', '$graphLookup', '$out', '$merge',
  ],
  expression: [
    '$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet', '$count', '$cond', '$ifNull',
    '$concat', '$toUpper', '$toLower', '$substr', '$dateToString', '$year', '$month', '$dayOfMonth',
    '$size', '$arrayElemAt', '$filter', '$map', '$in', '$eq', '$ne', '$gt', '$gte', '$lt', '$lte',
    '$and', '$or', '$not', '$add', '$subtract', '$multiply', '$divide', '$toString', '$toInt',
  ],
};

const HELPERS: Array<[string, string]> = [
  ['ObjectId', 'ObjectId("")'],
  ['ISODate', 'ISODate("")'],
  ['NumberInt', 'NumberInt()'],
  ['NumberLong', 'NumberLong("")'],
  ['NumberDecimal', 'NumberDecimal("")'],
  ['UUID', 'UUID("")'],
];

/** Methods whose second argument is an update document. */
const UPDATE_METHODS = new Set(['updateOne', 'updateMany', 'findOneAndUpdate']);

interface Bracket {
  char: '(' | '[' | '{';
  pos: number;
  /** Top-level commas seen so far (argument / element index). */
  commas: number;
}

interface Scan {
  stack: Bracket[];
  /** Start of the open string the cursor is in, or null. */
  string: number | null;
  /** Start of the current command (after the last top-level `;` or newline at depth 0). */
  statementStart: number;
}

function scan(text: string): Scan {
  const stack: Bracket[] = [];
  let string: number | null = null;
  let quote = '';
  let statementStart = 0;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (string !== null) {
      if (char === '\\') i++;
      else if (char === quote) string = null;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      if (end === -1) break;
      i = end - 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      string = i;
      quote = char;
    } else if (char === '(' || char === '[' || char === '{') {
      stack.push({ char, pos: i, commas: 0 });
    } else if (char === ')' || char === ']' || char === '}') {
      stack.pop();
    } else if (char === ',' && stack.length > 0) {
      stack[stack.length - 1].commas++;
    } else if ((char === ';' || char === '\n') && stack.length === 0) {
      statementStart = i + 1;
    }
  }
  return { stack, string, statementStart };
}

const IDENT = /[A-Za-z_$][\w$]*/.source;
const QUOTED = /(["'])((?:\\.|(?!\1).)*)\1/.source;

/** `db[.getSiblingDB("x")].coll.` or `db[…].getCollection("coll").` at the end of the text. */
function collectionChain(text: string): { database: string | null; collection: string; rest: string } | null {
  const match = new RegExp(
    `\\bdb\\s*(?:\\.\\s*getSiblingDB\\(\\s*${QUOTED}\\s*\\))?\\s*\\.\\s*(?:getCollection\\(\\s*${QUOTED.split('\\1').join('\\3')}\\s*\\)|(${IDENT}))([^]*)$`,
  ).exec(text);
  if (!match) return null;
  const collection = match[4] ?? match[5];
  if (!collection || DATABASE_METHODS.includes(collection)) return null;
  return { database: match[2] ?? null, collection, rest: match[6] };
}

/** Collection and method of the call whose parentheses hold the cursor. */
function targetOf(text: string, stack: Bracket[], statementStart: number): Target | null {
  const call = stack.find((bracket) => bracket.char === '(');
  if (!call) return null;
  const before = text.slice(statementStart, call.pos);
  const chain = collectionChain(before);
  if (!chain) return null;
  // The method is the last name before the parenthesis.
  const method = new RegExp(`\\.\\s*(${IDENT})\\s*$`).exec(chain.rest)?.[1];
  if (!method) return null;
  return { database: chain.database, collection: chain.collection, method };
}

/** Which operators fit the innermost object. */
function operatorSet(target: Target | null, stack: Bracket[]): OperatorSet {
  const call = stack.findIndex((bracket) => bracket.char === '(');
  const inside = stack.slice(call + 1);
  if (target?.method === 'aggregate') {
    // [ { $stage: … } ]: the object directly in the pipeline array.
    if (inside.length === 2 && inside[0].char === '[' && inside[1].char === '{') return 'stage';
    // Deeper: accumulators and expressions ($group, $project…).
    return inside.length > 2 ? 'expression' : 'query';
  }
  if (target && UPDATE_METHODS.has(target.method) && stack[call].commas === 1 && inside.length === 1) return 'update';
  return 'query';
}

/** What the text before the cursor is in the middle of typing. */
export function mongoContext(text: string): MongoContext | null {
  const { stack, string, statementStart } = scan(text);

  if (string !== null) {
    // "$field" paths inside aggregation stages.
    const content = text.slice(string + 1);
    if (!/^\$[\w.]*$/.test(content)) return null;
    return { kind: 'fieldPath', from: string + 2, target: targetOf(text, stack, statementStart) };
  }

  const word = /[\w$]*$/.exec(text)!;
  const from = word.index;
  const before = text.slice(statementStart, from);

  // Member access: something followed by a dot.
  if (/\.\s*$/.test(before)) {
    const head = before.replace(/\.\s*$/, '');
    if (/\bdb\s*$/.test(head)) return { kind: 'db', from, database: null };
    const sibling = new RegExp(`\\bdb\\s*\\.\\s*getSiblingDB\\(\\s*${QUOTED}\\s*\\)\\s*$`).exec(head);
    if (sibling) return { kind: 'db', from, database: sibling[2] };
    if (/\)\s*$/.test(head)) {
      // getCollection("x").  →  collection methods; find(…).  →  cursor methods.
      return /getCollection\(\s*(["']).*\1\s*\)\s*$/.test(head)
        ? { kind: 'collectionMethod', from }
        : { kind: 'cursorMethod', from };
    }
    const chain = collectionChain(head + '.');
    if (chain && chain.rest === '.') return { kind: 'collectionMethod', from };
    return null;
  }

  if (stack.length === 0) {
    return /^\s*$/.test(before) ? { kind: 'statement', from } : null;
  }

  const target = targetOf(text, stack, statementStart);
  const innermost = stack[stack.length - 1];
  const operators = operatorSet(target, stack);
  const previous = /\S?\s*$/.exec(before)?.[0].trim();

  if (innermost.char === '{' && (previous === '{' || previous === ',')) {
    return { kind: 'key', from, target, operators };
  }
  if (previous === ':' || previous === '(' || previous === '[' || previous === ',') {
    return { kind: 'value', from, target, operators };
  }
  return null;
}

/** Completion items for a context, with the collection's fields when known. */
export function mongoItems(
  context: MongoContext,
  options: { collections?: string[]; fields?: string[] } = {},
): MongoCompletionItem[] {
  const fields = options.fields ?? [];
  const operators = (set: OperatorSet): MongoCompletionItem[] =>
    OPERATORS[set].map((label) => ({ label, kind: 'operator' }));

  switch (context.kind) {
    case 'statement':
      return [
        { label: 'db', kind: 'keyword' },
        { label: 'show dbs', kind: 'keyword' },
        { label: 'show collections', kind: 'keyword' },
      ];
    case 'db':
      return [
        ...(options.collections ?? []).map((label): MongoCompletionItem => ({
          label,
          kind: 'collection',
          // Names that are not identifiers need getCollection().
          ...(!/^[A-Za-z_$][\w$]*$/.test(label) && { apply: `getCollection(${JSON.stringify(label)})` }),
        })),
        ...DATABASE_METHODS.map((label): MongoCompletionItem => ({ label, kind: 'method', apply: `${label}(` })),
      ];
    case 'collectionMethod':
      return MONGO_COLLECTION_METHODS.map((label) => ({ label, kind: 'method', apply: `${label}(` }));
    case 'cursorMethod':
      return CURSOR_METHODS.map((label) => ({ label, kind: 'method', apply: `${label}(` }));
    case 'fieldPath':
      return fields.map((label) => ({ label: `$${label}`, kind: 'field', apply: label }));
    case 'key':
      return [
        ...fields.map((label): MongoCompletionItem => ({
          label,
          kind: 'field',
          ...(!/^[A-Za-z_$][\w$]*$/.test(label) && { apply: JSON.stringify(label) }),
        })),
        ...operators(context.operators),
      ];
    case 'value':
      return [
        ...HELPERS.map(([label, apply]): MongoCompletionItem => ({ label, kind: 'helper', apply })),
        ...operators(context.operators === 'stage' ? 'expression' : context.operators),
      ];
  }
}
