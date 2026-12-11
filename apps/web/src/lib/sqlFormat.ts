import { format, type SqlLanguage } from 'sql-formatter';
import type { DatabaseType } from '@tiger-database-studio/contracts';

import { formatMongo } from './mongoFormat.ts';
import { DEFAULT_SETTINGS, type FormatSettings } from './settings.ts';

/** sql-formatter equivalent of the connection type. */
const languages: Record<Exclude<DatabaseType, 'mongodb'>, SqlLanguage> = {
  postgresql: 'postgresql',
  mysql: 'mysql',
  mariadb: 'mariadb',
  sqlite: 'sqlite',
  mssql: 'transactsql',
  clickhouse: 'clickhouse',
  oracle: 'plsql',
  db2i: 'db2i',
  db2: 'db2',
};

/**
 * Formats SQL with the user's formatting settings (Settings → Formatting). If
 * the dialect cannot parse the text, standard SQL is tried; if that also fails,
 * an error is thrown.
 */
export function formatSql(
  text: string,
  databaseType?: DatabaseType | null,
  settings: FormatSettings = DEFAULT_SETTINGS.format,
  tabWidth = 2,
): string {
  const options = { ...settings, tabWidth };

  // mongosh commands are JavaScript: they have their own formatter.
  if (databaseType === 'mongodb') return formatMongo(text, tabWidth);
  const language = databaseType ? languages[databaseType] : 'sql';

  try {
    return format(text, { ...options, language });
  } catch (error) {
    if (language === 'sql') throw error;
    return format(text, { ...options, language: 'sql' });
  }
}
