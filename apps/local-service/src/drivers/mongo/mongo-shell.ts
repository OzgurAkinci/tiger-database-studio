import {
  Binary,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  ObjectId,
  Timestamp,
  UUID,
} from 'mongodb';

/**
 * Parser for the subset of mongosh syntax the query editor accepts.
 *
 * The text is parsed, never evaluated: arguments are JavaScript literals
 * (objects with unquoted keys, arrays, strings, numbers, regular expressions)
 * and the usual BSON helpers (ObjectId, ISODate, NumberLong…). Supported forms:
 *
 *   db.users.find({ age: { $gt: 30 } }).sort({ name: 1 }).limit(20)
 *   db.getCollection("orders.2024").aggregate([...])
 *   db.getSiblingDB("other").users.countDocuments({})
 *   db.runCommand({ dbStats: 1 })
 *   show dbs | show collections
 *
 * Commands are separated by `;` or simply follow each other; a chained call
 * may continue on the next line (`.sort(...)`).
 */

/** Syntax error with the 0-based offset in the submitted text. */
export class MongoSyntaxError extends Error {
  /** 1-based character position (read by errorPosition like PostgreSQL's). */
  readonly position: string;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'MongoSyntaxError';
    this.position = String(offset + 1);
  }
}

export type CollectionMethod =
  | 'find'
  | 'findOne'
  | 'aggregate'
  | 'countDocuments'
  | 'estimatedDocumentCount'
  | 'count'
  | 'distinct'
  | 'getIndexes'
  | 'stats'
  | 'insertOne'
  | 'insertMany'
  | 'updateOne'
  | 'updateMany'
  | 'replaceOne'
  | 'deleteOne'
  | 'deleteMany'
  | 'findOneAndUpdate'
  | 'findOneAndReplace'
  | 'findOneAndDelete'
  | 'createIndex'
  | 'dropIndex'
  | 'drop'
  | 'renameCollection';

export type DatabaseMethod =
  | 'runCommand'
  | 'adminCommand'
  | 'getCollectionNames'
  | 'getCollectionInfos'
  | 'stats'
  | 'createCollection'
  | 'createView'
  | 'dropDatabase';

/** Cursor modifiers after find / aggregate. */
export interface CursorModifiers {
  sort?: unknown;
  limit?: number;
  skip?: number;
  projection?: unknown;
  hint?: unknown;
  maxTimeMS?: number;
  collation?: unknown;
  /** `.count()` on a find cursor: count the matching documents instead. */
  count?: boolean;
  /** `.explain()`: return the query plan instead of the documents. */
  explain?: unknown;
}

export type MongoCommand =
  | { kind: 'show'; what: 'dbs' | 'collections'; from: number; to: number }
  | {
      kind: 'collection';
      database: string | null;
      collection: string;
      method: CollectionMethod;
      args: unknown[];
      cursor: CursorModifiers;
      from: number;
      to: number;
    }
  | {
      kind: 'database';
      database: string | null;
      method: DatabaseMethod;
      args: unknown[];
      from: number;
      to: number;
    };

const COLLECTION_METHODS = new Set<string>([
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
]);

const DATABASE_METHODS = new Set<string>([
  'runCommand',
  'adminCommand',
  'getCollectionNames',
  'getCollectionInfos',
  'stats',
  'createCollection',
  'createView',
  'dropDatabase',
]);

/** Cursor methods that change nothing and only exist for mongosh compatibility. */
const IGNORED_CURSOR_METHODS = new Set(['toArray', 'pretty', 'batchSize', 'itcount']);

const CURSOR_METHODS = new Set([
  'sort',
  'limit',
  'skip',
  'project',
  'projection',
  'hint',
  'maxTimeMS',
  'collation',
  'count',
  'explain',
  ...IGNORED_CURSOR_METHODS,
]);

interface Segment {
  name: string;
  /** Set when the segment is a call: `name(args)`. */
  args?: unknown[];
  from: number;
}

class Parser {
  private pos = 0;

  constructor(private readonly text: string) {}

  fail(message: string, at = this.pos): never {
    throw new MongoSyntaxError(message, at);
  }

