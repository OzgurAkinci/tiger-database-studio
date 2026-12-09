import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mongoEditableFind, mongoFindCommand, reviewMongoCommands } from './mongo.ts';
import { findParameters } from './queryParameters.ts';
import { reviewStatements } from './sqlSafety.ts';
import { splitStatements } from './sqlStatements.ts';

describe('mongoFindCommand', () => {
  it('uses dot access for plain names and getCollection otherwise', () => {
    const tail = '\n.projection({})\n.sort({})\n.limit(0)';
    assert.equal(mongoFindCommand('users'), `db.users.find({})${tail}`);
    assert.equal(mongoFindCommand('order-items'), `db.getCollection("order-items").find({})${tail}`);
    assert.equal(mongoFindCommand('runCommand'), `db.getCollection("runCommand").find({})${tail}`);
  });

  it('opens as an editable find()', () => {
    assert.deepEqual(mongoEditableFind(mongoFindCommand('users'))?.select, { star: true, plain: [], derived: [] });
  });
});

describe('reviewMongoCommands', () => {
  it('ignores reads', () => {
    assert.deepEqual(reviewMongoCommands('db.users.find({ a: 1 }).sort({ b: -1 })'), []);
  });

  it('lists updates and deletes with a count command for the preview', () => {
    assert.deepEqual(reviewMongoCommands('db.users.deleteMany({ age: { $lt: 18 } }, { w: 1 })'), [
      {
        kind: 'delete',
        reason: null,
        preview: 'db.users.deleteMany({ age: { $lt: 18 } }, { w: 1 })',
        countSql: 'db.users.countDocuments({ age: { $lt: 18 } })',
      },
    ]);
    assert.deepEqual(reviewMongoCommands('db.getCollection("a-b").updateOne({ _id: 1 }, { $set: { x: "," } })'), [
      { kind: 'update', reason: null, preview: 'db.getCollection("a-b").updateOne({ _id: 1 }, { $set: { x: "," } })', countSql: null },
    ]);
  });

  it('flags filterless bulk writes and drops', () => {
    const reasons = reviewMongoCommands(
      'db.logs.deleteMany({})\ndb.users.updateMany( { }, { $set: { a: 1 } })\ndb.tmp.drop()\ndb.a.aggregate([{ $out: "b" }])',
    ).map((review) => review.reason);
    assert.deepEqual(reasons, [
      'deleteMany() without a filter',
      'updateMany() without a filter',
      'drop()',
      'aggregate() writing with $out / $merge',
    ]);
  });
});

describe('SQL helpers with MongoDB', () => {
  it('finds no parameters in mongosh commands', () => {
    assert.deepEqual(findParameters('db.users.find({ name: "x", age: ? })', 'mongodb'), []);
  });

  it('runs the whole text as one statement', () => {
    assert.deepEqual(splitStatements('  db.a.find({});\ndb.b.find({})\n', 'mongodb'), [{ from: 2, to: 30 }]);
  });

  it('reviews MongoDB commands instead of SQL', () => {
    assert.equal(reviewStatements('db.users.deleteMany({})', 'mongodb')[0]?.reason, 'deleteMany() without a filter');
  });
});

describe('mongoEditableFind', () => {
  it('accepts a find with cursor modifiers', () => {
    assert.deepEqual(mongoEditableFind('db.movies.find({ year: 1999 }).sort({ title: 1 }).limit(50);'), {
      database: null,
      collection: 'movies',
      select: { star: true, plain: [], derived: [] },
    });
    assert.deepEqual(mongoEditableFind('db.getSiblingDB("shop").getCollection("order-items").findOne()'), {
      database: 'shop',
      collection: 'order-items',
      select: { star: true, plain: [], derived: [] },
    });
  });

  it('reads simple projections', () => {
    assert.deepEqual(mongoEditableFind('db.m.find({}, { title: 1, "year": true })')?.select, {
      star: false,
      plain: ['_id', 'title', 'year'],
      derived: [],
    });
    assert.deepEqual(mongoEditableFind('db.m.find({}).projection({ title: 1, _id: 0 })')?.select.plain, ['title']);
    assert.equal(mongoEditableFind('db.m.find({}, { plot: 0 })')?.select.star, true);
  });

  it('rejects results that are not stored documents', () => {
    assert.equal(mongoEditableFind('db.m.aggregate([])'), null);
    assert.equal(mongoEditableFind('db.m.find({}).count()'), null);
    assert.equal(mongoEditableFind('db.m.find({}).explain()'), null);
    assert.equal(mongoEditableFind('db.m.find({}, { "a.b": 1 })'), null);
    assert.equal(mongoEditableFind('db.m.find({}, { tags: { $slice: 2 } })'), null);
    assert.equal(mongoEditableFind('db.m.find({})\ndb.n.find({})'), null);
  });
});
