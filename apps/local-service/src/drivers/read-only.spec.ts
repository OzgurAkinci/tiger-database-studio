import { ForbiddenException } from '@nestjs/common';

import { mergeOptions } from '../connections/connections.service';
import { assertReadOnlySql, assertWritable, findWriteStatement } from './read-only';

describe('findWriteStatement', () => {
  it.each([
    'SELECT * FROM users',
    'select a, b from t where x = 1;',
    "WITH x AS (SELECT 1) SELECT * FROM x",
    '(SELECT 1) UNION (SELECT 2)',
    'SHOW TABLES; DESCRIBE users',
    'EXPLAIN SELECT * FROM t',
    'VALUES (1), (2)',
    'PRAGMA table_info(users)',
    "SELECT 'DELETE FROM x; DROP TABLE y' AS s",
    'SELECT "update", [delete], `insert` FROM t',
    '-- DROP TABLE users\nSELECT 1 /* DELETE */',
    'SELECT $$ UPDATE t SET a = 1 $$',
    "SELECT TRUNCATE(price, 2), REPLACE(name, 'a', 'b') FROM t",
    'SELECT EXISTS (SELECT 1 FROM t)',
    '',
  ])('allows %p', (sql) => {
    expect(findWriteStatement(sql)).toBeNull();
  });

  it.each([
    ['DELETE FROM users', 'DELETE statements are not allowed'],
    ['update t set a = 1 where id = 2', 'UPDATE statements are not allowed'],
    ['SELECT 1; DROP TABLE users', 'DROP statements are not allowed'],
    ['TRUNCATE logs', 'TRUNCATE statements are not allowed'],
    ['CREATE TABLE x (a int)', 'CREATE statements are not allowed'],
    ['CALL do_something()', 'CALL statements are not allowed'],
    ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'DELETE is not allowed'],
    ['WITH x AS (SELECT 1) UPDATE t SET a = 1', 'UPDATE is not allowed'],
    ['EXPLAIN ANALYZE DELETE FROM t', 'DELETE is not allowed'],
    ['SELECT * FROM t FOR UPDATE', 'UPDATE is not allowed'],
    ['SELECT * INTO backup FROM t', 'SELECT … INTO is not allowed'],
    ['PRAGMA journal_mode = WAL', 'PRAGMA assignments are not allowed'],
  ])('refuses %p', (sql, reason) => {
    expect(findWriteStatement(sql)).toBe(reason);
  });

  it('allows nested subqueries', () => {
    expect(findWriteStatement('SELECT (SELECT 1) FROM t')).toBeNull();
  });
});

describe('read-only guards', () => {
  const readOnly = { options_json: JSON.stringify({ readOnly: true }) };
  const writable = { options_json: '{}' };

  it('only applies to read-only connections', () => {
    expect(() => assertReadOnlySql(writable, 'DELETE FROM t')).not.toThrow();
    expect(() => assertReadOnlySql(readOnly, 'SELECT 1')).not.toThrow();
    expect(() => assertReadOnlySql(readOnly, 'DELETE FROM t')).toThrow(ForbiddenException);
    expect(() => assertWritable(writable)).not.toThrow();
    expect(() => assertWritable(readOnly)).toThrow(ForbiddenException);
  });
});

describe('mergeOptions', () => {
  const ssh = {
    enabled: true,
    host: 'h',
    port: 22,
    username: 'u',
    authMethod: 'password' as const,
  };

  it('keeps fields that were not sent', () => {
    expect(mergeOptions({ ssh, readOnly: true, environment: 'production' }, { ssh: { ...ssh, port: 2222 } })).toEqual({
      ssh: { ...ssh, port: 2222 },
      readOnly: true,
      environment: 'production',
    });
  });

  it('clears the environment with null', () => {
    expect(mergeOptions({ environment: 'test' }, { environment: null, readOnly: false })).toEqual({
      environment: null,
      readOnly: false,
    });
  });
});
