import type {
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseType,
  SchemaSnapshotResponse,
  SchemaSnapshotTable,
} from '@tukaka/contracts';

import { quoteIdentifier } from './resultFormats.ts';

/**
 * İki şemanın yapısını karşılaştırır ve hedefi kaynağa benzetecek SQL'i
 * üretir. Yön: kaynak (source) → hedef (target); "eklenen" kaynakta olup
 * hedefte olmayan demektir.
 */

export type SnapshotColumn = SchemaSnapshotTable['columns'][number];

export interface ColumnChange {
  name: string;
  source: SnapshotColumn;
  target: SnapshotColumn;
  typeChanged: boolean;
  nullableChanged: boolean;
  keyChanged: boolean;
}

export interface TableDiff {
  /** Kaynaktaki ad. */
  name: string;
  /** Hedefteki ad (büyük/küçük harf farklı olabilir). */
  targetName: string;
  type: 'table' | 'view';
  addedColumns: SnapshotColumn[];
  removedColumns: SnapshotColumn[];
  changedColumns: ColumnChange[];
  /** İki tarafta da indeks bilgisi yoksa null. */
  addedIndexes: DatabaseIndex[] | null;
  removedIndexes: DatabaseIndex[] | null;
  addedForeignKeys: DatabaseForeignKey[];
  removedForeignKeys: DatabaseForeignKey[];
}

export interface SchemaDiff {
  onlyInSource: SchemaSnapshotTable[];
  onlyInTarget: SchemaSnapshotTable[];
  changed: TableDiff[];
  identical: string[];
}

export interface DiffOptions {
  /** Kolon tiplerini karşılaştırma (farklı veritabanı türleri arasında yararlı). */
  ignoreTypes?: boolean;
}

const key = (name: string) => name.toLowerCase();

/** Tip yazımı farklarını (büyük/küçük harf, boşluk) yok sayar. */
export function normalizeType(type: string): string {
  return type
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim();
}

const indexSignature = (index: DatabaseIndex) =>
  `${index.unique ? 'u' : ''}:${index.columns.map(key).join(',')}`;

const foreignKeySignature = (fk: DatabaseForeignKey) =>
  `${fk.columns.map(key).join(',')}>${key(fk.referencedTable)}(${fk.referencedColumns.map(key).join(',')})`;

/** a'da olup b'de imzası bulunmayanlar. */
function missing<T>(a: T[], b: T[], signature: (item: T) => string): T[] {
  const present = new Set(b.map(signature));
  return a.filter((item) => !present.has(signature(item)));
}

function diffTable(
  source: SchemaSnapshotTable,
  target: SchemaSnapshotTable,
  sourceKeys: DatabaseForeignKey[],
  targetKeys: DatabaseForeignKey[],
  options: DiffOptions,
): TableDiff {
  const targetColumns = new Map(target.columns.map((column) => [key(column.name), column]));
  const sourceColumns = new Set(source.columns.map((column) => key(column.name)));

  const changedColumns: ColumnChange[] = [];
  for (const column of source.columns) {
    const other = targetColumns.get(key(column.name));
    if (!other) continue;
    const typeChanged =
      !options.ignoreTypes && normalizeType(column.dataType) !== normalizeType(other.dataType);
    const nullableChanged = column.nullable !== other.nullable;
    const keyChanged = column.isPrimaryKey !== other.isPrimaryKey;
    if (typeChanged || nullableChanged || keyChanged) {
      changedColumns.push({ name: column.name, source: column, target: other, typeChanged, nullableChanged, keyChanged });
    }
  }

  // Birincil anahtarlar kolonlarda karşılaştırılır.
  const sourceIndexes = source.indexes?.filter((index) => !index.primary) ?? null;
  const targetIndexes = target.indexes?.filter((index) => !index.primary) ?? null;
  const compareIndexes = sourceIndexes !== null && targetIndexes !== null;

  return {
    name: source.name,
    targetName: target.name,
    type: source.type,
    addedColumns: source.columns.filter((column) => !targetColumns.has(key(column.name))),
    removedColumns: target.columns.filter((column) => !sourceColumns.has(key(column.name))),
    changedColumns,
    addedIndexes: compareIndexes ? missing(sourceIndexes, targetIndexes, indexSignature) : null,
    removedIndexes: compareIndexes ? missing(targetIndexes, sourceIndexes, indexSignature) : null,
    addedForeignKeys: missing(sourceKeys, targetKeys, foreignKeySignature),
    removedForeignKeys: missing(targetKeys, sourceKeys, foreignKeySignature),
  };
}