  /** Skips whitespace and comments. */
  skip(): void {
    const text = this.text;
    while (this.pos < text.length) {
      const char = text[this.pos];
      if (/\s/.test(char)) {
        this.pos++;
      } else if (char === '/' && text[this.pos + 1] === '/') {
        const end = text.indexOf('\n', this.pos);
        this.pos = end === -1 ? text.length : end + 1;
      } else if (char === '/' && text[this.pos + 1] === '*') {
        const end = text.indexOf('*/', this.pos + 2);
        if (end === -1) this.fail('Unterminated comment');
        this.pos = end + 2;
      } else {
        break;
      }
    }
  }

  peek(): string {
    this.skip();
    return this.text[this.pos] ?? '';
  }

  eof(): boolean {
    return this.peek() === '';
  }

  expect(char: string): void {
    if (this.peek() !== char) {
      this.fail(this.eof() ? `Expected "${char}" but the text ended` : `Expected "${char}"`);
    }
    this.pos++;
  }

  identifier(): string {
    this.skip();
    const match = /^[A-Za-z_$][\w$]*/.exec(this.text.slice(this.pos));
    if (!match) this.fail('Expected a name');
    this.pos += match[0].length;
    return match[0];
  }

  // ------------------------------------------------------------------ commands

  commands(): MongoCommand[] {
    const result: MongoCommand[] = [];
    for (;;) {
      while (this.peek() === ';') this.pos++;
      if (this.eof()) return result;
      result.push(this.command());
    }
  }

  private command(): MongoCommand {
    this.skip();
    const from = this.pos;
    const head = this.identifier();

    if (head === 'show') {
      const what = this.identifier();
      const kind =
        what === 'dbs' || what === 'databases'
          ? 'dbs'
          : what === 'collections' || what === 'tables'
            ? 'collections'
            : this.fail(`Unknown "show ${what}"; use "show dbs" or "show collections"`, from);
      return { kind: 'show', what: kind, from, to: this.pos };
    }

    if (head !== 'db') {
      this.fail(
        head === 'use'
          ? 'Select the database with the "Default schema" list instead of "use"'
          : 'Commands start with "db." (for example db.users.find({}))',
        from,
      );
    }

    const { segments, end } = this.chain();
    return this.interpret(segments, from, end);
  }

  /** `.name`, `["name"]` and `(args)` segments after `db`; `end` is after the last one. */
  private chain(): { segments: Segment[]; end: number } {
    const segments: Segment[] = [];
    let end = this.pos;
    for (;;) {
      const next = this.peek();
      if (next === '.') {
        this.pos++;
        const from = this.pos;
        segments.push({ name: this.identifier(), from });
      } else if (next === '[') {
        const from = this.pos;
        this.pos++;
        const name = this.value();
        if (typeof name !== 'string') this.fail('Expected a collection name in quotes', from);
        this.expect(']');
        segments.push({ name, from });
      } else if (next === '(') {
        const last = segments[segments.length - 1];
        if (!last || last.args) this.fail('Unexpected "("');
        last.args = this.argumentList();
      } else {
        return { segments, end };
      }
      end = this.pos;
    }
  }

  private interpret(segments: Segment[], from: number, to: number): MongoCommand {
    let database: string | null = null;
    let index = 0;

    const stringArg = (segment: Segment, what: string): string => {
      const value = segment.args?.[0];
      if (typeof value !== 'string' || !value) this.fail(`${segment.name}() expects ${what}`, segment.from);
      return value;
    };

    if (segments[0]?.name === 'getSiblingDB' && segments[0].args) {
      database = stringArg(segments[0], 'a database name');
      index = 1;
    }

    const first = segments[index];
    if (!first) this.fail('Incomplete command: add a collection and a method, e.g. db.users.find({})', to);

    // db.method(...)
    if (first.args && first.name !== 'getCollection') {
      if (!DATABASE_METHODS.has(first.name)) {
        this.fail(`Unknown database method "${first.name}"`, first.from);
      }
      if (segments.length > index + 1) {
        this.fail(`Nothing can follow ${first.name}()`, segments[index + 1].from);
      }
      return {
        kind: 'database',
        database,
        method: first.name as DatabaseMethod,
        args: first.args,
        from,
        to,
      };
    }

    // Collection: db.getCollection("x") or db.a.b (names may contain dots).
    let collection: string;
    if (first.name === 'getCollection') {
      collection = stringArg(first, 'a collection name');
      index++;
    } else {
      // Plain segments up to the first call form the name (`db.system.users.find()`).
      const parts: string[] = [];
      while (segments[index] && !segments[index].args) {
        parts.push(segments[index].name);
        index++;
      }
      collection = parts.join('.');
    }

    const method = segments[index];
    if (!method?.args) {
      this.fail(`Add a method after the collection, e.g. db.${collection || 'users'}.find({})`, method?.from ?? to);
    }
    if (!collection) this.fail('Missing collection name', method.from);
    if (!COLLECTION_METHODS.has(method.name)) {
      this.fail(`Unknown collection method "${method.name}"`, method.from);
    }

    const cursor: CursorModifiers = {};
    const cursorAllowed = method.name === 'find' || method.name === 'aggregate';

    for (const modifier of segments.slice(index + 1)) {
      if (!modifier.args) this.fail(`"${modifier.name}" must be called`, modifier.from);
      if (!cursorAllowed || !CURSOR_METHODS.has(modifier.name)) {
        this.fail(`"${modifier.name}()" cannot follow ${method.name}()`, modifier.from);
      }
      if (method.name === 'aggregate' && !['explain', 'maxTimeMS', 'hint', 'collation', ...IGNORED_CURSOR_METHODS].includes(modifier.name)) {
        this.fail(`Use pipeline stages instead of .${modifier.name}() after aggregate()`, modifier.from);
      }
      this.applyModifier(cursor, modifier);
    }

    return {
      kind: 'collection',
      database,
      collection,
      method: method.name as CollectionMethod,
      args: method.args,
      cursor,
      from,
      to,
    };
  }

