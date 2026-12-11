import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { DatabaseColumn, DatabaseTable, DatabaseType } from '@tiger-database-studio/contracts';

import { MetadataCache } from './metadata.ts';
import { sqlCompletionSource, type SqlCompletionEnv } from './source.ts';

const column = (name: string, dataType = 'INTEGER', isPrimaryKey = false): DatabaseColumn => ({
  name,
  dataType,
  nullable: true,
  defaultValue: null,
  isPrimaryKey,
  isForeignKey: false,
  position: 0,
});

/** Sample data: RU920B (IBM i, uppercase) and public/sales (PostgreSQL). */
const DATA: Record<string, Record<string, { type: DatabaseTable['type']; columns: DatabaseColumn[] }>> = {
  RU920B: {
    CUSTOMERS: { type: 'table', columns: [column('ID', 'INTEGER', true), column('NAME', 'VARCHAR(50)')] },
    ORDERS: { type: 'table', columns: [column('ID', 'INTEGER', true), column('CUSTOMER_ID')] },
    'Mixed Case': { type: 'view', columns: [column('Total Amount', 'DECIMAL(9,2)')] },
  },
  public: {
    users: { type: 'table', columns: [column('id', 'int4', true), column('email', 'text'), column('Order', 'text')] },
  },
  sales: {
    orders: { type: 'table', columns: [column('id', 'int4', true), column('user_id', 'int4')] },
  },
};

function fakeCache() {
  const calls: string[] = [];
  const cache = new MetadataCache({
    schemas: async () => {
      calls.push('schemas');
      return Object.keys(DATA);
    },
    tables: async (schema) => {
      calls.push(`tables:${schema}`);
      return Object.entries(DATA[schema] ?? {}).map(([name, table]) => ({ name, schema, type: table.type }));
    },
    columns: async (schema, table) => {
      calls.push(`columns:${schema}.${table}`);
      return DATA[schema]?.[table]?.columns ?? [];
    },
  });
  return { cache, calls };
}

async function complete(
  sqlWithCursor: string,
  options: { type?: DatabaseType; defaults?: string[]; explicit?: boolean; cache?: MetadataCache } = {},
): Promise<CompletionResult | null> {
  const pos = sqlWithCursor.indexOf('|');
  const sql = sqlWithCursor.slice(0, pos) + sqlWithCursor.slice(pos + 1);
  const env: SqlCompletionEnv = {
    databaseType: options.type ?? 'db2i',
    metadata: options.cache ?? fakeCache().cache,
    defaultSchemas: options.defaults ?? ['RU920B'],
  };

  const context = {
    state: { doc: { toString: () => sql } },
    pos,
    explicit: options.explicit ?? false,
    aborted: false,
  } as unknown as CompletionContext;

  return (await sqlCompletionSource(() => env)(context)) as CompletionResult | null;
}

const labels = (result: CompletionResult | null) => result?.options.map((option) => option.label) ?? [];
const option = (result: CompletionResult | null, label: string) =>
  result?.options.find((entry) => entry.label === label);