export function hasChanges(diff: TableDiff): boolean {
  return (
    diff.addedColumns.length > 0 ||
    diff.removedColumns.length > 0 ||
    diff.changedColumns.length > 0 ||
    (diff.addedIndexes?.length ?? 0) > 0 ||
    (diff.removedIndexes?.length ?? 0) > 0 ||
    diff.addedForeignKeys.length > 0 ||
    diff.removedForeignKeys.length > 0
  );
}

export function diffSchemas(
  source: Pick<SchemaSnapshotResponse, 'tables' | 'foreignKeys'>,
  target: Pick<SchemaSnapshotResponse, 'tables' | 'foreignKeys'>,
  options: DiffOptions = {},
): SchemaDiff {
  const targetTables = new Map(target.tables.map((table) => [key(table.name), table]));
  const sourceTables = new Set(source.tables.map((table) => key(table.name)));
  const keysOf = (keys: DatabaseForeignKey[], table: string) =>
    keys.filter((fk) => key(fk.table) === key(table));

  const result: SchemaDiff = { onlyInSource: [], onlyInTarget: [], changed: [], identical: [] };

  for (const table of source.tables) {
    const other = targetTables.get(key(table.name));
    if (!other) {
      result.onlyInSource.push(table);
      continue;
    }
    const diff = diffTable(
      table,
      other,
      keysOf(source.foreignKeys, table.name),
      keysOf(target.foreignKeys, other.name),
      options,
    );
    if (hasChanges(diff)) result.changed.push(diff);
    else result.identical.push(table.name);
  }

  result.onlyInTarget = target.tables.filter((table) => !sourceTables.has(key(table.name)));
  return result;
}

// ---------------------------------------------------------------------------
// Eşitleme betiği
// ---------------------------------------------------------------------------

export interface SyncTarget {
  type: DatabaseType;
  schema: string;
  /** Kaynağın veritabanı türü (farklıysa uyarı eklenir). */
  sourceType: DatabaseType;
}

function names(target: SyncTarget) {
  const quote = (name: string) => quoteIdentifier(name, target.type);
  const table = (name: string) => `${quote(target.schema)}.${quote(name)}`;
  const list = (columns: string[]) => columns.map(quote).join(', ');
  return { quote, table, list };
}

const commented = (sql: string) =>
  sql
    .split('\n')
    .map((line) => `-- ${line}`)
    .join('\n');