  private applyModifier(cursor: CursorModifiers, segment: Segment): void {
    const [value] = segment.args ?? [];
    const number = (): number => {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        this.fail(`${segment.name}() expects a non-negative whole number`, segment.from);
      }
      return value;
    };

    switch (segment.name) {
      case 'sort':
        cursor.sort = value;
        break;
      case 'limit':
        cursor.limit = number();
        break;
      case 'skip':
        cursor.skip = number();
        break;
      case 'project':
      case 'projection':
        cursor.projection = value;
        break;
      case 'hint':
        cursor.hint = value;
        break;
      case 'maxTimeMS':
        cursor.maxTimeMS = number();
        break;
      case 'collation':
        cursor.collation = value;
        break;
      case 'count':
        cursor.count = true;
        break;
      case 'explain':
        cursor.explain = value ?? 'queryPlanner';
        break;
      default:
        // toArray(), pretty()…: no effect.
        break;
    }
  }

  private argumentList(): unknown[] {
    this.expect('(');
    const args: unknown[] = [];
    for (;;) {
      if (this.peek() === ')') {
        this.pos++;
        return args;
      }
      args.push(this.value());
      const next = this.peek();
      if (next === ',') this.pos++;
      else if (next !== ')') this.fail('Expected "," or ")"');
    }
  }

  // -------------------------------------------------------------------- values

  value(): unknown {
    const char = this.peek();
    const start = this.pos;

    if (char === '{') return this.object();
    if (char === '[') return this.array();
    if (char === '"' || char === "'") return this.string();
    if (char === '/') return this.regex();
    if (char === '-' || char === '+' || char === '.' || /\d/.test(char)) return this.number();
    if (/[A-Za-z_$]/.test(char)) return this.word();

    if (!char) this.fail('Expected a value but the text ended');
    return this.fail(`Unexpected "${char}"`, start);
  }

  private object(): Record<string, unknown> {
    this.expect('{');
    const result: Record<string, unknown> = {};
    for (;;) {
      const char = this.peek();
      if (char === '}') {
        this.pos++;
        return result;
      }

      let key: string;
      if (char === '"' || char === "'") key = this.string();
      else if (/\d/.test(char)) key = String(this.number());
      else key = this.identifier();

      this.expect(':');
      result[key] = this.value();

      const next = this.peek();
      if (next === ',') this.pos++;
      else if (next !== '}') this.fail('Expected "," or "}"');
    }
  }

  private array(): unknown[] {
    this.expect('[');
    const result: unknown[] = [];
    for (;;) {
      if (this.peek() === ']') {
        this.pos++;
        return result;
      }
      result.push(this.value());
      const next = this.peek();
      if (next === ',') this.pos++;
      else if (next !== ']') this.fail('Expected "," or "]"');
    }
  }

  private string(): string {
    const quote = this.text[this.pos];
    const start = this.pos;
    this.pos++;
    let result = '';

    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === quote) {
        this.pos++;
        return result;
      }
      if (char === '\n') break;
      if (char === '\\') {
        const next = this.text[this.pos + 1];
        this.pos += 2;
        switch (next) {
          case 'n':
            result += '\n';
            break;
          case 't':
            result += '\t';
            break;
          case 'r':
            result += '\r';
            break;
          case 'b':
            result += '\b';
            break;
          case 'f':
            result += '\f';
            break;
          case '0':
            result += '\0';
            break;
          case 'u': {
            const hex = /^[0-9a-fA-F]{4}/.exec(this.text.slice(this.pos));
            if (!hex) this.fail('Invalid \\u escape', this.pos - 2);
            result += String.fromCharCode(parseInt(hex[0], 16));
            this.pos += 4;
            break;
          }
          case undefined:
            this.fail('Unterminated string', start);
          // eslint-disable-next-line no-fallthrough
          default:
            result += next;
        }
        continue;
      }
      result += char;
      this.pos++;
    }

    return this.fail('Unterminated string', start);
  }

  private regex(): RegExp {
    const start = this.pos;
    this.pos++;
    let pattern = '';
    let inClass = false;

    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === '\n') break;
      if (char === '\\') {
        pattern += char + (this.text[this.pos + 1] ?? '');
        this.pos += 2;
        continue;
      }
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) {
        this.pos++;
        const flags = /^[a-z]*/.exec(this.text.slice(this.pos))![0];
        this.pos += flags.length;
        try {
          return new RegExp(pattern, flags);
        } catch (error) {
          this.fail(`Invalid regular expression: ${(error as Error).message}`, start);
        }
      }
      pattern += char;
      this.pos++;
    }

    return this.fail('Unterminated regular expression', start);
  }

  private number(): number {
    const start = this.pos;
    const match = /^[+-]?(?:Infinity|0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(
      this.text.slice(this.pos),
    );
    if (!match) this.fail('Invalid number', start);
    this.pos += match[0].length;
    const text = match[0];
    const sign = text.startsWith('-') ? -1 : 1;
    const body = text.replace(/^[+-]/, '');
    return sign * (/^0[xX]/.test(body) ? parseInt(body, 16) : Number(body));
  }

  /** Keywords and BSON helper calls: true, null, ObjectId("…"), new Date(…)… */
  private word(): unknown {
    const start = this.pos;
    let name = this.identifier();
    let constructed = false;

    if (name === 'new') {
      constructed = true;
      name = this.identifier();
    }

    if (!constructed) {
      switch (name) {
        case 'true':
          return true;
        case 'false':
          return false;
        case 'null':
        case 'undefined':
          return null;
        case 'Infinity':
          return Infinity;
        case 'NaN':
          return NaN;
      }
    }

    if (this.peek() !== '(') {
      return this.fail(`Unknown value "${name}" (variables and expressions are not supported)`, start);
    }
    const args = this.argumentList();
    return this.helper(name, args, start);
  }

  private helper(name: string, args: unknown[], at: number): unknown {
    const [first, second] = args;
    const text = (what: string): string => {
      if (typeof first !== 'string') this.fail(`${name}() expects ${what} in quotes`, at);
      return first;
    };
    const numeric = (): string => {
      if (typeof first === 'number') return String(first);
      if (typeof first === 'string' && first.trim()) return first.trim();
      return this.fail(`${name}() expects a number`, at);
    };

    try {
      switch (name) {
        case 'ObjectId':
        case 'ObjectID':
          return first === undefined ? new ObjectId() : new ObjectId(text('a 24-character hex id'));
        case 'ISODate':
        case 'Date': {
          // Date() without `new` returns a string in JavaScript; mongosh users mean a date.
          const date =
            first === undefined
              ? new Date()
              : new Date(typeof first === 'number' ? first : text('a date'));
          if (Number.isNaN(date.getTime())) this.fail(`Invalid date in ${name}()`, at);
          return date;
        }
        case 'NumberLong':
        case 'Long':
          return Long.fromString(numeric());
        case 'NumberInt':
        case 'Int32':
          return new Int32(Number(numeric()));
        case 'Double':
          return new Double(Number(numeric()));
        case 'NumberDecimal':
        case 'Decimal128':
          return Decimal128.fromString(numeric());
        case 'UUID':
          return first === undefined ? new UUID() : new UUID(text('a UUID'));
        case 'BinData': {
          if (typeof first !== 'number' || typeof second !== 'string') {
            this.fail('BinData() expects a subtype and a base64 string', at);
          }
          return new Binary(Buffer.from(second, 'base64'), first);
        }
        case 'Timestamp': {
          if (first && typeof first === 'object') {
            const { t, i } = first as { t?: unknown; i?: unknown };
            return new Timestamp({ t: Number(t ?? 0), i: Number(i ?? 0) });
          }
          return new Timestamp({ t: Number(first ?? 0), i: Number(second ?? 0) });
        }
        case 'MinKey':
          return new MinKey();
        case 'MaxKey':
          return new MaxKey();
        case 'RegExp':
          return new RegExp(text('a pattern'), typeof second === 'string' ? second : undefined);
      }
    } catch (error) {
      if (error instanceof MongoSyntaxError) throw error;
      this.fail(`${name}(): ${(error as Error).message}`, at);
    }

    return this.fail(`Unknown function "${name}()"`, at);
  }
}