describe('sqlCompletionSource', () => {
  it('lists the tables of a schema after "schema."', async () => {
    const result = await complete('SELECT * FROM RU920B.|');
    assert.deepEqual(labels(result), ['CUSTOMERS', 'ORDERS', 'Mixed Case']);
    assert.equal(option(result, 'Mixed Case')?.apply, '"Mixed Case"');
    assert.equal(option(result, 'Mixed Case')?.type, 'interface');
    assert.equal(result?.from, 'SELECT * FROM RU920B.'.length);
  });

  it('matches the schema case-insensitively when it was typed unquoted', async () => {
    assert.deepEqual(labels(await complete('SELECT * FROM ru920b.cu|')), ['CUSTOMERS', 'ORDERS', 'Mixed Case']);
  });

  it('offers tables of the default schema and schema names after FROM', async () => {
    const result = await complete('SELECT * FROM cu|');
    assert.ok(labels(result).includes('CUSTOMERS'));
    assert.ok(labels(result).includes('RU920B'));
    assert.equal(option(result, 'RU920B')?.type, 'namespace');
    assert.ok((option(result, 'CUSTOMERS')?.boost ?? 0) > (option(result, 'RU920B')?.boost ?? 0));
  });

  it('offers the columns of the tables in FROM inside the SELECT list', async () => {
    const result = await complete('SELECT na| FROM RU920B.CUSTOMERS c JOIN ORDERS o ON o.CUSTOMER_ID = c.ID');
    const names = labels(result);
    assert.ok(names.includes('NAME'));
    assert.ok(names.includes('CUSTOMER_ID'));
    assert.ok(names.includes('c') && names.includes('o'), 'aliases are offered too');
    assert.equal(option(result, 'NAME')?.detail, 'VARCHAR(50)');
    assert.equal(option(result, 'NAME')?.info, 'c');
  });

  it('offers only the alias’s columns after "alias."', async () => {
    const result = await complete('SELECT o.| FROM RU920B.CUSTOMERS c JOIN ORDERS o ON 1 = 1');
    assert.deepEqual(labels(result), ['ID', 'CUSTOMER_ID']);
    assert.equal(option(result, 'ID')?.detail, 'INTEGER · PK');
  });

  it('works in WHERE, ON and correlated subqueries', async () => {
    assert.ok(labels(await complete('SELECT * FROM CUSTOMERS WHERE na|')).includes('NAME'));
    const subquery = await complete(
      'SELECT * FROM CUSTOMERS c WHERE EXISTS (SELECT 1 FROM ORDERS o WHERE o.CUSTOMER_ID = c.|)',
    );
    assert.deepEqual(labels(subquery), ['ID', 'NAME']);
  });

  it('completes "schema.table." with columns', async () => {
    assert.deepEqual(labels(await complete('SELECT RU920B.ORDERS.| FROM RU920B.ORDERS')), ['ID', 'CUSTOMER_ID']);
  });

  it('completes the INSERT column list', async () => {
    assert.deepEqual(labels(await complete('INSERT INTO RU920B.ORDERS (|')), ['ID', 'CUSTOMER_ID']);
  });

  it('knows CTE and derived-table columns', async () => {
    assert.deepEqual(
      labels(await complete('WITH big AS (SELECT ID, NAME AS FULL_NAME FROM CUSTOMERS) SELECT b.| FROM big b')),
      ['ID', 'FULL_NAME'],
    );
    assert.deepEqual(
      labels(await complete('SELECT d.| FROM (SELECT ID AS X, COUNT(*) AS N FROM ORDERS GROUP BY ID) d')),
      ['X', 'N'],
    );
  });

  it('quotes names that need it for the dialect', async () => {
    // PostgreSQL folds to lowercase: uppercase and reserved names are quoted.
    const result = await complete('SELECT u.| FROM users u', { type: 'postgresql', defaults: [] });
    assert.deepEqual(labels(result), ['id', 'email', 'Order']);
    assert.equal(option(result, 'email')?.apply, undefined);
    assert.equal(option(result, 'Order')?.apply, '"Order"');

    // If typing started with a quote, the label and insertion are quoted.
    const quoted = await complete('SELECT * FROM RU920B."Mi|');
    assert.equal(option(quoted, '"Mixed Case"')?.apply, '"Mixed Case"');
    assert.equal(quoted?.from, 'SELECT * FROM RU920B.'.length);
  });

  it('finds unqualified tables in built-in default schemas (PostgreSQL public)', async () => {
    assert.deepEqual(labels(await complete('SELECT us| FROM users', { type: 'postgresql', defaults: [] })).slice(0, 3), [
      'id',
      'email',
      'Order',
    ]);
  });

  it('stays out of the way where no name is expected', async () => {
    assert.equal(await complete('SELECT * FROM CUSTOMERS c |'), null);
    assert.equal(await complete('SELECT NAME AS |'), null);
    assert.equal(await complete("SELECT 'RU920B.|'"), null);
    assert.equal(await complete('SELECT * FROM |'), null, 'nothing typed and not explicit');
    assert.ok(await complete('SELECT * FROM |', { explicit: true }));
  });

  it('loads each schema, table list and column list once', async () => {
    const { cache, calls } = fakeCache();
    await complete('SELECT c.| FROM RU920B.CUSTOMERS c', { cache });
    await complete('SELECT c.N| FROM RU920B.CUSTOMERS c', { cache });
    await complete('SELECT * FROM RU920B.|', { cache });
    assert.deepEqual(calls.sort(), ['columns:RU920B.CUSTOMERS', 'schemas', 'tables:RU920B']);
  });
});
