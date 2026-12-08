import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class RowChangeDto {
  @IsIn(['insert', 'update', 'delete'])
  type!: 'insert' | 'update' | 'delete';

  @IsOptional()
  @IsObject()
  values?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  key?: Record<string, unknown>;
}

export class ApplyChangesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => RowChangeDto)
  changes!: RowChangeDto[];

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

export class ExplainDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100000)
  sql!: string;

  /** Default schema (see ExecuteQueryDto.schema). */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  schema?: string;
}

export class RoutineDefinitionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsIn(['function', 'procedure'])
  type!: 'function' | 'procedure';
}

export class ObjectDefinitionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsIn(['index', 'sequence', 'trigger', 'synonym'])
  type!: 'index' | 'sequence' | 'trigger' | 'synonym';

  /** Table of an index or trigger (their names are unique per table in some databases). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  table?: string;
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  currentPassword!: string;

  /** Databases have their own limits (e.g. 128 on SQL Server); the server reports them. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  newPassword!: string;
}
