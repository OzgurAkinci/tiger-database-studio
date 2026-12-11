
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { migrations } from './migrations';

/** Data folder names used before the app became Tiger Database Studio. */
const LEGACY_NAME = 'TUKAKA Database Studio';
const LEGACY_SLUG = 'tukaka-database-studio';

/**
 * Moves the data folder of the old app name to the new one, once. If it cannot
 * be moved (e.g. an old version still runs), the old folder keeps being used.
 */
export function migrateLegacyDirectory(legacy: string, current: string): string {
  if (fs.existsSync(current) || !fs.existsSync(legacy)) return current;
  try {
    fs.renameSync(legacy, current);
    return current;
  } catch {
    return legacy;
  }
}

@Injectable()
export class DatabaseService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(DatabaseService.name);

  private database!: DatabaseType;

  onModuleInit(): void {
    const dataDirectory = this.getDataDirectory();

    fs.mkdirSync(dataDirectory, { recursive: true });

    const databasePath = path.join(
      dataDirectory,
      'studio.sqlite',
    );

    this.database = new Database(databasePath);

    this.database.pragma('journal_mode = WAL');
    this.database.pragma('foreign_keys = ON');
    this.database.pragma('busy_timeout = 5000');

    this.initializeSchema();

    this.logger.log(`SQLite database: ${databasePath}`);
  }

  onModuleDestroy(): void {
    if (this.database?.open) {
      this.database.close();
      this.logger.log('SQLite database connection closed.');
    }
  }

  getDatabase(): DatabaseType {
    if (!this.database?.open) {
      throw new Error('Database connection is not available.');
    }

    return this.database;
  }

  getDataDirectory(): string {
    if (process.env.TIGER_DATA_DIR) {
      return path.resolve(process.env.TIGER_DATA_DIR);
    }

    const homeDirectory = os.homedir();

    switch (process.platform) {
      case 'darwin': {
        const parent = path.join(homeDirectory, 'Library', 'Application Support');
        return migrateLegacyDirectory(
          path.join(parent, LEGACY_NAME),
          path.join(parent, 'Tiger Database Studio'),
        );
      }

      case 'win32': {
        const parent = process.env.APPDATA || path.join(homeDirectory, 'AppData', 'Roaming');
        return migrateLegacyDirectory(
          path.join(parent, LEGACY_NAME),
          path.join(parent, 'Tiger Database Studio'),
        );
      }

      default: {
        const parent = process.env.XDG_DATA_HOME || path.join(homeDirectory, '.local', 'share');
        return migrateLegacyDirectory(
          path.join(parent, LEGACY_SLUG),
          path.join(parent, 'tiger-database-studio'),
        );
      }
    }
  }

  /**
   * Applies pending schema migrations in order.
   */
  private initializeSchema(): void {
    const currentVersion = this.database.pragma('user_version', {
      simple: true,
    }) as number;

    const pending = migrations
      .filter((migration) => migration.version > currentVersion)
      .sort((a, b) => a.version - b.version);

    for (const migration of pending) {
      // PRAGMA foreign_keys cannot be changed inside a transaction.
      if (migration.disableForeignKeys) {
        this.database.pragma('foreign_keys = OFF');
      }

      try {
        this.database.transaction(() => {
          this.database.exec(migration.up);

          if (migration.disableForeignKeys) {
            const violations = this.database.pragma('foreign_key_check') as unknown[];

            if (violations.length > 0) {
              throw new Error(
                `Migration ${migration.version} left ${violations.length} foreign key violation(s).`,
              );
            }
          }

          this.database.pragma(`user_version = ${migration.version}`);
        })();
      } finally {
        if (migration.disableForeignKeys) {
          this.database.pragma('foreign_keys = ON');
        }
      }

      this.logger.log(
        `Applied migration ${migration.version}: ${migration.description}`,
      );
    }

    const latestVersion = Math.max(
      currentVersion,
      ...migrations.map((migration) => migration.version),
    );

    this.database
      .prepare(
        `
        INSERT INTO app_metadata (key, value)
        VALUES ('database_version', @version)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = CURRENT_TIMESTAMP
      `,
      )
      .run({ version: String(latestVersion) });
  }
}
