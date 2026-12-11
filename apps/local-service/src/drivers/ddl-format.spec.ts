import { dedent, formatDdl } from './ddl-format';

describe('formatDdl', () => {
  it('re-indents Oracle DBMS_METADATA output with constraints', () => {
    const ddl = `
  CREATE TABLE "HR"."EMP"
   (\t"ID" NUMBER(6,0) NOT NULL ENABLE,
\t"NAME" VARCHAR2(20 CHAR) DEFAULT 'a;b',
\t CONSTRAINT "EMP_PK" PRIMARY KEY ("ID")
  USING INDEX  ENABLE,
\t CONSTRAINT "EMP_FK" FOREIGN KEY ("DEPT_ID")
\t  REFERENCES "HR"."DEPT" ("ID") ON DELETE CASCADE ENABLE
   ) ;

  CREATE INDEX "HR"."EMP_IX" ON "HR"."EMP" ("NAME")
  ;`;

    expect(formatDdl(ddl)).toBe(
      [
        'CREATE TABLE "HR"."EMP" (',
        '  "ID" NUMBER(6,0) NOT NULL ENABLE,',
        `  "NAME" VARCHAR2(20 CHAR) DEFAULT 'a;b',`,
        '  CONSTRAINT "EMP_PK" PRIMARY KEY ("ID") USING INDEX ENABLE,',
        '  CONSTRAINT "EMP_FK" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID") ON DELETE CASCADE ENABLE',
        ');',
        '',
        'CREATE INDEX "HR"."EMP_IX" ON "HR"."EMP" ("NAME");',
      ].join('\n'),
    );
  });

  it('re-indents IBM i GENERATE_SQL output and keeps trigger bodies as they are', () => {
    const ddl = [
      'CREATE OR REPLACE TABLE MYLIB.ORDERS ( ',
      '\tID INTEGER NOT NULL , ',
      '\tCUSTOMER_ID INTEGER NOT NULL , ',
      '\tCONSTRAINT MYLIB.ORDERS_PK PRIMARY KEY( ID ) )   ',
      '\t  ',
      '\tRCDFMT ORDERS     ; ',
      '  ',
      'ALTER TABLE MYLIB.ORDERS ',
      '\tADD CONSTRAINT MYLIB.ORDERS_FK ',
      '\tFOREIGN KEY( CUSTOMER_ID ) ',
      '\tREFERENCES MYLIB.CUSTOMERS ( ID ) ',
      '\tON DELETE NO ACTION ',
      '\tON UPDATE NO ACTION ; ',
      '',
      "LABEL ON COLUMN MYLIB.ORDERS ",
      "( ID IS 'Order id' , ",
      "\tCUSTOMER_ID IS 'Customer' ) ; ",
      '',
      'CREATE TRIGGER MYLIB.TRG AFTER INSERT ON MYLIB.ORDERS',
      'BEGIN ATOMIC',
      '  INSERT INTO X VALUES (1);',
      'END;',
    ].join('\n');

    expect(formatDdl(ddl)).toBe(
      [
        'CREATE OR REPLACE TABLE MYLIB.ORDERS (',
        '  ID INTEGER NOT NULL,',
        '  CUSTOMER_ID INTEGER NOT NULL,',
        '  CONSTRAINT MYLIB.ORDERS_PK PRIMARY KEY (ID)',
        ') RCDFMT ORDERS;',
        '',
        'ALTER TABLE MYLIB.ORDERS',
        '  ADD CONSTRAINT MYLIB.ORDERS_FK FOREIGN KEY (CUSTOMER_ID)',
        '  REFERENCES MYLIB.CUSTOMERS (ID)',
        '  ON DELETE NO ACTION',
        '  ON UPDATE NO ACTION;',
        '',
        'LABEL ON COLUMN MYLIB.ORDERS (',
        "  ID IS 'Order id',",
        "  CUSTOMER_ID IS 'Customer'",
        ');',
        '',
        'CREATE TRIGGER MYLIB.TRG AFTER INSERT ON MYLIB.ORDERS',
        'BEGIN ATOMIC',
        '  INSERT INTO X VALUES (1);',
        'END;',
      ].join('\n'),
    );
  });

  it('splits a one-line ClickHouse table into columns and clauses', () => {
    const ddl =
      "CREATE TABLE default.events (`id` UInt64, `name` String DEFAULT 'it\\'s, ok', `ts` DateTime CODEC(ZSTD(1))) " +
      'ENGINE = MergeTree ORDER BY (id, ts) SETTINGS index_granularity = 8192';

    expect(formatDdl(ddl, { backslashEscapes: true })).toBe(
      [
        'CREATE TABLE default.events (',
        '  `id` UInt64,',
        "  `name` String DEFAULT 'it\\'s, ok',",
        '  `ts` DateTime CODEC(ZSTD(1))',
        ')',
        'ENGINE = MergeTree',
        'ORDER BY (id, ts)',
        'SETTINGS index_granularity = 8192',
      ].join('\n'),
    );
  });

  it('keeps views, comments and CREATE TABLE AS queries unchanged apart from indentation', () => {
    const view = '  CREATE OR REPLACE FORCE VIEW "HR"."V" ("A") AS\n  select a,\n         b from t';
    expect(formatDdl(view)).toBe('CREATE OR REPLACE FORCE VIEW "HR"."V" ("A") AS\nselect a,\n       b from t');

    const commented = 'CREATE TABLE t (\n  a INT, -- the key\n  b INT\n);';
    expect(formatDdl(commented)).toBe(commented);

    const ctas = 'CREATE TABLE t AS (SELECT a, b FROM s) WITH DATA;';
    expect(formatDdl(ctas)).toBe(ctas);
  });

  it('leaves text with unbalanced quotes or parentheses as it is', () => {
    expect(formatDdl("CREATE TABLE t (a VARCHAR(10) DEFAULT 'x")).toBe("CREATE TABLE t (a VARCHAR(10) DEFAULT 'x");
    expect(formatDdl('')).toBe('');
    expect(dedent('\n\t\ta\n\t\t  b\n')).toBe('a\n  b');
  });
});
