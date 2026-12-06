import { format, type SqlLanguage } from 'sql-formatter';
import type { DatabaseType } from '@tukaka/contracts';

import { DEFAULT_SETTINGS, type FormatSettings } from './settings.ts';

/** Bağlantı tipinin sql-formatter karşılığı. */
const languages: Record<DatabaseType, SqlLanguage> = {
  postgresql: 'postgresql',
  mysql: 'mysql',
  mariadb: 'mariadb',
  sqlite: 'sqlite',
  mssql: 'transactsql',
  clickhouse: 'clickhouse',
  oracle: 'plsql',
  db2i: 'db2i',
};

/**
 * SQL'i kullanıcının biçimlendirme ayarlarıyla (Settings → Formatting)
 * biçimlendirir. Diyalekt metni ayrıştıramazsa standart SQL ile yeniden
 * denenir; o da başarısız olursa hata fırlatılır.
 */
export function formatSql(
  text: string,
  databaseType?: DatabaseType | null,
  settings: FormatSettings = DEFAULT_SETTINGS.format,
  tabWidth = 2,
): string {
  const options = { ...settings, tabWidth };

  const language = databaseType ? languages[databaseType] : 'sql';

  try {
    return format(text, { ...options, language });
  } catch (error) {
    if (language === 'sql') throw error;
    return format(text, { ...options, language: 'sql' });
  }
}
