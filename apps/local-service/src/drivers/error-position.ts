import type { ErrorPosition } from '@tukaka/contracts';

/**
 * Veritabanı hatasından SQL içindeki konumu çıkarır (editörde işaretlemek
 * için). Sürücüler farklı biçimler kullanır:
 *
 * - PostgreSQL: `position` (gönderilen metinde 1 tabanlı karakter sırası)
 * - Oracle: `offset` (çalışan ifadede 0 tabanlı); sürücü ifadeyi `statement` olarak ekler
 * - SQL Server: `lineNumber` (gönderilen yığında 1 tabanlı satır)
 * - MySQL / MariaDB: "… near 'xxx' at line N"
 * - SQLite: `near "xxx": syntax error`
 */
export function errorPosition(error: unknown, sql: string): ErrorPosition | null {
  if (!error || typeof error !== 'object') return null;
  const details = error as {
    position?: unknown;
    offset?: unknown;
    statement?: unknown;
    lineNumber?: unknown;
    message?: unknown;
  };
  const message = typeof details.message === 'string' ? details.message : '';

  const position = Number(details.position);
  if (typeof details.position === 'string' && Number.isInteger(position) && position > 0) {
    return { offset: position - 1 };
  }

  if (typeof details.offset === 'number' && /^ORA-\d+/.test(message)) {
    const statement = typeof details.statement === 'string' ? details.statement : null;
    const start = statement ? sql.indexOf(statement) : 0;
    if (start >= 0) return { offset: start + details.offset };
  }

  const mysql = /near '([\s\S]*?)' at line (\d+)/.exec(message);
  if (mysql) {
    const near = mysql[1].split('\n')[0].slice(0, 80);
    return { line: Number(mysql[2]), ...(near && { near }) };
  }

  const sqlite = /near "([^"]+)": syntax error/.exec(message);
  if (sqlite) return { near: sqlite[1] };

  if (typeof details.lineNumber === 'number' && details.lineNumber > 0) {
    return { line: details.lineNumber };
  }

  return null;
}
