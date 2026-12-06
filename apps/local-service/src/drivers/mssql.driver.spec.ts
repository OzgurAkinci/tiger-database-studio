import sql from 'mssql';
import type { IRecordSet } from 'mssql';

import { naiveDates, recordsetColumns, showplanToNodes } from './mssql.driver';
import { mssqlDialect, renderStatement } from './sql-dialects';
import { buildTableDataQuery } from './table-data/table-data-query';

describe('MssqlDriver helpers', () => {
  it('orders recordset columns by their index', () => {
    const recordset = Object.assign([], {
      columns: {
        b: { index: 1, name: 'b' },
        a: { index: 0, name: 'a' },
      },
    }) as unknown as IRecordSet<Record<string, unknown>>;

    expect(recordsetColumns(recordset)).toEqual(['a', 'b']);
    expect(recordsetColumns(undefined)).toEqual([]);
  });

  it('builds a plan tree from SHOWPLAN_ALL rows', () => {
    const nodes = showplanToNodes([
      { NodeId: 1, Parent: 0, PhysicalOp: null, LogicalOp: null, Argument: null, StmtText: 'SELECT * FROM t WHERE id = 1', EstimateRows: 1, TotalSubtreeCost: 0.0032, Type: 'SELECT' },
      { NodeId: 2, Parent: 1, PhysicalOp: 'Clustered Index Seek', LogicalOp: 'Clustered Index Seek', Argument: 'OBJECT:([db].[dbo].[t].[PK_t])', StmtText: '', EstimateRows: 1, TotalSubtreeCost: 0.0032, Type: 'PLAN_ROW' },
    ]);

    expect(nodes).toHaveLength(1);
    expect(nodes[0].label).toContain('SELECT * FROM t');
    expect(nodes[0].children[0]).toMatchObject({
      label: 'Clustered Index Seek',
      detail: 'OBJECT:([db].[dbo].[t].[PK_t])',
      cost: 0.0032,
    });
  });

  it('pages with OFFSET/FETCH and a stable ORDER BY', () => {
    const query = buildTableDataQuery(mssqlDialect, {
      schema: 'dbo',
      table: 'users',
      limit: 10,
      offset: 20,
      filters: [{ column: 'name', operator: 'contains', value: 'ali' }],
    });

    expect(query.dataSql).toBe(
      "SELECT * FROM [dbo].[users] WHERE CAST([name] AS NVARCHAR(MAX)) LIKE @p1 ESCAPE '!' ORDER BY (SELECT NULL) OFFSET 20 ROWS FETCH NEXT 11 ROWS ONLY",
    );
    expect(renderStatement(mssqlDialect, 'UPDATE t SET a = @p1 WHERE id = @p2', ['Çay', 3])).toBe(
      "UPDATE t SET a = N'Çay' WHERE id = 3",
    );
  });
});

describe('SQL Server dates without a time zone', () => {
  it('returns the stored value as ISO text instead of a shifted instant', () => {
    const rows = [
      {
        d: new Date(Date.UTC(2000, 0, 2)),
        dt: new Date(Date.UTC(2024, 4, 6, 9, 5, 7, 120)),
        dt0: new Date(Date.UTC(2024, 4, 6, 23, 0, 0)),
        t: new Date(Date.UTC(1970, 0, 1, 13, 45, 0)),
        off: new Date(Date.UTC(2024, 0, 1)),
        n: null,
      },
    ];
    const recordset = Object.assign(rows, {
      columns: {
        d: { name: 'd', index: 0, type: sql.Date },
        dt: { name: 'dt', index: 1, type: sql.DateTime2 },
        dt0: { name: 'dt0', index: 2, type: sql.DateTime },
        t: { name: 't', index: 3, type: sql.Time },
        off: { name: 'off', index: 4, type: sql.DateTimeOffset },
        n: { name: 'n', index: 5, type: sql.Date },
      },
    }) as unknown as Parameters<typeof naiveDates>[0];

    naiveDates(recordset);

    expect(rows[0]).toEqual({
      d: '2000-01-02',
      dt: '2024-05-06T09:05:07.120',
      dt0: '2024-05-06T23:00:00',
      t: '13:45:00',
      off: new Date(Date.UTC(2024, 0, 1)),
      n: null,
    });
  });
});
