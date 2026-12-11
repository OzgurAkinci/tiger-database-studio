
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Entry } from '@napi-rs/keyring';

type SecretKind = 'password' | 'ssh';

/**
 * Stores connection passwords and SSH secrets in the OS credential store
 * (macOS Keychain, Windows Credential Manager, Secret Service).
 */
@Injectable()
export class CredentialService {
  private readonly logger = new Logger(CredentialService.name);

  private readonly serviceName = 'tiger-database-studio';

  private getEntry(connectionId: string, kind: SecretKind): Entry {
    const account =
      kind === 'password' ? `connection-${connectionId}` : `connection-${connectionId}-ssh`;

    // Windows names the entry "<username>.<service>" in Credential Manager. The
    // two are swapped there so entries are listed as
    // "tiger-database-studio.connection-<id>". Entry.withTarget is not used: in
    // @napi-rs/keyring 2.1.2 it stores an empty secret on Windows.
    if (process.platform === 'win32') {
      return new Entry(account, this.serviceName);
    }

    return new Entry(this.serviceName, account);
  }

  private save(connectionId: string, kind: SecretKind, secret: string): void {
    if (!secret) {
      throw new BadRequestException('Secret cannot be empty.');
    }

    this.getEntry(connectionId, kind).setPassword(secret);
    this.logger.log(`Credential (${kind}) saved for connection ${connectionId}.`);
  }

  private get(connectionId: string, kind: SecretKind): string | null {
    return this.getEntry(connectionId, kind).getPassword();
  }

  private delete(connectionId: string, kind: SecretKind): void {
    try {
      this.getEntry(connectionId, kind).deletePassword();
      this.logger.log(`Credential (${kind}) deleted for connection ${connectionId}.`);
    } catch {
      this.logger.debug(`No ${kind} credential found for connection ${connectionId}.`);
    }
  }

  savePassword(connectionId: string, password: string): void {
    this.save(connectionId, 'password', password);
  }

  getPassword(connectionId: string): string | null {
    return this.get(connectionId, 'password');
  }

  deletePassword(connectionId: string): void {
    this.delete(connectionId, 'password');
  }

  saveSshSecret(connectionId: string, secret: string): void {
    this.save(connectionId, 'ssh', secret);
  }

  getSshSecret(connectionId: string): string | null {
    return this.get(connectionId, 'ssh');
  }

  deleteSshSecret(connectionId: string): void {
    this.delete(connectionId, 'ssh');
  }
}
