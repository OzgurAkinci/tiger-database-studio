import { ConnectionProfile } from '../connections/connections.service';
import {
  CompletionData,
  DatabaseColumn,
  DatabaseDriver,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  ExplainResult,
  groupCompletionRows,
  SchemaColumnRow,
} from './database-driver.interface';
import { buildSequenceDdl } from './ddl-builders';
import { formatDdl } from './ddl-format';
import { JdbcBridge } from './jdbc/jdbc-bridge';
import {
  BridgeSqlDriver,
  type BridgeConnectionConfig,
  type BridgeDriverJars,
} from './jdbc/bridge-sql-driver';
import { db2Dialect } from './sql-dialects';

type Row = Record<string, unknown>;

export const DB2_DRIVER_CLASS = 'com.ibm.db2.jcc.DB2Driver';

/** Schemas created by Db2 itself; hidden in the explorer. */
const SYSTEM_SCHEMA_FILTER = `(SCHEMANAME NOT LIKE 'SYS%' AND SCHEMANAME NOT IN ('NULLID', 'SQLJ', 'DB2INST1_TOOLS'))`;

/** Ports of IBM i host servers, which Db2 for LUW connections cannot use. */
const IBM_I_PORTS = new Set([449, 8471, 9471]);

/**
 * Column type as written in DDL, from SYSCAT.COLUMNS (`c`). CHARACTER is shown
 * as CHAR and DECFLOAT by its precision; CHAR/VARCHAR with code page 0 are
 * FOR BIT DATA.
 */
const COLUMN_TYPE = `
  CASE
    WHEN c.TYPESCHEMA NOT IN ('SYSIBM', 'SYSIBM  ') THEN RTRIM(c.TYPESCHEMA) || '.' || c.TYPENAME
    WHEN c.TYPENAME IN ('CHARACTER', 'VARCHAR', 'GRAPHIC', 'VARGRAPHIC', 'BINARY', 'VARBINARY', 'CLOB', 'BLOB', 'DBCLOB')
      THEN CASE c.TYPENAME WHEN 'CHARACTER' THEN 'CHAR' ELSE c.TYPENAME END
        || '(' || TRIM(CHAR(c.LENGTH)) || ')'
        || CASE WHEN c.CODEPAGE = 0 AND c.TYPENAME IN ('CHARACTER', 'VARCHAR') THEN ' FOR BIT DATA' ELSE '' END
    WHEN c.TYPENAME IN ('DECIMAL', 'NUMERIC')
      THEN 'DECIMAL(' || TRIM(CHAR(c.LENGTH)) || ',' || TRIM(CHAR(c.SCALE)) || ')'
    WHEN c.TYPENAME = 'DECFLOAT' THEN CASE WHEN c.LENGTH = 8 THEN 'DECFLOAT(16)' ELSE 'DECFLOAT(34)' END
    WHEN c.TYPENAME = 'TIMESTAMP' AND c.SCALE <> 6 THEN 'TIMESTAMP(' || TRIM(CHAR(c.SCALE)) || ')'
    ELSE c.TYPENAME
  END`;

/**
 * JCC JDBC URL and connection properties. `database` is the database name
 * (e.g. SAMPLE); the default schema is the user name.
 */
