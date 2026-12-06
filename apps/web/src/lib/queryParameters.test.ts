import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { locateError } from './errorLocation.ts';
import { findParameters, parameterLiteral, substituteParameters } from './queryParameters.ts';

const labels = (sql: string, type: Parameters<typeof findParameters>[1] = 'sqlite') =>
  findParameters(sql, type).map((parameter) => parameter.label);

describe('findParameters', () => {
  it('finds named and positional parameters', () => {
    assert.deepEqual(labels('SELECT * FROM t WHERE id = :id AND a = ? OR b = :ID'), [':id', '?1']);
    assert.equal(findParameters('SELECT :id, :Id', 'sqlite')[0].ranges.length, 2);
  });

  it('skips strings, comments, quoted names and casts', () => {
    assert.deepEqual(
      labels("SELECT ':no', \"a:b\", x::int, '?' -- :c ?\n/* :d ? */ FROM t WHERE v := 1", 'mysql'),
      [],
    );
    assert.deepEqual(labels("SELECT 'it''s :x' , :y", 'oracle'), [':y']);
    assert.deepEqual(labels("SELECT 'a\\' :x' , :y", 'mysql'), [':y']);
    assert.deepEqual(labels('SELECT [a:b] FROM t', 'mssql'), []);
    assert.deepEqual(labels('SELECT $$ :a $$, $f$ ? $f$, :b', 'postgresql'), [':b']);
  });

  it('ignores ? on PostgreSQL and program bodies', () => {
    assert.deepEqual(labels("SELECT data ? 'key' FROM t", 'postgresql'), []);
    assert.deepEqual(labels('CREATE OR REPLACE TRIGGER x BEFORE INSERT ON t BEGIN :new.a := 1; END;', 'oracle'), []);
    assert.deepEqual(labels('BEGIN :x := 1; END;', 'oracle'), []);
  });
});

describe('parameterLiteral', () => {
  it('quotes and validates values', () => {
    assert.equal(parameterLiteral({ type: 'auto', value: '42' }, 'sqlite'), '42');
    assert.equal(parameterLiteral({ type: 'auto', value: '007' }, 'sqlite'), "'007'");
    assert.equal(parameterLiteral({ type: 'auto', value: "O'Brien" }, 'sqlite'), "'O''Brien'");
    assert.equal(parameterLiteral({ type: 'text', value: 'a\\b' }, 'mysql'), "'a\\\\b'");
    assert.equal(parameterLiteral({ type: 'text', value: '5' }, 'sqlite'), "'5'");
    assert.equal(parameterLiteral({ type: 'null', value: 'x' }, 'sqlite'), 'NULL');
    assert.equal(parameterLiteral({ type: 'raw', value: 'CURRENT_DATE' }, 'sqlite'), 'CURRENT_DATE');
    assert.throws(() => parameterLiteral({ type: 'number', value: '1; DROP' }, 'sqlite'), /not a number/);
  });
});

describe('substituteParameters', () => {
  it('replaces placeholders and maps offsets back', () => {
    const sql = 'SELECT * FROM t WHERE name = :name AND id = ? FORM';
    const parameters = findParameters(sql, 'sqlite');
    const result = substituteParameters(
      sql,
      parameters,
      { name: { type: 'auto', value: 'Ayşe Yılmaz' }, '?1': { type: 'auto', value: '7' } },
      'sqlite',
    );
    assert.equal(result.sql, "SELECT * FROM t WHERE name = 'Ayşe Yılmaz' AND id = 7 FORM");
    assert.equal(result.originalOffset(result.sql.indexOf('FORM')), sql.indexOf('FORM'));
    assert.equal(result.originalOffset(result.sql.indexOf('Yılmaz')), sql.indexOf(':name'));
    assert.equal(result.originalOffset(3), 3);
  });

  it('requires every value', () => {
    assert.throws(() => substituteParameters('SELECT :a', findParameters('SELECT :a', null), {}, null), /:a/);
  });
});

describe('locateError', () => {
  const sql = 'SELECT a\nFROM t\nWHER x = 1';

  it('marks the token at an offset', () => {
    assert.deepEqual(locateError(sql, { offset: sql.indexOf('WHER') }), { from: 16, to: 20 });
  });

  it('finds the near text from the reported line', () => {
    assert.deepEqual(locateError(sql, { line: 3, near: 'WHER x = 1' }), { from: 16, to: 20 });
    assert.deepEqual(locateError(sql, { near: 't' }), { from: 14, to: 15 });
  });

  it('falls back to the whole line', () => {
    assert.deepEqual(locateError(sql, { line: 2 }), { from: 9, to: 15 });
    assert.equal(locateError(sql, { line: 9 }), null);
  });
});