function columnDefinition(target: SyncTarget, column: SnapshotColumn): string {
  const { quote } = names(target);
  if (target.type === 'clickhouse') {
    const type = column.nullable && !/^Nullable\(/i.test(column.dataType) ? `Nullable(${column.dataType})` : column.dataType;
    return `${quote(column.name)} ${type}`;
  }
  return `${quote(column.name)} ${column.dataType}${column.nullable ? '' : ' NOT NULL'}`;
}

function createTable(target: SyncTarget, table: SchemaSnapshotTable): string {
  const { quote, table: name, list } = names(target);
  const keys = table.columns.filter((column) => column.isPrimaryKey).map((column) => column.name);
  const lines = table.columns.map((column) => `  ${columnDefinition(target, column)}`);
  if (keys.length > 0 && target.type !== 'clickhouse') lines.push(`  PRIMARY KEY (${list(keys)})`);
  let sql = `CREATE TABLE ${name(table.name)} (\n${lines.join(',\n')}\n)`;
  if (target.type === 'clickhouse') {
    sql += `\nENGINE = MergeTree\nORDER BY ${keys.length ? `(${keys.map(quote).join(', ')})` : 'tuple()'}`;
  }
  return `${sql};`;
}

function addColumn(target: SyncTarget, table: string, column: SnapshotColumn): string {
  const keyword = target.type === 'mssql' || target.type === 'oracle' ? 'ADD' : 'ADD COLUMN';
  return `ALTER TABLE ${names(target).table(table)} ${keyword} ${columnDefinition(target, column)};`;
}

function dropColumn(target: SyncTarget, table: string, column: string): string {
  const { table: name, quote } = names(target);
  return `ALTER TABLE ${name(table)} DROP COLUMN ${quote(column)};`;
}

/** Kolonun tipini ve NULL olabilirliğini kaynaktakine çevirir. */
function alterColumn(target: SyncTarget, table: string, change: ColumnChange): string {
  const { table: name, quote } = names(target);
  const t = name(table);
  const c = quote(change.name);
  const { dataType, nullable } = change.source;
  const nullSql = nullable ? 'NULL' : 'NOT NULL';
  const statements: string[] = [];

  switch (target.type) {
    case 'postgresql':
      if (change.typeChanged) statements.push(`ALTER TABLE ${t} ALTER COLUMN ${c} TYPE ${dataType};`);
      if (change.nullableChanged)
        statements.push(`ALTER TABLE ${t} ALTER COLUMN ${c} ${nullable ? 'DROP' : 'SET'} NOT NULL;`);
      break;
    case 'db2i':
      if (change.typeChanged) statements.push(`ALTER TABLE ${t} ALTER COLUMN ${c} SET DATA TYPE ${dataType};`);
      if (change.nullableChanged)
        statements.push(`ALTER TABLE ${t} ALTER COLUMN ${c} ${nullable ? 'DROP' : 'SET'} NOT NULL;`);
      break;
    case 'mysql':
    case 'mariadb':
      statements.push(`ALTER TABLE ${t} MODIFY COLUMN ${c} ${dataType} ${nullSql};`);
      break;
    case 'mssql':
      statements.push(`ALTER TABLE ${t} ALTER COLUMN ${c} ${dataType} ${nullSql};`);
      break;
    case 'oracle':
      // NULL olabilirlik aynıysa Oracle hata verir; yalnızca değişeni yaz.
      statements.push(
        `ALTER TABLE ${t} MODIFY (${c}${change.typeChanged ? ` ${dataType}` : ''}${change.nullableChanged ? ` ${nullSql}` : ''});`,
      );
      break;
    case 'clickhouse':
      statements.push(
        `ALTER TABLE ${t} MODIFY COLUMN ${c} ${nullable && !/^Nullable\(/i.test(dataType) ? `Nullable(${dataType})` : dataType};`,
      );
      break;
    case 'sqlite':
      statements.push(
        `-- SQLite cannot change a column (${change.name}: ${change.target.dataType} → ${dataType}); recreate the table.`,
      );
      break;
  }
  return statements.join('\n');
}

function createIndex(target: SyncTarget, table: string, index: DatabaseIndex): string {
  const { table: name, quote, list } = names(target);
  // SQLite ve PostgreSQL'de indeks şemaya, diğerlerinde tabloya aittir.
  const indexName = target.type === 'sqlite' ? `${quote(target.schema)}.${quote(index.name)}` : quote(index.name);
  const on = target.type === 'sqlite' ? quote(table) : name(table);
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${indexName} ON ${on} (${list(index.columns)});`;
}

function dropIndex(target: SyncTarget, table: string, index: DatabaseIndex): string {
  const { table: name, quote } = names(target);
  switch (target.type) {
    case 'mysql':
    case 'mariadb':
    case 'mssql':
      return `DROP INDEX ${quote(index.name)} ON ${name(table)};`;
    case 'clickhouse':
      return `ALTER TABLE ${name(table)} DROP INDEX ${quote(index.name)};`;
    default:
      return `DROP INDEX ${quote(target.schema)}.${quote(index.name)};`;
  }
}

function addForeignKey(target: SyncTarget, fk: DatabaseForeignKey): string {
  const { table: name, quote, list } = names(target);
  if (target.type === 'sqlite' || target.type === 'clickhouse') {
    return `-- ${target.type === 'sqlite' ? 'SQLite' : 'ClickHouse'} cannot add foreign key ${fk.name} (${fk.columns.join(', ')} → ${fk.referencedTable}) to an existing table.`;
  }
  return `ALTER TABLE ${name(fk.table)} ADD CONSTRAINT ${quote(fk.name)} FOREIGN KEY (${list(fk.columns)}) REFERENCES ${name(fk.referencedTable)} (${list(fk.referencedColumns)});`;
}

function dropForeignKey(target: SyncTarget, fk: DatabaseForeignKey): string {
  const { table: name, quote } = names(target);
  const keyword = target.type === 'mysql' || target.type === 'mariadb' ? 'FOREIGN KEY' : 'CONSTRAINT';
  return `ALTER TABLE ${name(fk.table)} DROP ${keyword} ${quote(fk.name)};`;
}

/**
 * Hedefi kaynağa benzetecek SQL. Silme işlemleri (DROP TABLE/COLUMN/INDEX/
 * FOREIGN KEY) yorum satırı olarak yazılır; gözden geçirip açmak kullanıcıya
 * kalır. Betik çalıştırılmaz, editörde açılır.
 */
export function syncScript(diff: SchemaDiff, target: SyncTarget): string {
  const out: string[] = [
    `-- Schema sync script: makes ${target.schema} (${target.type}) match the source schema.`,
    '-- Review before running. Statements that delete objects or data are commented out.',
  ];
  if (target.sourceType !== target.type) {
    out.push(
      `-- Source is ${target.sourceType}: column types are copied as they are and may need adjusting for ${target.type}.`,
    );
  }

  const section = (title: string, statements: string[]) => {
    if (statements.length === 0) return;
    out.push('', `-- ${title}`, ...statements);
  };

  const views = diff.onlyInSource.filter((table) => table.type === 'view');
  section(
    'New tables',
    diff.onlyInSource.filter((table) => table.type === 'table').map((table) => createTable(target, table)),
  );
  section(
    'Views missing in the target (copy their definition from the source DDL)',
    views.map((view) => `-- ${view.name}`),
  );

  for (const table of diff.changed) {
    const statements = [
      ...table.addedColumns.map((column) => addColumn(target, table.targetName, column)),
      ...table.changedColumns
        .filter((change) => change.typeChanged || change.nullableChanged)
        .map((change) => alterColumn(target, table.targetName, change)),
      ...table.changedColumns
        .filter((change) => change.keyChanged)
        .map(
          (change) =>
            `-- Primary key differs on ${change.name} (source: ${change.source.isPrimaryKey ? 'key' : 'not a key'}); change the primary key by hand.`,
        ),
      ...(table.addedIndexes ?? []).map((index) => createIndex(target, table.targetName, index)),
      ...table.addedForeignKeys.map((fk) => addForeignKey(target, { ...fk, table: table.targetName })),
      ...table.removedForeignKeys.map((fk) => commented(dropForeignKey(target, fk))),
      ...(table.removedIndexes ?? []).map((index) => commented(dropIndex(target, table.targetName, index))),
      ...table.removedColumns.map((column) => commented(dropColumn(target, table.targetName, column.name))),
    ];
    section(`Table ${table.targetName}`, statements);
  }

  section(
    'Only in the target (uncomment to drop)',
    diff.onlyInTarget.map((table) =>
      commented(`DROP ${table.type === 'view' ? 'VIEW' : 'TABLE'} ${names(target).table(table.name)};`),
    ),
  );

  if (out.length <= 3) out.push('', '-- The schemas have the same structure; nothing to do.');
  return `${out.join('\n')}\n`;
}
