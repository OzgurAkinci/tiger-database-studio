import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class ExecuteQueryDto {
  @IsString()
  @IsNotEmpty()
  // 20 MB'lık betik dosyaları (bkz. web MAX_SQL_FILE_BYTES).
  @MaxLength(25_000_000)
  sql!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  parameters?: unknown[];

  /**
   * Döndürülecek en fazla satır sayısı. Varsayılan: 1000.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  maxRows?: number;

  /**
   * Sorgu zaman aşımı (ms). Varsayılan: 30 sn. SQLite için uygulanmaz.
   */
  @IsOptional()
  @IsInt()
  @Min(1_000)
  @Max(600_000)
  timeoutMs?: number;

  /**
   * İstemcinin ürettiği kimlik; `POST /queries/:queryId/cancel` ile iptal için.
   */
  @IsOptional()
  @IsUUID()
  queryId?: string;

  /**
   * Varsayılan şema: nitelenmemiş tablo adları bu şemada aranır.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  schema?: string;

  /** Manual transaction oturumu (sekme başına istemcinin ürettiği kimlik). */
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  /** Sorgu geçmişine yazılmasın (ör. onay penceresindeki satır sayımı). */
  @IsOptional()
  @IsBoolean()
  skipHistory?: boolean;
}
