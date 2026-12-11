import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

import { CreateConnectionDto } from './create-connection.dto';

/** Connection settings from the connection dialog, tested before they are saved. */
export class TestConnectionDto extends CreateConnectionDto {
  /** Database password; when empty, the one saved for `connectionId` is used. */
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  password?: string;

  /** SSH password or key passphrase; when empty, the saved one is used. */
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  sshSecret?: string;

  /** The connection being edited, whose saved secrets fill in empty fields. */
  @IsOptional()
  @IsUUID()
  connectionId?: string;
}
