
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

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
    const driver = this.driverFactory.getDriver(profile);

    const password =
      profile.type === 'sqlite'
        ? null
        : (typedPassword ?? this.credentialService.getPassword(connectionId));

    if (!PASSWORD_OPTIONAL.includes(profile.type) && !password) {
      throw new ServiceUnavailableException(
        'No saved password found for this connection.',
      );
    }

    const ssh = parseOptions(profile.options_json).ssh;
    let connection = profile;

    if (ssh?.enabled) {
      try {
        connection = await this.tunnels.apply(
          profile,
          ssh,
          this.credentialService.getSshSecret(connectionId),
        );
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
