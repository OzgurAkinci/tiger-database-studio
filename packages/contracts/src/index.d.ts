/**
 * TUKAKA Database Studio — paylaşılan API sözleşmeleri.
 *
 * Bu dosya yalnızca tip içerir; her iki taraf da `import type` ile kullanır.
 */

// ---------------------------------------------------------------------------
// Bağlantılar
// ---------------------------------------------------------------------------

export type DatabaseType =
  | 'postgresql'
  | 'mysql'
  | 'mariadb'
  | 'sqlite'
  | 'mssql'
  | 'clickhouse'
  | 'oracle'
  /** IBM i (AS400) — Db2 for i, jt400 JDBC köprüsüyle. */
  | 'db2i';

/** SSH tüneli ayarları (bağlantının `options_json` alanında saklanır). */
export interface SshTunnelConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  /** `privateKey` yönteminde anahtar dosyasının yolu. */
  privateKeyPath?: string;
}

/** Bağlantıya özgü ek ayarlar (`options_json`). */
export interface ConnectionOptions {
  ssh?: SshTunnelConfig;
  /** Ortam etiketi: sekme ve durum çubuğu bu renge boyanır. */
  environment?: ConnectionEnvironment | null;
  /** true ise yalnızca okuma ifadeleri çalışır; veri değiştirme reddedilir. */
  readOnly?: boolean;
}

export type ConnectionEnvironment = 'development' | 'test' | 'staging' | 'production';

export type SslMode =
  | 'disable'
  | 'prefer'
  | 'require'
  | 'verify-ca'
  | 'verify-full';

export interface ConnectionProfile {
  id: string;
  name: string;
  type: DatabaseType;
  host: string | null;
  port: number | null;
  database: string;
  username: string | null;
  credential_key: string | null;
  ssl_mode: string;
  options_json: string;
  created_at: string;
  updated_at: string;
  last_connected_at: string | null;
  /** Bağlı olduğu koleksiyon; gruplanmamışsa null. */
  collection_id: string | null;
  /** Kullanıcının tanımladığı JDBC sürücüsü; null yerleşik sürücü demektir. */
  driver_id: string | null;
}

