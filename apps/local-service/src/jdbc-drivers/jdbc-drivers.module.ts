import { Module } from '@nestjs/common';

import { JdbcBridge } from '../drivers/jdbc/jdbc-bridge';
import { JdbcDriversController } from './jdbc-drivers.controller';
import { JDBC_BRIDGE, JdbcDriversService } from './jdbc-drivers.service';

@Module({
  controllers: [JdbcDriversController],
  providers: [
    JdbcDriversService,
    // A single Java process for user drivers (the built-in IBM i driver uses its own process).
    { provide: JDBC_BRIDGE, useFactory: () => new JdbcBridge() },
  ],
  exports: [JdbcDriversService],
})
export class JdbcDriversModule {}
