import type { DatabaseType, JdbcDriverPreset } from '@tukaka/contracts';

export interface DriverPresetDefinition extends JdbcDriverPreset {
  /** Maven sürüm listesinde gösterilecek sürümler (ör. SQL Server için jre11). */
  versionFilter?: RegExp;
}

/** Ön sürümler (alpha, beta, RC, SNAPSHOT) listede varsayılan olarak gizlenir. */
export const PRERELEASE = /(alpha|beta|rc\d*|snapshot|preview|-m\d+)/i;

/**
 * Her veritabanı tipi için önerilen JDBC sürücüsü. Sürücü tanımlarken "Maven
 * Central'dan indir" seçeneği bu artifact'ları kullanır; URL şablonu ve sınıf
 * adı form için başlangıç değeridir.
 */
export const DRIVER_PRESETS: Record<DatabaseType, DriverPresetDefinition> = {
  postgresql: {
    dbType: 'postgresql',
    driverClass: 'org.postgresql.Driver',
    urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}',
    maven: { group: 'org.postgresql', artifact: 'postgresql' },
    homepage: 'https://jdbc.postgresql.org/',
  },
  mysql: {
    dbType: 'mysql',
    driverClass: 'com.mysql.cj.jdbc.Driver',
    urlTemplate: 'jdbc:mysql://{host}:{port}/{database}',
    maven: { group: 'com.mysql', artifact: 'mysql-connector-j' },
    homepage: 'https://dev.mysql.com/downloads/connector/j/',
  },
  mariadb: {
    dbType: 'mariadb',
    driverClass: 'org.mariadb.jdbc.Driver',
    urlTemplate: 'jdbc:mariadb://{host}:{port}/{database}',
    maven: { group: 'org.mariadb.jdbc', artifact: 'mariadb-java-client' },
    homepage: 'https://mariadb.com/docs/connectors/mariadb-connector-j',
  },
  mssql: {
    dbType: 'mssql',
    driverClass: 'com.microsoft.sqlserver.jdbc.SQLServerDriver',
    urlTemplate:
      'jdbc:sqlserver://{host}:{port};databaseName={database};trustServerCertificate=true',
    maven: { group: 'com.microsoft.sqlserver', artifact: 'mssql-jdbc' },
    homepage: 'https://learn.microsoft.com/sql/connect/jdbc/',
    versionFilter: /\.jre11$/,
  },
  oracle: {
    dbType: 'oracle',
    driverClass: 'oracle.jdbc.OracleDriver',
    urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{database}',
    maven: { group: 'com.oracle.database.jdbc', artifact: 'ojdbc11' },
    homepage: 'https://www.oracle.com/database/technologies/appdev/jdbc.html',
  },
  clickhouse: {
    dbType: 'clickhouse',
    driverClass: 'com.clickhouse.jdbc.ClickHouseDriver',
    urlTemplate: 'jdbc:clickhouse://{host}:{port}/{database}',
    maven: { group: 'com.clickhouse', artifact: 'clickhouse-jdbc', classifier: 'all' },
    homepage: 'https://clickhouse.com/docs/integrations/java/jdbc',
    notes: 'The "all" package bundles its dependencies. Use Detect if the driver class differs in your version.',
  },
  db2i: {
    dbType: 'db2i',
    driverClass: 'com.ibm.as400.access.AS400JDBCDriver',
    urlTemplate: 'jdbc:as400://{host}/{database}',
    maven: { group: 'net.sf.jt400', artifact: 'jt400' },
    homepage: 'https://github.com/IBM/JTOpen',
    notes:
      'IBM i connections keep using the built-in catalog queries; only the jt400 version changes. ' +
      'The URL and connection properties are built by the app.',
  },
  sqlite: {
    dbType: 'sqlite',
    driverClass: 'org.sqlite.JDBC',
    urlTemplate: 'jdbc:sqlite:{database}',
    maven: { group: 'org.xerial', artifact: 'sqlite-jdbc' },
    homepage: 'https://github.com/xerial/sqlite-jdbc',
  },
};

/** Sözleşmedeki (JSON'a çevrilebilir) hali. */
export function publicPresets(): JdbcDriverPreset[] {
  return Object.values(DRIVER_PRESETS).map(
    ({ versionFilter: _versionFilter, ...preset }) => preset,
  );
}
