import {
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class SetCredentialDto {
  /** Database password. */
  @ValidateIf((dto: SetCredentialDto) => dto.password !== undefined || dto.sshSecret === undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  password?: string;

  /** SSH password or private key passphrase. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  sshSecret?: string;
}
