
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { ApiMessage, PasswordChangeErrorBody } from '@tiger-database-studio/contracts';

import { CredentialService } from '../credentials/credential.service';
import { ConnectionContextService } from './connection-context.service';
import { ChangePasswordDto } from './dto/schema-objects.dto';
import { PasswordChangeError } from './password-change';

const failure = (title: string, message: string, hint: string | null = null): PasswordChangeErrorBody => ({
  title,
  message,
  hint,
  serverMessage: null,
  errorNumber: null,
});

/**
 * Changes the password of the connection's login on the database server and,
 * when that succeeds, saves the new password for the connection.
 */
@Injectable()
export class PasswordChangeService {
  private readonly logger = new Logger(PasswordChangeService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly credentialService: CredentialService,
  ) {}

  async change(connectionId: string, dto: ChangePasswordDto): Promise<ApiMessage> {
    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        failure('Same password', 'The new password must be different from the current password.'),
      );
    }

    // Connects with the typed current password, not the saved one.
    const { connection, driver } = await this.contextService.resolve(connectionId, dto.currentPassword);

    if (!driver.changePassword) {
      throw new BadRequestException(
        failure('Not supported', 'Changing the password is not supported for this database type.'),
      );
    }

    try {
      await driver.changePassword(connection, dto.currentPassword, dto.newPassword);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Passwords are never logged; only the outcome.
      if (error instanceof PasswordChangeError) {
        this.logger.warn(`Password change refused for ${connection.name}: ${error.body.title}`);
        throw new BadRequestException(error.body);
      }
      this.logger.warn(`Password change failed for ${connection.name}`);
      throw new BadGatewayException(
        failure('Password could not be changed', 'An unexpected error occurred. The password was not changed.'),
      );
    }

    // Connections that are already signed in stay valid (open transactions are
    // not interrupted); the pool is recreated with the new password on its next use.
    this.credentialService.savePassword(connectionId, dto.newPassword);

    return {
      success: true,
      message: 'The password was changed on the server and saved for this connection.',
    };
  }
}
