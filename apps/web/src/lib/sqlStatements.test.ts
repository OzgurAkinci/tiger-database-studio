import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DatabaseType } from '@tiger-database-studio/contracts';

import { splitStatements } from './sqlStatements.ts';

const split = (sql: string, type: DatabaseType | null = null) =>
  splitStatements(sql, type).map(({ from, to }) => sql.slice(from, to));

describe('splitStatements', () => {
  it('splits on semicolons outside strings and comments', () => {
    assert.deepEqual(split("SELECT 'a;b';\n-- c; d\nSELECT 2 /* ; */;  SELECT 3"), [
      "SELECT 'a;b';",
      'SELECT 2 /* ; */;',
      'SELECT 3',
    ]);
  });

  it('skips empty statements and leading comments', () => {
    const sql = ';;\n-- header\n  INSERT INTO t VALUES (1);\n;\n';
    const ranges = splitStatements(sql, 'postgresql');
    assert.equal(ranges.length, 1);
    assert.equal(sql.slice(ranges[0].from, ranges[0].to), 'INSERT INTO t VALUES (1);');
  });

  it('keeps PostgreSQL dollar-quoted bodies and BEGIN ATOMIC together', () => {
    const fn = 'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;';
    const atomic = 'CREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;';
    assert.deepEqual(split(`${fn}\n${atomic}\nBEGIN;\nSELECT 1;\nCOMMIT;`, 'postgresql'), [
      fn,
      atomic,
      'BEGIN;',
      'SELECT 1;',
      'COMMIT;',
    ]);
  });

  it('keeps SQLite trigger bodies together', () => {
    const trigger = 'CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); UPDATE c SET x = 1; END;';
    assert.deepEqual(split(`${trigger}\nBEGIN TRANSACTION;\nEND;`, 'sqlite'), [
      trigger,
      'BEGIN TRANSACTION;',
      'END;',
    ]);
  });

  it('handles MySQL DELIMITER and nested blocks', () => {
    const sql = [
      'DROP PROCEDURE IF EXISTS p;',
      'DELIMITER $$',
      'CREATE PROCEDURE p() BEGIN',
      '  IF 1 THEN SELECT 1; END IF;',
      '  CASE WHEN 1 THEN SELECT 2; END CASE;',
      'END$$',
      'DELIMITER ;',
      'CALL p();',
    ].join('\n');
    assert.deepEqual(split(sql, 'mysql'), [
      'DROP PROCEDURE IF EXISTS p;',
      'CREATE PROCEDURE p() BEGIN\n  IF 1 THEN SELECT 1; END IF;\n  CASE WHEN 1 THEN SELECT 2; END CASE;\nEND',
      'CALL p();',
    ]);
    // The block is not split even without DELIMITER.
    assert.equal(split('CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END; CALL p();', 'mysql').length, 2);
  });

  it('handles SQL Server GO batches and IF … BEGIN … END', () => {
    const sql = [
      "IF OBJECT_ID('t') IS NOT NULL BEGIN DROP TABLE t; PRINT 'x'; END;",
      'GO',
      'CREATE PROCEDURE p AS',
      'SET NOCOUNT ON;',
      'SELECT 1;',
      'go 2',
      'BEGIN TRAN; UPDATE t SET a = 1; COMMIT;',
    ].join('\n');
    assert.deepEqual(split(sql, 'mssql'), [
      "IF OBJECT_ID('t') IS NOT NULL BEGIN DROP TABLE t; PRINT 'x'; END;",
      'CREATE PROCEDURE p AS\nSET NOCOUNT ON;\nSELECT 1;',
      'BEGIN TRAN;',
      'UPDATE t SET a = 1;',
      'COMMIT;',
    ]);
  });

  it('ends Oracle PL/SQL blocks at the slash line', () => {
    const sql = [
      'CREATE OR REPLACE PACKAGE BODY pk AS',
      '  PROCEDURE a IS BEGIN NULL; END a;',
      'END pk;',
      '/',
      'SELECT 1 FROM dual;',
      'SELECT 10',
      '/ 2 FROM dual;',
    ].join('\n');
    assert.deepEqual(split(sql, 'oracle'), [
      'CREATE OR REPLACE PACKAGE BODY pk AS\n  PROCEDURE a IS BEGIN NULL; END a;\nEND pk;',
      'SELECT 1 FROM dual;',
      'SELECT 10\n/ 2 FROM dual;',
    ]);
  });

  it('ends Oracle blocks after BEGIN … END when the script has no slash lines', () => {
    const sql = 'CREATE PROCEDURE p IS x NUMBER; BEGIN x := 1; END;\nSELECT 1 FROM dual;';
    assert.deepEqual(split(sql, 'oracle'), [
      'CREATE PROCEDURE p IS x NUMBER; BEGIN x := 1; END;',
      'SELECT 1 FROM dual;',
    ]);
  });
});
