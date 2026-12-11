import type { DatabaseColumn } from '@tiger-database-studio/contracts';

import type { ConnectionContextService } from '../connection-context.service';
import { mssqlDialect, oracleDialect, postgresDialect } from '../sql-dialects';
import { makeProfile } from '../test-helpers';
import type { TransactionSessionsService } from '../transaction-sessions.service';
import { buildBulkInsert, BulkInsertError } from './bulk-insert';
import { TableTransferService } from './table-transfer.service';

const column = (name: string, isPrimaryKey = false): DatabaseColumn => ({
  name,
  dataType: 'text',
  nullable: !isPrimaryKey,
  defaultValue: null,
  isPrimaryKey,
  isForeignKey: false,
  position: 1,
});

describe('buildBulkInsert', () => {
  const tableColumns = ['id', 'name', 'note'];

  it('builds multi-row parameterized INSERTs split by the parameter limit', () => {
    const rows = [
      [1, 'Ada'],
      [2, "O'Hara"],
      [3, null],
    ];
    const statements = buildBulkInsert(postgresDialect, 'public', 'users', tableColumns, ['id', 'name'], rows, {
      maxParameters: 4,
      maxRows: 1000,
    });

    expect(statements).toEqual([
      {
        sql: 'INSERT INTO "public"."users" ("id", "name") VALUES ($1, $2), ($3, $4)',
        parameters: [1, 'Ada', 2, "O'Hara"],
      },
      { sql: 'INSERT INTO "public"."users" ("id", "name") VALUES ($1, $2)', parameters: [3, null] },
    ]);
  });

  it('respects the row limit (SQL Server 1000 rows per VALUES)', () => {
    const rows = Array.from({ length: 1500 }, (_, index) => [index]);
    const statements = buildBulkInsert(mssqlDialect, 'dbo', 't', tableColumns, ['id'], rows, {
      maxParameters: 2000,
      maxRows: 1000,
    });
    expect(statements.map((statement) => statement.parameters.length)).toEqual([1000, 500]);
    expect(statements[1].sql).toMatch(/^INSERT INTO \[dbo\]\.\[t\] \(\[id\]\) VALUES \(@p1\), \(@p2\)/);
  });

  it('uses SELECT … FROM DUAL UNION ALL on Oracle', () => {
    const [statement] = buildBulkInsert(oracleDialect, 'HR', 'T', ['A', 'B'], ['A', 'B'], [[1, 2], [3, 4]], {
      maxParameters: 1000,
      maxRows: 100,
    });
    expect(statement.sql).toBe(
      'INSERT INTO "HR"."T" ("A", "B") SELECT :1, :2 FROM DUAL UNION ALL SELECT :3, :4 FROM DUAL',
    );
  });

  it('rejects unknown, duplicate columns and ragged rows', () => {
    const limits = { maxParameters: 100, maxRows: 100 };
    expect(() => buildBulkInsert(postgresDialect, 's', 't', tableColumns, ['nope'], [[1]], limits)).toThrow(
      BulkInsertError,
    );
    expect(() => buildBulkInsert(postgresDialect, 's', 't', tableColumns, ['id', 'id'], [[1, 1]], limits)).toThrow(
      /only be mapped once/,
    );
    expect(() => buildBulkInsert(postgresDialect, 's', 't', tableColumns, ['id', 'name'], [[1]], limits)).toThrow(
      /Row 1 has 1 values/,
    );
  });
});

describe('TableTransferService', () => {
  function serviceWith(columns: DatabaseColumn[], pages: Array<Record<string, unknown>[]>, options = {}) {
    const driver = {
      dialect: postgresDialect,
      getColumns: async () => columns,
      executeQuery: jest.fn(async (..._args: unknown[]) => {
        const rows = pages.shift() ?? [];
        return { columns: Object.keys(rows[0] ?? {}), rows, rowCount: rows.length, durationMs: 1, truncated: false, statementCount: 1 };
      }),
      executeInTransaction: jest.fn(async () => [1]),
      openSession: async () => ({}),
    };
    const context = {
      resolve: async () => ({ connection: makeProfile({ type: 'postgresql', ...options }), password: null, driver }),
    } as unknown as ConnectionContextService;
    const execute = jest.fn(async () => ({}));
    const sessions = { execute } as unknown as TransactionSessionsService;
    return { service: new TableTransferService(context, sessions), driver, execute };
  }

  it('pages a table by its primary key (keyset)', async () => {
    const { service, driver } = serviceWith(
      [column('a', true), column('b', true), column('c')],
      [[{ a: 1, b: 'x', c: 'one' }, { a: 2, b: 'y', c: 'two' }]],
    );

    const page = await service.exportPage('c1', { schema: 'public', table: 't', limit: 2, after: [1, 'z'] });

    expect(page.keyset).toBe(true);
    expect(page.next).toEqual({ after: [2, 'y'] });
    expect(driver.executeQuery).toHaveBeenCalledWith(
      expect.anything(),
      null,
      'SELECT * FROM "public"."t" WHERE ("a" > $1) OR ("a" = $2 AND "b" > $3) ORDER BY "a", "b" LIMIT 2 OFFSET 0',
      [1, 1, 'z'],
      expect.objectContaining({ maxRows: 2 }),
    );
  });

  it('falls back to OFFSET paging without a primary key and stops on a short page', async () => {
    const { service, driver } = serviceWith([column('a')], [[{ a: 1 }]]);
    const page = await service.exportPage('c1', { schema: 'public', table: 't', limit: 2, offset: 4 });
    expect(page).toMatchObject({ keyset: false, next: null });
    expect(driver.executeQuery.mock.calls[0][2]).toBe('SELECT * FROM "public"."t" LIMIT 2 OFFSET 4');
  });

  it('exports a single SELECT and refuses writes or scripts', async () => {
    const { service, driver } = serviceWith([], [[{ n: 1 }, { n: 2 }]]);
    const page = await service.exportPage('c1', { sql: 'select n from t order by n;', limit: 2 });
    expect(page.next).toEqual({ offset: 2 });
    expect(driver.executeQuery.mock.calls[0][2]).toBe(
      'SELECT * FROM (select n from t order by n) tiger_export LIMIT 2 OFFSET 0',
    );

    await expect(service.exportPage('c1', { sql: 'delete from t', limit: 2 })).rejects.toThrow(/Only a SELECT/);
    await expect(service.exportPage('c1', { sql: 'select 1; select 2', limit: 2 })).rejects.toThrow(/single SELECT/);
  });

  it('imports in one transaction, or through a manual transaction session', async () => {
    const { service, driver, execute } = serviceWith([column('id', true), column('name')], []);

    await expect(
      service.importRows('c1', 'public', 't', { columns: ['id', 'name'], rows: [[1, 'a'], [2, 'b']] }),
    ).resolves.toMatchObject({ inserted: 2 });
    expect(driver.executeInTransaction).toHaveBeenCalledTimes(1);

    await service.importRows('c1', 'public', 't', {
      columns: ['id'],
      rows: [[3]],
      sessionId: '00000000-0000-4000-8000-000000000009',
    });
    expect(execute).toHaveBeenCalledTimes(1);

    await expect(
      service.importRows('c1', 'public', 't', { columns: ['id'], rows: [[{ evil: true } as never]] }),
    ).rejects.toThrow(/text, numbers/);
  });

  it('refuses to import into a read-only connection', async () => {
    const { service } = serviceWith([column('id')], [], { options_json: '{"readOnly":true}' });
    await expect(service.importRows('c1', 'public', 't', { columns: ['id'], rows: [[1]] })).rejects.toThrow(
      /read-only/,
    );
  });
});
