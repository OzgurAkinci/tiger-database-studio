
import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import type { Subscription } from 'rxjs';

import { DatabaseDriver } from './database-driver.interface';
import { PostgreSqlDriver } from './postgresql.driver';
import { MySqlDriver } from './mysql.driver';
import { SqliteDriver } from './sqlite.driver';
import { MssqlDriver } from './mssql.driver';
import { ClickHouseDriver } from './clickhouse.driver';
import { OracleDriver } from './oracle.driver';
import { Db2iDriver } from './db2i.driver';
import { Db2Driver, DB2_DRIVER_MISSING } from './db2.driver';
import { GenericJdbcDriver } from './jdbc/generic-jdbc.driver';
import { MongoDbDriver } from './mongo/mongodb.driver';

import { ConnectionProfile } from '../connections/connections.service';
import { ConnectionEventsService } from '../connections/connection-events.service';
import { JdbcDriversService } from '../jdbc-drivers/jdbc-drivers.service';

interface CustomDriverEntry {
  version: string;
  driver: DatabaseDriver;
}

@Injectable()
export class DriverFactory implements OnModuleDestroy {
  private readonly logger = new Logger(DriverFactory.name);

  /** Built-in drivers; Db2 for LUW always runs on a driver from Drivers (the IBM driver is not bundled). */
  private readonly drivers: Record<Exclude<ConnectionProfile['type'], 'db2'>, DatabaseDriver> =
    (() => {
    const mysql = new MySqlDriver();

    return {
      postgresql: new PostgreSqlDriver(),
      mysql,
      // MariaDB is compatible with the MySQL protocol.
      mariadb: mysql,
      sqlite: new SqliteDriver(),
      mssql: new MssqlDriver(),
      clickhouse: new ClickHouseDriver(),
      oracle: new OracleDriver(),
      db2i: new Db2iDriver(),
      mongodb: new MongoDbDriver(),
    };
  })();

  /** User drivers (Drivers): driver id → instance. */
  private readonly custom = new Map<string, CustomDriverEntry>();

  private readonly subscriptions: Subscription[];

  constructor(
    connectionEvents: ConnectionEventsService,
    private readonly jdbcDrivers: JdbcDriversService,
  ) {
    this.subscriptions = [
      connectionEvents.invalidated$.subscribe((connectionId) => {
        void this.release(connectionId);
      }),
      // The driver definition or its files changed or were deleted: close the pools.
      jdbcDrivers.changed$.subscribe((driverId) => this.dropCustom(driverId)),
    ];
  }

  private dropCustom(driverId: string): void {
    const entry = this.custom.get(driverId);
    if (!entry) return;

    this.custom.delete(driverId);
    void entry.driver.releaseAll().catch((error: unknown) => {
      this.logger.warn(`Closing driver ${driverId} failed: ${String(error)}`);
    });
  }

  private getCustomDriver(connection: ConnectionProfile, driverId: string): DatabaseDriver {
    const runtime = this.jdbcDrivers.runtime(driverId);

    if (runtime.dbType !== connection.type) {
      throw new BadRequestException(
        `The driver "${runtime.name}" is defined for another database type.`,
      );
    }

    const existing = this.custom.get(driverId);
    if (existing?.version === runtime.version) return existing.driver;
    if (existing) this.dropCustom(driverId);

    const bridge = this.jdbcDrivers.getBridge();
    const jars = { jars: runtime.jars, driverClass: runtime.driverClass };
    const driver =
      runtime.dbType === 'db2i'
        ? // IBM i: built-in catalog queries with the user's jt400 version.
          new Db2iDriver(bridge, jars, false)
        : runtime.dbType === 'db2'
          ? // Db2 for LUW: built-in catalog queries with the user's IBM JCC driver.
            new Db2Driver(bridge, jars, false)
          : new GenericJdbcDriver(bridge, runtime);

    this.custom.set(driverId, { version: runtime.version, driver });
    return driver;
  }

  getDriver(connection: ConnectionProfile): DatabaseDriver {
    if (connection.driver_id) {
      return this.getCustomDriver(connection, connection.driver_id);
    }

    if (connection.type === 'db2') {
      // Without a chosen driver, the Db2 driver added most recently in Drivers is used.
      const driverId = this.jdbcDrivers.defaultDriverId('db2');
      if (!driverId) throw new BadRequestException(DB2_DRIVER_MISSING);
      return this.getCustomDriver(connection, driverId);
    }

    const driver = this.drivers[connection.type];

    if (!driver) {
      throw new BadRequestException(
        `Unsupported database type: ${connection.type}`,
      );
    }

    return driver;
  }

  /** Ids of connections with an open pool in any driver. */
  openConnections(): string[] {
    return [...new Set(this.uniqueDrivers().flatMap((driver) => driver.openConnections()))];
  }

  async release(connectionId: string): Promise<void> {
    await Promise.all(
      this.uniqueDrivers().map((driver) =>
        driver.release(connectionId).catch((error: unknown) => {
          this.logger.warn(
            `Pool release failed for ${connectionId}: ${String(error)}`,
          );
        }),
      ),
    );
  }

  async onModuleDestroy(): Promise<void> {
    for (const subscription of this.subscriptions) subscription.unsubscribe();

    await Promise.all(
      this.uniqueDrivers().map((driver) =>
        driver.releaseAll().catch(() => undefined),
      ),
    );
  }

  private uniqueDrivers(): DatabaseDriver[] {
    return [
      ...new Set([
        ...Object.values(this.drivers),
        ...[...this.custom.values()].map((entry) => entry.driver),
      ]),
    ];
  }
}
