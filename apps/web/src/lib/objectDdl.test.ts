import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createIndexSql,
  createSequenceSql,
  dropIndexSql,
  dropSequenceSql,
  findDuplicateIndex,
  normalizeObjectName,
  rebuildIndexSql,
  restartSequenceSql,
  suggestIndexName,
  validateObjectName,
  validateSequence,
} from './objectDdl.ts';

const columns = [
  { name: 'customer_id', descending: false },
  { name: 'created_at', descending: true },
];

describe('index DDL', () => {
  it('builds mongosh commands for MongoDB indexes', () => {
    assert.equal(
      createIndexSql('mongodb', { schema: 'shop', table: 'orders', name: 'ix_orders', columns, unique: true }),
      'db.getSiblingDB("shop").getCollection("orders").createIndex({ "customer_id": 1, "created_at": -1 }, { name: "ix_orders", unique: true });',
    );
    assert.equal(
      dropIndexSql('mongodb', { schema: 'shop', name: 'ix_orders', table: 'orders' }),
      'db.getSiblingDB("shop").getCollection("orders").dropIndex("ix_orders");',
    );
    assert.equal(rebuildIndexSql('mongodb', { schema: 'shop', name: 'ix_orders', table: 'orders' }), null);
  });

  it('uses each database syntax for CREATE INDEX', () => {
    assert.equal(
      createIndexSql('postgresql', { schema: 'public', table: 'orders', name: 'ix', columns, unique: false, concurrently: true }),
      'CREATE INDEX CONCURRENTLY "ix"\n  ON "public"."orders" ("customer_id", "created_at" DESC);',
    );
    assert.equal(
      createIndexSql('mysql', { schema: 'shop', table: 'orders', name: 'ux', columns: columns.slice(0, 1), unique: true }),
      'CREATE UNIQUE INDEX `ux`\n  ON `shop`.`orders` (`customer_id`);',
    );
    assert.equal(
      createIndexSql('oracle', { schema: 'APP', table: 'ORDERS', name: 'IX', columns: columns.slice(0, 1), unique: false }),
      'CREATE INDEX "APP"."IX"\n  ON "APP"."ORDERS" ("customer_id");',
    );
    assert.equal(
      createIndexSql('sqlite', { schema: 'main', table: 'orders', name: 'ix', columns: columns.slice(0, 1), unique: false, ifNotExists: true }),
      'CREATE INDEX IF NOT EXISTS "main"."ix"\n  ON "orders" ("customer_id");',
    );
  });

  it('drops indexes by table where names are per table', () => {
    assert.equal(dropIndexSql('mssql', { schema: 'dbo', name: 'ix', table: 'orders' }), 'DROP INDEX [ix] ON [dbo].[orders];');
    assert.equal(dropIndexSql('postgresql', { schema: 'public', name: 'ix', table: 'orders' }), 'DROP INDEX "public"."ix";');
    assert.throws(() => dropIndexSql('mysql', { schema: 'shop', name: 'ix', table: null }));
  });

  it('rebuilds only where a simple statement exists', () => {
    assert.equal(rebuildIndexSql('postgresql', { schema: 'public', name: 'ix', table: null }), 'REINDEX INDEX "public"."ix";');
    assert.equal(rebuildIndexSql('mysql', { schema: 'shop', name: 'ix', table: 'orders' }), null);
  });

  it('finds an index on the same columns', () => {
    const existing = [{ name: 'a', columns: ['CUSTOMER_ID', 'created_at'] }];
    assert.equal(findDuplicateIndex(existing, ['customer_id', 'created_at'])?.name, 'a');
    assert.equal(findDuplicateIndex(existing, ['created_at', 'customer_id']), null);
  });
});

describe('names', () => {
  it('folds simple names like the database does', () => {
    assert.equal(normalizeObjectName('oracle', 'ix_orders'), 'IX_ORDERS');
    assert.equal(normalizeObjectName('postgresql', 'IX_Orders'), 'ix_orders');
    assert.equal(normalizeObjectName('mssql', 'IX_Orders'), 'IX_Orders');
    assert.equal(normalizeObjectName('oracle', 'my index'), 'my index');
  });

  it('validates length and spaces', () => {
    assert.equal(validateObjectName('postgresql', 'ok'), null);
    assert.match(validateObjectName('postgresql', 'x'.repeat(64)) ?? '', /63/);
    assert.match(validateObjectName('mysql', ' a') ?? '', /spaces/);
    assert.match(validateObjectName('mysql', '') ?? '', /Enter/);
  });

  it('suggests index names', () => {
    assert.equal(suggestIndexName('postgresql', 'Orders', ['customer_id'], false), 'ix_orders_customer_id');
    assert.equal(suggestIndexName('db2', 'orders', ['a', 'b'], true), 'UX_ORDERS_A_B');
  });
});

describe('sequence DDL', () => {
  it('writes only the given clauses', () => {
    assert.equal(
      createSequenceSql('postgresql', { schema: 'public', name: 'seq', dataType: 'bigint', start: '100', increment: '1', cache: '1' }),
      'CREATE SEQUENCE "public"."seq"\n  AS bigint\n  START WITH 100\n  INCREMENT BY 1\n  CACHE 1;',
    );
    assert.equal(
      createSequenceSql('oracle', { schema: 'APP', name: 'SEQ', dataType: 'NUMBER', cache: '0', cycle: true }),
      'CREATE SEQUENCE "APP"."SEQ"\n  NOCACHE\n  CYCLE;',
    );
    assert.equal(createSequenceSql('mssql', { schema: 'dbo', name: 's', cache: '20' }), 'CREATE SEQUENCE [dbo].[s]\n  CACHE 20;');
  });

  it('validates the numbers', () => {
    assert.deepEqual(validateSequence({ schema: 's', name: 'n', start: '1', increment: '1' }), []);
    assert.deepEqual(validateSequence({ schema: 's', name: 'n', start: '1.5' }), ['Start must be a whole number.']);
    assert.deepEqual(validateSequence({ schema: 's', name: 'n', increment: '0' }), ['Increment cannot be 0.']);
    assert.deepEqual(validateSequence({ schema: 's', name: 'n', start: '5', minValue: '10', maxValue: '9' }), [
      'Minimum must be less than maximum.',
      'Start cannot be less than the minimum.',
    ]);
    assert.deepEqual(validateSequence({ schema: 's', name: 'n', start: '50', maxValue: '9' }), [
      'Start cannot be greater than the maximum.',
    ]);
  });

  it('drops and restarts', () => {
    assert.equal(dropSequenceSql('db2', 'APP', 'SEQ'), 'DROP SEQUENCE "APP"."SEQ";');
    assert.equal(restartSequenceSql('oracle', 'APP', 'SEQ', '1'), 'ALTER SEQUENCE "APP"."SEQ" RESTART START WITH 1;');
    assert.equal(restartSequenceSql('postgresql', 'public', 'seq', '1'), 'ALTER SEQUENCE "public"."seq" RESTART WITH 1;');
  });
});