/** Bağlantıları gruplayan klasör. */
export interface ConnectionCollection {
  id: string;
  name: string;
  /** Klasör simgesinin rengi (#rrggbb); varsayılan için null. */
  color: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CreateCollectionPayload {
  name: string;
  color?: string | null;
}

export type UpdateCollectionPayload = Partial<CreateCollectionPayload> & {
  sortOrder?: number;
};

export interface CreateConnectionPayload {
  name: string;
  type: DatabaseType;
  database: string;
  /** Koleksiyon; null gruplanmamış demektir. */
  collectionId?: string | null;
  host?: string;
  port?: number;
  username?: string;
  sslMode?: SslMode;
  options?: ConnectionOptions;
  /** JDBC sürücüsü (Drivers bölümünde tanımlı); null yerleşik sürücü demektir. */
  driverId?: string | null;
}

export interface SetCredentialPayload {
  /** Veritabanı şifresi. */
  password?: string;
  /** SSH şifresi ya da özel anahtar parolası. */
  sshSecret?: string;
}

export type UpdateConnectionPayload = Partial<
  Omit<CreateConnectionPayload, 'type'>
>;

// ---------------------------------------------------------------------------
// JDBC sürücüleri (Drivers)
// ---------------------------------------------------------------------------

/** Sürücü klasöründeki bir jar dosyası. */
export interface JdbcDriverFile {
  name: string;
  size: number;
}

export interface JdbcDriver {
  id: string;
  name: string;
  /** Sürücünün kullanılacağı veritabanı tipi. */
  db_type: DatabaseType;
  /** java.sql.Driver sınıfı; boşsa jar'lardan bulunur. */
  driver_class: string | null;
  /**
   * JDBC URL şablonu; {host}, {port}, {database} yer tutucuları bağlantı
   * bilgileriyle doldurulur.
   */
  url_template: string;
  /** Maven Central'dan indirildiyse "grup:artifact:sürüm". */
  maven_coordinates: string | null;
  description: string | null;
  created_at: string;
  updated_at: string;
  files: JdbcDriverFile[];
  /** Sürücüyü kullanan bağlantı sayısı. */
  connection_count: number;
}

export interface MavenArtifact {
  group: string;
  artifact: string;
  /** Ör. ClickHouse için tek dosyalık "all" paketi. */
  classifier?: string;
}

/** Veritabanı tipi için önerilen sürücü ayarları. */
export interface JdbcDriverPreset {
  dbType: DatabaseType;
  driverClass: string;
  urlTemplate: string;
  maven: MavenArtifact;
  /** Sürücü sitesi / dokümantasyonu. */
  homepage: string;
  notes?: string;
}

export interface CreateJdbcDriverPayload {
  name: string;
  dbType: DatabaseType;
  driverClass?: string | null;
  urlTemplate: string;
  description?: string | null;
}

export type UpdateJdbcDriverPayload = Partial<Omit<CreateJdbcDriverPayload, 'dbType'>>;

export interface MavenVersionsResponse {
  artifact: MavenArtifact;
  /** En yeni sürüm başta. */
  versions: string[];
  latest: string | null;
}

export interface DownloadDriverPayload {
  version: string;
  /** Verilmezse veritabanı tipinin önerilen artifact'ı kullanılır. */
  group?: string;
  artifact?: string;
  classifier?: string;
  /** true ise klasördeki mevcut jar'lar silinir. */
  replace?: boolean;
}

export interface DetectDriverClassResponse {
  classes: string[];
}

export interface ApiMessage {
  success: boolean;
  message: string;
}

export interface ConnectionTestResponse extends ApiMessage {
  connectionId: string;
}

// ---------------------------------------------------------------------------
// Sorgu çalıştırma
// ---------------------------------------------------------------------------

export interface ExecuteQueryPayload {
  sql: string;
  parameters?: unknown[];
  /** Döndürülecek en fazla satır (varsayılan 1000). */
  maxRows?: number;
  /** Zaman aşımı, ms (varsayılan 30000). SQLite için uygulanmaz. */
  timeoutMs?: number;
  /** İstemcinin ürettiği kimlik; sorguyu iptal etmek için kullanılır. */
  queryId?: string;
  /**
   * Varsayılan şema: nitelenmemiş tablo adları bu şemada aranır
   * (ör. PostgreSQL search_path, MySQL USE, Oracle CURRENT_SCHEMA).
   */
  schema?: string;
  /**
   * Manual transaction modu: sorgu bu kimlikli oturumda (auto-commit kapalı)
   * çalışır; oturum yoksa açılır. Değişiklikler commit edilene kadar kalıcı olmaz.
   */
  sessionId?: string;
  /** Sorgu geçmişine yazılmasın (ör. onay penceresindeki satır sayımı). */
  skipHistory?: boolean;
}

/**
 * Betiği ifade ifade çalıştırma isteği (`POST /connections/:id/script`).
 * Yanıt NDJSON akışıdır: her satır bir `ScriptEvent`.
 */
export interface ExecuteScriptPayload {
  sql: string;
  /** İfade aralıkları, `sql` içinde düz dizi: [from0, to0, from1, to1, …]. */
  statements: number[];
  /** Hata olunca dur (varsayılan) ya da sonraki ifadeyle devam et. */
  onError?: 'stop' | 'continue';
  maxRows?: number;
  /** İfade başına zaman aşımı, ms. */
  timeoutMs?: number;
  queryId?: string;
  schema?: string;
  /** Manual transaction oturumu; yoksa her ifade commit edilir. */
  sessionId?: string;
}

/**
 * Betik çalıştırma olayları. `index`: ifadenin `statements` içindeki sırası.
 *
 * - start: `mode: 'batch'` ise betik tek parça çalışır (kendi transaction'ını
 *   yönetiyor); ifade bazında sonuç yalnızca sürücü bildirirse gelir.
 * - result: `index`'ten başlayan ardışık yazma ifadeleri başarılı;
 *   `rowCounts[k]` etkilenen satır (-1: bilinmiyor).
 * - rows: okuma ifadesinin sonucu.
 * - error: ifade hata verdi. `index` -1 ise hata tek parça çalışan betiğin
 *   tamamına aittir ve `errorPosition` tüm metne göredir; değilse ifadeye göre.
 * - rolledBack: bu aralıktaki başarılı ifadelerin değişiklikleri kayboldu
 *   (veritabanı transaction'ı geri aldı ya da commit başarısız oldu).
 * - batch: tek parça çalışan betik başarılı; `result` son ifadenin sonucu.
 * - done: son olay.
 */
export type ScriptEvent =
  | { type: 'start'; total: number; mode: 'statements' | 'batch'; reason?: string }
  | { type: 'result'; index: number; rowCounts: number[]; durationMs: number }
  | { type: 'rows'; index: number; set: ResultSet; durationMs: number }
  | {
      type: 'error';
      index: number;
      message: string;
      errorPosition?: ErrorPosition;
      durationMs: number;
    }
  | { type: 'rolledBack'; from: number; to: number; message: string }
  | { type: 'batch'; result: QueryResult }
  | {
      type: 'done';
      status: 'success' | 'error' | 'cancelled';
      /** Çalıştırılan (başarılı + hatalı) ifade sayısı. */
      executed: number;
      failed: number;
      /** Yazma ifadelerinin etkilediği toplam satır. */
      rowCount: number;
      durationMs: number;
      transaction?: TransactionState;
      /** Akış içinde beklenmeyen hata (bağlantı koptu vb.). */
      message?: string;
    };

/** Elle yönetilen transaction oturumunun durumu. */
export interface TransactionState {
  sessionId: string;
  /** Oturum açık mı (kapandıysa ya da hiç açılmadıysa false). */
  open: boolean;
  /** Commit edilmemiş veri değişikliği olabilir mi (yazma ifadesi çalıştı). */
  pending: boolean;
  /** Bekleyen değişikliklerin başladığı an (ISO); yoksa null. */
  pendingSince: string | null;
  /** Son commit/rollback'ten beri çalışan yazma ifadesi sayısı. */
  writeCount: number;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Okumada döndürülen satır sayısı, yazmada etkilenen satır sayısı. */
  rowCount: number;
  durationMs: number;
  /** Sonuç `maxRows` nedeniyle kesildiyse true. */
  truncated: boolean;
  /** Çalıştırılan ifade sayısı (bilinmiyorsa null). */
  statementCount: number | null;
  /**
   * Betikte birden fazla ifade çalıştıysa her birinin sonucu, sırayla
   * (yazma ifadelerinde `columns` boş, `rowCount` etkilenen satır). Üstteki
   * alanlar geriye uyumluluk için son okuma sonucunu taşır. SQL Server'da
   * yalnızca satır döndüren ifadeler listelenir.
   */
  resultSets?: ResultSet[];
}

/** Betikteki tek bir ifadenin sonucu. */
export interface ResultSet {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Okumada satır sayısı, yazmada etkilenen satır sayısı. */
  rowCount: number;
  truncated: boolean;
  /** Betik ifade ifade çalıştıysa: bu ifade hata verdi (rowCount anlamsız). */
  error?: string;
}

/**
 * Veritabanı hatasının SQL içindeki konumu (hata gövdesinde `errorPosition`).
 * offset: gönderilen metinde 0 tabanlı karakter; line: 1 tabanlı satır;
 * near: hatanın yakınındaki metin.
 */
export interface ErrorPosition {
  offset?: number;
  line?: number;
  near?: string;
}

export interface ExecuteQueryResponse extends QueryResult {
  success: boolean;
  connectionId: string;
  /** Sorgu manual transaction oturumunda çalıştıysa oturumun durumu. */
  transaction?: TransactionState;
}

export interface CancelQueryResponse {
  success: boolean;
  /** İptal isteği veritabanına iletildiyse true. */
  cancelled: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// Explorer
// ---------------------------------------------------------------------------

export interface DatabaseSchema {
  name: string;
}

export interface DatabaseTable {
  name: string;
  schema: string;
  type: 'table' | 'view';
}

export interface DatabaseColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  position: number;
}

export interface SchemasResponse {
  success: boolean;
  connectionId: string;
  schemas: DatabaseSchema[];
}

export interface TablesResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  tables: DatabaseTable[];
}

