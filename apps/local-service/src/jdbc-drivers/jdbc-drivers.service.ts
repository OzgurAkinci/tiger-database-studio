import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Subject } from 'rxjs';

import type {
  DatabaseType,
  JdbcDatabaseType,
  DetectDriverClassResponse,
  DownloadDriverPayload,
  JdbcDriver,
  JdbcDriverFile,
  MavenArtifact,
  MavenVersionsResponse,
} from '@tiger-database-studio/contracts';

import { DatabaseService } from '../database/database.service';
import { JdbcBridge } from '../drivers/jdbc/jdbc-bridge';
import { DRIVER_PRESETS } from './driver-presets';
import {
  coordinatesLabel,
  downloadMavenJar,
  listMavenVersions,
  MavenError,
} from './maven';
import type {
  CreateJdbcDriverDto,
  UpdateJdbcDriverDto,
} from './dto/jdbc-driver.dto';

/** Size limit for a single jar. */
export const MAX_JAR_BYTES = 200 * 1024 * 1024;

export const JDBC_BRIDGE = Symbol('JDBC_BRIDGE');

type DriverRow = Omit<JdbcDriver, 'files' | 'connection_count'>;

/** Driver used by a connection (for the driver factory). */
export interface JdbcDriverRuntime {
  id: string;
  name: string;
  dbType: JdbcDatabaseType;
  driverClass: string | null;
  urlTemplate: string;
  jars: string[];
  /** Changes when the definition or files change; pools are recreated. */
  version: string;
}

/** Sanitizes an uploaded file name (no directory components). */
export function safeJarName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._ ()+-]/g, '_');

  if (!base.toLowerCase().endsWith('.jar') || base.length < 5 || base.startsWith('.')) {
    throw new BadRequestException('Only .jar files can be added to a driver.');
  }

  return base;
}

@Injectable()
export class JdbcDriversService implements OnModuleDestroy {
  /** Id of the changed driver; the factory closes its old pools. */
  readonly changed$ = new Subject<string>();

  constructor(
    private readonly databaseService: DatabaseService,
    @Inject(JDBC_BRIDGE) private readonly bridge: JdbcBridge,
  ) {}

  onModuleDestroy(): void {
    this.changed$.complete();
    this.bridge.stop();
  }

  private get db() {
    return this.databaseService.getDatabase();
  }

  private driversRoot(): string {
    return path.join(this.databaseService.getDataDirectory(), 'drivers');
  }

  directory(id: string): string {
    return path.join(this.driversRoot(), id);
  }

