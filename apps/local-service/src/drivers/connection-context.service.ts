
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { PasswordRequiredErrorBody } from '@tiger-database-studio/contracts';

import {
  ConnectionProfile,
  ConnectionsService,
  parseOptions,
} from '../connections/connections.service';
import { CredentialService } from '../credentials/credential.service';
import { DatabaseDriver } from './database-driver.interface';
import { DriverFactory } from './driver.factory';
import { SshTunnelService } from './ssh-tunnel.service';

export interface ConnectionContext {
  /** With an SSH tunnel, host/port point to the local tunnel endpoint. */
  connection: ConnectionProfile;
  password: string | null;
  driver: DatabaseDriver;
}

/**
 * Databases that allow connecting without a password (e.g. ClickHouse `default`
 * user, MongoDB without authentication).
 */
const PASSWORD_OPTIONAL: ReadonlyArray<ConnectionProfile['type']> = ['sqlite', 'clickhouse', 'mongodb'];

/**
 * Resolves the profile, password, driver and (if needed) SSH tunnel for a
 * connection in one place.
 */
@Injectable()
export class ConnectionContextService {
  constructor(
    private readonly connectionsService: ConnectionsService,
    private readonly credentialService: CredentialService,
    private readonly driverFactory: DriverFactory,
    private readonly tunnels: SshTunnelService,
  ) {}

  /**
   * `password` replaces the saved password (e.g. the current password typed
   * in when changing it).
   */
  async resolve(connectionId: string, typedPassword?: string): Promise<ConnectionContext> {
    const profile = this.connectionsService.findOne(connectionId);

    return this.prepare(
      profile,
      typedPassword ?? this.credentialService.getPassword(connectionId),
      () => this.credentialService.getSshSecret(connectionId),
      () => {
        const body: PasswordRequiredErrorBody = {
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'PASSWORD_REQUIRED',
          message: 'No saved password found for this connection.',
          connectionId: profile.id,
          connectionName: profile.name,
        };
        return new ServiceUnavailableException(body);
      },
    );
  }

  /**
   * Context for settings that are not saved (testing the connection dialog).
   * Empty secrets fall back to those saved for `savedId` (an edited connection).
   * The caller must call `releaseDraft` with the profile id afterwards.
   */
  async resolveDraft(
    profile: ConnectionProfile,
    secrets: { password?: string; sshSecret?: string; savedId?: string },
  ): Promise<ConnectionContext> {
    const { savedId } = secrets;
    return this.prepare(
      profile,
      secrets.password || (savedId ? this.credentialService.getPassword(savedId) : null),
      () => secrets.sshSecret || (savedId ? this.credentialService.getSshSecret(savedId) : null),
      () => new ServiceUnavailableException('Enter the password to test the connection.'),
    );
  }

  /** Closes the pools and SSH tunnel opened for a draft profile. */
  async releaseDraft(profileId: string): Promise<void> {
    await Promise.all([this.driverFactory.release(profileId), this.tunnels.close(profileId)]);
  }

  private async prepare(
    profile: ConnectionProfile,
    savedPassword: string | null,
    sshSecret: () => string | null,
    missingPassword: () => Error,
  ): Promise<ConnectionContext> {
    const driver = this.driverFactory.getDriver(profile);
    const password = profile.type === 'sqlite' ? null : savedPassword;

    if (!PASSWORD_OPTIONAL.includes(profile.type) && !password) {
      throw missingPassword();
    }

    const ssh = parseOptions(profile.options_json).ssh;
    let connection = profile;

    if (ssh?.enabled) {
      try {
        connection = await this.tunnels.apply(profile, ssh, sshSecret());
      } catch (error) {
        throw new BadGatewayException(
          `SSH tunnel failed: ${String((error as { message?: unknown })?.message ?? error)}`,
        );
      }
    }

    return { connection, password, driver };
  }

  markConnected(connectionId: string): void {
    this.connectionsService.markConnected(connectionId);
  }
}

/**
 * Rejects a feature built on SQL (Data Viewer, import, scripts, schema compare,
 * ER diagram) for a driver queried in another language (MongoDB).
 */
export function assertSqlDriver(driver: DatabaseDriver, feature: string): void {
  if ((driver.queryLanguage ?? 'sql') !== 'sql') {
    throw new BadRequestException(`${feature} is not available for this database yet.`);
  }
}
