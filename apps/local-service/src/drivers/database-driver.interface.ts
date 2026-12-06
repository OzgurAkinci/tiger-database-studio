
import type {
  ActivityAction,
  ActivitySnapshot,
  ConnectionProfile,
  DatabaseColumn,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseTable,
  ErTable,
  ExplainPlanNode,
  QueryResult,
} from '@tukaka/contracts';

export type {
  DatabaseColumn,
  DatabaseForeignKey,
  DatabaseIndex,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseTable,
  ErTable,
  ExplainPlanNode,
  QueryResult,
} from '@tukaka/contracts';

/** Transaction içinde çalıştırılacak parametreli ifade. */
export interface ParameterizedStatement {
  sql: string;
  parameters: unknown[];
  /**
   * Verilirse, ifade tam olarak bu kadar satırı etkilemelidir; aksi halde
   * transaction geri alınır (ör. birincil anahtarla güncelleme = 1 satır).
   */
  expectedRows?: number;
}

/** expectedRows denetimi; tüm sürücüler transaction içinde çağırır. */
export function assertAffectedRows(
  statement: ParameterizedStatement,
  affected: number,
  index: number,
): void {
  if (statement.expectedRows !== undefined && affected !== statement.expectedRows) {
    throw new Error(
      `Statement ${index + 1} affected ${affected} row(s) instead of ${statement.expectedRows}. ` +
        'The row may have been changed or deleted by someone else. No changes were saved.',
    );
  }
}

export interface ExplainResult {
  nodes: ExplainPlanNode[];
  raw: string;
}

/** ER diyagramı ve şema geneli işlemler için kolon satırı. */
export type SchemaColumnRow = ErTable['columns'][number] & { table: string };

export interface QueryOptions {
  /**
   * Arayüze döndürülecek en fazla satır sayısı.
   */
  maxRows: number;
  /**
   * Sorgu zaman aşımı (milisaniye).
   */
  timeoutMs: number;
  /**
   * Varsayılan şema. Verilirse nitelenmemiş tablo adları bu şemada aranır;
   * havuza dönen bağlantının oturum ayarı sorgudan sonra geri alınır.
   */
  schema?: string;
  /**
   * Sürücü sorguyu başlattığında, sorguyu iptal edecek fonksiyonu bildirir.
   * İptali desteklemeyen sürücüler (SQLite) bunu hiç çağırmaz.
   */
  onCancelAvailable?: (cancel: () => Promise<void>) => void;
}

export const DEFAULT_QUERY_OPTIONS = {
  maxRows: 1000,
  timeoutMs: 30_000,
} as const;

/**
 * Elle yönetilen transaction için ayrılmış bağlantı (auto-commit kapalı).
 * İfadeler commit ya da rollback edilene kadar kalıcı olmaz. Aynı anda tek
 * işlem çalıştırılmalıdır (çağıran taraf sıraya koyar).
 */
export interface DriverSession {
  execute(sql: string, parameters: unknown[], options: QueryOptions): Promise<QueryResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** Kaydedilmemiş değişiklikleri geri alır ve bağlantıyı bırakır. */
  close(): Promise<void>;
  /**
   * Transaction'da henüz hiçbir değişiklik yoksa onu bitirir: okumaların
   * tuttuğu kilitler (PostgreSQL tablo kilidi, MySQL metadata kilidi, SQLite
   * paylaşımlı kilit) ve okuma görüntüsü bırakılır. Sonraki ifade yeni bir
   * transaction'da çalışır. Değişiklik varsa ya da bilinemiyorsa dokunmaz.
   * Okumalar kilit tutmayan veritabanlarında (SQL Server READ COMMITTED,
   * Oracle) tanımlı değildir.
   */
  endIfClean?(): Promise<void>;
}

export interface CompletionData {
  defaultSchema: string | null;
  schemas: Record<string, Record<string, string[]>>;
  truncated: boolean;
}

/**
 * Sürücüye özgü SQL sözdizimi farkları.
 */
export interface SqlDialect {
  /** Tanımlayıcıyı (tablo/kolon adı) güvenli şekilde tırnaklar. */
  quoteIdentifier: (name: string) => string;
  /** 1 tabanlı parametre yer tutucusu ($1 ya da ?). */
  placeholder: (index: number) => string;
  /** İfadeyi metne dönüştürür (LIKE karşılaştırmaları için). */
  castToText: (expression: string) => string;
  /** Büyük/küçük harf duyarsız LIKE operatörü. */
  caseInsensitiveLike: string;
  /** Önizleme için değeri SQL sabitine çevirir (çalıştırmada kullanılmaz). */
  formatLiteral: (value: unknown) => string;
  /**
   * Hiç kolon verilmeden satır ekleme sözdizimi. `firstColumn`, sözdizimi bir
   * kolon adı gerektiren veritabanları (Oracle) içindir.
   */
  insertDefaultValues: (tableRef: string, firstColumn: string) => string;
  /**
   * Büyük/küçük harf duyarsız LIKE için parametreyi saran ifade
   * (ILIKE olmayan veritabanlarında, ör. Oracle: UPPER(:1)).
   */
  likeParameter?: (placeholder: string) => string;
  /**
   * Çok satırlı INSERT biçimi: `values` = VALUES (..), (..) (varsayılan);
   * `union` = SELECT .. FROM DUAL UNION ALL .. (Oracle).
   */
  multiRowInsert?: 'values' | 'union';
  /** Sayfalama: LIMIT/OFFSET ya da OFFSET/FETCH. */
  paginate: (limit: number, offset: number, hasOrderBy: boolean) => string;
}

