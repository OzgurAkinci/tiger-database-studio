import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { selectFirstRows } from './databases.ts';

describe('selectFirstRows', () => {
  it('limits rows in each database syntax', () => {
    assert.equal(selectFirstRows('oracle', 'HR', 'EMP'), 'SELECT *\nFROM "HR"."EMP"\nFETCH FIRST 100 ROWS ONLY;');
    assert.equal(selectFirstRows('db2', 'S', 'T', 10), 'SELECT *\nFROM "S"."T"\nFETCH FIRST 10 ROWS ONLY;');
    assert.equal(selectFirstRows('db2i', 'S', 'T'), 'SELECT *\nFROM "S"."T"\nFETCH FIRST 100 ROWS ONLY;');
    assert.equal(selectFirstRows('mssql', 'dbo', 'Users'), 'SELECT TOP 100 *\nFROM [dbo].[Users];');
    assert.equal(selectFirstRows('mysql', 'app', 'users'), 'SELECT *\nFROM `app`.`users`\nLIMIT 100;');
    assert.equal(selectFirstRows('postgresql', 'public', 'users'), 'SELECT *\nFROM "public"."users"\nLIMIT 100;');
  });
});