/**
 * Parses a single value written in mongosh syntax (`{ a: 1 }`, `[1, 2]`,
 * `ObjectId("…")`, `"text"`). Throws MongoSyntaxError.
 */
export function parseMongoValue(text: string): unknown {
  const parser = new Parser(text);
  const value = parser.value();
  if (!parser.eof()) parser.fail('Unexpected text after the value');
  return value;
}

/** Parses the editor text into commands. Throws MongoSyntaxError. */
export function parseMongoCommands(text: string): MongoCommand[] {
  return new Parser(text).commands();
}

// --------------------------------------------------------------- classification

const READ_COLLECTION_METHODS = new Set<CollectionMethod>([
  'find',
  'findOne',
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'count',
  'distinct',
  'getIndexes',
  'stats',
]);

const READ_DATABASE_METHODS = new Set<DatabaseMethod>(['getCollectionNames', 'getCollectionInfos', 'stats']);

/** runCommand / adminCommand commands that only read. Keys are lower-case. */
const READ_COMMANDS = new Set([
  'find',
  'aggregate',
  'count',
  'distinct',
  'listcollections',
  'listindexes',
  'listdatabases',
  'dbstats',
  'collstats',
  'serverstatus',
  'buildinfo',
  'hello',
  'ismaster',
  'ping',
  'explain',
  'connectionstatus',
  'hostinfo',
  'getparameter',
  'getcmdlineopts',
  'currentop',
  'replsetgetstatus',
  'replsetgetconfig',
  'usersinfo',
  'rolesinfo',
  'top',
  'validate',
  'datasize',
  'getlog',
  'features',
  'whatsmyuri',
]);