export interface DatabaseDriver {
  readonly dialect: SqlDialect;

  /** Çalışan sorgular iptal edilebilir mi? */
  readonly supportsCancel: boolean;

  /**
   * Tablo okunurken gelen hata "tabloda okunacak veri yok" anlamına mı geliyor?
   * (ör. IBM i'de üyesi olmayan çok üyeli / kaynak fiziksel dosya.) Öyleyse
   * Data Viewer hata yerine boş tablo gösterir.
   */
  isEmptyTableError?(error: unknown): boolean;

  /**
   * Veritabanına bağlantıyı test eder.
   */
  testConnection(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<void>;

  /**
   * SQL sorgusunu çalıştırır ve sonucu döndürür.
   */
  executeQuery(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    parameters: unknown[],
    options: QueryOptions,
  ): Promise<QueryResult>;

  /**
   * Bağlantıdaki schema listesini getirir.
   */
  getSchemas(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DatabaseSchema[]>;

  /**
   * Belirtilen schema içerisindeki tablo ve view listesini getirir.
   */
  getTables(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseTable[]>;

  /**
   * Belirtilen tablonun kolon metadata bilgilerini getirir.
   */
  getColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseColumn[]>;

  /**
   * Editör otomatik tamamlaması için şema/tablo/kolon adlarını getirir.
   */
  getCompletionData(
    connection: ConnectionProfile,
    password: string | null,
    maxColumns: number,
  ): Promise<CompletionData>;

  /** Tablonun indeksleri. */
  getIndexes(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<DatabaseIndex[]>;

  /** Şemadaki (ya da yalnızca verilen tablodaki) yabancı anahtarlar. */
  getForeignKeys(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table?: string,
  ): Promise<DatabaseForeignKey[]>;

  /** Şemadaki tüm tabloların kolonları (ER diyagramı için). */
  getSchemaColumns(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<SchemaColumnRow[]>;

  /** Tablo ya da view için CREATE ifadesi (üretilemiyorsa null). */
  getTableDdl(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    table: string,
  ): Promise<string | null>;

  /** Şemadaki fonksiyon ve prosedürler. */
  getRoutines(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
  ): Promise<DatabaseRoutine[]>;

  /** Fonksiyon/prosedür tanımı. */
  getRoutineDefinition(
    connection: ConnectionProfile,
    password: string | null,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ): Promise<string>;

  /**
   * Sorgu planını getirir. Sorgu ÇALIŞTIRILMAZ (ANALYZE yok) ve yalnızca tek
   * ifadeye izin verilir.
   */
  explain(
    connection: ConnectionProfile,
    password: string | null,
    sql: string,
    /** Varsayılan şema (bkz. QueryOptions.schema). */
    schema?: string,
  ): Promise<ExplainResult>;

  /**
   * İfadeleri tek transaction içinde çalıştırır; ifade başına etkilenen satır
   * sayısını döndürür. Hata olursa tümü geri alınır.
   */
  executeInTransaction(
    connection: ConnectionProfile,
    password: string | null,
    statements: ParameterizedStatement[],
  ): Promise<number[]>;

  /**
   * Elle commit edilecek bir oturum açar (Manual transaction modu). Transaction
   * desteklemeyen sürücülerde (ClickHouse) tanımlı değildir.
   */
  openSession?(
    connection: ConnectionProfile,
    password: string | null,
  ): Promise<DriverSession>;

  /**
   * Activity Monitor: veritabanındaki oturumlar ve kilit beklemeleri. Havuz
   * doluyken de çalışsın diye ayrı, tek bağlantılık bir izleme havuzu kullanır.
   */
  getActivity?(connection: ConnectionProfile, password: string | null): Promise<ActivitySnapshot>;

  /** Bir oturumun sorgusunu iptal eder ya da oturumu sonlandırır. */
  activityAction?(
    connection: ConnectionProfile,
    password: string | null,
    sessionId: string,
    action: ActivityAction,
  ): Promise<void>;

  /**
   * Bağlantıya ait havuzu / açık handle'ı kapatır.
   */
  release(connectionId: string): Promise<void>;

  /**
   * Tüm havuzları kapatır (servis kapanırken).
   */
  releaseAll(): Promise<void>;
}

/**
 * Düz (şema, tablo, kolon) satırlarını iç içe yapıya çevirir.
 */
export function groupCompletionRows(
  rows: Array<{ schema: string; table: string; column: string }>,
  maxColumns: number,
): Pick<CompletionData, 'schemas' | 'truncated'> {
  const schemas: CompletionData['schemas'] = {};

  for (const row of rows.slice(0, maxColumns)) {
    const tables = (schemas[row.schema] ??= {});
    (tables[row.table] ??= []).push(row.column);
  }

  return { schemas, truncated: rows.length > maxColumns };
}
