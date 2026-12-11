import type { JdbcDatabaseType, JdbcDriverPreset } from '@tiger-database-studio/contracts';

export interface DriverPresetDefinition extends JdbcDriverPreset {
  /** Versions shown in the Maven version list (e.g. jre11 for SQL Server). */
  versionFilter?: RegExp;
}

/** Pre-releases (alpha, beta, RC, SNAPSHOT) are hidden from the list by default. */
export const PRERELEASE = /(alpha|beta|rc\d*|snapshot|preview|-m\d+)/i;

/**
 * Recommended JDBC driver for each database type. The "Download from Maven
 * Central" option uses these artifacts; the URL template and class name are
 * initial values for the form.
 */
export const DRIVER_PRESETS: Record<JdbcDatabaseType, DriverPresetDefinition> = {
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
  db2: {
    dbType: 'db2',
    driverClass: 'com.ibm.db2.jcc.DB2Driver',
    urlTemplate: 'jdbc:db2://{host}:{port}/{database}',
    maven: { group: 'com.ibm.db2', artifact: 'jcc' },
    // IBM also publishes one-off fix builds such as 12.1.5.0_special_89304.
    versionFilter: /^\d+(\.\d+)+$/,
    homepage: 'https://www.ibm.com/support/pages/db2-jdbc-driver-versions-and-downloads',
    notes:
      'IBM Data Server Driver for JDBC (db2jcc4). Db2 connections keep using the built-in catalog queries; ' +
      'the URL and connection properties are built by the app. The driver is licensed by IBM.',
  },
  sqlite: {
    dbType: 'sqlite',
    driverClass: 'org.sqlite.JDBC',
    urlTemplate: 'jdbc:sqlite:{database}',
    maven: { group: 'org.xerial', artifact: 'sqlite-jdbc' },
    homepage: 'https://github.com/xerial/sqlite-jdbc',
  },
};

/** Contract (JSON-serializable) form. */
export function publicPresets(): JdbcDriverPreset[] {
  return Object.values(DRIVER_PRESETS).map(
    ({ versionFilter: _versionFilter, ...preset }) => preset,
  );
}
