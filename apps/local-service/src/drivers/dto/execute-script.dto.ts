import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Request to run a script statement by statement (see ExecuteScriptPayload). */
export class ExecuteScriptDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(25_000_000)
  sql!: string;

  /** [from0, to0, from1, to1, …] */
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(1_000_000)
  @IsInt({ each: true })
  statements!: number[];

  @IsOptional()
  @IsIn(['stop', 'continue'])
  onError?: 'stop' | 'continue';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  maxRows?: number;

  @IsOptional()
  @IsInt()
  @Min(1_000)
  @Max(600_000)
  timeoutMs?: number;

  @IsOptional()
  @IsUUID()
  queryId?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  schema?: string;

  @IsOptional()
  @IsUUID()
  sessionId?: string;
}
