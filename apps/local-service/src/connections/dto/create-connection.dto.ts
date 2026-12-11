
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsUUID,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { DatabaseType, JdbcDatabaseType } from '@tiger-database-studio/contracts';

import { ConnectionOptionsDto } from './connection-options.dto';

export type ConnectionType = DatabaseType;

export const CONNECTION_TYPES: ConnectionType[] = [
  'postgresql',
  'mysql',
  'mariadb',
  'sqlite',
  'mssql',
  'clickhouse',
  'oracle',
  'db2i',
  'db2',
  'mongodb',
];

/** Connection types that can use a JDBC driver (Drivers). */
export const JDBC_CONNECTION_TYPES = CONNECTION_TYPES.filter(
  (type): type is JdbcDatabaseType => type !== 'mongodb',
);

export type SslMode =
  | 'disable'
  | 'prefer'
  | 'require'
  | 'verify-ca'
  | 'verify-full';

export class CreateConnectionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsIn(CONNECTION_TYPES)
  type!: ConnectionType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  database!: string;

  @ValidateIf((dto: CreateConnectionDto) => dto.type !== 'sqlite')
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  host?: string;

  @ValidateIf((dto: CreateConnectionDto) => dto.type !== 'sqlite')
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  // MongoDB servers often run without authentication: the username may be empty.
  @ValidateIf(
    (dto: CreateConnectionDto) =>
      dto.type !== 'sqlite' && !(dto.type === 'mongodb' && !dto.username),
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  username?: string;

  @IsOptional()
  @IsIn([
    'disable',
    'prefer',
    'require',
    'verify-ca',
    'verify-full',
  ])
  sslMode?: SslMode;

  @IsOptional()
  @ValidateNested()
  @Type(() => ConnectionOptionsDto)
  options?: ConnectionOptionsDto;

  /** Collection id; null means ungrouped. */
  @IsOptional()
  @IsUUID()
  collectionId?: string | null;

  /** JDBC driver (Drivers); null means the built-in driver. */
  @IsOptional()
  @IsUUID()
  driverId?: string | null;
}
