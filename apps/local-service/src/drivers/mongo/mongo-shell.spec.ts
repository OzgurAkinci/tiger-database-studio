import { Decimal128, Long, ObjectId, UUID } from 'mongodb';

import { findMongoWrite, MongoSyntaxError, parseMongoCommands } from './mongo-shell';

const one = (text: string) => {
  const commands = parseMongoCommands(text);
  expect(commands).toHaveLength(1);
  return commands[0];
};

const syntaxError = (text: string): MongoSyntaxError => {
  try {
    parseMongoCommands(text);
  } catch (error) {
    if (error instanceof MongoSyntaxError) return error;
    throw error;
  }
  throw new Error(`Expected a syntax error for: ${text}`);
};

describe('parseMongoCommands', () => {
  it('parses a find with cursor modifiers', () => {
    expect(
      one(`db.users.find({ age: { $gt: 30 }, 'name': "Ann" }, { name: 1 }).sort({ name: -1 }).skip(5).limit(20)`),
    ).toMatchObject({
      kind: 'collection',
      database: null,
      collection: 'users',
      method: 'find',
      args: [{ age: { $gt: 30 }, name: 'Ann' }, { name: 1 }],
      cursor: { sort: { name: -1 }, skip: 5, limit: 20 },
    });
  });

  it('accepts chained calls on the next lines and ignores toArray / pretty', () => {
    expect(one('db.orders\n  .find({})\n  .sort({ _id: 1 }) // newest last\n  .toArray()')).toMatchObject({
      collection: 'orders',
      cursor: { sort: { _id: 1 } },
    });
  });

  it('reads collection names with dots, getCollection and getSiblingDB', () => {
    expect(one('db.system.users.find()')).toMatchObject({ collection: 'system.users', args: [] });
    expect(one('db.getCollection("my-coll").countDocuments({})')).toMatchObject({
      collection: 'my-coll',
      method: 'countDocuments',
    });
    expect(one("db['weird name'].findOne()")).toMatchObject({ collection: 'weird name' });
    expect(one('db.getSiblingDB("other").logs.find({})')).toMatchObject({
      database: 'other',
      collection: 'logs',
    });
  });

  it('parses database methods and show commands', () => {
    expect(one('db.runCommand({ dbStats: 1 })')).toMatchObject({
      kind: 'database',
      method: 'runCommand',
      args: [{ dbStats: 1 }],
    });
    expect(one('show dbs')).toMatchObject({ kind: 'show', what: 'dbs' });
    expect(one('show collections;')).toMatchObject({ kind: 'show', what: 'collections' });
  });

  it('splits several commands with or without semicolons and records their ranges', () => {
    const text = 'db.a.find({});\n\ndb.b.countDocuments()\ndb.c.drop()';
    const commands = parseMongoCommands(text);
    expect(commands.map((command) => (command.kind === 'collection' ? command.collection : ''))).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(text.slice(commands[1].from, commands[1].to)).toBe('db.b.countDocuments()');
  });

  it('parses JavaScript literals and BSON helpers without evaluating code', () => {
    const { args: [filter] } = one(`db.c.find({
      id: ObjectId("65a1b2c3d4e5f6a7b8c9d0e1"),
      at: { $gte: ISODate("2024-01-01T00:00:00Z"), $lt: new Date("2025-01-01") },
      big: NumberLong("9007199254740993"),
      price: NumberDecimal('19.99'),
      key: UUID("1b4e28ba-2fa1-11d2-883f-0016d3cca427"),
      name: /^ann/i,
      tags: ['a', "b",],
      neg: -1.5e2, hex: 0x1F, ok: true, none: null, gone: undefined,
      text: 'it\\'s "quoted"\\n',
    })`) as unknown as { args: [Record<string, unknown>] };

    expect(filter.id).toBeInstanceOf(ObjectId);
    expect((filter.id as ObjectId).toHexString()).toBe('65a1b2c3d4e5f6a7b8c9d0e1');
    expect((filter.at as Record<string, Date>).$gte.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect((filter.at as Record<string, Date>).$lt).toBeInstanceOf(Date);
    expect(filter.big).toBeInstanceOf(Long);
    expect(String(filter.big)).toBe('9007199254740993');
    expect(filter.price).toBeInstanceOf(Decimal128);
    expect(filter.key).toBeInstanceOf(UUID);
    expect(filter.name).toEqual(/^ann/i);
    expect(filter.tags).toEqual(['a', 'b']);
    expect(filter).toMatchObject({ neg: -150, hex: 31, ok: true, none: null, gone: null });
    expect(filter.text).toBe(`it's "quoted"\n`);
  });

  it('reports syntax errors with their position', () => {
    const missing = syntaxError('db.users.find({ a: 1 ');
    expect(missing.message).toMatch(/Expected "," or "}"/);
    expect(missing.position).toBe('22');

    expect(syntaxError('SELECT * FROM users').message).toMatch(/start with "db\."/);
    expect(syntaxError('use admin').message).toMatch(/Default schema/);
    expect(syntaxError('db.users').message).toMatch(/Add a method/);
    expect(syntaxError('db.users.frobnicate()').message).toMatch(/Unknown collection method/);
    expect(syntaxError('db.users.find({ a: someVariable })').message).toMatch(/variables/);
    expect(syntaxError('db.users.find({ a: eval("1") })').message).toMatch(/Unknown function "eval\(\)"/);
    expect(syntaxError('db.users.countDocuments().limit(1)').message).toMatch(/cannot follow/);
    expect(syntaxError('db.users.aggregate([]).sort({ a: 1 })').message).toMatch(/pipeline stages/);
    expect(syntaxError('db.users.find().limit(-1)').message).toMatch(/non-negative/);
    expect(syntaxError('db.users.find({ id: ObjectId("nope") })').message).toMatch(/ObjectId\(\)/);
  });

  it('returns nothing for blank text and comments', () => {
    expect(parseMongoCommands('  // nothing\n/* here */ ;; ')).toEqual([]);
  });
});

describe('findMongoWrite', () => {
  it.each([
    'db.users.find({})',
    'db.users.aggregate([{ $match: {} }])',
    'db.users.find().explain()',
    'db.users.countDocuments({}); db.users.distinct("a")',
    'db.runCommand({ dbStats: 1 })',
    'db.adminCommand("listDatabases")',
    'show dbs',
    'db.getCollectionNames()',
  ])('allows %s', (text) => {
    expect(findMongoWrite(text)).toBeNull();
  });

  it.each([
    ['db.users.insertOne({ a: 1 })', 'insertOne() is not allowed'],
    ['db.users.find({}); db.users.deleteMany({})', 'deleteMany() is not allowed'],
    ['db.users.aggregate([{ $match: {} }, { $out: "copy" }])', 'aggregate() with $out or $merge is not allowed'],
    ['db.runCommand({ drop: "users" })', 'The "drop" command is not allowed'],
    [
      'db.runCommand({ aggregate: "users", pipeline: [{ $merge: "x" }], cursor: {} })',
      'aggregate with $out or $merge is not allowed',
    ],
    ['db.dropDatabase()', 'dropDatabase() is not allowed'],
    ['db.users.createIndex({ a: 1 })', 'createIndex() is not allowed'],
  ])('rejects %s', (text, reason) => {
    expect(findMongoWrite(text)).toBe(reason);
  });
});
