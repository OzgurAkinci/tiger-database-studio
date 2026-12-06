import { NotFoundException } from '@nestjs/common';

import type { ConnectionsService } from '../connections/connections.service';
import { ConnectionLifecycleService } from './connection-lifecycle.service';
import type { ConnectionTestService } from './connection-test.service';
import type { DriverFactory } from './driver.factory';
import type { RunningQueriesService } from './running-queries.service';
import type { SshTunnelService } from './ssh-tunnel.service';
import type { TransactionSessionsService } from './transaction-sessions.service';
import { makeProfile } from './test-helpers';

describe('ConnectionLifecycleService', () => {
  const calls: string[] = [];
  const track = (name: string, result?: unknown) =>
    jest.fn(async () => {
      calls.push(name);
      return result;
    });

  const connections = {
    findOne: jest.fn((id: string) => makeProfile({ id })),
  };
  const driverFactory = {
    openConnections: jest.fn(() => ['a', 'b']),
    release: track('release'),
  };
  const runningQueries = { cancelConnection: track('cancel') };
  const sessions = { closeConnection: track('sessions', 2) };
  const tunnels = { close: track('tunnel') };
  const connectionTest = {
    testConnection: track('test', { success: true, message: 'ok', connectionId: 'a' }),
  };

  const service = new ConnectionLifecycleService(
    connections as unknown as ConnectionsService,
    driverFactory as unknown as DriverFactory,
    runningQueries as unknown as RunningQueriesService,
    sessions as unknown as TransactionSessionsService,
    tunnels as unknown as SshTunnelService,
    connectionTest as unknown as ConnectionTestService,
  );

  beforeEach(() => {
    calls.length = 0;
    jest.clearAllMocks();
  });

  it('reports the connections with open pools', () => {
    expect(service.status()).toEqual({ open: ['a', 'b'] });
  });

  it('cancels queries and rolls back sessions before closing pools and the tunnel', async () => {
    await expect(service.disconnect('a')).resolves.toEqual({ success: true, rolledBack: 2 });

    expect(calls).toEqual(['cancel', 'sessions', 'release', 'tunnel']);
    expect(runningQueries.cancelConnection).toHaveBeenCalledWith('a');
    expect(driverFactory.release).toHaveBeenCalledWith('a');
    expect(tunnels.close).toHaveBeenCalledWith('a');
  });

  it('rejects unknown connections without closing anything', async () => {
    connections.findOne.mockImplementationOnce(() => {
      throw new NotFoundException();
    });

    await expect(service.disconnect('missing')).rejects.toBeInstanceOf(NotFoundException);
    expect(calls).toEqual([]);
  });

  it('reconnects by disconnecting and testing a fresh connection', async () => {
    await expect(service.reconnect('a')).resolves.toMatchObject({ success: true });

    expect(calls).toEqual(['cancel', 'sessions', 'release', 'tunnel', 'test']);
    expect(connectionTest.testConnection).toHaveBeenCalledWith('a');
  });
});
