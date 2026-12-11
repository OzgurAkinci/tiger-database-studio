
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

  /** Credential store name used before the app became Tiger Database Studio. */
  private readonly legacyServiceName = 'tukaka-database-studio';

  private getEntry(connectionId: string, kind: SecretKind, serviceName = this.serviceName): Entry {
    // The database password's account name stays the same for backward compatibility.
    const account =
      kind === 'password' ? `connection-${connectionId}` : `connection-${connectionId}-ssh`;

    return new Entry(serviceName, account);
  }

  private save(connectionId: string, kind: SecretKind, secret: string): void {
    if (!secret) {
      throw new BadRequestException('Secret cannot be empty.');
    }

    this.getEntry(connectionId, kind).setPassword(secret);
    this.logger.log(`Credential (${kind}) saved for connection ${connectionId}.`);
  }

  private get(connectionId: string, kind: SecretKind): string | null {
    const secret = this.getEntry(connectionId, kind).getPassword();
    if (secret !== null) return secret;
    return this.migrateLegacy(connectionId, kind);
  }

  /** Moves a secret saved under the old app name to the current one. */
  private migrateLegacy(connectionId: string, kind: SecretKind): string | null {
    let secret: string | null;
    try {
      secret = this.getEntry(connectionId, kind, this.legacyServiceName).getPassword();
    } catch {
      return null;
    }
    if (!secret) return null;
    try {
      this.getEntry(connectionId, kind).setPassword(secret);
      this.getEntry(connectionId, kind, this.legacyServiceName).deletePassword();
    } catch (error) {
      this.logger.warn(`Credential (${kind}) of connection ${connectionId} could not be moved: ${String(error)}`);
    }
    return secret;
  }

  private delete(connectionId: string, kind: SecretKind): void {
    try {
      this.getEntry(connectionId, kind).deletePassword();
      this.logger.log(`Credential (${kind}) deleted for connection ${connectionId}.`);
    } catch {
      this.logger.debug(`No ${kind} credential found for connection ${connectionId}.`);
    }
    try {
      this.getEntry(connectionId, kind, this.legacyServiceName).deletePassword();
    } catch {
      // Nothing saved under the old app name.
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
