import {
  type AbstractCursor,
  type ClientSession,
  type CollationOptions,
  type Collection,
  type Db,
  type Document,
  MongoClient,
  type MongoClientOptions,
} from 'mongodb';
import { randomUUID } from 'node:crypto';
import type { ActivityAction, ActivitySnapshot, ResultSet, RowChange } from '@tiger-database-studio/contracts';

import { ConnectionProfile, parseOptions } from '../../connections/connections.service';
import { POOL_SIZE } from '../connection-limits';
import {
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ExplainResult,
  ParameterizedStatement,
  QueryOptions,
  QueryResult,
  SchemaColumnRow,
  SqlDialect,
  TableChangesResult,
  TablePage,
  TablePageRequest,
} from '../database-driver.interface';
import { PoolRegistry } from '../pool-registry';
import { readSet, withResultSets, writeSet } from '../result-sets';
import { mongoActivity } from './mongo-activity';
import { explainableCommand, explainToNodes } from './mongo-explain';
import { commandName, type MongoCommand, parseMongoCommands } from './mongo-shell';
import {
  buildMongoFilter,
  assertNoPathConflicts,
  changedFieldPath,
  columnTypes,
  fromCellValue,
  valueAtPath,
  idCandidates,
  MongoValueError,
  shellCollection,
  toShell,
} from './mongo-documents';
import { bsonTypeName, documentsToRows, inferColumns, toPlain } from './mongo-values';

/** Documents sampled to infer the fields of a collection. */
const SAMPLE_SIZE = 200;

const unsupported = (): never => {
  throw new Error('MongoDB does not use SQL.');
};

/**
 * MongoDB has no SQL dialect. The SQL-based features (Data Viewer, import,
 * schema compare) are rejected before they reach the driver; these functions
 * exist only to satisfy the interface.
 */
export const mongoDialect: SqlDialect = {
  quoteIdentifier: (name) => JSON.stringify(name),
  placeholder: unsupported,
  castToText: unsupported,
  caseInsensitiveLike: '',
  formatLiteral: (value) => JSON.stringify(value) ?? 'null',
  insertDefaultValues: unsupported,
  paginate: unsupported,
};

/** Result of one command before it is cut to `maxRows`. */
type Outcome = { documents: unknown[] } | { affected: number };

const isPlainObject = (value: unknown): value is Document =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

function documentArg(value: unknown, what: string, fallback?: Document): Document {
  if (value === undefined && fallback) return fallback;
  if (!isPlainObject(value)) throw new Error(`${what} must be a document ({ … }).`);
  return value;
}

function optionsArg(value: unknown): Document {
  return isPlainObject(value) ? value : {};
}

/** Reads at most `count` documents and closes the cursor. */
async function take(cursor: AbstractCursor, count: number): Promise<unknown[]> {
  const documents: unknown[] = [];
  try {
    while (documents.length < count) {
      const next: unknown = await cursor.next();
      if (next === null) break;
      documents.push(next);
    }
  } finally {
    await cursor.close().catch(() => undefined);
  }
  return documents;
}

/** A standalone server refuses transactions; the changes then run one by one. */
function transactionsUnsupported(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 20 && /transaction numbers/i.test(String(message));
}

/** A change prepared for the preview and for execution. */
interface PlannedChange {
  statement: string;
  run: (session?: ClientSession) => Promise<number>;
}

/** Hosts of the connection: `host` may list several (`a:27017,b:27018`). */
export function mongoHosts(host: string, port: number | null): string[] {
  return host
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/:\d+$/.test(part) || !port ? part : `${part}:${port}`));
}

