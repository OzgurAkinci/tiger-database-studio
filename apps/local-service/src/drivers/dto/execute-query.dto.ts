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
  // Script files of up to 20 MB (see MAX_SQL_FILE_BYTES in web).
  @MaxLength(25_000_000)
  sql!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  parameters?: unknown[];

  /**
   * Maximum number of rows to return. Default: 1000.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  maxRows?: number;

  /**
   * Query timeout in ms. Default: 30 s. Not applied to SQLite.
   */
  @IsOptional()
  @IsInt()
  @Min(1_000)
  @Max(600_000)
  timeoutMs?: number;

  /**
   * Client-generated id, used to cancel via `POST /queries/:queryId/cancel`.
   */
  @IsOptional()
  @IsUUID()
  queryId?: string;

  /**
   * Default schema: unqualified table names are resolved in this schema.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  schema?: string;

  /** Manual transaction session (client-generated id per tab). */
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  /** Do not record in query history (e.g. the row count in the confirmation dialog). */
  @IsOptional()
  @IsBoolean()
  skipHistory?: boolean;
}
