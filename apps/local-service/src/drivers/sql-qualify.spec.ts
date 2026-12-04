import { postgresSearchPath } from './postgresql.driver';
import { qualifyTableNames } from './sql-qualify';

const bracket = (name: string) => `[${name.replace(/]/g, ']]')}]`;
const q = (sql: string, tables = ['orders', 'Customers', 'items']) =>
  qualifyTableNames(sql, 'sales', tables, bracket);

describe('qualifyTableNames', () => {
  it('qualifies tables in FROM, JOIN and comma lists', () => {
    expect(q('SELECT * FROM orders o, items JOIN customers c ON c.id = o.cid')).toBe(
      'SELECT * FROM [sales].orders o, [sales].items JOIN [sales].customers c ON c.id = o.cid',
    );
  });

  it('qualifies DML targets', () => {
    expect(q('INSERT INTO orders (id, name) VALUES (1, 2)')).toBe(
      'INSERT INTO [sales].orders (id, name) VALUES (1, 2)',
    );
    expect(q('UPDATE orders SET x = 1')).toBe('UPDATE [sales].orders SET x = 1');
    expect(q('DELETE FROM [orders] WHERE 1=0')).toBe('DELETE FROM [sales].[orders] WHERE 1=0');
    expect(q('DELETE orders')).toBe('DELETE [sales].orders');
  });

  it('leaves qualified names, unknown tables, columns, strings and comments alone', () => {
    const sql = `SELECT orders, 'FROM orders' FROM dbo.orders, other -- FROM orders
/* JOIN items */ WHERE x IN (SELECT 1 FROM items)`;
    expect(q(sql)).toBe(
      sql.replace('(SELECT 1 FROM items)', '(SELECT 1 FROM [sales].items)'),
    );
  });

  it('does not treat aliases or function calls as tables', () => {
    expect(q('SELECT * FROM other AS orders, items(1) x')).toBe(
      'SELECT * FROM other AS orders, items(1) x',
    );
    expect(q('SELECT * FROM other orders WHERE a = 1, b')).toBe(
      'SELECT * FROM other orders WHERE a = 1, b',
    );
  });

  it('returns the text unchanged when the schema has no tables', () => {
    expect(q('SELECT * FROM orders', [])).toBe('SELECT * FROM orders');
  });
});

describe('postgresSearchPath', () => {
  it('puts the selected schema first and keeps public', () => {
    expect(postgresSearchPath('Sales "EU"')).toBe('"Sales ""EU""", public');
    expect(postgresSearchPath('public')).toBe('"public"');
  });
});