export function db2JdbcConfig(connection: ConnectionProfile): BridgeConnectionConfig {
  if (!connection.host) {
    throw new Error('Invalid Db2 connection configuration: host is required.');
  }

  const database = connection.database?.trim();
  if (!database) {
    throw new Error('Invalid Db2 connection configuration: the database name is required (for example SAMPLE).');
  }

  if (connection.port && IBM_I_PORTS.has(connection.port)) {
    throw new Error(
      `Port ${connection.port} belongs to an IBM i host server. Use the "IBM i (AS400)" connection type for IBM i, ` +
        'or the Db2 instance port (50000 by default) for Db2 for LUW.',
    );
  }

  const secure = ['require', 'verify-ca', 'verify-full'].includes(connection.ssl_mode);

  return {
    url: `jdbc:db2://${connection.host}:${connection.port ?? 50000}/${database}`,
    driverClass: DB2_DRIVER_CLASS,
    properties: {
      // Full message text instead of only SQLCODE/SQLSTATE.
      retrieveMessagesFromServerOnGetMessage: 'true',
      sslConnection: secure ? 'true' : 'false',
      // Read LOBs fully so values stay valid after the result set is closed.
      progressiveStreaming: '2',
      fullyMaterializeLobData: 'true',
      clientProgramName: 'TigerStudio',
      clientApplicationInformation: 'Tiger Database Studio',
    },
  };
}

/** Message for a Db2 connection without the IBM JDBC driver. */
export const DB2_DRIVER_MISSING =
  'Db2 for LUW needs the IBM Data Server Driver for JDBC (db2jcc4), which is not bundled. ' +
  'Open Drivers, add a driver for Db2 and choose "Download from Maven Central" (com.ibm.db2:jcc), ' +
  'or add db2jcc4.jar from your Db2 client.';

const DELETE_RULES: Record<string, string> = { C: 'CASCADE', N: 'SET NULL', R: 'RESTRICT' };

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value));

/**
 * Db2 for Linux, UNIX and Windows over the IBM JCC driver (from Drivers). The
 * explorer reads the SYSCAT catalog views; DDL is built from the catalog.
 */
export class Db2Driver extends BridgeSqlDriver implements DatabaseDriver {
  readonly dialect = db2Dialect;

  constructor(bridge: JdbcBridge, custom: BridgeDriverJars, ownsBridge = false) {
    super(bridge, custom, ownsBridge);
  }

  protected connectionConfig(connection: ConnectionProfile): BridgeConnectionConfig {
    return db2JdbcConfig(connection);
  }

  async testConnection(connection: ConnectionProfile, password: string | null): Promise<void> {
    await this.rows(connection, password, 'SELECT 1 AS "ok" FROM SYSIBM.SYSDUMMY1');
  }

  async getSchemas(connection: ConnectionProfile, password: string | null): Promise<DatabaseSchema[]> {
    return this.rows<DatabaseSchema & Row>(
      connection,
      password,
      `SELECT RTRIM(SCHEMANAME) AS "name" FROM SYSCAT.SCHEMATA
       WHERE ${SYSTEM_SCHEMA_FILTER} OR SCHEMANAME = CURRENT SCHEMA
       ORDER BY SCHEMANAME`,
    );
  }

  async getTables(connection: ConnectionProfile, password: string | null, schema: string): Promise<DatabaseTable[]> {
    // T: table, V: view, S: materialized query table, G: temporary, U/W: typed table/view, N: nickname.
    const rows = await this.rows<{ name: string; type: string }>(
      connection,
      password,
      `SELECT TABNAME AS "name", TYPE AS "type" FROM SYSCAT.TABLES
       WHERE TABSCHEMA = ? AND TYPE IN ('T', 'V', 'S', 'G', 'U', 'W', 'N')
       ORDER BY TABNAME`,
      [schema],
    );

    return rows.map((row) => ({
      name: row.name,
      schema,
      type: row.type === 'V' || row.type === 'W' ? 'view' : 'table',
    }));
  }