/** Whether an aggregation pipeline writes ($out / $merge). */
function pipelineWrites(pipeline: unknown): boolean {
  return (
    Array.isArray(pipeline) &&
    pipeline.some(
      (stage) => stage && typeof stage === 'object' && ('$out' in stage || '$merge' in stage),
    )
  );
}

/** First key of a command document (`{ dbStats: 1 }` → "dbStats"). */
export function commandName(args: unknown[]): string {
  const [document] = args;
  if (typeof document === 'string') return document;
  if (document && typeof document === 'object') return Object.keys(document)[0] ?? '';
  return '';
}

/** Why the command changes data, or null if it only reads. */
export function mongoWriteReason(command: MongoCommand): string | null {
  switch (command.kind) {
    case 'show':
      return null;
    case 'collection':
      if (command.cursor.explain !== undefined) return null;
      if (command.method === 'aggregate' && pipelineWrites(command.args[0])) {
        return 'aggregate() with $out or $merge is not allowed';
      }
      return READ_COLLECTION_METHODS.has(command.method)
        ? null
        : `${command.method}() is not allowed`;
    case 'database': {
      if (READ_DATABASE_METHODS.has(command.method)) return null;
      if (command.method === 'runCommand' || command.method === 'adminCommand') {
        const name = commandName(command.args);
        const document = command.args[0] as Record<string, unknown> | undefined;
        if (!READ_COMMANDS.has(name.toLowerCase())) return `The "${name}" command is not allowed`;
        if (name.toLowerCase() === 'aggregate' && pipelineWrites(document?.pipeline)) {
          return 'aggregate with $out or $merge is not allowed';
        }
        return null;
      }
      return `${command.method}() is not allowed`;
    }
  }
}

/** Reason for the first command that writes; null if all of them read. Syntax errors are rethrown. */
export function findMongoWrite(text: string): string | null {
  for (const command of parseMongoCommands(text)) {
    const reason = mongoWriteReason(command);
    if (reason) return reason;
  }
  return null;
}
