import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { declaredSortKind, inferSortKind, sortRowIndexes } from './resultSort.ts';

const rowsOf = (values: unknown[]) => values.map((value) => ({ v: value }));
const sorted = (values: unknown[], direction: 'asc' | 'desc' = 'asc', type?: string) => {
  const rows = rowsOf(values);
  return sortRowIndexes(rows, rows.map((_, index) => index), 'v', direction, type).map((index) => values[index]);
};

describe('declaredSortKind', () => {
  it('maps common database types', () => {
    assert.equal(declaredSortKind('int8'), 'number');
    assert.equal(declaredSortKind('NUMBER(12,2)'), 'number');
    assert.equal(declaredSortKind('varchar(20)'), 'text');
    assert.equal(declaredSortKind('interval'), 'text');
    assert.equal(declaredSortKind('timestamptz'), 'date');
    assert.equal(declaredSortKind('bit'), 'boolean');
    assert.equal(declaredSortKind('boolean'), 'boolean');
    assert.equal(declaredSortKind(null), null);
  });
});

describe('inferSortKind', () => {
  it('detects numeric text, dates and booleans', () => {
    assert.equal(inferSortKind(['10', '9', null, 3]), 'number');
    assert.equal(inferSortKind(['2024-01-02', '2023-12-31 10:00:00']), 'date');
    assert.equal(inferSortKind([true, false, null]), 'boolean');
    assert.equal(inferSortKind(['a', '1']), 'text');
    assert.equal(inferSortKind([null, undefined]), 'text');
  });
});

describe('sortRowIndexes', () => {
  it('sorts numeric text as numbers with NULLs last', () => {
    assert.deepEqual(sorted(['10', null, '9', '-1.5', '100']), ['-1.5', '9', '10', '100', null]);
    assert.deepEqual(sorted(['10', null, '9'], 'desc'), ['10', '9', null]);
  });

  it('compares large integers exactly', () => {
    assert.deepEqual(sorted(['9007199254740993', '9007199254740992']), ['9007199254740992', '9007199254740993']);
  });

  it('uses the declared type over the values', () => {
    assert.deepEqual(sorted(['10', '9', '010'], 'asc', 'varchar(10)'), ['9', '010', '10']);
  });

  it('sorts dates chronologically and text naturally', () => {
    assert.deepEqual(sorted(['2024-03-01T00:00:00Z', '2023-12-31T23:00:00Z']), ['2023-12-31T23:00:00Z', '2024-03-01T00:00:00Z']);
    assert.deepEqual(sorted(['item10', 'Item2', 'item1']), ['item1', 'Item2', 'item10']);
  });

  it('keeps the original order of equal values', () => {
    const rows = [{ v: 1, id: 'a' }, { v: 0, id: 'b' }, { v: 1, id: 'c' }];
    assert.deepEqual(sortRowIndexes(rows, [0, 1, 2], 'v', 'asc').map((i) => rows[i].id), ['b', 'a', 'c']);
    assert.deepEqual(sortRowIndexes(rows, [0, 1, 2], 'v', 'desc').map((i) => rows[i].id), ['a', 'c', 'b']);
  });

  it('only sorts the given rows', () => {
    const rows = rowsOf([5, 4, 3, 2]);
    assert.deepEqual(sortRowIndexes(rows, [0, 2], 'v', 'asc'), [2, 0]);
  });
});
