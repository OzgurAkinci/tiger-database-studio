import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import type { JdbcDatabaseType } from '@tiger-database-studio/contracts';

import { JDBC_CONNECTION_TYPES } from '../../connections/dto/create-connection.dto';

/** Java class name (package.Class). */
const CLASS_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const COORDINATE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class CreateJdbcDriverDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsIn(JDBC_CONNECTION_TYPES)
  dbType!: JdbcDatabaseType;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Matches(CLASS_NAME, { message: 'driverClass must be a Java class name.' })
  driverClass?: string | null;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  @Matches(/^jdbc:/i, { message: 'urlTemplate must start with "jdbc:".' })
  urlTemplate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;
}

export class UpdateJdbcDriverDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Matches(CLASS_NAME, { message: 'driverClass must be a Java class name.' })
  driverClass?: string | null;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  @Matches(/^jdbc:/i, { message: 'urlTemplate must start with "jdbc:".' })
  urlTemplate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;
}

export class MavenArtifactQueryDto {
  @IsIn(JDBC_CONNECTION_TYPES)
  dbType!: JdbcDatabaseType;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(200)
  group?: string;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(200)
  artifact?: string;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(100)
  classifier?: string;
}

export class DownloadDriverDto {
  @Matches(COORDINATE)
  @MaxLength(100)
  version!: string;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(200)
  group?: string;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(200)
  artifact?: string;

  @IsOptional()
  @Matches(COORDINATE)
  @MaxLength(100)
  classifier?: string;

  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}
