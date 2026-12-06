import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { analyzeSql, type SqlCompletionContext } from './analyzer.ts';
import { tokenizerOptions } from './tokenizer.ts';

/** `|` marks the cursor position. */
function at(sqlWithCursor: string, type: Parameters<typeof tokenizerOptions>[0] = 'postgresql') {
  const pos = sqlWithCursor.indexOf('|');
  const sql = sqlWithCursor.slice(0, pos) + sqlWithCursor.slice(pos + 1);
  return analyzeSql(sql, pos, tokenizerOptions(type));
}

const tableNames = (context: SqlCompletionContext | null) =>
  context?.tables.map((table) =>
    [table.schema?.text, table.name.text].filter(Boolean).join('.') + (table.alias ? ` ${table.alias.text}` : ''),
  );

describe('analyzeSql', () => {
  it('offers tables after FROM and JOIN, and after commas in a FROM list', () => {
    assert.equal(at('SELECT * FROM |')?.clause, 'table');
    assert.equal(at('SELECT * FROM cus|')?.clause, 'table');
    assert.equal(at('SELECT * FROM a, |')?.clause, 'table');
    assert.equal(at('SELECT * FROM a x JOIN |')?.clause, 'table');
    assert.equal(at('UPDATE |')?.clause, 'table');
    assert.equal(at('INSERT INTO |')?.clause, 'table');
    assert.equal(at('DELETE FROM |')?.clause, 'table');
    assert.equal(at('TRUNCATE TABLE |')?.clause, 'table');
  });

  it('expects a keyword (not a table) after a table and its alias', () => {
    assert.equal(at('SELECT * FROM customers c |')?.clause, 'keyword');
    assert.equal(at('SELECT * FROM customers |')?.clause, 'keyword');
    assert.equal(at('SELECT * FROM customers AS |')?.clause, 'alias');
  });

  it('reads the qualifier before the cursor', () => {
    const context = at('SELECT * FROM RU920B.|');
    assert.equal(context?.clause, 'table');
    assert.deepEqual(context?.qualifier, [{ text: 'RU920B', quoted: false }]);
    assert.equal(context?.prefix, '');

    const typed = at('SELECT * FROM "Sales"."Ord|');
    assert.deepEqual(typed?.qualifier, [{ text: 'Sales', quoted: true }]);
    assert.equal(typed?.prefix, 'Ord');
    assert.equal(typed?.quote, '"');

    assert.deepEqual(at('SELECT c.| FROM customers c')?.qualifier, [{ text: 'c', quoted: false }]);
    assert.deepEqual(
      at('SELECT s.t.co| FROM s.t')?.qualifier.map((part) => part.text),
      ['s', 't'],
    );
  });

  it('finds columns context in SELECT, WHERE, ON, GROUP BY, ORDER BY, SET', () => {
    assert.equal(at('SELECT | FROM customers')?.clause, 'column');
    assert.equal(at('SELECT id, na| FROM customers')?.clause, 'column');
    assert.equal(at('SELECT * FROM a WHERE |')?.clause, 'column');
    assert.equal(at('SELECT * FROM a WHERE x = 1 AND |')?.clause, 'column');
    assert.equal(at('SELECT * FROM a JOIN b ON a.id = |')?.clause, 'column');
    assert.equal(at('SELECT * FROM a GROUP BY |')?.clause, 'column');
    assert.equal(at('SELECT * FROM a ORDER BY x, |')?.clause, 'column');
    assert.equal(at('UPDATE a SET |')?.clause, 'column');
    assert.equal(at('SELECT count(|) FROM a')?.clause, 'column');
    assert.equal(at('SELECT * FROM a WHERE id IN (1, |)')?.clause, 'column');
  });

  it('collects tables and aliases, including ones after the cursor', () => {
    const context = at('SELECT | FROM sales.customers c JOIN orders AS o ON o.cid = c.id, items');
    assert.deepEqual(tableNames(context), ['sales.customers c', 'orders o', 'items']);
  });

  it('does not take keywords for aliases', () => {
    assert.deepEqual(tableNames(at('SELECT | FROM a WHERE x = 1')), ['a']);
    assert.deepEqual(tableNames(at('SELECT | FROM a LEFT JOIN b ON 1=1')), ['a', 'b']);
    assert.deepEqual(tableNames(at('SELECT | FROM a INNER JOIN b USING (id)')), ['a', 'b']);
  });

  it('scopes subqueries and keeps outer tables visible', () => {
    const inner = at('SELECT * FROM a x WHERE EXISTS (SELECT 1 FROM b y WHERE y.id = |)');
    assert.equal(inner?.clause, 'column');
    assert.deepEqual(tableNames(inner), ['b y', 'a x']);

    const outer = at('SELECT | FROM a x WHERE EXISTS (SELECT 1 FROM b y)');
    assert.deepEqual(tableNames(outer), ['a x']);
  });

  it('knows the columns of derived tables and CTEs', () => {
    const derived = at('SELECT d.| FROM (SELECT id, name AS full_name, t.code FROM t) d');
    const table = derived?.tables.find((entry) => entry.kind === 'derived');
    assert.deepEqual(table?.columns, ['id', 'full_name', 'code']);
    assert.equal(table?.alias?.text, 'd');

    const cte = at('WITH recent (rid, total) AS (SELECT id, sum(x) FROM o GROUP BY id), top AS (SELECT rid FROM recent) SELECT | FROM top t JOIN recent r ON 1=1');
    assert.deepEqual(cte?.ctes.map((entry) => [entry.name.text, entry.columns]), [
      ['recent', ['rid', 'total']],
      ['top', ['rid']],
    ]);
    assert.deepEqual(cte?.tables.map((entry) => [entry.kind, entry.name.text, entry.columns]), [
      ['cte', 'top', ['rid']],
      ['cte', 'recent', ['rid', 'total']],
    ]);
  });

  it('recognises the INSERT column list', () => {
    const context = at('INSERT INTO sales.orders (id, |) VALUES (1, 2)');
    assert.equal(context?.clause, 'insert-columns');
    assert.equal(context?.insertTarget?.name.text, 'orders');
    assert.equal(context?.insertTarget?.schema?.text, 'sales');
  });

  it('uses only the statement under the cursor', () => {
    const context = at('SELECT * FROM a;\nSELECT | FROM b;\nSELECT * FROM c');
    assert.deepEqual(tableNames(context), ['b']);
  });

  it('stays quiet inside strings and comments', () => {
    assert.equal(at("SELECT 'FROM |' FROM a"), null);
    assert.equal(at('SELECT 1 -- FROM |'), null);
    assert.equal(at('SELECT /* FROM | */ 1'), null);
    assert.equal(at("SELECT $$ FROM | $$"), null);
  });

  it('follows each dialect’s identifier quotes', () => {
    const mysql = at('SELECT * FROM `shop`.`it|', 'mysql');
    assert.deepEqual(mysql?.qualifier, [{ text: 'shop', quoted: true }]);
    assert.equal(mysql?.prefix, 'it');
    assert.equal(mysql?.quote, '`');

    const mssql = at('SELECT * FROM [dbo].[Order |', 'mssql');
    assert.deepEqual(mssql?.qualifier, [{ text: 'dbo', quoted: true }]);
    assert.equal(mssql?.prefix, 'Order ');
    assert.equal(mssql?.quote, '[');

    // In MySQL "…" is a string.
    assert.equal(at('SELECT "a|', 'mysql'), null);
  });

  it('handles unfinished statements while typing', () => {
    assert.equal(at('SELECT * FROM a WHERE (x = |')?.clause, 'column');
    assert.deepEqual(tableNames(at('SELECT a.| FROM a WHERE (x')), ['a']);
  });
});
