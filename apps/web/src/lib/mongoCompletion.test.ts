import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mongoContext, mongoItems } from './mongoCompletion.ts';

const at = (text: string) => mongoContext(text);
const labels = (text: string, fields?: string[]) => {
  const context = at(text);
  return context ? mongoItems(context, { collections: ['movies', 'my-logs'], fields }).map((item) => item.label) : null;
};

describe('mongoContext', () => {
  it('finds collections after db.', () => {
    assert.deepEqual(at('db.mo'), { kind: 'db', from: 3, database: null });
    assert.deepEqual(at('db.getSiblingDB("shop").'), { kind: 'db', from: 24, database: 'shop' });
    assert.ok(labels('db.')!.includes('movies'));
    const logs = mongoItems(at('db.')!, { collections: ['my-logs'] })[0];
    assert.equal(logs.apply, 'getCollection("my-logs")');
  });

  it('offers collection and cursor methods', () => {
    assert.equal(at('db.movies.fi')?.kind, 'collectionMethod');
    assert.equal(at('db.getCollection("my-logs").')?.kind, 'collectionMethod');
    assert.equal(at('db.movies.find({ a: 1 }).so')?.kind, 'cursorMethod');
    assert.ok(labels('db.movies.find().')!.includes('limit'));
  });

  it('offers fields and query operators as keys', () => {
    const context = at('db.movies.find({ ti');
    assert.deepEqual(context, {
      kind: 'key',
      from: 17,
      target: { database: null, collection: 'movies', method: 'find' },
      operators: 'query',
    });
    const items = labels('db.movies.find({ year: 1, ', ['title', 'year']);
    assert.ok(items!.includes('title') && items!.includes('$or'));
  });

  it('picks update operators for the update argument', () => {
    const context = at('db.movies.updateOne({ a: 1 }, { $s');
    assert.equal(context?.kind, 'key');
    assert.equal(context?.kind === 'key' && context.operators, 'update');
  });

  it('picks stages and expressions in aggregate', () => {
    const stage = at('db.movies.aggregate([{ $');
    assert.equal(stage?.kind === 'key' && stage.operators, 'stage');
    const deeper = at('db.movies.aggregate([{ $group: { _id: "$year", n: { $');
    assert.equal(deeper?.kind === 'key' && deeper.operators, 'expression');
  });

  it('completes $field paths inside strings', () => {
    const context = at('db.movies.aggregate([{ $group: { _id: "$ye');
    assert.equal(context?.kind, 'fieldPath');
    assert.deepEqual(labels('db.movies.aggregate([{ $group: { _id: "$', ['year']), ['$year']);
    assert.equal(at('db.movies.find({ title: "Mat'), null);
  });

  it('offers shell helpers in value positions', () => {
    assert.ok(labels('db.movies.find({ _id: Obj')!.includes('ObjectId'));
  });

  it('starts statements, and ignores comments and later commands', () => {
    assert.equal(at('')?.kind, 'statement');
    assert.equal(at('db.a.find()\nd')?.kind, 'statement');
    assert.equal(at('// db.\n')?.kind, 'statement');
    assert.equal(at('db.a.find({ x: "}" , ')?.kind, 'key');
  });
});

describe('getCollection targets', () => {
  it('reads the collection name from getCollection()', () => {
    const context = at('db.getCollection("my-logs").find({ le');
    assert.deepEqual(context?.kind === 'key' && context.target, { database: null, collection: 'my-logs', method: 'find' });
    const sibling = at('db.getSiblingDB("shop").orders.find({ ');
    assert.deepEqual(sibling?.kind === 'key' && sibling.target, { database: 'shop', collection: 'orders', method: 'find' });
  });
});
