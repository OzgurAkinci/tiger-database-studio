import type { DatabaseType } from '@tukaka/contracts';

/**
 * Veritabanına göre ad tırnaklama kuralları. Tamamlanan ad, editöre
 * yalnızca gerekiyorsa tırnaklı yazılır.
 */
export interface IdentifierRules {
  open: string;
  close: string;
  /**
   * Tırnaksız adların veritabanında dönüştürüldüğü biçim: PostgreSQL küçük,
   * Oracle ve Db2 büyük harfe çevirir; diğerleri olduğu gibi bırakır.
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
      return { open: '"', close: '"', fold: 'upper' };
    default:
      return { open: '"', close: '"', fold: 'none' };
  }
}

/** Ad olarak tırnaksız kullanılamayan yaygın ayrılmış kelimeler. */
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

/** Editöre yazılacak ad: gerekiyorsa tırnaklı. */
export function formatIdentifier(name: string, rules: IdentifierRules): string {
  return needsQuotes(name, rules) ? quoteIdentifier(name, rules) : name;
}