/** Connection string and options from the profile (credentials stay out of the URI). */
export function mongoClientConfig(
  connection: ConnectionProfile,
  password: string | null,
): { uri: string; options: MongoClientOptions } {
  if (!connection.host) throw new Error('Invalid MongoDB connection configuration.');

  const settings = parseOptions(connection.options_json);
  const srv = settings.mongo?.srv === true;
  if (srv && settings.ssh?.enabled) {
    throw new Error('A DNS seed list (mongodb+srv) cannot be used through an SSH tunnel.');
  }

  const hosts = srv ? [connection.host.trim()] : mongoHosts(connection.host, connection.port);
  const options: MongoClientOptions = {
    appName: 'Tiger Database Studio',
    maxPoolSize: POOL_SIZE,
    serverSelectionTimeoutMS: 15_000,
    connectTimeoutMS: 15_000,
    // A single host is used as given (also a replica set member or an SSH tunnel endpoint).
    ...(!srv && hosts.length === 1 && { directConnection: true }),
  };

  if (connection.username) {
    options.auth = { username: connection.username, password: password ?? '' };
    options.authSource = settings.mongo?.authSource?.trim() || 'admin';
  }

  // MongoDB does not negotiate TLS: "prefer" connects without it (SRV defaults to TLS).
  switch (connection.ssl_mode) {
    case 'disable':
      options.tls = false;
      break;
    case 'require':
      options.tls = true;
      options.tlsAllowInvalidCertificates = true;
      break;
    case 'verify-ca':
      options.tls = true;
      options.tlsAllowInvalidHostnames = true;
      break;
    case 'verify-full':
      options.tls = true;
      break;
    default:
      if (!srv) options.tls = false;
  }

  return { uri: `${srv ? 'mongodb+srv' : 'mongodb'}://${hosts.join(',')}/`, options };
}

/**
 * Added to every operation of an editor query: the comment finds the query's
 * server operations to stop with killOp, the signal stops waiting on the client.
 */
interface OperationTag {
  comment: string;
  signal: AbortSignal;
}

/** Prefix of the comment that tags the app's operations. */
const COMMENT_PREFIX = 'tiger:';

export class MongoDbDriver implements DatabaseDriver {
  readonly dialect = mongoDialect;

  readonly queryLanguage = 'mongo' as const;

  readonly supportsCancel = true;

  private readonly clients = new PoolRegistry<MongoClient>((client) => client.close());

