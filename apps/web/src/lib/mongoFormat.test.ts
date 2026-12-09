import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatMongo } from './mongoFormat.ts';

describe('formatMongo', () => {
  it('normalizes spacing on short commands', () => {
    assert.equal(formatMongo('db.movies.find({year:1999,title:"x"},{title:1})'), 'db.movies.find({ year: 1999, title: "x" }, { title: 1 })');
    assert.equal(formatMongo('db.m.find( {} ).limit( 5 )'), 'db.m.find({}).limit(5)');
    assert.equal(formatMongo('db.m.find({ _id: ObjectId( "abc" ), n: NumberInt(5), r: /^A b/i, d: -1.5 })'),
      'db.m.find({ _id: ObjectId("abc"), n: NumberInt(5), r: /^A b/i, d: -1.5 })');
  });

  it('breaks objects that do not fit, hugging a single argument', () => {
    const text = 'db.movies.updateOne({ _id: ObjectId("573a139bf29313caabcf3d23") }, { $set: { title: "The Matrix Reloaded", year: 2003, rated: "R" } })';
    assert.equal(
      formatMongo(text),
      [
        'db.movies.updateOne(',
        '  { _id: ObjectId("573a139bf29313caabcf3d23") },',
        '  { $set: { title: "The Matrix Reloaded", year: 2003, rated: "R" } }',
        ')',
      ].join('\n'),
    );
    assert.equal(
      formatMongo('db.orders.insertOne({ customer: "Ann Example", items: [{ sku: "A-100", qty: 2 }, { sku: "B-200", qty: 1 }], total: 42.5 })'),
      [
        'db.orders.insertOne({',
        '  customer: "Ann Example",',
        '  items: [{ sku: "A-100", qty: 2 }, { sku: "B-200", qty: 1 }],',
        '  total: 42.5',
        '})',
      ].join('\n'),
    );
  });

  it('formats aggregation pipelines', () => {
    assert.equal(
      formatMongo('db.movies.aggregate([{$match:{year:{$gte:2000}}},{$group:{_id:"$rated",count:{$sum:1},avg:{$avg:"$runtime"}}},{$sort:{count:-1}}])'),
      [
        'db.movies.aggregate([',
        '  { $match: { year: { $gte: 2000 } } },',
        '  { $group: { _id: "$rated", count: { $sum: 1 }, avg: { $avg: "$runtime" } } },',
        '  { $sort: { count: -1 } }',
        '])',
      ].join('\n'),
    );
  });

  it('puts the calls of a long cursor chain on their own lines', () => {
    assert.equal(
      formatMongo('db.movies.find({ year: { $gte: 1990 }, genres: "Drama" }).sort({ year: -1, title: 1 }).skip(20).limit(10)'),
      [
        'db.movies.find({ year: { $gte: 1990 }, genres: "Drama" })',
        '  .sort({ year: -1, title: 1 })',
        '  .skip(20)',
        '  .limit(10)',
      ].join('\n'),
    );
  });

  it('keeps comments, blank lines and separate commands', () => {
    const text = '// count first\ndb.a.countDocuments({})\n\n\nshow collections\ndb.a.find({\n  // only active\n  active: true, n: 1\n}) // trailing\ndb.b.find();db.c.find()';
    assert.equal(
      formatMongo(text),
      [
        '// count first',
        'db.a.countDocuments({})',
        '',
        'show collections',
        'db.a.find({',
        '  // only active',
        '  active: true,',
        '  n: 1',
        '}) // trailing',
        'db.b.find();',
        'db.c.find()',
      ].join('\n'),
    );
  });

  it('uses the tab width and drops trailing commas', () => {
    assert.equal(formatMongo('db.a.insertOne({ aaaaaaaaaaaaaaaa: 1, bbbbbbbbbbbbbbbbbbbb: 2, cccccccccccccccccccc: 3, dddd: 4, })', 4),
      'db.a.insertOne({\n    aaaaaaaaaaaaaaaa: 1,\n    bbbbbbbbbbbbbbbbbbbb: 2,\n    cccccccccccccccccccc: 3,\n    dddd: 4\n})');
  });

  it('reports unbalanced brackets', () => {
    assert.throws(() => formatMongo('db.a.find({ a: 1 )'), /Unexpected "\)"/);
    assert.throws(() => formatMongo('db.a.find({ a: 1 }'), /Missing "\)"/);
  });
});
