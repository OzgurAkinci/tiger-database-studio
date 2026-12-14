import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DatabaseService } from '../database/database.service';
import type { CredentialService } from '../credentials/credential.service';
import type { JdbcDriversService } from '../jdbc-drivers/jdbc-drivers.service';
import { CollectionsService } from './collections.service';
import type { ConnectionEventsService } from './connection-events.service';
import { cloneName, ConnectionsService } from './connections.service';

describe('cloneName', () => {
  it('adds a free copy suffix', () => {
    expect(cloneName('Prod', new Set())).toBe('Prod (copy)');
    expect(cloneName('Prod', new Set(['prod (copy)']))).toBe('Prod (copy 2)');
    expect(cloneName('Prod (copy)', new Set(['prod (copy)']))).toBe('Prod (copy 2)');
    expect(cloneName('Prod (copy 2)', new Set(['prod (copy)', 'prod (copy 2)']))).toBe('Prod (copy 3)');
  });
});

describe('ConnectionsService.clone', () => {
  let directory: string;
  let database: DatabaseService;
  let service: ConnectionsService;
  let secrets: Map<string, string>;
  const originalDataDir = process.env.TIGER_DATA_DIR;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tiger-connections-'));
    process.env.TIGER_DATA_DIR = directory;
    database = new DatabaseService();
    database.onModuleInit();
    secrets = new Map();
    const credentials = {
      savePassword: (id: string, value: string) => secrets.set(`${id}:password`, value),
      getPassword: (id: string) => secrets.get(`${id}:password`) ?? null,
      deletePassword: (id: string) => secrets.delete(`${id}:password`),
      saveSshSecret: (id: string, value: string) => secrets.set(`${id}:ssh`, value),
      getSshSecret: (id: string) => secrets.get(`${id}:ssh`) ?? null,
      deleteSshSecret: (id: string) => secrets.delete(`${id}:ssh`),
    } as unknown as CredentialService;
    service = new ConnectionsService(
      database,
      credentials,
      { invalidate: jest.fn() } as unknown as ConnectionEventsService,
      new CollectionsService(database),
      { assertUsableFor: jest.fn() } as unknown as JdbcDriversService,
    );
  });

  afterEach(() => {
    database.onModuleDestroy();
    process.env.TIGER_DATA_DIR = originalDataDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('copies the profile and its saved secrets', () => {
    const source = service.create({
      name: 'Prod',
      type: 'postgresql',
      host: 'db.example',
      port: 5432,
      database: 'app',
      username: 'admin',
      sslMode: 'require',
      options: { environment: 'production', readOnly: true },
    });
    secrets.set(`${source.id}:password`, 'secret');
    secrets.set(`${source.id}:ssh`, 'key-passphrase');

    const copy = service.clone(source.id);

    expect(copy.id).not.toBe(source.id);
    expect(copy.name).toBe('Prod (copy)');
    expect(copy).toMatchObject({
      type: 'postgresql',
      host: 'db.example',
      port: 5432,
      database: 'app',
      username: 'admin',
      ssl_mode: 'require',
      options_json: source.options_json,
    });
    expect(secrets.get(`${copy.id}:password`)).toBe('secret');
    expect(secrets.get(`${copy.id}:ssh`)).toBe('key-passphrase');
    expect(service.clone(source.id).name).toBe('Prod (copy 2)');
  });
});
