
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
import type { DatabaseType } from '@tukaka/contracts';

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
];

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

  @ValidateIf((dto: CreateConnectionDto) => dto.type !== 'sqlite')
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

  /** Koleksiyon kimliği; null gruplanmamış demektir. */
  @IsOptional()
  @IsUUID()
  collectionId?: string | null;

  /** JDBC sürücüsü (Drivers); null yerleşik sürücü demektir. */
  @IsOptional()
  @IsUUID()
  driverId?: string | null;
}
