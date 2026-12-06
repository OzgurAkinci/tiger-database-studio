import {
  isBulkDml,
  isTransactionControl,
  needsAutocommit,
  terminated,
} from './script-statements';

describe('script statement classification', () => {
  it('detects transaction control but not PL/SQL or T-SQL blocks', () => {
    for (const sql of [
      'BEGIN;',
      'begin transaction',
      'BEGIN TRAN',
      'COMMIT',
      'ROLLBACK;',
      'END;',
      'START TRANSACTION',
      '-- x\nSAVEPOINT a',
    ]) {
      expect(isTransactionControl(sql)).toBe(true);
    }
    for (const sql of [
      'BEGIN NULL; END;',
      'BEGIN TRY SELECT 1; END TRY',
      'SELECT 1',
      'END_DATE',
    ]) {
      expect(isTransactionControl(sql)).toBe(false);
    }
  });

  it('finds statements that cannot run in a transaction', () => {
    expect(needsAutocommit('postgresql', 'VACUUM ANALYZE t')).toBe(true);
    expect(
      needsAutocommit('postgresql', 'CREATE INDEX CONCURRENTLY i ON t (a)'),
    ).toBe(true);
    expect(needsAutocommit('postgresql', 'CREATE INDEX i ON t (a)')).toBe(
      false,
    );
    expect(needsAutocommit('sqlite', 'vacuum')).toBe(true);
    expect(needsAutocommit('mysql', 'VACUUM')).toBe(false);
  });

  it('groups only data-changing statements', () => {
    expect(isBulkDml('INSERT INTO t VALUES (1)')).toBe(true);
    expect(isBulkDml('/* c */ delete from t')).toBe(true);
    expect(isBulkDml('SELECT 1')).toBe(false);
    expect(isBulkDml('CREATE TABLE t (a int)')).toBe(false);
  });

  it('terminates statements for grouping', () => {
    expect(terminated('SELECT 1')).toBe('SELECT 1;');
    expect(terminated('SELECT 1;')).toBe('SELECT 1;');
  });
});
