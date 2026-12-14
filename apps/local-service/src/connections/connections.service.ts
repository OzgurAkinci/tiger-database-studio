
import {
    BadRequestException,
    Injectable,
    InternalServerErrorException,
    NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { DatabaseService } from '../database/database.service';
import { CreateConnectionDto } from './dto/create-connection.dto';
import { UpdateConnectionDto } from './dto/update-connection.dto';
import { CredentialService } from '../credentials/credential.service';
import { ConnectionEventsService } from './connection-events.service';
import { CollectionsService } from './collections.service';
import { JdbcDriversService } from '../jdbc-drivers/jdbc-drivers.service';


import type { ConnectionOptions, ConnectionProfile } from '@tiger-database-studio/contracts';

export type { ConnectionProfile };

/** Safely parses the `options_json` field. */
export function parseOptions(json: string | null | undefined): ConnectionOptions {
    try {
        const value: unknown = JSON.parse(json || '{}');
        return value && typeof value === 'object' ? (value as ConnectionOptions) : {};
    } catch {
        return {};
    }
}

/**
 * Merges the options sent with an update over the existing ones; omitted fields
 * are kept. `environment: null` removes the label.
 */
export function mergeOptions(
    current: ConnectionOptions,
    patch: ConnectionOptions,
): ConnectionOptions {
    const merged: ConnectionOptions = { ...current };
    if (patch.ssh !== undefined) merged.ssh = patch.ssh;
    if (patch.environment !== undefined) merged.environment = patch.environment ?? null;
    if (patch.readOnly !== undefined) merged.readOnly = patch.readOnly === true;
    if (patch.mongo !== undefined) merged.mongo = patch.mongo;
    return merged;
}

/**
 * Name for a copy: "Name (copy)", then "Name (copy 2)"… skipping names in use
 * (compared case-insensitively). A copy of a copy does not stack suffixes.
 */
export function cloneName(name: string, taken: ReadonlySet<string>): string {
    const base = name.replace(/ \(copy(?: \d+)?\)$/, '');
    for (let index = 1; ; index++) {
        const candidate = `${base} (copy${index > 1 ? ` ${index}` : ''})`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
}

@Injectable()
export class ConnectionsService {
    constructor(
        private readonly databaseService: DatabaseService,
        private readonly credentialService: CredentialService,
        private readonly connectionEvents: ConnectionEventsService,
        private readonly collectionsService: CollectionsService,
        private readonly jdbcDrivers: JdbcDriversService,
    ) { }

    /** Validates the driver id and its compatibility with the connection type. */
    private checkDriver(driverId: string | null | undefined, type: ConnectionProfile['type']): void {
        if (driverId) this.jdbcDrivers.assertUsableFor(driverId, type);
    }

    /** Validates the collection id; undefined/null needs no check. */
    private checkCollection(collectionId: string | null | undefined): void {
        if (collectionId && !this.collectionsService.exists(collectionId)) {
            throw new BadRequestException('Collection not found.');
        }
    }

    create(dto: CreateConnectionDto): ConnectionProfile {
        this.checkCollection(dto.collectionId);
        this.checkDriver(dto.driverId, dto.type);

        const database = this.databaseService.getDatabase();
        const id = randomUUID();

        const result = database
            .prepare(`
        INSERT INTO connection_profiles (
          id,
          name,
          type,
          host,
          port,
          database,
          username,
          ssl_mode,
          options_json,
          collection_id,
          driver_id
        )
        VALUES (
          @id,
          @name,
          @type,
          @host,
          @port,
          @database,
          @username,
          @ssl_mode,
          @options_json,
          @collection_id,
          @driver_id
        )
      `)
            .run({
                id,
                name: dto.name.trim(),
                type: dto.type,
                host: dto.host ?? null,
                port: dto.port ?? null,
                database: dto.database.trim(),
                // An empty MongoDB username means no authentication.
                username: dto.username || null,
                ssl_mode: dto.sslMode ?? 'prefer',
                options_json: JSON.stringify(dto.options ?? {}),
                collection_id: dto.collectionId ?? null,
                driver_id: dto.driverId ?? null,
            });

        if (result.changes !== 1) {
            throw new InternalServerErrorException('Connection profile could not be created.');
        }

        return this.findOne(id);
    }

    findAll(): ConnectionProfile[] {
        return this.databaseService
            .getDatabase()
            .prepare(`
        SELECT *
        FROM connection_profiles
        ORDER BY name COLLATE NOCASE ASC
      `)
            .all() as ConnectionProfile[];
    }

    findOne(id: string): ConnectionProfile {
        const profile = this.databaseService
            .getDatabase()
            .prepare(`
        SELECT *
        FROM connection_profiles
        WHERE id = ?
      `)
            .get(id) as ConnectionProfile | undefined;

        if (!profile) {
            throw new NotFoundException('Connection profile not found.');
        }

        return profile;
    }


    update(id: string, dto: UpdateConnectionDto): ConnectionProfile {
        const current = this.findOne(id);

        this.checkCollection(dto.collectionId);
        this.checkDriver(dto.driverId, current.type);

        const updated = {
            name: dto.name?.trim() ?? current.name,
            database: dto.database?.trim() ?? current.database,
            host: dto.host ?? current.host,
            port: dto.port ?? current.port,
            username: dto.username !== undefined ? dto.username || null : current.username,
            ssl_mode: dto.sslMode ?? current.ssl_mode,
            options_json:
                dto.options !== undefined
                    ? JSON.stringify(mergeOptions(parseOptions(current.options_json), dto.options))
                    : current.options_json,
            collection_id:
                dto.collectionId !== undefined ? dto.collectionId : current.collection_id,
            driver_id: dto.driverId !== undefined ? dto.driverId : current.driver_id,
        };

        if (current.type !== 'sqlite') {
            if (
                !updated.host ||
                !updated.port ||
                (!updated.username && current.type !== 'mongodb')
            ) {
                throw new BadRequestException('Invalid connection configuration.');
            }
        }

        this.databaseService
            .getDatabase()
            .prepare(`
      UPDATE connection_profiles
      SET
        name = @name,
        database = @database,
        host = @host,
        port = @port,
        username = @username,
        ssl_mode = @ssl_mode,
        options_json = @options_json,
        collection_id = @collection_id,
        driver_id = @driver_id,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = @id
    `)
            .run({
                id,
                ...updated,
            });

        this.connectionEvents.invalidate(id);

        return this.findOne(id);
    }

    /**
     * Copies a connection profile with its saved password and SSH secret. The
     * copy gets a free "<name> (copy)" name and stays in the same collection.
     */
    clone(id: string): ConnectionProfile {
        const source = this.findOne(id);
        const database = this.databaseService.getDatabase();
        const names = new Set(
            (database.prepare('SELECT name FROM connection_profiles').all() as Array<{ name: string }>)
                .map((row) => row.name.toLowerCase()),
        );
        const name = cloneName(source.name, names);
        const cloneId = randomUUID();

        database
            .prepare(`
      INSERT INTO connection_profiles (
        id, name, type, host, port, database, username, ssl_mode, options_json, collection_id, driver_id
      )
      SELECT @cloneId, @name, type, host, port, database, username, ssl_mode, options_json, collection_id, driver_id
      FROM connection_profiles
      WHERE id = @id
    `)
            .run({ cloneId, name, id });

        try {
            const password = this.credentialService.getPassword(id);
            if (password !== null) this.credentialService.savePassword(cloneId, password);
            const sshSecret = this.credentialService.getSshSecret(id);
            if (sshSecret !== null) this.credentialService.saveSshSecret(cloneId, sshSecret);
        } catch (error) {
            this.remove(cloneId);
            throw error;
        }

        return this.findOne(cloneId);
    }

    remove(id: string): void {
        this.findOne(id);

        // First delete the secrets from the OS credential store.
        this.credentialService.deletePassword(id);
        this.credentialService.deleteSshSecret(id);

        // Then delete the connection profile from SQLite.
        const result = this.databaseService
            .getDatabase()
            .prepare(`
      DELETE FROM connection_profiles
      WHERE id = ?
    `)
            .run(id);

        if (result.changes !== 1) {
            throw new InternalServerErrorException('Connection profile could not be deleted.');
        }

        this.connectionEvents.invalidate(id);
    }

    /**
     * Updates the last connection time after a successful connection or query.
     */
    markConnected(id: string): void {
        this.databaseService
            .getDatabase()
            .prepare(`
      UPDATE connection_profiles
      SET last_connected_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `)
            .run(id);
    }

}
