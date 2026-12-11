import { Injectable, Logger } from '@nestjs/common';
import type {
  ConnectionTestResponse,
  DisconnectResponse,
  OpenConnectionsResponse,
} from '@tiger-database-studio/contracts';

import { ConnectionsService } from '../connections/connections.service';
import { ConnectionTestService } from './connection-test.service';
import { DriverFactory } from './driver.factory';
import { RunningQueriesService } from './running-queries.service';
import { SshTunnelService } from './ssh-tunnel.service';
import { TransactionSessionsService } from './transaction-sessions.service';

/**
 * Explicit connect / disconnect of a connection profile. Pools are otherwise
 * opened lazily on first use and kept until the profile changes.
 */
@Injectable()
export class ConnectionLifecycleService {
  private readonly logger = new Logger(ConnectionLifecycleService.name);

  constructor(
    private readonly connectionsService: ConnectionsService,
    private readonly driverFactory: DriverFactory,
    private readonly runningQueries: RunningQueriesService,
    private readonly sessions: TransactionSessionsService,
    private readonly tunnels: SshTunnelService,
    private readonly connectionTest: ConnectionTestService,
  ) {}

  status(): OpenConnectionsResponse {
    return { open: this.driverFactory.openConnections() };
  }

  /**
   * Cancels running queries, rolls back manual transactions, then closes the
   * pools and the SSH tunnel. The next request reconnects on demand.
   */
  async disconnect(connectionId: string): Promise<DisconnectResponse> {
    const profile = this.connectionsService.findOne(connectionId);

    await this.runningQueries.cancelConnection(connectionId);
    const rolledBack = await this.sessions.closeConnection(connectionId, 'disconnect');
    await this.driverFactory.release(connectionId);
    await this.tunnels.close(connectionId);

    this.logger.log(`Disconnected: ${profile.name}`);
    return { success: true, rolledBack };
  }

  /** Disconnects, then opens a fresh connection and verifies it. */
  async reconnect(connectionId: string): Promise<ConnectionTestResponse> {
    await this.disconnect(connectionId);
    return this.connectionTest.testConnection(connectionId);
  }
}
