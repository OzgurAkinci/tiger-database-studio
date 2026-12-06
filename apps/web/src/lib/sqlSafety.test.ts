import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reviewStatements } from './sqlSafety.ts';

const count = (sql: string, type: Parameters<typeof reviewStatements>[1] = 'postgresql') =>
  reviewStatements(sql, type).map((item) => item.countSql);

describe('reviewStatements', () => {
  it('classifies statements', () => {
    const reviews = reviewStatements('SELECT 1; UPDATE t SET a = 1; DELETE FROM t WHERE id = 2', 'sqlite');
    assert.deepEqual(
      reviews.map((item) => [item.kind, item.reason]),
      [
        ['other', null],
        ['update', 'UPDATE without WHERE'],
        ['delete', null],
      ],
    );
  });

  it('builds count queries for simple UPDATE and DELETE', () => {
    assert.deepEqual(count('DELETE FROM orders WHERE id = 1'), ['SELECT COUNT(*) FROM orders WHERE id = 1']);
    assert.deepEqual(count('delete from orders'), ['SELECT COUNT(*) FROM orders']);
    assert.deepEqual(count('DELETE orders WHERE id = 1', 'oracle'), ['SELECT COUNT(*) FROM orders WHERE id = 1']);
    assert.deepEqual(count('UPDATE public.orders o SET total = 0 WHERE o.id IN (SELECT id FROM x WHERE y)'), [
      'SELECT COUNT(*) FROM public.orders o WHERE o.id IN (SELECT id FROM x WHERE y)',
    ]);
    assert.deepEqual(count('UPDATE "my table" AS t SET a = 1'), ['SELECT COUNT(*) FROM "my table" AS t']);
    assert.deepEqual(count('UPDATE LOW_PRIORITY `t` SET a = 1 WHERE b = 2', 'mysql'), [
      'SELECT COUNT(*) FROM `t` WHERE b = 2',
    ]);
    assert.deepEqual(count('DELETE FROM t WHERE a = 1 RETURNING *'), ['SELECT COUNT(*) FROM t WHERE a = 1']);
    assert.deepEqual(count('DELETE FROM t RETURNING id'), ['SELECT COUNT(*) FROM t']);
    assert.deepEqual(count('DELETE FROM ONLY t WHERE a = 1'), ['SELECT COUNT(*) FROM ONLY t WHERE a = 1']);
    assert.deepEqual(count("UPDATE t SET note = 'x WHERE y' WHERE id = 3"), [
      'SELECT COUNT(*) FROM t WHERE id = 3',
    ]);
  });

  it('keeps the CTE prefix', () => {
    assert.deepEqual(count('WITH old AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM old)'), [
      'WITH old AS (SELECT id FROM t) SELECT COUNT(*) FROM t WHERE id IN (SELECT id FROM old)',
    ]);
  });

  it('gives up on statements it cannot count reliably', () => {
    assert.deepEqual(count('UPDATE t SET a = s.a FROM s WHERE s.id = t.id'), [null]);
    assert.deepEqual(count('UPDATE t JOIN s ON s.id = t.id SET t.a = 1', 'mysql'), [null]);
    assert.deepEqual(count('UPDATE t, s SET t.a = 1 WHERE t.id = s.id', 'mysql'), [null]);
    assert.deepEqual(count('DELETE FROM t WHERE a = 1 ORDER BY id LIMIT 10', 'mysql'), [null]);
    assert.deepEqual(count('DELETE FROM t LIMIT 10', 'mysql'), [null]);
    assert.deepEqual(count('DELETE TOP (10) FROM t', 'mssql'), [null]);
    assert.deepEqual(count('DELETE FROM t USING s WHERE s.id = t.id'), [null]);
    assert.deepEqual(count('DELETE FROM t WHERE CURRENT OF c'), [null]);
    assert.deepEqual(count('UPDATE t SET a = 1 OUTPUT inserted.a WHERE b = 1', 'mssql'), [null]);
    assert.deepEqual(count('SELECT 1'), [null]);
  });
});
