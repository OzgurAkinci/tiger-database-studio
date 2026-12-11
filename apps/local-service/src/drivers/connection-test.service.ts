
import {
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ConnectionTestResponse } from '@tiger-database-studio/contracts';

import type { ConnectionProfile } from '../connections/connections.service';
import type { TestConnectionDto } from '../connections/dto/test-connection.dto';
import { JdbcDriversService } from '../jdbc-drivers/jdbc-drivers.service';
import { ConnectionContextService } from './connection-context.service';

const errorText = (error: unknown) =>
  error instanceof HttpException || error instanceof Error ? error.message : 'Unknown connection error.';

@Injectable()
export class ConnectionTestService {
  private readonly logger = new Logger(ConnectionTestService.name);

  constructor(
    private readonly contextService: ConnectionContextService,
    private readonly jdbcDrivers: JdbcDriversService,
  ) {}

  /**
   * Tests settings from the connection dialog without saving them. The pools
   * and SSH tunnel opened for the test are closed afterwards.
   */
  async testDraft(dto: TestConnectionDto): Promise<ConnectionTestResponse> {
    const now = new Date().toISOString();
    const profile: ConnectionProfile = {
      // A separate id, so the pools of the saved connection are not replaced.
      id: `draft-${randomUUID()}`,
      name: dto.name,
      type: dto.type,
      host: dto.host ?? null,
      port: dto.port ?? null,
      database: dto.database.trim(),
      username: dto.username || null,
      credential_key: null,
      ssl_mode: dto.sslMode ?? 'prefer',
      options_json: JSON.stringify(dto.options ?? {}),
      created_at: now,
      updated_at: now,
      last_connected_at: null,
      collection_id: null,
      driver_id: dto.driverId ?? null,
    };

    const startedAt = performance.now();
    try {
      if (profile.driver_id) this.jdbcDrivers.assertUsableFor(profile.driver_id, profile.type);

      const { connection, password, driver } = await this.contextService.resolveDraft(profile, {
        password: dto.password,
        sshSecret: dto.sshSecret,
        savedId: dto.connectionId,
      });

      await driver.testConnection(connection, password);

      const ms = Math.round(performance.now() - startedAt);
      return {
        success: true,
        message: `Connection established successfully (${ms} ms).`,
        connectionId: dto.connectionId ?? '',
      };
    } catch (error) {
      const message = errorText(error);
      this.logger.warn(`Connection test failed for unsaved settings (${dto.type}): ${message}`);
      return { success: false, message, connectionId: dto.connectionId ?? '' };
    } finally {
      await this.contextService.releaseDraft(profile.id).catch(() => undefined);
    }
  }

  async testConnection(id: string) {
    try {
      // SSH tunnel and missing password errors are part of the test result.
      const { connection, password, driver } =
        await this.contextService.resolve(id);

      await driver.testConnection(connection, password);

      this.contextService.markConnected(connection.id);
      this.logger.log(`Connection test successful: ${connection.name}`);

      return {
        success: true,
        message: 'Connection established successfully.',
        connectionId: id,
      };
    } catch (error) {
      // An unknown connection is a real 404.
      if (error instanceof NotFoundException) throw error;

      const message = errorText(error);

      this.logger.warn(`Connection test failed for ${id}: ${message}`);

      return {
        success: false,
        message,
        connectionId: id,
      };
    }
  }
}
