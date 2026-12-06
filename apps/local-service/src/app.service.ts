
import { Injectable } from '@nestjs/common';
import type { ServiceMemory } from '@tukaka/contracts';
import { DatabaseService } from './database/database.service';
import { JdbcBridge } from './drivers/jdbc/jdbc-bridge';
import { processMemory } from './process-memory';

@Injectable()
export class AppService {
  constructor(
    private readonly databaseService: DatabaseService,
  ) {}

  getHello(): string {
    return 'TUKAKA Database Studio Local Service';
  }

  /** Servisin ve çalışan Java köprülerinin bellek kullanımı (RAM göstergesi). */
  async getMemory(): Promise<ServiceMemory> {
    const usage = process.memoryUsage();
    const javaBridges = await Promise.all(
      JdbcBridge.runningPids().map(async (pid) => ({ pid, rss: await processMemory(pid) })),
    );
    return {
      service: { pid: process.pid, rss: usage.rss, heapUsed: usage.heapUsed },
      javaBridges,
    };
  }

  getHealth() {
    const result = this.databaseService
      .getDatabase()
      .prepare('SELECT 1 AS result')
      .get() as { result: number };

    return {
      status: 'ok',
      service: 'local-service',
      pid: process.pid,
      // Electron'un bu açılış için ürettiği kimlik; eski (yetim) bir servisle
      // karıştırılmamak için başlarken karşılaştırılır.
      instance: process.env.TUKAKA_INSTANCE_ID ?? null,
      database: result.result === 1 ? 'connected' : 'disconnected',
      timestamp: new Date().toISOString(),
    };
  }
}