  async getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]> {
    const rows = await this.rows<Row>(
      connection,
      password,
      `
        SELECT
          c.COLNAME AS "name",
          ${COLUMN_TYPE} AS "dataType",
          c.NULLS AS "nullable",
          c.DEFAULT AS "defaultValue",
          c.COLNO AS "position",
          CASE WHEN c.KEYSEQ IS NULL THEN 0 ELSE 1 END AS "isPrimaryKey",
          COALESCE(fk.IS_FK, 0) AS "isForeignKey",
          c.REMARKS AS "comment"
        FROM SYSCAT.COLUMNS c
        LEFT JOIN (
          SELECT k.COLNAME, 1 AS IS_FK
          FROM SYSCAT.KEYCOLUSE k
          JOIN SYSCAT.TABCONST t
            ON t.CONSTNAME = k.CONSTNAME AND t.TABSCHEMA = k.TABSCHEMA AND t.TABNAME = k.TABNAME
          WHERE t.TYPE = 'F' AND k.TABSCHEMA = ? AND k.TABNAME = ?
          GROUP BY k.COLNAME
        ) fk ON fk.COLNAME = c.COLNAME
        WHERE c.TABSCHEMA = ? AND c.TABNAME = ?
        ORDER BY c.COLNO
      `,
      [schema, table, schema, table],
    );

    return rows.map((row) => ({
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: row.nullable === 'Y',
      defaultValue: typeof row.defaultValue === 'string' ? row.defaultValue.trim() || null : null,
      isPrimaryKey: Number(row.isPrimaryKey) === 1,
      isForeignKey: Number(row.isForeignKey) === 1,
      position: Number(row.position) + 1,
      comment: typeof row.comment === 'string' ? row.comment.trim() || null : null,
    }));
  }

  async getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData> {
    const [current] = await this.rows<{ name: string }>(
      connection,
      password,
      'SELECT RTRIM(CURRENT SCHEMA) AS "name" FROM SYSIBM.SYSDUMMY1',
    );

    const limit = Math.max(1, Math.floor(maxColumns)) + 1;
    const rows = await this.rows<{ schema: string; table: string; column: string }>(
      connection,
      password,
      `SELECT RTRIM(c.TABSCHEMA) AS "schema", c.TABNAME AS "table", c.COLNAME AS "column"
       FROM SYSCAT.COLUMNS c
       WHERE c.TABSCHEMA IN (
         SELECT SCHEMANAME FROM SYSCAT.SCHEMATA
         WHERE ${SYSTEM_SCHEMA_FILTER} OR SCHEMANAME = CURRENT SCHEMA
       )
       ORDER BY c.TABSCHEMA, c.TABNAME, c.COLNO
       FETCH FIRST ${limit} ROWS ONLY`,
      [],
      limit,
    );

    return { defaultSchema: current?.name ?? null, ...groupCompletionRows(rows, maxColumns) };
  }

  /** Primary key and unique constraints, one row per column. */
  private keyConstraintRows(connection: ConnectionProfile, password: string | null, schema: string, table: string) {
    return this.rows<{ name: string; type: string; column: string }>(
      connection,
      password,
      `SELECT t.CONSTNAME AS "name", t.TYPE AS "type", k.COLNAME AS "column"
       FROM SYSCAT.TABCONST t
       JOIN SYSCAT.KEYCOLUSE k
         ON k.CONSTNAME = t.CONSTNAME AND k.TABSCHEMA = t.TABSCHEMA AND k.TABNAME = t.TABNAME
       WHERE t.TABSCHEMA = ? AND t.TABNAME = ? AND t.TYPE IN ('P', 'U')
       ORDER BY t.TYPE, t.CONSTNAME, k.COLSEQ`,
      [schema, table],
    );
  }

  async getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]> {
    const constraints = await this.keyConstraintRows(connection, password, schema, table);

    // Indexes Db2 created for the constraints above (SYSTEM_REQUIRED) are left out.
    const indexes = await this.rows<{ name: string; unique: string; column: string }>(
      connection,
      password,
      `SELECT i.INDNAME AS "name", i.UNIQUERULE AS "unique", u.COLNAME AS "column"
       FROM SYSCAT.INDEXES i
       JOIN SYSCAT.INDEXCOLUSE u ON u.INDSCHEMA = i.INDSCHEMA AND u.INDNAME = i.INDNAME
       WHERE i.TABSCHEMA = ? AND i.TABNAME = ? AND i.SYSTEM_REQUIRED = 0
         AND i.INDEXTYPE IN ('REG', 'CLUS') AND u.COLORDER <> 'I'
       ORDER BY i.INDNAME, u.COLSEQ`,
      [schema, table],
    );

    const result = new Map<string, DatabaseIndex>();

    for (const row of constraints) {
      const entry = result.get(row.name) ?? { name: row.name, columns: [], unique: true, primary: row.type === 'P' };
      entry.columns.push(row.column);
      result.set(row.name, entry);
    }

    for (const row of indexes) {
      const key = `index:${row.name}`;
      const entry = result.get(key) ?? { name: row.name, columns: [], unique: row.unique !== 'D', primary: false };
      entry.columns.push(row.column);
      result.set(key, entry);
    }

    return [...result.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  private async foreignKeyRows(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ) {
    return this.rows<{
      name: string;
      table: string;
      column: string;
      referencedSchema: string;
      referencedTable: string;
      referencedColumn: string;
      deleteRule: string;
      updateRule: string;
    }>(
      connection,
      password,
      `
        SELECT
          r.CONSTNAME AS "name",
          r.TABNAME AS "table",
          fk.COLNAME AS "column",
          RTRIM(r.REFTABSCHEMA) AS "referencedSchema",
          r.REFTABNAME AS "referencedTable",
          pk.COLNAME AS "referencedColumn",
          r.DELETERULE AS "deleteRule",
          r.UPDATERULE AS "updateRule"
        FROM SYSCAT.REFERENCES r
        JOIN SYSCAT.KEYCOLUSE fk
          ON fk.CONSTNAME = r.CONSTNAME AND fk.TABSCHEMA = r.TABSCHEMA AND fk.TABNAME = r.TABNAME
        JOIN SYSCAT.KEYCOLUSE pk
          ON pk.CONSTNAME = r.REFKEYNAME AND pk.TABSCHEMA = r.REFTABSCHEMA AND pk.TABNAME = r.REFTABNAME
          AND pk.COLSEQ = fk.COLSEQ
        WHERE r.TABSCHEMA = ? ${table ? 'AND r.TABNAME = ?' : ''}
        ORDER BY r.TABNAME, r.CONSTNAME, fk.COLSEQ
      `,
      table ? [schema, table] : [schema],
    );
  }

  async getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]> {
    return [...this.groupForeignKeys(await this.foreignKeyRows(connection, password, schema, table)).values()].map(
      ({ deleteRule: _deleteRule, updateRule: _updateRule, ...key }) => key,
    );
  }

  private groupForeignKeys(rows: Awaited<ReturnType<Db2Driver['foreignKeyRows']>>) {
    const keys = new Map<string, DatabaseForeignKey & { deleteRule: string; updateRule: string }>();

    for (const row of rows) {
      const id = `${row.table}.${row.name}`;
      const key = keys.get(id) ?? {
        name: row.name,
        table: row.table,
        columns: [],
        referencedSchema: row.referencedSchema,
        referencedTable: row.referencedTable,
        referencedColumns: [],
        deleteRule: text(row.deleteRule),
        updateRule: text(row.updateRule),
      };
      key.columns.push(row.column);
      key.referencedColumns.push(row.referencedColumn);
      keys.set(id, key);
    }

    return keys;
  }

  async getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]> {
    const rows = await this.rows<Row>(
      connection,
      password,
      `SELECT c.TABNAME AS "table", c.COLNAME AS "name", ${COLUMN_TYPE} AS "dataType",
              c.NULLS AS "nullable", CASE WHEN c.KEYSEQ IS NULL THEN 0 ELSE 1 END AS "isPrimaryKey"
       FROM SYSCAT.COLUMNS c
       JOIN SYSCAT.TABLES t ON t.TABSCHEMA = c.TABSCHEMA AND t.TABNAME = c.TABNAME
       WHERE c.TABSCHEMA = ? AND t.TYPE IN ('T', 'V', 'S', 'G', 'U', 'W', 'N')
       ORDER BY c.TABNAME, c.COLNO`,
      [schema],
    );

    return rows.map((row) => ({
      table: String(row.table),
      name: String(row.name),
      dataType: String(row.dataType),
      nullable: row.nullable === 'Y',
      isPrimaryKey: Number(row.isPrimaryKey) === 1,
      isForeignKey: false,
    }));
  }

  async getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null> {
    const [object] = await this.rows<{ type: string; remarks: string | null }>(
      connection,
      password,
      'SELECT TYPE AS "type", REMARKS AS "remarks" FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ?',
      [schema, table],
    );

    if (!object) return null;

    const quote = this.dialect.quoteIdentifier;
    const tableRef = `${quote(schema)}.${quote(table)}`;
    const type = text(object.type);

    // Views and materialized query tables keep their full CREATE statement.
    if (type === 'V' || type === 'W' || type === 'S') {
      const [view] = await this.rows<{ text: string }>(
        connection,
        password,
        'SELECT TEXT AS "text" FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?',
        [schema, table],
      );
      return view?.text ? formatDdl(`${view.text.trim().replace(/;$/, '')};`) : null;
    }

    if (type === 'A') {
      const definition = await this.aliasDefinition(connection, password, schema, table);
      return definition;
    }

    return this.buildTableDdl(connection, password, schema, table, tableRef, object.remarks);
  }

  /** CREATE TABLE from SYSCAT: columns, keys, checks, foreign keys, indexes and comments. */
  private async buildTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
    tableRef: string,
    tableRemarks: string | null,
  ): Promise<string> {
    const quote = this.dialect.quoteIdentifier;
    const list = (names: string[]) => names.map(quote).join(', ');

    const [columns, identities, keyRows, checks, foreignKeyRows, indexColumns] = await Promise.all([
      this.rows<Row>(
        connection,
        password,
        `SELECT c.COLNAME AS "name", ${COLUMN_TYPE} AS "dataType", c.NULLS AS "nullable", c.DEFAULT AS "defaultValue",
                c.IDENTITY AS "identity", c.GENERATED AS "generated", c.ROWCHANGETIMESTAMP AS "rowChange",
                c.TEXT AS "expression", c.REMARKS AS "remarks"
         FROM SYSCAT.COLUMNS c
         WHERE c.TABSCHEMA = ? AND c.TABNAME = ?
         ORDER BY c.COLNO`,
        [schema, table],
      ),
      this.rows<Row>(
        connection,
        password,
        `SELECT COLNAME AS "name", START AS "start", INCREMENT AS "increment", CACHE AS "cache", CYCLE AS "cycle"
         FROM SYSCAT.COLIDENTATTRIBUTES WHERE TABSCHEMA = ? AND TABNAME = ?`,
        [schema, table],
      ).catch(() => [] as Row[]),
      this.keyConstraintRows(connection, password, schema, table),
      this.rows<{ name: string; text: string }>(
        connection,
        password,
        `SELECT CONSTNAME AS "name", TEXT AS "text" FROM SYSCAT.CHECKS
         WHERE TABSCHEMA = ? AND TABNAME = ? AND TYPE = 'C' ORDER BY CONSTNAME`,
        [schema, table],
      ),
      this.foreignKeyRows(connection, password, schema, table),
      this.rows<{ schema: string; name: string; unique: string; column: string; order: string }>(
        connection,
        password,
        `SELECT RTRIM(i.INDSCHEMA) AS "schema", i.INDNAME AS "name", i.UNIQUERULE AS "unique",
                u.COLNAME AS "column", u.COLORDER AS "order"
         FROM SYSCAT.INDEXES i
         JOIN SYSCAT.INDEXCOLUSE u ON u.INDSCHEMA = i.INDSCHEMA AND u.INDNAME = i.INDNAME
         WHERE i.TABSCHEMA = ? AND i.TABNAME = ? AND i.SYSTEM_REQUIRED = 0 AND i.INDEXTYPE IN ('REG', 'CLUS')
         ORDER BY i.INDNAME, u.COLSEQ`,
        [schema, table],
      ),
    ]);

    const identityOf = new Map(identities.map((row) => [String(row.name), row]));

    const lines = columns.map((column) => {
      const parts = [quote(String(column.name)), String(column.dataType)];
      const generated = text(column.generated);

      if (text(column.identity) === 'Y') {
        const identity = identityOf.get(String(column.name));
        const options = identity
          ? [
              `START WITH ${text(identity.start)}`,
              `INCREMENT BY ${text(identity.increment)}`,
              Number(identity.cache) > 1 ? `CACHE ${text(identity.cache)}` : 'NO CACHE',
              ...(text(identity.cycle) === 'Y' ? ['CYCLE'] : []),
            ].join(' ')
          : '';
        parts.push(
          `GENERATED ${generated === 'A' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${options ? ` (${options})` : ''}`,
        );
      } else if (text(column.rowChange) === 'Y') {
        parts.push(`GENERATED ${generated === 'A' ? 'ALWAYS' : 'BY DEFAULT'} FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP`);
      } else if (generated && text(column.expression)) {
        // TEXT holds "AS (expression)".
        parts.push(`GENERATED ALWAYS ${text(column.expression)}`);
      } else if (text(column.defaultValue)) {
        parts.push(`DEFAULT ${text(column.defaultValue)}`);
      }

      if (column.nullable !== 'Y') parts.push('NOT NULL');
      return `  ${parts.join(' ')}`;
    });

    // Primary key first, then unique constraints.
    const keys = new Map<string, { type: string; columns: string[] }>();
    for (const row of keyRows) {
      const key = keys.get(row.name) ?? { type: text(row.type), columns: [] };
      key.columns.push(row.column);
      keys.set(row.name, key);
    }
    for (const [name, key] of keys) {
      lines.push(`  CONSTRAINT ${quote(name)} ${key.type === 'P' ? 'PRIMARY KEY' : 'UNIQUE'} (${list(key.columns)})`);
    }

    for (const check of checks) {
      lines.push(`  CONSTRAINT ${quote(check.name)} CHECK (${text(check.text)})`);
    }

    for (const key of this.groupForeignKeys(foreignKeyRows).values()) {
      const rules = [
        DELETE_RULES[key.deleteRule] ? `ON DELETE ${DELETE_RULES[key.deleteRule]}` : '',
        key.updateRule === 'R' ? 'ON UPDATE RESTRICT' : '',
      ].filter(Boolean);
      lines.push(
        `  CONSTRAINT ${quote(key.name)} FOREIGN KEY (${list(key.columns)}) REFERENCES ${quote(key.referencedSchema)}.${quote(key.referencedTable)} (${list(key.referencedColumns)})${rules.length ? ` ${rules.join(' ')}` : ''}`,
      );
    }

    const statements = [`CREATE TABLE ${tableRef} (\n${lines.join(',\n')}\n);`];

    // Indexes (not those Db2 created for constraints), with sort order and INCLUDE columns.
    const byIndex = new Map<string, typeof indexColumns>();
    for (const row of indexColumns) {
      const key = `${row.schema}.${row.name}`;
      byIndex.set(key, [...(byIndex.get(key) ?? []), row]);
    }
    for (const rows of byIndex.values()) {
      statements.push(this.indexStatement(tableRef, rows));
    }

    const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const comments = [
      ...(text(tableRemarks) ? [`COMMENT ON TABLE ${tableRef} IS ${literal(text(tableRemarks))};`] : []),
      ...columns
        .filter((column) => text(column.remarks))
        .map((column) => `COMMENT ON COLUMN ${tableRef}.${quote(String(column.name))} IS ${literal(text(column.remarks))};`),
    ];
    if (comments.length > 0) statements.push(comments.join('\n'));

    return statements.join('\n\n');
  }

  private indexStatement(
    tableRef: string,
    rows: Array<{ schema: string; name: string; unique: string; column: string; order: string }>,
  ): string {
    const quote = this.dialect.quoteIdentifier;
    const [first] = rows;
    const keys = rows
      .filter((row) => row.order !== 'I')
      .map((row) => `${quote(row.column)}${row.order === 'D' ? ' DESC' : ''}`);
    const include = rows.filter((row) => row.order === 'I').map((row) => quote(row.column));

    return (
      `CREATE ${first.unique === 'D' ? '' : 'UNIQUE '}INDEX ${quote(first.schema)}.${quote(first.name)} ` +
      `ON ${tableRef} (${keys.join(', ')})${include.length ? ` INCLUDE (${include.join(', ')})` : ''};`
    );
  }

  private async aliasDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    name: string,
  ): Promise<string> {
    const quote = this.dialect.quoteIdentifier;
    const [row] = await this.rows<{ schema: string; table: string }>(
      connection,
      password,
      `SELECT RTRIM(BASE_TABSCHEMA) AS "schema", BASE_TABNAME AS "table"
       FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ? AND TYPE = 'A'`,
      [schema, name],
    );
    if (!row) throw new Error(`Alias ${quote(schema)}.${quote(name)} not found.`);

    return `CREATE ALIAS ${quote(schema)}.${quote(name)} FOR ${quote(row.schema)}.${quote(row.table)};`;
  }

  async getSchemaObjects(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseSchemaObject[]> {
    const rows = await this.rows<{ name: string; type: DatabaseSchemaObject['type']; table: string | null }>(
      connection,
      password,
      `SELECT SEQNAME AS "name", 'sequence' AS "type", CAST(NULL AS VARCHAR(258)) AS "table"
       FROM SYSCAT.SEQUENCES WHERE SEQSCHEMA = ? AND SEQTYPE = 'S'
       UNION ALL
       SELECT TRIGNAME, 'trigger', TABNAME FROM SYSCAT.TRIGGERS WHERE TRIGSCHEMA = ?
       UNION ALL
       SELECT INDNAME, 'index', TABNAME FROM SYSCAT.INDEXES WHERE INDSCHEMA = ? AND INDEXTYPE IN ('REG', 'CLUS')
       UNION ALL
       SELECT TABNAME, 'synonym', RTRIM(BASE_TABSCHEMA) || '.' || BASE_TABNAME
       FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TYPE = 'A'
       ORDER BY 2, 1`,
      [schema, schema, schema, schema],
    );

    return rows.map((row) => ({ name: row.name, schema, type: row.type, table: row.table ?? null }));
  }

  async getObjectDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    object: Pick<DatabaseSchemaObject, 'name' | 'type' | 'table'>,
  ): Promise<string> {
    const quote = this.dialect.quoteIdentifier;
    const name = `${quote(schema)}.${quote(object.name)}`;

    if (object.type === 'synonym') return this.aliasDefinition(connection, password, schema, object.name);

    if (object.type === 'trigger') {
      const [row] = await this.rows<{ text: string }>(
        connection,
        password,
        'SELECT TEXT AS "text" FROM SYSCAT.TRIGGERS WHERE TRIGSCHEMA = ? AND TRIGNAME = ?',
        [schema, object.name],
      );
      if (!row?.text) throw new Error(`Trigger ${name} not found.`);
      return formatDdl(row.text);
    }

    if (object.type === 'index') {
      const rows = await this.rows<{
        schema: string;
        name: string;
        unique: string;
        column: string;
        order: string;
        tableSchema: string;
        table: string;
      }>(
        connection,
        password,
        `SELECT RTRIM(i.INDSCHEMA) AS "schema", i.INDNAME AS "name", i.UNIQUERULE AS "unique",
                u.COLNAME AS "column", u.COLORDER AS "order",
                RTRIM(i.TABSCHEMA) AS "tableSchema", i.TABNAME AS "table"
         FROM SYSCAT.INDEXES i
         JOIN SYSCAT.INDEXCOLUSE u ON u.INDSCHEMA = i.INDSCHEMA AND u.INDNAME = i.INDNAME
         WHERE i.INDSCHEMA = ? AND i.INDNAME = ?
         ORDER BY u.COLSEQ`,
        [schema, object.name],
      );
      if (rows.length === 0) throw new Error(`Index ${name} not found.`);

      const tableRef = `${quote(rows[0].tableSchema)}.${quote(rows[0].table)}`;
      if (rows[0].unique === 'P') {
        return `ALTER TABLE ${tableRef}\n  ADD PRIMARY KEY (${rows.map((row) => quote(row.column)).join(', ')});`;
      }
      return this.indexStatement(tableRef, rows);
    }

    if (object.type === 'sequence') {
      const [row] = await this.rows<Row>(
        connection,
        password,
        `SELECT PRECISION AS "precision", START AS "start", INCREMENT AS "increment", MINVALUE AS "min",
                MAXVALUE AS "max", CACHE AS "cache", CYCLE AS "cycle"
         FROM SYSCAT.SEQUENCES WHERE SEQSCHEMA = ? AND SEQNAME = ?`,
        [schema, object.name],
      );
      if (!row) throw new Error(`Sequence ${name} not found.`);

      const precision = Number(row.precision);
      const dataType =
        precision === 5 ? 'SMALLINT' : precision === 10 ? 'INTEGER' : precision === 19 ? 'BIGINT' : `DECIMAL(${precision}, 0)`;

      return buildSequenceDdl(this.dialect, schema, object.name, {
        dataType,
        start: row.start,
        increment: row.increment,
        minValue: row.min,
        maxValue: row.max,
        cache: Number(row.cache) || 1,
        cycle: text(row.cycle) === 'Y',
      });
    }

    throw new Error(`Db2 has no ${object.type} objects.`);
  }

  async getRoutines(connection: ConnectionProfile, password: string | null, schema: string): Promise<DatabaseRoutine[]> {
    // ORIGIN: E external, Q SQL-bodied, U sourced (system routines are left out).
    const rows = await this.rows<{ id: string; name: string; type: string }>(
      connection,
      password,
      `SELECT SPECIFICNAME AS "id", ROUTINENAME AS "name", ROUTINETYPE AS "type"
       FROM SYSCAT.ROUTINES
       WHERE ROUTINESCHEMA = ? AND ROUTINETYPE IN ('F', 'P') AND ORIGIN IN ('E', 'Q', 'U')
       ORDER BY ROUTINENAME, SPECIFICNAME`,
      [schema],
    );

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      schema,
      type: text(row.type) === 'P' ? 'procedure' : 'function',
      arguments: null,
      returnType: null,
    }));
  }

  async getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string> {
    const [row] = await this.rows<{ definition: string | null; language: string | null; external: string | null }>(
      connection,
      password,
      `SELECT TEXT AS "definition", LANGUAGE AS "language", IMPLEMENTATION AS "external"
       FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND SPECIFICNAME = ?`,
      [schema, routine.id],
    );

    if (!row) throw new Error('Routine not found.');
    if (row.definition) return formatDdl(row.definition);

    return `-- ${routine.name} is an external routine (${text(row.language) || 'unknown language'}).\n-- Implementation: ${text(row.external) || 'unknown'}`;
  }

  async explain(): Promise<ExplainResult> {
    throw new Error(
      'EXPLAIN is not available for Db2 for LUW yet. Use db2exfmt or IBM Data Studio to view access plans.',
    );
  }
}
