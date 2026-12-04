import { Module } from '@nestjs/common';

import { JdbcBridge } from '../drivers/jdbc/jdbc-bridge';
import { JdbcDriversController } from './jdbc-drivers.controller';
import { JDBC_BRIDGE, JdbcDriversService } from './jdbc-drivers.service';

@Module({
  controllers: [JdbcDriversController],
  providers: [
    JdbcDriversService,
    // Kullanıcı sürücüleri için tek bir Java süreci (IBM i yerleşik sürücüsü kendi sürecini kullanır).
    { provide: JDBC_BRIDGE, useFactory: () => new JdbcBridge() },
  ],
  exports: [JdbcDriversService],
})
export class JdbcDriversModule {}
