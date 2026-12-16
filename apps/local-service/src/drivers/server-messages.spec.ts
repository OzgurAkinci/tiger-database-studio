import type { QueryResult } from '@tiger-database-studio/contracts';

import { mssqlInfoMessage } from './mssql.driver';
import { mysqlWarningMessage, warningCount } from './mysql.driver';
import { pgNoticeMessage } from './postgresql.driver';
import {
  attachMessages,
  MAX_SERVER_MESSAGES,
  messagesOf,
  ServerMessageCollector,
  withMessages,
} from './server-messages';

const result: QueryResult = {
  columns: [],
  rows: [],
  rowCount: 0,
  durationMs: 1,
  truncated: false,
  statementCount: 1,
};

describe('ServerMessageCollector', () => {
  it('keeps messages up to the limit and says when the output was cut', () => {
    const output = new ServerMessageCollector();
    for (let index = 0; index < MAX_SERVER_MESSAGES + 3; index++)
      output.add({ level: 'output', text: `line ${index}` });

    const list = output.list();
    expect(list).toHaveLength(MAX_SERVER_MESSAGES + 1);
    expect(list.at(-2)?.text).toBe(`line ${MAX_SERVER_MESSAGES - 1}`);
    expect(list.at(-1)).toMatchObject({
      level: 'warning',
      text: expect.stringContaining('cut'),
    });
    expect(output.room).toBe(0);
  });

  it('attaches messages to results and errors only when there are some', () => {
    expect(withMessages(result, [])).toBe(result);
    expect(
      withMessages(result, [{ level: 'output', text: 'x' }]).messages,
    ).toEqual([{ level: 'output', text: 'x' }]);

    const error = new Error('boom');
    attachMessages(error, []);
    expect(messagesOf(error)).toBeUndefined();
    attachMessages(error, [{ level: 'notice', text: 'before' }]);
    expect(messagesOf(error)).toEqual([{ level: 'notice', text: 'before' }]);
  });
});

describe('driver messages', () => {
  it('maps PostgreSQL notices', () => {
    expect(
      pgNoticeMessage({
        severity: 'NOTICE',
        code: '00000',
        message: 'count = 3',
        hint: 'check it',
        where: 'PL/pgSQL function f() line 4 at RAISE',
      }),
    ).toEqual({
      level: 'notice',
      text: 'count = 3\nHINT: check it',
      code: '00000',
      source: 'PL/pgSQL function f() line 4 at RAISE',
    });
    expect(pgNoticeMessage({ severity: 'WARNING', message: 'w' }).level).toBe(
      'warning',
    );
    expect(pgNoticeMessage({ severity: 'DEBUG1', message: 'd' }).level).toBe(
      'debug',
    );
  });

  it('maps SQL Server PRINT and informational messages', () => {
    expect(
      mssqlInfoMessage({
        number: 0,
        class: 0,
        message: 'hello',
        lineNumber: 2,
        procName: '',
      }),
    ).toEqual({
      level: 'output',
      text: 'hello',
      line: 2,
    });
    expect(
      mssqlInfoMessage({
        number: 5701,
        class: 0,
        message: "Changed database context to 'x'.",
      }),
    ).toEqual({
      level: 'info',
      text: "Changed database context to 'x'.",
      code: '5701',
    });
  });

  it('maps MySQL warnings and counts them from OK packets', () => {
    expect(warningCount({ affectedRows: 1, warningStatus: 2 })).toBe(2);
    expect(
      warningCount([{ affectedRows: 0, warningStatus: 1 }, [{ id: 1 }]]),
    ).toBe(1);
    expect(warningCount([{ id: 1, warningStatus: 5 }])).toBe(0);
    expect(
      mysqlWarningMessage({
        Level: 'Warning',
        Code: 1265,
        Message: 'Data truncated',
      }),
    ).toEqual({
      level: 'warning',
      text: 'Data truncated',
      code: '1265',
    });
    expect(
      mysqlWarningMessage({
        Level: 'Note',
        Code: 1051,
        Message: 'Unknown table',
      })?.level,
    ).toBe('notice');
    expect(
      mysqlWarningMessage({ Level: 'Error', Code: 1146, Message: 'missing' }),
    ).toBeNull();
  });
});
