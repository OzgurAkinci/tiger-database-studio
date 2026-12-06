import type { DatabaseType } from '@tukaka/contracts';

/**
 * Betik çalıştırıcının ifade sınıflandırması. İfadeler istemcide bölünür ve
 * ilk anlamlı sözcükle başlar; yine de baştaki yorumlar atlanır.
 */

const LEADING_COMMENTS =
  /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

const head = (sql: string) => sql.replace(LEADING_COMMENTS, '').slice(0, 300);

/**
 * Transaction'ı kendisi yöneten ifade (BEGIN / COMMIT / ROLLBACK …).
 * Auto-commit modunda böyle bir betik tek parça çalıştırılır: araya giren
 * commit'ler betiğin kendi transaction'ını bozardı.
 */
export function isTransactionControl(sql: string): boolean {
  const text = head(sql);
  return (
    /^(START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET\s+(AUTOCOMMIT|IMPLICIT_TRANSACTIONS)|SET\s+TRANSACTION)\b/i.test(
      text,
    ) ||
    /^BEGIN\s*(;|$|(TRAN|TRANSACTION|WORK|DEFERRED|IMMEDIATE|EXCLUSIVE|ISOLATION|READ|NOT|DISTRIBUTED)\b)/i.test(
      text,
    ) ||
    /^END\s*(TRANSACTION\b|WORK\b|;|$)/i.test(text)
  );
}

/**
 * Transaction içinde çalışamayan ifade: auto-commit modunda bekleyen
 * değişiklikler commit edilir ve ifade havuzdan bir bağlantıda çalışır.
 */
export function needsAutocommit(type: DatabaseType, sql: string): boolean {
  const text = head(sql);
  switch (type) {
    case 'postgresql':
      return (
        /^(VACUUM|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|DROP\s+TABLESPACE|REINDEX\s+(SYSTEM|DATABASE))\b/i.test(
          text,
        ) || /^(CREATE|DROP|REINDEX)\b[^;]*\bCONCURRENTLY\b/i.test(text)
      );
    case 'sqlite':
      return /^VACUUM\b/i.test(text);
    case 'mssql':
      return /^((CREATE|ALTER|DROP)\s+DATABASE|BACKUP|RESTORE)\b/i.test(text);
    default:
      return false;
  }
}

/**
 * Ayrı bir oturumda çalışınca anlamını yitiren ifade (SQLite ATTACH:
 * bağlantıya özeldir). Böyle bir betik tek parça çalıştırılır.
 */
export function needsSingleConnection(
  type: DatabaseType,
  sql: string,
): boolean {
  return type === 'sqlite' && /^(ATTACH|DETACH)\b/i.test(head(sql));
}

/**
 * Gruplanarak (tek istekte, savepoint içinde) çalıştırılabilecek veri
 * değiştirme ifadesi. Büyük INSERT dosyalarını hızlandırır; grup hata
 * verirse geri alınır ve ifadeler tek tek yeniden çalıştırılır.
 */
export function isBulkDml(sql: string): boolean {
  return /^(INSERT|UPDATE|DELETE|REPLACE|UPSERT)\b/i.test(head(sql));
}

/** Sonuna `;` ekler (grup metninde ifadeleri ayırmak için). */
export function terminated(sql: string): string {
  return /;\s*$/.test(sql) ? sql : `${sql.trimEnd()};`;
}
