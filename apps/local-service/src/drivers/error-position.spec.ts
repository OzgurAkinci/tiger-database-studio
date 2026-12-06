import { errorPosition } from './error-position';

describe('errorPosition', () => {
  it('reads PostgreSQL positions', () => {
    expect(errorPosition({ message: 'syntax error', position: '8' }, 'SELECT FORM t')).toEqual({ offset: 7 });
  });

  it('adds the statement start for Oracle offsets', () => {
    const sql = 'SELECT 1 FROM dual;\nSELEC 2 FROM dual';
    const error = { message: 'ORA-00900: invalid SQL statement', offset: 0, statement: 'SELEC 2 FROM dual' };
    expect(errorPosition(error, sql)).toEqual({ offset: sql.indexOf('SELEC 2') });
  });

  it('reads MySQL near text and line', () => {
    const error = { message: "You have an error in your SQL syntax; check the manual … near 'FORM t' at line 2" };
    expect(errorPosition(error, 'SELECT 1\nSELECT a FORM t')).toEqual({ line: 2, near: 'FORM t' });
  });

  it('reads SQLite near text', () => {
    expect(errorPosition({ message: 'near "FORM": syntax error' }, 'SELECT a FORM t')).toEqual({ near: 'FORM' });
  });

  it('reads SQL Server line numbers', () => {
    expect(errorPosition({ message: "Incorrect syntax near 'FORM'.", lineNumber: 3 }, 'x')).toEqual({ line: 3 });
  });

  it('returns null without position details', () => {
    expect(errorPosition(new Error('boom'), 'x')).toBeNull();
    expect(errorPosition({ message: 'x', offset: 4 }, 'x')).toBeNull();
  });
});