export interface ColumnsResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  columns: DatabaseColumn[];
}

/**
 * Editör otomatik tamamlaması için şema → tablo → kolon listesi.
 */
export interface CompletionMetadata {
  success: boolean;
  connectionId: string;
  /** Nitelendirilmemiş tablo adlarının çözüldüğü şema (ör. `public`, `main`). */
  defaultSchema: string | null;
  schemas: Record<string, Record<string, string[]>>;
  /** Kolon sayısı sınırı aşıldıysa true. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Tablo verisi (Data Viewer)
// ---------------------------------------------------------------------------

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'contains'
  | 'notContains'
  | 'startsWith'
  | 'endsWith'
  | 'isNull'
  | 'isNotNull';

export interface TableFilter {
  column: string;
  operator: FilterOperator;
  /** `isNull` / `isNotNull` için kullanılmaz. */
  value?: string;
}

export type SortDirection = 'asc' | 'desc';

export interface TableSort {
  column: string;
  direction: SortDirection;
}

export interface TableDataPayload {
  limit?: number;
  offset?: number;
  sort?: TableSort;
  filters?: TableFilter[];
  /** Toplam satır sayısını da hesapla (COUNT(*)). Varsayılan true. */
  includeTotal?: boolean;
}

export interface TableDataResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  columns: string[];
  rows: Record<string, unknown>[];
  limit: number;
  offset: number;
  /** Filtreye uyan toplam satır sayısı (istenmediyse null). */
  totalCount: number | null;
  /** Bu sayfadan sonra satır var mı? */
  hasMore: boolean;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Sorgu geçmişi ve kayıtlı sorgular
