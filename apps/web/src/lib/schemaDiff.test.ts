import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SchemaSnapshotTable } from '@tiger-database-studio/contracts';

import { diffSchemas, normalizeType, syncScript } from './schemaDiff.ts';

const col = (name: string, dataType: string, nullable = true, isPrimaryKey = false) => ({
  name,
  dataType,
  nullable,
  isPrimaryKey,
});

const table = (
  name: string,
  columns: SchemaSnapshotTable['columns'],
  indexes: SchemaSnapshotTable['indexes'] = [],
): SchemaSnapshotTable => ({ name, type: 'table', columns, indexes });

const source = {
  tables: [
    table('users', [col('id', 'integer', false, true), col('email', 'varchar(255)', false), col('age', 'integer')], [
      { name: 'users_email', columns: ['email'], unique: true, primary: false },
    ]),
    table('orders', [col('id', 'integer', false, true), col('user_id', 'integer')]),
    table('same', [col('id', 'integer', false, true)]),
  ],
  foreignKeys: [
    {
      name: 'orders_user_fk',
      table: 'orders',
      columns: ['user_id'],
      referencedSchema: 'public',
      referencedTable: 'users',
      referencedColumns: ['id'],
    },
  ],
};

const target = {
  tables: [
    table('USERS', [col('id', 'INTEGER', false, true), col('email', 'varchar(100)', true), col('legacy', 'text')], [
      { name: 'old_idx', columns: ['legacy'], unique: false, primary: false },
    ]),
    table('same', [col('id', 'integer', false, true)]),
    table('audit', [col('id', 'integer')]),
  ],
  foreignKeys: [],
};

describe('diffSchemas', () => {
  const diff = diffSchemas(source, target);

  it('finds missing, extra and identical tables', () => {
    assert.deepEqual(diff.onlyInSource.map((item) => item.name), ['orders']);
    assert.deepEqual(diff.onlyInTarget.map((item) => item.name), ['audit']);
    assert.deepEqual(diff.identical, ['same']);
  });

  it('compares columns case-insensitively', () => {
    const users = diff.changed[0];
    assert.equal(users.targetName, 'USERS');
    assert.deepEqual(users.addedColumns.map((item) => item.name), ['age']);
    assert.deepEqual(users.removedColumns.map((item) => item.name), ['legacy']);
    assert.deepEqual(
      users.changedColumns.map((item) => [item.name, item.typeChanged, item.nullableChanged]),
      [['email', true, true]],
    );
    assert.deepEqual(users.addedIndexes?.map((item) => item.name), ['users_email']);
    assert.deepEqual(users.removedIndexes?.map((item) => item.name), ['old_idx']);
  });

  it('can ignore column types', () => {
    const users = diffSchemas(source, target, { ignoreTypes: true }).changed[0];
    assert.deepEqual(users.changedColumns.map((item) => [item.name, item.typeChanged]), [['email', false]]);
  });

  it('normalizes type spelling', () => {
    assert.equal(normalizeType('NUMERIC ( 10 , 2 )'), 'numeric(10,2)');
  });
});

describe('syncScript', () => {
  const diff = diffSchemas(source, target);

  it('writes PostgreSQL statements and comments out drops', () => {
    const sql = syncScript(diff, { type: 'postgresql', schema: 'app', sourceType: 'postgresql' });
    assert.match(sql, /CREATE TABLE "app"\."orders" \(\n {2}"id" integer NOT NULL,\n {2}"user_id" integer,\n {2}PRIMARY KEY \("id"\)\n\);/);
    assert.match(sql, /ALTER TABLE "app"\."USERS" ADD COLUMN "age" integer;/);
    assert.match(sql, /ALTER TABLE "app"\."USERS" ALTER COLUMN "email" TYPE varchar\(255\);/);
    assert.match(sql, /ALTER TABLE "app"\."USERS" ALTER COLUMN "email" SET NOT NULL;/);
    assert.match(sql, /CREATE UNIQUE INDEX "users_email" ON "app"\."USERS" \("email"\);/);
    assert.match(sql, /-- DROP INDEX "app"\."old_idx";/);
    assert.match(sql, /-- ALTER TABLE "app"\."USERS" DROP COLUMN "legacy";/);
    assert.match(sql, /-- DROP TABLE "app"\."audit";/);
    assert.doesNotMatch(sql, /^DROP/m);
  });

  it('uses MySQL syntax', () => {
    const sql = syncScript(diff, { type: 'mysql', schema: 'app', sourceType: 'postgresql' });
    assert.match(sql, /ALTER TABLE `app`\.`USERS` MODIFY COLUMN `email` varchar\(255\) NOT NULL;/);
    assert.match(sql, /Source is postgresql/);
  });

  it('adds foreign keys of changed tables', () => {
    const withFk = diffSchemas(
      source,
      { ...target, tables: [...target.tables, table('orders', [col('id', 'integer', false, true), col('user_id', 'integer')])] },
    );
    const sql = syncScript(withFk, { type: 'postgresql', schema: 'app', sourceType: 'postgresql' });
    assert.match(
      sql,
      /ALTER TABLE "app"\."orders" ADD CONSTRAINT "orders_user_fk" FOREIGN KEY \("user_id"\) REFERENCES "app"\."users" \("id"\);/,
    );
  });

  it('says when there is nothing to do', () => {
    const same = diffSchemas(source, source);
    assert.match(syncScript(same, { type: 'sqlite', schema: 'main', sourceType: 'sqlite' }), /nothing to do/);
  });
});
