import { Module } from '@nestjs/common';

import { ActivityService } from './activity.service';
import { ConnectionsModule } from '../connections/connections.module';
import { CredentialModule } from '../credentials/credential.module';
import { JdbcDriversModule } from '../jdbc-drivers/jdbc-drivers.module';
import { QueriesModule } from '../queries/queries.module';

import { ConnectionContextService } from './connection-context.service';
import { ConnectionLifecycleService } from './connection-lifecycle.service';
import { ConnectionQueryService } from './connection-query.service';
import { ConnectionTestController } from './connection-test.controller';
import { ConnectionTestService } from './connection-test.service';
import { DatabaseExplorerService } from './database-explorer.service';
import { DriverFactory } from './driver.factory';
import { PasswordChangeService } from './password-change.service';
import { QueryCancelController } from './query-cancel.controller';
import { RunningQueriesService } from './running-queries.service';
import { ScriptRunnerService } from './script-runner.service';
import { SchemaObjectsService } from './schema-objects.service';
import { SshController } from './ssh.controller';
import { SystemConnectionsController } from './system-connections.controller';
import { SshTunnelService } from './ssh-tunnel.service';
import { TableDataService } from './table-data/table-data.service';
import { TableTransferService } from './table-data/table-transfer.service';
import { TransactionSessionsService } from './transaction-sessions.service';

@Module({
  imports: [ConnectionsModule, CredentialModule, QueriesModule, JdbcDriversModule],
  controllers: [
    ConnectionTestController,
    QueryCancelController,
    SshController,
    SystemConnectionsController,
  ],
  providers: [
    ActivityService,
    DriverFactory,
    ConnectionContextService,
    ConnectionLifecycleService,
    ConnectionTestService,
    ConnectionQueryService,
    DatabaseExplorerService,
    PasswordChangeService,
    RunningQueriesService,
    ScriptRunnerService,
    SchemaObjectsService,
    SshTunnelService,
    TableDataService,
    TableTransferService,
    TransactionSessionsService,
  ],
  exports: [
    DriverFactory,
    ConnectionTestService,
    ConnectionQueryService,
    DatabaseExplorerService,
  ],
})
export class DriversModule {}
