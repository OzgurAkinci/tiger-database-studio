import type { DatabaseType } from '@tiger-database-studio/contracts';

/**
 * Identifier quoting rules per database. A completed name is written to the
 * editor quoted only when necessary.
 */
export interface IdentifierRules {
  open: string;
  close: string;
  /**
   * How unquoted names are folded by the database: PostgreSQL to lowercase,
   * Oracle and Db2 to uppercase; others keep them as is.
   */
  fold: 'lower' | 'upper' | 'none';
}

export function identifierRules(type: DatabaseType | null | undefined): IdentifierRules {
  switch (type) {
    case 'mysql':
    case 'mariadb':
      return { open: '`', close: '`', fold: 'none' };
    case 'mssql':
      return { open: '[', close: ']', fold: 'none' };
    case 'postgresql':
      return { open: '"', close: '"', fold: 'lower' };
    case 'oracle':
    case 'db2i':
    case 'db2':
      return { open: '"', close: '"', fold: 'upper' };
    default:
      return { open: '"', close: '"', fold: 'none' };
  }
}

/** Common reserved words that cannot be used unquoted as names. */
const RESERVED = new Set([
  'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CHECK', 'COLUMN',
  'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT', 'DATE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT',
  'DROP', 'ELSE', 'END', 'EXCEPT', 'EXISTS', 'FALSE', 'FETCH', 'FOR', 'FOREIGN', 'FROM', 'FULL',
  'GRANT', 'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN',
  'KEY', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'NULL', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER',
  'PRIMARY', 'REFERENCES', 'RIGHT', 'ROW', 'ROWS', 'SELECT', 'SET', 'TABLE', 'THEN', 'TO',
  'TRUE', 'UNION', 'UNIQUE', 'UPDATE', 'USER', 'USING', 'VALUES', 'VIEW', 'WHEN', 'WHERE',
  'WITH',
]);

const PLAIN = /^[\p{L}_][\p{L}\p{N}_$]*$/u;

export function needsQuotes(name: string, rules: IdentifierRules): boolean {
  if (!PLAIN.test(name)) return true;
  if (RESERVED.has(name.toUpperCase())) return true;
  if (rules.fold === 'lower') return name !== name.toLowerCase();
  if (rules.fold === 'upper') return name !== name.toUpperCase();
  return false;
}

export function quoteIdentifier(name: string, rules: IdentifierRules): string {
  return rules.open + name.split(rules.close).join(rules.close + rules.close) + rules.close;
}

/** Name to write to the editor: quoted if necessary. */
export function formatIdentifier(name: string, rules: IdentifierRules): string {
  return needsQuotes(name, rules) ? quoteIdentifier(name, rules) : name;
}
