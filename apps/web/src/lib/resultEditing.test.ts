import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DatabaseColumn } from '@tiger-database-studio/contracts';

import { mapEditableResult, parseSelectList, parseTableName } from './resultEditing.ts';

const column = (name: string, isPrimaryKey = false): DatabaseColumn => ({
  name,
  dataType: 'text',
  nullable: true,
  defaultValue: null,
  isPrimaryKey,
  isForeignKey: false,
  position: 1,
});

const table = [column('id', true), column('name'), column('email'), column('total')];

describe('select list parsing', () => {
  it('recognizes plain columns, stars, renames and expressions', () => {
    assert.deepEqual(parseSelectList('select * from t'), { star: true, plain: [], derived: [] });
    assert.deepEqual(
      parseSelectList(`SELECT DISTINCT o.id, "Name", email AS email, upper(name) AS name_u,
         total AS name, count(*) c, 'x' AS kind, NULL AS email2, CASE WHEN a THEN 1 END AS flag
       FROM public.t o -- comment, with FROM
       WHERE x = 'a, FROM b'`),
      {
        star: false,
        plain: ['id', 'Name', 'email'],
        derived: ['name_u', 'name', 'c', 'kind', 'email2', 'flag'],
      },
    );
    assert.deepEqual(parseSelectList('select top 10 [Id], t.* from [dbo].[t]'), {
      star: true,
      plain: ['Id'],
      derived: [],
    });
    assert.equal(parseSelectList('update t set a = 1'), null);
    assert.equal(parseSelectList('select 1'), null);
  });

  it('splits qualified table names', () => {
    assert.deepEqual(parseTableName('"public"."Users"'), { schema: 'public', table: 'Users' });
    assert.deepEqual(parseTableName('db.dbo.[Order Lines]'), { schema: 'dbo', table: 'Order Lines' });
    assert.deepEqual(parseTableName('users'), { schema: null, table: 'users' });
  });
});

describe('editable result mapping', () => {
  it('maps writable columns and the primary key', () => {
    const check = mapEditableResult(['id', 'NAME', 'name_u'], table, parseSelectList('select id, NAME, upper(name) name_u from t')!);
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.deepEqual([...check.result.writable.keys()], ['id', 'NAME']);
    assert.deepEqual(check.result.keyColumns, ['id']);
    assert.deepEqual(check.result.keyTableColumns, ['id']);
  });

  it('never writes a renamed column into another column', () => {
    const check = mapEditableResult(['id', 'name'], table, parseSelectList('select id, email as name from t')!);
    assert.equal(check.ok, true);
    if (check.ok) assert.deepEqual([...check.result.writable.keys()], ['id']);
  });

  it('explains why a result cannot be edited', () => {
    const noKey = mapEditableResult(['name'], table, parseSelectList('select name from t')!);
    assert.deepEqual(noKey, { ok: false, reason: 'include the primary key (id) in the SELECT list' });
    const renamedKey = mapEditableResult(['id'], table, parseSelectList('select total as id from t')!);
    assert.equal(renamedKey.ok, false);
    const noPk = mapEditableResult(['name'], [column('name')], parseSelectList('select * from t')!);
    assert.deepEqual(noPk, { ok: false, reason: 'the table has no primary key' });
  });
});