  listFiles(id: string): JdbcDriverFile[] {
    const dir = this.directory(id);
    if (!fs.existsSync(dir)) return [];

    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jar'))
      .map((entry) => ({
        name: entry.name,
        size: fs.statSync(path.join(dir, entry.name)).size,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private toDriver(row: DriverRow): JdbcDriver {
    const { count } = this.db
      .prepare('SELECT COUNT(*) AS count FROM connection_profiles WHERE driver_id = ?')
      .get(row.id) as { count: number };

    return { ...row, files: this.listFiles(row.id), connection_count: count };
  }

  findAll(): JdbcDriver[] {
    const rows = this.db
      .prepare('SELECT * FROM jdbc_drivers ORDER BY name COLLATE NOCASE ASC')
      .all() as DriverRow[];

    return rows.map((row) => this.toDriver(row));
  }

  private findRow(id: string): DriverRow {
    const row = this.db.prepare('SELECT * FROM jdbc_drivers WHERE id = ?').get(id) as
      | DriverRow
      | undefined;

    if (!row) throw new NotFoundException('Driver not found.');
    return row;
  }

  findOne(id: string): JdbcDriver {
    return this.toDriver(this.findRow(id));
  }

  /** When saving a connection: does the driver exist and does its type match? */
  assertUsableFor(id: string, type: DatabaseType): void {
    const row = this.db.prepare('SELECT db_type FROM jdbc_drivers WHERE id = ?').get(id) as
      | { db_type: JdbcDatabaseType }
      | undefined;

    if (!row) throw new BadRequestException('Driver not found.');
    if (row.db_type !== type) {
      throw new BadRequestException('The selected driver is defined for another database type.');
    }
  }

  /**
   * Driver used by connections of a type that has no bundled driver (Db2 for
   * LUW) when none is chosen: the most recently changed one with files.
   */
  defaultDriverId(type: JdbcDatabaseType): string | null {
    const rows = this.db
      .prepare('SELECT id FROM jdbc_drivers WHERE db_type = ? ORDER BY updated_at DESC, name COLLATE NOCASE')
      .all(type) as Array<{ id: string }>;

    return rows.find((row) => this.listFiles(row.id).length > 0)?.id ?? null;
  }

  create(dto: CreateJdbcDriverDto): JdbcDriver {
    const id = randomUUID();

    this.db
      .prepare(
        `INSERT INTO jdbc_drivers (id, name, db_type, driver_class, url_template, description)
         VALUES (@id, @name, @db_type, @driver_class, @url_template, @description)`,
      )
      .run({
        id,
        name: dto.name.trim(),
        db_type: dto.dbType,
        driver_class: dto.driverClass?.trim() || null,
        url_template: dto.urlTemplate.trim(),
        description: dto.description?.trim() || null,
      });

    fs.mkdirSync(this.directory(id), { recursive: true });
    return this.findOne(id);
  }

  update(id: string, dto: UpdateJdbcDriverDto): JdbcDriver {
    const current = this.findRow(id);

    this.db
      .prepare(
        `UPDATE jdbc_drivers
         SET name = @name, driver_class = @driver_class, url_template = @url_template,
             description = @description, updated_at = CURRENT_TIMESTAMP
         WHERE id = @id`,
      )
      .run({
        id,
        name: dto.name?.trim() ?? current.name,
        driver_class:
          dto.driverClass !== undefined ? dto.driverClass?.trim() || null : current.driver_class,
        url_template: dto.urlTemplate?.trim() ?? current.url_template,
        description:
          dto.description !== undefined ? dto.description?.trim() || null : current.description,
      });

    this.changed$.next(id);
    return this.findOne(id);
  }

  remove(id: string): void {
    this.findRow(id);

    // Connections fall back to the built-in driver through ON DELETE SET NULL.
    this.db.prepare('DELETE FROM jdbc_drivers WHERE id = ?').run(id);
    this.changed$.next(id);

    fs.rmSync(this.directory(id), { recursive: true, force: true });
  }

  private touch(id: string, mavenCoordinates?: string | null): void {
    if (mavenCoordinates !== undefined) {
      this.db
        .prepare(
          'UPDATE jdbc_drivers SET maven_coordinates = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        )
        .run(mavenCoordinates, id);
    } else {
      this.db
        .prepare('UPDATE jdbc_drivers SET updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(id);
    }

    this.changed$.next(id);
  }

  private writeJar(id: string, fileName: string, data: Buffer): void {
    // A jar is a ZIP archive: "PK" signature.
    if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
      throw new BadRequestException(`${fileName} is not a valid .jar file.`);
    }

    const dir = this.directory(id);
    fs.mkdirSync(dir, { recursive: true });

    // Write to a temporary file first so a partial file cannot break the driver.
    const target = path.join(dir, fileName);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, data);
    fs.renameSync(temporary, target);
  }

  addFile(id: string, originalName: string, data: Buffer): JdbcDriver {
    this.findRow(id);

    if (data.length > MAX_JAR_BYTES) {
      throw new BadRequestException('The file is larger than 200 MB.');
    }

    this.writeJar(id, safeJarName(originalName), data);
    this.touch(id);
    return this.findOne(id);
  }

  removeFile(id: string, fileName: string): JdbcDriver {
    this.findRow(id);

    const name = safeJarName(fileName);
    const target = path.join(this.directory(id), name);

    if (!fs.existsSync(target)) throw new NotFoundException('File not found.');

    fs.rmSync(target, { force: true });

    const row = this.findRow(id);
    // If the jar from Maven was deleted, its coordinates are no longer valid.
    this.touch(id, this.listFiles(id).length === 0 ? null : row.maven_coordinates);
    return this.findOne(id);
  }

  private artifactFor(dbType: JdbcDatabaseType, payload?: Partial<MavenArtifact>): MavenArtifact {
    if (payload?.group && payload.artifact) {
      return {
        group: payload.group.trim(),
        artifact: payload.artifact.trim(),
        ...(payload.classifier?.trim() && { classifier: payload.classifier.trim() }),
      };
    }

    return DRIVER_PRESETS[dbType].maven;
  }

  async listVersions(
    dbType: JdbcDatabaseType,
    custom?: Partial<MavenArtifact>,
  ): Promise<MavenVersionsResponse> {
    const artifact = this.artifactFor(dbType, custom);
    const preset = DRIVER_PRESETS[dbType];
    const isPreset =
      artifact.group === preset.maven.group && artifact.artifact === preset.maven.artifact;

    try {
      const versions = await listMavenVersions(
        artifact,
        isPreset ? preset.versionFilter : undefined,
      );
      return { artifact, versions, latest: versions[0] ?? null };
    } catch (error) {
      throw this.mavenFailure(error);
    }
  }

  async download(id: string, payload: DownloadDriverPayload): Promise<JdbcDriver> {
    const row = this.findRow(id);
    const artifact = this.artifactFor(row.db_type, payload);

    let jar: Awaited<ReturnType<typeof downloadMavenJar>>;

    try {
      jar = await downloadMavenJar(artifact, payload.version);
    } catch (error) {
      throw this.mavenFailure(error);
    }

    if (payload.replace) {
      for (const file of this.listFiles(id)) {
        fs.rmSync(path.join(this.directory(id), file.name), { force: true });
      }
    }

    this.writeJar(id, jar.fileName, jar.data);

    // If the class name is empty and the recommended artifact was downloaded, use the recommended class.
    const preset = DRIVER_PRESETS[row.db_type];
    if (!row.driver_class && artifact.artifact === preset.maven.artifact) {
      this.db
        .prepare('UPDATE jdbc_drivers SET driver_class = ? WHERE id = ?')
        .run(preset.driverClass, id);
    }

    this.touch(id, coordinatesLabel(artifact, payload.version));
    return this.findOne(id);
  }

  private mavenFailure(error: unknown) {
    if (error instanceof MavenError) {
      return error.message.startsWith('Invalid')
        ? new BadRequestException(error.message)
        : new BadGatewayException(error.message);
    }
    return new InternalServerErrorException(String((error as Error)?.message ?? error));
  }

  private jarPaths(id: string): string[] {
    return this.listFiles(id).map((file) => path.join(this.directory(id), file.name));
  }

  async detectDriverClass(id: string): Promise<DetectDriverClassResponse> {
    this.findRow(id);
    const jars = this.jarPaths(id);

    if (jars.length === 0) {
      throw new BadRequestException('Add the driver files first.');
    }

    try {
      return await this.bridge.request<DetectDriverClassResponse>('drivers', { jars });
    } catch (error) {
      throw new BadGatewayException((error as Error).message);
    }
  }

  runtime(id: string): JdbcDriverRuntime {
    const row = this.findRow(id);
    const files = this.listFiles(id);

    if (files.length === 0) {
      throw new BadRequestException(
        `The driver "${row.name}" has no files. Open Drivers and download or add its jar files.`,
      );
    }

    return {
      id: row.id,
      name: row.name,
      dbType: row.db_type,
      driverClass: row.driver_class,
      urlTemplate: row.url_template,
      jars: files.map((file) => path.join(this.directory(id), file.name)),
      version: JSON.stringify([
        row.updated_at,
        row.driver_class,
        row.url_template,
        files.map((file) => [file.name, file.size]),
      ]),
    };
  }

  /** Bridge shared by the driver factory. */
  getBridge(): JdbcBridge {
    return this.bridge;
  }
}