// ---------------------------------------------------------------------------

export interface QueryHistoryEntry {
  id: number;
  connectionId: string | null;
  connectionName: string | null;
  sql: string;
  status: 'success' | 'error';
  errorMessage: string | null;
  rowCount: number | null;
  durationMs: number | null;
  executedAt: string;
}

export interface QueryHistoryQuery {
  connectionId?: string;
  search?: string;
  limit?: number;
}

export interface SavedQuery {
  id: string;
  name: string;
  connectionId: string | null;
  sql: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSavedQueryPayload {
  name: string;
  sql: string;
  connectionId?: string | null;
}

export type UpdateSavedQueryPayload = Partial<CreateSavedQueryPayload>;

// ---------------------------------------------------------------------------
// Tablo ayrıntıları, rutinler, DDL
// ---------------------------------------------------------------------------

export interface DatabaseIndex {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}

export interface DatabaseForeignKey {
  name: string;
  table: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
}

/** Tablonun yabancı anahtar ilişkileri (Data Viewer'da gezinme için). */
export interface TableRelationsResponse {
  /** Bu tablonun başka tablolara bağlandığı anahtarlar. */
  outgoing: DatabaseForeignKey[];
  /** Bu tabloya bağlanan anahtarlar (aynı şemadaki tablolardan); `table` bağlanan tablodur. */
  incoming: Array<DatabaseForeignKey & { schema: string }>;
}

export interface TableDetailsResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  table: string;
  indexes: DatabaseIndex[];
  foreignKeys: DatabaseForeignKey[];
  ddl: string | null;
}

export interface DatabaseRoutine {
  name: string;
  schema: string;
  type: 'function' | 'procedure';
  /** Aşırı yüklenmiş fonksiyonları ayırt etmek için kimlik (ör. PG oid). */
  id: string;
  arguments: string | null;
  returnType: string | null;
}

export interface RoutinesResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  routines: DatabaseRoutine[];
}

export interface RoutineDefinitionResponse {
  success: boolean;
  connectionId: string;
  definition: string;
}

// ---------------------------------------------------------------------------
// Satır düzenleme
// ---------------------------------------------------------------------------

export type RowChange =
  | { type: 'insert'; values: Record<string, unknown> }
  | {
      type: 'update';
      /** Birincil anahtar kolonları ve satırın orijinal değerleri. */
      key: Record<string, unknown>;
      values: Record<string, unknown>;
    }
  | { type: 'delete'; key: Record<string, unknown> };

export interface ApplyChangesPayload {
  changes: RowChange[];
  /** true ise SQL yalnızca üretilir, çalıştırılmaz (önizleme). */
  dryRun?: boolean;
}

export interface ApplyChangesResponse {
  success: boolean;
  /** Önizleme için parametreleri yerleştirilmiş SQL ifadeleri. */
  statements: string[];
  /** Çalıştırıldıysa ifade başına etkilenen satır sayısı. */
  affectedRows: number[] | null;
}

// ---------------------------------------------------------------------------
// EXPLAIN ve ER diyagramı
// ---------------------------------------------------------------------------

export interface ExplainPlanNode {
  id: string;
  label: string;
  detail: string | null;
  /** Tahmini toplam maliyet (veritabanının biriminde). */
  cost: number | null;
  /** Tahmini satır sayısı. */
  rows: number | null;
  children: ExplainPlanNode[];
}

export interface ExplainPayload {
  sql: string;
  /** Varsayılan şema (bkz. ExecuteQueryPayload.schema). */
  schema?: string;
}

export interface ExplainResponse {
  success: boolean;
  connectionId: string;
  nodes: ExplainPlanNode[];
  /** Veritabanının döndürdüğü ham plan (metin ya da JSON). */
  raw: string;
}

export interface ErTable {
  name: string;
  type: 'table' | 'view';
  columns: Array<
    Pick<DatabaseColumn, 'name' | 'dataType' | 'isPrimaryKey' | 'isForeignKey' | 'nullable'>
  >;
}

/** Şema karşılaştırması için tablonun yapısı. */
export interface SchemaSnapshotTable {
  name: string;
  type: 'table' | 'view';
  columns: Array<Pick<DatabaseColumn, 'name' | 'dataType' | 'nullable' | 'isPrimaryKey'>>;
  /** İndeksler; alınamadıysa (çok tablo, hata) null. */
  indexes: DatabaseIndex[] | null;
}

