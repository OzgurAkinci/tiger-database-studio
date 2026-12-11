import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { ImportValue } from '@tiger-database-studio/contracts';

/** Maximum rows per import request (the client splits into chunks of this size). */
export const MAX_IMPORT_ROWS = 5000;
export const MAX_EXPORT_PAGE = 10000;

export class ImportRowsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  columns!: string[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_IMPORT_ROWS)
  @IsArray({ each: true })
  rows!: ImportValue[][];

  @IsOptional()
  @IsUUID()
  sessionId?: string;
}

export class ExportPageDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  schema?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  table?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(1_000_000)
  sql?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  after?: ImportValue[];

  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;

  @IsInt()
  @Min(1)
  @Max(MAX_EXPORT_PAGE)
  limit!: number;
}
