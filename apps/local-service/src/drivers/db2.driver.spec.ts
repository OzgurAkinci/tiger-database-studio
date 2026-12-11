import { Db2Driver, db2JdbcConfig } from './db2.driver';
import type { JdbcBridge } from './jdbc/jdbc-bridge';
import { makeProfile } from './test-helpers';

const profile = (overrides = {}) =>
  makeProfile({
    type: 'db2',
    host: 'db2.example.com',
    port: 50000,
    database: 'SAMPLE',
    username: 'db2inst1',
    ssl_mode: 'prefer',
    ...overrides,
  });

type Rows = Array<Record<string, unknown>>;

/** Fake bridge: answers each catalog query by the first matching SQL fragment. */
function fakeBridge(answers: Array<[RegExp, Rows]>) {
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const bridge = {
    open: async (payload: Record<string, unknown>) => {
      calls.push({ op: 'open', payload });
      return { handle: 'h1' };
    },
    query: async (payload: { sql: string }) => {
      calls.push({ op: 'query', payload });
      const rows = answers.find(([pattern]) => pattern.test(payload.sql))?.[1] ?? [];
      return { columns: Object.keys(rows[0] ?? {}), rows, truncated: false, affected: 0, statementCount: 1 };
    },
    close: async () => ({}),
    stop: () => undefined,
  };
  return { bridge: bridge as unknown as JdbcBridge, calls };
}

const jars = { jars: ['/drivers/db2/jcc-11.5.9.0.jar'], driverClass: null };

describe('Db2 for LUW support', () => {
  it('builds the JCC URL and connection properties', () => {
    expect(db2JdbcConfig(profile())).toEqual({
      url: 'jdbc:db2://db2.example.com:50000/SAMPLE',
      driverClass: 'com.ibm.db2.jcc.DB2Driver',
      properties: expect.objectContaining({
        retrieveMessagesFromServerOnGetMessage: 'true',
        sslConnection: 'false',
      }),
    });

    expect(db2JdbcConfig(profile({ port: 50001, ssl_mode: 'require' }))).toMatchObject({
      url: 'jdbc:db2://db2.example.com:50001/SAMPLE',
      properties: { sslConnection: 'true' },
    });
  });

  it('rejects a missing database name and IBM i ports with a clear message', () => {
    expect(() => db2JdbcConfig(profile({ database: ' ' }))).toThrow(/database name is required/);
    expect(() => db2JdbcConfig(profile({ port: 8471 }))).toThrow(/IBM i/);
  });

  it('opens the connection with the driver from Drivers and reads tables from SYSCAT', async () => {
    const { bridge, calls } = fakeBridge([
      [/SYSCAT\.TABLES/, [{ name: 'ORDERS', type: 'T' }, { name: 'ORDER_VIEW', type: 'V' }]],
    ]);
    const driver = new Db2Driver(bridge, jars);

    await expect(driver.getTables(profile(), 'secret', 'APP')).resolves.toEqual([
      { name: 'ORDERS', schema: 'APP', type: 'table' },
      { name: 'ORDER_VIEW', schema: 'APP', type: 'view' },
    ]);

    expect(calls[0]).toMatchObject({
      op: 'open',
      payload: {
        url: 'jdbc:db2://db2.example.com:50000/SAMPLE',
        driverClass: 'com.ibm.db2.jcc.DB2Driver',
        jars: jars.jars,
        user: 'db2inst1',
        password: 'secret',
      },
    });
  });

  it('builds table DDL with identity, keys, foreign key rules, indexes and comments', async () => {
    const { bridge } = fakeBridge([
      [/FROM SYSCAT\.TABLES WHERE TABSCHEMA = \? AND TABNAME = \?$/, [{ type: 'T', remarks: 'Orders' }]],
      [/SYSCAT\.COLIDENTATTRIBUTES/, [{ name: 'ID', start: 1, increment: 1, cache: 20, cycle: 'N' }]],
      [
        /c\.ROWCHANGETIMESTAMP/,
        [
          { name: 'ID', dataType: 'INTEGER', nullable: 'N', defaultValue: null, identity: 'Y', generated: 'A', rowChange: 'N', expression: null, remarks: null },
          { name: 'CUSTOMER_ID', dataType: 'INTEGER', nullable: 'N', defaultValue: null, identity: 'N', generated: ' ', rowChange: 'N', expression: null, remarks: "Customer's id" },
          { name: 'AMOUNT', dataType: 'DECIMAL(11,2)', nullable: 'Y', defaultValue: '0', identity: 'N', generated: ' ', rowChange: 'N', expression: null, remarks: null },
        ],
      ],
      [/SYSCAT\.TABCONST/, [{ name: 'ORDERS_PK', type: 'P', column: 'ID' }]],
      [/SYSCAT\.CHECKS/, [{ name: 'AMOUNT_POSITIVE', text: 'AMOUNT >= 0' }]],
      [
        /SYSCAT\.REFERENCES/,
        [
          {
            name: 'ORDERS_FK', table: 'ORDERS', column: 'CUSTOMER_ID', referencedSchema: 'APP',
            referencedTable: 'CUSTOMERS', referencedColumn: 'ID', deleteRule: 'C', updateRule: 'A',
          },
        ],
      ],
      [
        /SYSCAT\.INDEXCOLUSE/,
        [
          { schema: 'APP', name: 'ORDERS_IX', unique: 'D', column: 'CUSTOMER_ID', order: 'A' },
          { schema: 'APP', name: 'ORDERS_IX', unique: 'D', column: 'AMOUNT', order: 'D' },
        ],
      ],
    ]);
    const driver = new Db2Driver(bridge, jars);

    await expect(driver.getTableDdl(profile(), 'secret', 'APP', 'ORDERS')).resolves.toBe(
      [
        'CREATE TABLE "APP"."ORDERS" (',
        '  "ID" INTEGER GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 1 CACHE 20) NOT NULL,',
        '  "CUSTOMER_ID" INTEGER NOT NULL,',
        '  "AMOUNT" DECIMAL(11,2) DEFAULT 0,',
        '  CONSTRAINT "ORDERS_PK" PRIMARY KEY ("ID"),',
        '  CONSTRAINT "AMOUNT_POSITIVE" CHECK (AMOUNT >= 0),',
        '  CONSTRAINT "ORDERS_FK" FOREIGN KEY ("CUSTOMER_ID") REFERENCES "APP"."CUSTOMERS" ("ID") ON DELETE CASCADE',
        ');',
        '',
        'CREATE INDEX "APP"."ORDERS_IX" ON "APP"."ORDERS" ("CUSTOMER_ID", "AMOUNT" DESC);',
        '',
        `COMMENT ON TABLE "APP"."ORDERS" IS 'Orders';`,
        `COMMENT ON COLUMN "APP"."ORDERS"."CUSTOMER_ID" IS 'Customer''s id';`,
      ].join('\n'),
    );
  });
});