export interface SchemaSnapshotResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  databaseType: DatabaseType;
  tables: SchemaSnapshotTable[];
  foreignKeys: DatabaseForeignKey[];
  /** Tablo sayısı sınırı aşıldıysa true. */
  truncated: boolean;
  /** Tablo çok olduğu için indeksler alınmadıysa false. */
  indexesIncluded: boolean;
}

export interface ErDiagramResponse {
  success: boolean;
  connectionId: string;
  schema: string;
  tables: ErTable[];
  relationships: DatabaseForeignKey[];
  /** Tablo sayısı sınırı aşıldıysa true. */
  truncated: boolean;
}

/** GET /system/memory: local service ve Java köprüsü bellek kullanımı (bayt). */
export interface ServiceMemory {
  service: { pid: number; rss: number; heapUsed: number };
  /** Çalışan JDBC köprüleri (Java süreçleri); `rss` okunamazsa null. */
  javaBridges: Array<{ pid: number; rss: number | null }>;
}

/** Activity Monitor: veritabanındaki bir oturum (bağlantı). */
export interface ActivitySession {
  /** Veritabanının oturum kimliği (PostgreSQL pid, MySQL thread id, SQL Server spid, Oracle "sid,serial#", ClickHouse query_id). */
  id: string;
  user: string | null;
  database: string | null;
  /** İstemci adresi / makine. */
  client: string | null;
  application: string | null;
  /** Ortak durum: çalışıyor, boşta, boşta ama transaction açık, kilit bekliyor. */
  status: 'active' | 'idle' | 'idleInTransaction' | 'waiting' | 'other';
  /** Veritabanının kendi durum metni (ör. "idle in transaction", "Sleep", "suspended"). */
  state: string | null;
  /** Çalışan (ya da son çalışan) SQL. */
  query: string | null;
  /** Şu anki ifadenin ya da durumun süresi (ms). */
  durationMs: number | null;
  /** Açık transaction'ın süresi (ms); yoksa null. */
  transactionMs: number | null;
  /** Bekleme nedeni (kilit, G/Ç …). */
  wait: string | null;
  /** Bu oturumu bekleten oturumların kimlikleri. */
  blockedBy: string[];
  /** Bu uygulamanın (TUKAKA) açtığı bağlantı; bilinmiyorsa null. */
  ownApp: boolean | null;
}

export interface ActivitySnapshot {
  sessions: ActivitySession[];
  /** Desteklenen işlemler. */
  canCancel: boolean;
  canTerminate: boolean;
  /** Kilit bekleme ilişkileri gösteriliyor mu. */
  showsLocks: boolean;
  /** Yetki kısıtı gibi kullanıcıya gösterilecek not. */
  notice: string | null;
}

export type ActivityAction = 'cancel' | 'terminate';

// ---------------------------------------------------------------------------
// Tabloya veri aktarma (CSV / Excel) ve büyük dışa aktarma
// ---------------------------------------------------------------------------

export type ImportValue = string | number | boolean | null;

export interface ImportRowsRequest {
  /** Hedef tablo kolonları; her satır bu sırada değer taşır. */
  columns: string[];
  rows: ImportValue[][];
  /**
   * Verilirse satırlar bu Manual transaction oturumunda eklenir (hepsi ya da
   * hiçbiri); commit/rollback çağıranın işidir. Verilmezse her istek kendi
   * transaction'ında commit edilir.
   */
  sessionId?: string;
}

export interface ImportRowsResponse {
  success: boolean;
  inserted: number;
  durationMs: number;
}

/** Dışa aktarmanın bir sayfası: tablo (anahtar sıralı) ya da tek bir SELECT. */
export interface ExportPageRequest {
  schema?: string;
  table?: string;
  sql?: string;
  /** Tablo: son okunan satırın birincil anahtar değerleri (keyset sayfalama). */
  after?: ImportValue[];
  /** Birincil anahtarsız tablo ya da sorgu: atlanacak satır sayısı. */
  offset?: number;
  limit: number;
}

export interface ExportPageResponse {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  /** Sonraki sayfa için; null ise bitti. */
  next: { after?: ImportValue[]; offset?: number } | null;
  /**
   * Satırlar birincil anahtara göre mi okunuyor? false ise sayfalama OFFSET
   * ile yapılır; okuma sırasında değişen tabloda tekrar/eksik satır olabilir.
   */
  keyset: boolean;
}
