
import { buildSequenceDdl, buildTableDdl } from './ddl-builders';
import { postgresDialect } from './sql-dialects';

describe('ddl-builders', () => {
  it('builds a table with keys, foreign keys and indexes', () => {
    const column = { defaultValue: null, isForeignKey: false, position: 1 };
    const ddl = buildTableDdl(postgresDialect, 'shop', 'orders', {
      columns: [
        { ...column, name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
        { ...column, name: 'customer_id', dataType: 'integer', nullable: true, isPrimaryKey: false },
      ],
      indexes: [
        { name: 'orders_pkey', columns: ['id'], unique: true, primary: true },
        { name: 'orders_customer_idx', columns: ['customer_id'], unique: false, primary: false },
      ],
      foreignKeys: [
        {
          name: 'orders_customer_fk',
          table: 'orders',
          columns: ['customer_id'],
          referencedSchema: 'shop',
          referencedTable: 'customers',
          referencedColumns: ['id'],
        },
      ],
    });

    expect(ddl).toBe(
      [
        'CREATE TABLE "shop"."orders" (',
        '  "id" integer NOT NULL,',
        '  "customer_id" integer,',
        '  CONSTRAINT "orders_pkey" PRIMARY KEY ("id"),',
        '  CONSTRAINT "orders_customer_fk" FOREIGN KEY ("customer_id") REFERENCES "shop"."customers" ("id")',
        ');',
        '',
        'CREATE INDEX "orders_customer_idx" ON "shop"."orders" ("customer_id");',
      ].join('\n'),
    );
  });

  it('builds a sequence and leaves out missing clauses', () => {
    expect(
      buildSequenceDdl(postgresDialect, 'shop', 'order_seq', {
        dataType: 'bigint',
        start: 1,
        increment: 1,
        cache: 1,
        cycle: false,
      }),
    ).toBe(
      [
        'CREATE SEQUENCE "shop"."order_seq"',
        '  AS bigint',
        '  START WITH 1',
        '  INCREMENT BY 1',
        '  NO CACHE',
        '  NO CYCLE;',
      ].join('\n'),
    );
  });
});
