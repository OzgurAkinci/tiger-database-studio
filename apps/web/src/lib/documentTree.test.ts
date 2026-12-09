import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { copyText, documentLabel, PATH_SEPARATOR, shellText, typeLabel, valuePreview, valueType } from './documentTree.ts';

const row = {
  _id: '65a1b2c3d4e5f6a7b8c9d0e1',
  name: 'Ann',
  age: 30,
  score: 1.5,
  when: '2024-01-01T00:00:00.000Z',
  big: '9007199254740993',
  tags: ['a', 'b'],
  address: { city: 'Ankara', 'zip-code': '06000' },
  none: null,
};
const types = {
  _id: 'objectId',
  when: 'date',
  big: 'long',
};

describe('documentTree', () => {
  it('finds types from valueTypes or the JSON value', () => {
    assert.equal(valueType(row._id, ['_id'], types), 'objectId');
    assert.equal(valueType(row.age, ['age'], types), 'int');
    assert.equal(valueType(row.score, ['score'], types), 'double');
    assert.equal(valueType(row.tags, ['tags'], types), 'array');
    assert.equal(valueType(row.none, ['none'], null), 'null');
    assert.equal(valueType('x', ['a', '0', 'b'], { [['a', '0', 'b'].join(PATH_SEPARATOR)]: 'uuid' }), 'uuid');
    assert.equal(typeLabel('long'), 'Int64');
  });

  it('previews values in mongosh syntax', () => {
    assert.equal(valuePreview(row._id, 'objectId'), 'ObjectId("65a1b2c3d4e5f6a7b8c9d0e1")');
    assert.equal(valuePreview(row.when, 'date'), 'ISODate("2024-01-01T00:00:00.000Z")');
    assert.equal(valuePreview(row.big, 'long'), 'NumberLong("9007199254740993")');
    assert.equal(valuePreview(row.name, 'string'), '"Ann"');
    assert.equal(valuePreview(row.tags, 'array'), '[ 2 elements ]');
    assert.equal(valuePreview(row.address, 'object'), '{ 2 fields }');
    assert.equal(valuePreview('x'.repeat(50), 'string', 10), '"xxxxxxxx…');
    assert.equal(documentLabel(row, types), 'ObjectId("65a1b2c3d4e5f6a7b8c9d0e1")');
    assert.equal(documentLabel({ value: 1 }, null), null);
  });

  it('writes documents in mongosh syntax for copying', () => {
    assert.equal(
      shellText({ _id: row._id, big: row.big, address: row.address, tags: [] }, [], types),
      [
        '{',
        '  _id: ObjectId("65a1b2c3d4e5f6a7b8c9d0e1"),',
        '  big: NumberLong("9007199254740993"),',
        '  address: {',
        '    city: "Ankara",',
        '    "zip-code": "06000"',
        '  },',
        '  tags: []',
        '}',
      ].join('\n'),
    );
    assert.equal(copyText(row._id, ['_id'], types), '65a1b2c3d4e5f6a7b8c9d0e1');
    assert.equal(copyText(row.age, ['age'], types), '30');
    assert.equal(copyText(row.tags, ['tags'], types), '[\n  "a",\n  "b"\n]');
  });
});