  private client(connection: ConnectionProfile, password: string | null): Promise<MongoClient> {
    return this.clients.get(connection, password, async () => {
      const { uri, options } = mongoClientConfig(connection, password);
      const client = new MongoClient(uri, options);
      try {
        await client.connect();
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      return client;
    });
  }

  private async db(connection: ConnectionProfile, password: string | null, name?: string): Promise<Db> {
    return (await this.client(connection, password)).db(name || connection.database);
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await (await this.db(connection, password)).command({ ping: 1 });
  }

  async executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    text: string,
    _parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult> {
    const commands = parseMongoCommands(text);
    if (commands.length === 0) throw new Error('Query cannot be empty.');

    const client = await this.client(connection, password);
    const defaultDatabase = options.schema || connection.database;
    const startedAt = performance.now();

    const controller = new AbortController();
    const base: OperationTag = { comment: `${COMMENT_PREFIX}${randomUUID()}`, signal: controller.signal };
    options.onCancelAvailable?.(async () => {
      controller.abort(new Error('The query was cancelled.'));
      await this.killTagged(client, base.comment);
    });
    const sets: ResultSet[] = [];
    let last: ResultSet | null = null;

    for (const command of commands) {
      const outcome = await this.run(client, defaultDatabase, command, options, base);
      let set: ResultSet;
      if ('affected' in outcome) {
        set = writeSet(outcome.affected);
      } else {
        const { columns, rows, valueTypes } = documentsToRows(outcome.documents);
        set = readSet(columns, rows, options.maxRows);
        set.valueTypes = valueTypes.slice(0, set.rows.length);
      }
      sets.push(set);
      // Like the SQL drivers: the last read result is shown, otherwise the last write.
      if (!last || set.columns.length > 0 || last.columns.length === 0) last = set;
    }

    return withResultSets(
      {
        columns: last!.columns,
        rows: last!.rows,
        rowCount: last!.rowCount,
        truncated: last!.truncated,
        durationMs: Math.round(performance.now() - startedAt),
        statementCount: commands.length,
        ...(last!.valueTypes && { valueTypes: last!.valueTypes }),
      },
      sets,
    );
  }

  private async run(
    client: MongoClient,
    defaultDatabase: string,
    command: MongoCommand,
    options: QueryOptions,
    /** `signal` and `comment` added to every operation, for cancelling (see executeQuery). */
    base: OperationTag,
  ): Promise<Outcome> {
    const opts = <T extends Document>(extra: T): T & OperationTag => ({ ...extra, ...base });
    const limit = options.maxRows + 1;
    const maxTimeMS = options.timeoutMs;

    if (command.kind === 'show') {
      if (command.what === 'dbs') {
        const { databases } = await client.db('admin').admin().listDatabases(opts({ nameOnly: false }));
        return {
          documents: databases.map(({ name, sizeOnDisk, empty }) => ({ name, sizeOnDisk, empty })),
        };
      }
      const collections = await client
        .db(defaultDatabase)
        .listCollections({}, opts({ nameOnly: true }))
        .toArray();
      return {
        documents: collections
          .map(({ name, type }) => ({ name, type }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }

    const db = client.db(command.database ?? defaultDatabase);

    if (command.kind === 'database') {
      const [first, second, third] = command.args;
      switch (command.method) {
        case 'runCommand':
        case 'adminCommand': {
          const target = command.method === 'adminCommand' ? client.db('admin') : db;
          const document = typeof first === 'string' ? { [first]: 1 } : documentArg(first, 'The command');
          if (!commandName([document])) throw new Error('The command document is empty.');
          return { documents: [await target.command(document, base)] };
        }
        case 'getCollectionNames': {
          const collections = await db.listCollections({}, opts({ nameOnly: true })).toArray();
          return { documents: collections.map(({ name }) => ({ name })).sort((a, b) => a.name.localeCompare(b.name)) };
        }
        case 'getCollectionInfos':
          return { documents: await db.listCollections(opts(optionsArg(first))).toArray() };
        case 'stats':
          return { documents: [await db.command({ dbStats: 1 }, base)] };
        case 'createCollection':
          if (typeof first !== 'string') throw new Error('createCollection() expects a collection name.');
          await db.createCollection(first, opts(optionsArg(second)));
          return { affected: 0 };
        case 'createView':
          if (typeof first !== 'string' || typeof second !== 'string' || !Array.isArray(third)) {
            throw new Error('createView() expects a name, a source collection and a pipeline.');
          }
          await db.createCollection(first, opts({ viewOn: second, pipeline: third as Document[] }));
          return { affected: 0 };
        case 'dropDatabase':
          await db.dropDatabase(base);
          return { affected: 0 };
      }
    }

    const collection: Collection = db.collection(command.collection);
    const [first, second, third] = command.args;
    const { cursor } = command;

    switch (command.method) {
      case 'find': {
        const filter = documentArg(first, 'The filter', {});
        const findOptions = {
          ...opts(optionsArg(third)),
          ...(cursor.projection !== undefined || second !== undefined
            ? { projection: optionsArg(cursor.projection ?? second) }
            : {}),
          ...(cursor.sort !== undefined && { sort: cursor.sort as Document }),
          ...(cursor.skip !== undefined && { skip: cursor.skip }),
          ...(cursor.hint !== undefined && { hint: cursor.hint as Document }),
          ...(cursor.collation !== undefined && { collation: cursor.collation as CollationOptions }),
          maxTimeMS: cursor.maxTimeMS ?? maxTimeMS,
          ...base,
        };

        if (cursor.count) {
          const count = await collection.countDocuments(filter, {
            ...(cursor.skip !== undefined && { skip: cursor.skip }),
            ...(cursor.limit !== undefined && { limit: cursor.limit }),
            maxTimeMS: findOptions.maxTimeMS,
            ...base,
          });
          return { documents: [{ count }] };
        }

        const found = collection.find(filter, findOptions);
        if (cursor.explain !== undefined) {
          if (cursor.limit !== undefined) found.limit(cursor.limit);
          return { documents: [await found.explain(cursor.explain as 'queryPlanner')] };
        }
        // limit(0) means "no limit" in MongoDB.
        if (cursor.limit) found.limit(Math.min(cursor.limit, limit));
        return { documents: await take(found, cursor.limit ? Math.min(cursor.limit, limit) : limit) };
      }

      case 'findOne': {
        const document = await collection.findOne(documentArg(first, 'The filter', {}), {
          ...opts(optionsArg(third)),
          ...(second !== undefined && { projection: optionsArg(second) }),
          maxTimeMS,
          ...base,
        });
        return { documents: document ? [document] : [] };
      }

      case 'aggregate': {
        if (!Array.isArray(first)) throw new Error('aggregate() expects a pipeline array ([ … ]).');
        const aggregation = collection.aggregate(first as Document[], {
          ...opts(optionsArg(second)),
          ...(cursor.hint !== undefined && { hint: cursor.hint as Document }),
          ...(cursor.collation !== undefined && { collation: cursor.collation as CollationOptions }),
          maxTimeMS: cursor.maxTimeMS ?? maxTimeMS,
          ...base,
        });
        if (cursor.explain !== undefined) {
          return { documents: [await aggregation.explain(cursor.explain as 'queryPlanner')] };
        }
        return { documents: await take(aggregation, limit) };
      }

      case 'countDocuments':
      case 'count': {
        const count = await collection.countDocuments(documentArg(first, 'The filter', {}), {
          ...opts(optionsArg(second)),
          maxTimeMS,
          ...base,
        });
        return { documents: [{ count }] };
      }

      case 'estimatedDocumentCount':
        return { documents: [{ count: await collection.estimatedDocumentCount({ maxTimeMS, ...base }) }] };

      case 'distinct': {
        if (typeof first !== 'string') throw new Error('distinct() expects a field name.');
        const values = await collection.distinct(first, documentArg(second, 'The filter', {}), {
          ...opts(optionsArg(third)),
          maxTimeMS,
          ...base,
        });
        return { documents: values.map((value) => ({ value })) };
      }

      case 'getIndexes':
        return { documents: await collection.indexes(base) };

      case 'stats':
        return {
          documents: await take(
            collection.aggregate([{ $collStats: { storageStats: {}, count: {} } }], base),
            limit,
          ),
        };

      case 'insertOne':
        await collection.insertOne(documentArg(first, 'The document'), opts(optionsArg(second)));
        return { affected: 1 };

      case 'insertMany': {
        if (!Array.isArray(first) || !first.every(isPlainObject)) {
          throw new Error('insertMany() expects an array of documents.');
        }
        const result = await collection.insertMany(first, opts(optionsArg(second)));
        return { affected: result.insertedCount };
      }

      case 'updateOne':
      case 'updateMany': {
        const filter = documentArg(first, 'The filter');
        // An update is either an operator document or a pipeline.
        const update = Array.isArray(second) ? (second as Document[]) : documentArg(second, 'The update');
        const result =
          command.method === 'updateOne'
            ? await collection.updateOne(filter, update, opts(optionsArg(third)))
            : await collection.updateMany(filter, update, opts(optionsArg(third)));
        return { affected: result.modifiedCount + result.upsertedCount };
      }

      case 'replaceOne': {
        const result = await collection.replaceOne(
          documentArg(first, 'The filter'),
          documentArg(second, 'The replacement'),
          opts(optionsArg(third)),
        );
        return { affected: result.modifiedCount + result.upsertedCount };
      }

      case 'deleteOne':
      case 'deleteMany': {
        const filter = documentArg(first, 'The filter');
        const result =
          command.method === 'deleteOne'
            ? await collection.deleteOne(filter, opts(optionsArg(second)))
            : await collection.deleteMany(filter, opts(optionsArg(second)));
        return { affected: result.deletedCount };
      }

      case 'findOneAndUpdate':
      case 'findOneAndReplace':
      case 'findOneAndDelete': {
        const filter = documentArg(first, 'The filter');
        const document =
          command.method === 'findOneAndDelete'
            ? await collection.findOneAndDelete(filter, opts(optionsArg(second)))
            : command.method === 'findOneAndReplace'
              ? await collection.findOneAndReplace(filter, documentArg(second, 'The replacement'), opts(optionsArg(third)))
              : await collection.findOneAndUpdate(
                  filter,
                  Array.isArray(second) ? (second as Document[]) : documentArg(second, 'The update'),
                  opts(optionsArg(third)),
                );
        return { documents: document ? [document] : [] };
      }

      case 'createIndex': {
        const name = await collection.createIndex(documentArg(first, 'The index keys'), opts(optionsArg(second)));
        return { documents: [{ name }] };
      }

      case 'dropIndex':
        if (typeof first !== 'string') throw new Error('dropIndex() expects the index name.');
        await collection.dropIndex(first, base);
        return { affected: 0 };

      case 'drop':
        await collection.drop(base);
        return { affected: 0 };

      case 'renameCollection':
        if (typeof first !== 'string') throw new Error('renameCollection() expects the new name.');
        await collection.rename(first, opts({ dropTarget: second === true }));
        return { affected: 0 };
    }
  }

  async readTablePage(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
    request: TablePageRequest,
  ): Promise<TablePage> {
    const collection = (await this.db(connection, password, schema)).collection(table);
    const maxTimeMS = request.timeoutMs;

    // Filter values are converted to the field types found in sample documents.
    const sampled = request.filters?.length ? await this.getColumns(connection, password, schema, table) : [];
    const filter = buildMongoFilter(request.filters, (field) =>
      columnTypes(sampled.find((column) => column.name === field)?.dataType),
    );

    // `_id` keeps the order stable between pages.
    const sort: Document = request.sort
      ? { [request.sort.column]: request.sort.direction === 'desc' ? -1 : 1 }
      : {};
    if (!('_id' in sort)) sort._id = 1;

    const documents = await take(
      collection.find(filter, { sort, skip: request.offset, limit: request.limit + 1, maxTimeMS }),
      request.limit + 1,
    );

    let totalCount: number | null = null;
    if (request.includeTotal) {
      totalCount = request.filters?.length
        ? await collection.countDocuments(filter, { maxTimeMS })
        : await collection.estimatedDocumentCount({ maxTimeMS });
    }

    const { columns, rows, valueTypes } = documentsToRows(documents.slice(0, request.limit));
    return {
      valueTypes,
      columns:
        columns.length > 0
          ? columns
          : (await this.getColumns(connection, password, schema, table)).map((column) => column.name),
      rows,
      totalCount,
      hasMore: documents.length > request.limit,
    };
  }

  async applyTableChanges(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
    changes: RowChange[],
    dryRun: boolean,
  ): Promise<TableChangesResult> {
    const client = await this.client(connection, password);
    const collection = client.db(schema).collection(table);
    const target = shellCollection(table);

    // New documents take the field types seen in sample documents.
    const sampled = changes.some((change) => change.type === 'insert')
      ? await this.getColumns(connection, password, schema, table)
      : [];
    const typesOf = (field: string) =>
      columnTypes(sampled.find((column) => column.name === field)?.dataType);

    const planned: PlannedChange[] = [];

    for (const change of changes) {
      if (change.type === 'insert') {
        const document: Document = {};
        for (const [field, value] of Object.entries(change.values)) {
          // An empty _id lets the server generate an ObjectId.
          if (field === '_id' && (value === null || value === '')) continue;
          document[field] = fromCellValue(
            value,
            field === '_id' ? [...new Set(['objectId', 'uuid', ...typesOf(field)])] : typesOf(field),
            field,
          );
        }
        planned.push({
          statement: `${target}.insertOne(${toShell(document)})`,
          run: async (session) => {
            await collection.insertOne(document, { session });
            return 1;
          },
        });
        continue;
      }

      const original = await this.findByKey(collection, change.key);
      // `_id` can be of any BSON type, not only ObjectId.
      const filter: Document = { _id: original._id as unknown };

      if (change.type === 'delete') {
        planned.push({
          statement: `${target}.deleteOne(${toShell(filter)})`,
          run: async (session) => {
            const { deletedCount } = await collection.deleteOne(filter, { session });
            if (deletedCount !== 1) throw new MongoValueError(`Document ${toShell(filter._id)} was deleted by someone else. No changes were saved.`);
            return deletedCount;
          },
        });
        continue;
      }

      const set: Document = {};
      for (const [field, value] of Object.entries(change.values)) {
        // A nested field (tree view) arrives as its path; it is set with a dotted path.
        const path = changedFieldPath(field);
        if (path[0] === '_id') {
          if (path.length === 1 && JSON.stringify(toPlain(original._id)) === JSON.stringify(value)) continue;
          throw new MongoValueError('The _id field cannot be changed. Insert a new document instead.');
        }
        const name = path.join('.');
        // The value keeps the type the field has in this document.
        const current = valueAtPath(original, path);
        const types =
          current === undefined || current === null ? (path.length === 1 ? typesOf(field) : []) : [bsonTypeName(current)];
        set[name] = fromCellValue(value, types, name);
      }
      if (Object.keys(set).length === 0) continue;
      assertNoPathConflicts(Object.keys(set));

      planned.push({
        statement: `${target}.updateOne(${toShell(filter)}, ${toShell({ $set: set })})`,
        run: async (session) => {
          const { matchedCount } = await collection.updateOne(filter, { $set: set }, { session });
          if (matchedCount !== 1) throw new MongoValueError(`Document ${toShell(filter._id)} was deleted by someone else. No changes were saved.`);
          return matchedCount;
        },
      });
    }

    const statements = planned.map((change) => change.statement);
    if (dryRun) return { statements, affectedRows: null };

    const runAll = async (session?: ClientSession) => {
      const affected: number[] = [];
      for (const change of planned) affected.push(await change.run(session));
      return affected;
    };

    // All changes in one transaction where the server supports it (replica sets, Atlas).
    const session = client.startSession();
    try {
      let affected: number[] = [];
      try {
        await session.withTransaction(async () => {
          affected = await runAll(session);
        });
      } catch (error) {
        if (!transactionsUnsupported(error)) throw error;
        affected = await runAll();
      }
      return { statements, affectedRows: affected };
    } finally {
      await session.endSession();
    }
  }

  /** The document a grid row stands for, found by its `_id` (hex text may be an ObjectId). */
  private async findByKey(collection: Collection, key: Record<string, unknown>): Promise<Document> {
    if (!('_id' in key)) throw new MongoValueError('Documents can be changed only through their _id field.');

    const matches = await collection
      .find({ _id: { $in: idCandidates(key._id) } } as Document, { limit: 2, maxTimeMS: 15_000 })
      .toArray();
    if (matches.length === 0) {
      throw new MongoValueError(
        `Document ${JSON.stringify(key._id)} was not found; it may have been deleted. Reload the data.`,
      );
    }
    if (matches.length > 1) {
      throw new MongoValueError(`Several documents match _id ${JSON.stringify(key._id)}; edit them with a query instead.`);
    }
    return matches[0];
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    const client = await this.client(connection, password);
    let names: string[];
    try {
      const { databases } = await client
        .db('admin')
        .admin()
        .listDatabases({ nameOnly: true, authorizedDatabases: true });
      names = databases.map((database) => database.name);
    } catch {
      // Users without listDatabases still see the database of the connection.
      names = [];
    }
    if (connection.database && !names.includes(connection.database)) names.push(connection.database);
    return names.sort((a, b) => a.localeCompare(b)).map((name) => ({ name }));
  }

  async getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]> {
    const collections = await (await this.db(connection, password, schema))
      .listCollections({}, { nameOnly: true, authorizedCollections: true })
      .toArray();

    return collections
      .filter((collection) => !collection.name.startsWith('system.'))
      .map((collection) => ({
        name: collection.name,
        schema,
        type: collection.type === 'view' ? ('view' as const) : ('table' as const),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const db = await this.db(connection, password, schema);
    const sample = await take(db.collection(table).find({}, { maxTimeMS: 15_000 }), SAMPLE_SIZE);
    return inferColumns(sample as Document[]);
  }

  async getCompletionData(connection: ConnectionProfile, password: string | null): Promise<CompletionData> {
    const tables = await this.getTables(connection, password, connection.database);
    return {
      defaultSchema: connection.database,
      schemas: { [connection.database]: Object.fromEntries(tables.map((table) => [table.name, []])) },
      truncated: false,
    };
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const db = await this.db(connection, password, schema);
    const indexes = await db.collection(table).indexes();
    return indexes.map((index) => ({
      name: index.name ?? '',
      columns: Object.entries(index.key).map(([field, direction]) =>
        direction === 1 ? field : direction === -1 ? `${field} DESC` : `${field} (${String(direction)})`,
      ),
      unique: index.unique === true || index.name === '_id_',
      primary: index.name === '_id_',
    }));
  }

  async getForeignKeys(): Promise<DatabaseForeignKey[]> {
    return [];
  }

  async getSchemaColumns(): Promise<SchemaColumnRow[]> {
    return [];
  }

  /** mongosh commands that recreate the collection or view and its indexes. */
  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const db = await this.db(connection, password, schema);
    const [info] = await db.listCollections({ name: table }).toArray();
    if (!info) return null;

    const name = JSON.stringify(table);
    const json = (value: unknown) => JSON.stringify(value, null, 2);
    const options = (info as { options?: Document }).options ?? {};

    if (info.type === 'view') {
      return `db.createView(${name}, ${JSON.stringify(options.viewOn)}, ${json(options.pipeline ?? [])});`;
    }

    const lines = [
      Object.keys(options).length > 0
        ? `db.createCollection(${name}, ${json(options)});`
        : `db.createCollection(${name});`,
    ];
    for (const index of await db.collection(table).indexes()) {
      if (index.name === '_id_') continue;
      const { key, v: _version, ns: _namespace, ...indexOptions } = index as Document;
      lines.push(`db.getCollection(${name}).createIndex(${JSON.stringify(key)}, ${JSON.stringify(indexOptions)});`);
    }
    return lines.join('\n');
  }

  /** Indexes of every collection in the database (views have none). */
  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const db = await this.db(connection, password, schema);
    const collections = (await this.getTables(connection, password, schema)).filter((table) => table.type === 'table');
    const objects: DatabaseSchemaObject[] = [];
    // A few collections at a time: one listIndexes round trip each.
    for (let start = 0; start < collections.length; start += 8) {
      const batch = collections.slice(start, start + 8);
      const lists = await Promise.all(
        batch.map((collection) => db.collection(collection.name).indexes().catch(() => [])),
      );
      batch.forEach((collection, position) => {
        for (const index of lists[position]) {
          if (index.name) objects.push({ name: index.name, schema, type: 'index', table: collection.name });
        }
      });
    }
    return objects.sort((a, b) => (a.table ?? '').localeCompare(b.table ?? '') || a.name.localeCompare(b.name));
  }

  /** mongosh command that recreates the index. */
  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    if (object.type !== 'index' || !object.table) throw new Error('MongoDB only has indexes on collections.');
    const db = await this.db(connection, password, schema);
    const index = (await db.collection(object.table).indexes()).find((item) => item.name === object.name);
    if (!index) throw new Error(`Index ${object.name} not found on ${object.table}.`);
    const { key, v: _version, ns: _namespace, ...indexOptions } = index as Document;
    return `db.getSiblingDB(${JSON.stringify(schema)}).getCollection(${JSON.stringify(object.table)}).createIndex(${JSON.stringify(key)}, ${JSON.stringify(indexOptions)});`;
  }

  async getRoutines(): Promise<DatabaseRoutine[]> {
    return [];
  }

  async getRoutineDefinition(): Promise<string> {
    throw new Error('MongoDB has no stored routines.');
  }

  /**
   * Stops the server operations tagged with `comment` (best effort). The tag is
   * matched here, not in a currentOp filter: Atlas shared tiers ignore filters
   * on nested fields such as command.comment.
   */
  private async killTagged(client: MongoClient, comment: string): Promise<void> {
    const admin = client.db('admin');
    for (const listing of [{ currentOp: true, $ownOps: true }, { currentOp: true }]) {
      try {
        const { inprog } = await admin.command(listing, { timeoutMS: 10_000 });
        const tagged = ((inprog ?? []) as Document[]).filter(
          (operation) => (operation.command as Document | undefined)?.comment === comment,
        );
        if (tagged.length === 0) continue;
        for (const operation of tagged) {
          await admin.command({ killOp: 1, op: operation.opid }).catch(() => undefined);
        }
        return;
      } catch {
        // Try the next listing; the client-side abort still stops the query in the app.
      }
    }
  }

  async explain(
    connection: ConnectionProfile,
    password: string | null,
    text: string,
    schema?: string,
  ): Promise<ExplainResult> {
    const commands = parseMongoCommands(text);
    if (commands.length !== 1) throw new Error('EXPLAIN takes a single command: select the command to explain.');
    const [command] = commands;
    const db = await this.db(connection, password, command.kind === 'collection' ? command.database ?? schema : schema);
    // queryPlanner: the plan is chosen but the command is not run (writes change nothing).
    const plan = await db.command(
      { explain: explainableCommand(command), verbosity: 'queryPlanner' },
      { timeoutMS: 30_000 },
    );
    const { $clusterTime: _clock, operationTime: _time, ok: _ok, ...rest } = plan;
    return { nodes: explainToNodes(plan), raw: JSON.stringify(toPlain(rest), null, 2) };
  }

  async getActivity(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot> {
    const admin = await this.db(connection, password, 'admin');
    // Tried in order: everything (idle connections too), active operations, own operations.
    // Atlas shared tiers refuse $all; users without the inprog privilege see only their own.
    const attempts: Array<[Document, string | null]> = [
      [{ currentOp: true, $all: true }, null],
      [{ currentOp: true }, 'Only active operations are listed: this server does not allow listing idle connections.'],
      [{ currentOp: true, $ownOps: true }, 'Only your own operations are listed: your user lacks the inprog privilege.'],
    ];
    let lastError: unknown;
    for (const [command, notice] of attempts) {
      try {
        const { inprog } = await admin.command(command, { timeoutMS: 10_000 });
        return mongoActivity((inprog ?? []) as Document[], notice);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async activityAction(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void> {
    if (action !== 'cancel') throw new Error('MongoDB can only stop operations (killOp), not sessions.');
    // opid is a number, or "shard:number" on sharded clusters.
    if (!/^(?:[\w.-]+:)?-?\d{1,12}$/.test(sessionId)) throw new Error(`Invalid operation id: ${sessionId}`);
    const op = /^-?\d+$/.test(sessionId) ? Number(sessionId) : sessionId;
    await (await this.db(connection, password, 'admin')).command({ killOp: 1, op });
  }

  async executeInTransaction(
    _connection: ConnectionProfile,
    _password: string | null,
    _statements: ParameterizedStatement[],
  ): Promise<number[]> {
    throw new Error('Row editing is not available for MongoDB yet.');
  }

  openConnections(): string[] {
    return this.clients.openKeys();
  }

  async release(connectionId: string): Promise<void> {
    await this.clients.release(connectionId);
  }

  async releaseAll(): Promise<void> {
    await this.clients.releaseAll();
  }
}
