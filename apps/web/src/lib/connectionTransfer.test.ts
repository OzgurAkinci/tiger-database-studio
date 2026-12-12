import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConnectionCollection, ConnectionProfile, JdbcDriver } from '@tiger-database-studio/contracts';

import {
  buildConnectionsFile,
  findExistingConnection,
  matchDriver,
  parseConnectionsFile,
  uniqueName,
} from './connectionTransfer.ts';

const profile = (patch: Partial<ConnectionProfile>): ConnectionProfile => ({
  id: 'id',
  name: 'Sales',
  type: 'postgresql',
  host: 'db.local',
  port: 5432,
  database: 'sales',
  username: 'ozgur',
  credential_key: 'secret-ref',
  ssl_mode: 'require',
  options_json: '{}',
  created_at: '',
  updated_at: '',
  last_connected_at: null,
  collection_id: null,
  driver_id: null,
  ...patch,
});

const collections: ConnectionCollection[] = [
  { id: 'col1', name: 'Production', color: '#ff0000', sort_order: 0, created_at: '', updated_at: '' },
  { id: 'col2', name: 'Unused', color: null, sort_order: 1, created_at: '', updated_at: '' },
];

const driver: JdbcDriver = {
  id: 'drv1',
  name: 'IBM Db2 JCC',
  db_type: 'db2',
  driver_class: 'com.ibm.db2.jcc.DB2Driver',
  url_template: 'jdbc:db2://{host}:{port}/{database}',
  maven_coordinates: 'com.ibm.db2:jcc:11.5.9.0',
  description: null,
  created_at: '',
} as JdbcDriver;

const ssh = {
  enabled: true,
  host: 'bastion',
  port: 22,
  username: 'ozgur',
  authMethod: 'privateKey',
  privateKeyPath: 'C:\\Users\\ozgur\\.ssh\\id_rsa',
};

describe('connection export', () => {
  const connections = [
    profile({
      collection_id: 'col1',
      options_json: JSON.stringify({ environment: 'production', readOnly: true, ssh }),
    }),
    profile({ name: 'Warehouse', type: 'db2', port: 50000, driver_id: 'drv1' }),
  ];

  it('never contains secrets, ids or timestamps', () => {
    const file = buildConnectionsFile(connections, collections, [driver], { includeUsernames: true, includeKeyPaths: false });
    const json = JSON.stringify(file);
    for (const forbidden of ['secret-ref', 'credential', '"id"', 'created_at', 'col1', 'drv1', 'id_rsa']) {
      assert.ok(!json.includes(forbidden), forbidden);
    }
  });

  it('keeps safety labels, used collections and driver references', () => {
    const file = buildConnectionsFile(connections, collections, [driver], { includeUsernames: true, includeKeyPaths: false });
    assert.deepEqual(file.collections, [{ name: 'Production', color: '#ff0000' }]);
    assert.equal(file.connections[0].collection, 0);
    assert.deepEqual(file.connections[0].options?.environment, 'production');
    assert.equal(file.connections[0].options?.readOnly, true);
    assert.equal(file.connections[1].driver?.maven, 'com.ibm.db2:jcc:11.5.9.0');
  });

  it('leaves out usernames when asked', () => {
    const file = buildConnectionsFile(connections, collections, [], { includeUsernames: false, includeKeyPaths: true });
    assert.equal(file.connections[0].username, undefined);
    assert.equal(file.connections[0].options?.ssh?.username, '');
    assert.equal(file.connections[0].options?.ssh?.privateKeyPath, ssh.privateKeyPath);
  });

  it('round-trips through import', () => {
    const file = buildConnectionsFile(connections, collections, [driver], { includeUsernames: true, includeKeyPaths: false });
    const parsed = parseConnectionsFile(JSON.stringify(file));
    assert.equal(parsed.candidates.length, 2);
    assert.deepEqual(parsed.skipped, []);
    const [first] = parsed.candidates;
    assert.equal(first.collectionName, 'Production');
    assert.deepEqual(first.connection, {
      name: 'Sales',
      type: 'postgresql',
      database: 'sales',
      host: 'db.local',
      port: 5432,
      username: 'ozgur',
      sslMode: 'require',
      options: {
        environment: 'production',
        readOnly: true,
        ssh: { enabled: true, host: 'bastion', port: 22, username: 'ozgur', authMethod: 'privateKey' },
      },
    });
  });
});

describe('connection import', () => {
  const file = (connections: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({ format: 'tiger-database-studio/connections', version: 1, collections: [], connections, ...extra });

  it('rejects files that are not connection lists', () => {
    assert.throws(() => parseConnectionsFile('nope'), /not valid JSON/);
    assert.throws(() => parseConnectionsFile('{"format":"other"}'), /not a Tiger Database Studio/);
    assert.throws(() => parseConnectionsFile(file([], { version: 99 })), /newer version/);
  });

  it('skips invalid entries with a reason and drops unknown fields', () => {
    const parsed = parseConnectionsFile(
      file([
        { name: 'Bad type', type: 'oracle2', host: 'h', database: 'd' },
        { name: 'No host', type: 'mysql', database: 'd' },
        { name: 'Bad port', type: 'mysql', host: 'h', port: 70000, database: 'd' },
        { name: 'Hidden\u0007', type: 'mysql', host: 'h', database: 'd' },
        {
          name: 'Ok',
          type: 'mysql',
          host: 'h',
          database: 'd',
          password: 'leaked',
          options: { readOnly: 'yes', environment: 'prod', evil: 1 },
        },
      ]),
    );
    assert.deepEqual(
      parsed.skipped.map((item) => item.reason),
      ['Unsupported database type "oracle2".', 'Missing host.', 'Invalid port.', 'Missing name.'],
    );
    assert.equal(parsed.candidates.length, 1);
    assert.deepEqual(parsed.candidates[0].connection, { name: 'Ok', type: 'mysql', database: 'd', host: 'h', options: {} });
  });

  it('accepts SQLite files without a host', () => {
    const parsed = parseConnectionsFile(file([{ name: 'Local', type: 'sqlite', database: 'C:/data/app.db', host: 'x' }]));
    assert.deepEqual(parsed.candidates[0].connection, {
      name: 'Local',
      type: 'sqlite',
      database: 'C:/data/app.db',
      options: { environment: null, readOnly: false },
    });
  });

  it('finds duplicates, local drivers and free names', () => {
    const existing = [profile({ host: 'DB.local' })];
    assert.ok(findExistingConnection({ name: 'x', type: 'postgresql', host: 'db.local', port: 5432, database: 'SALES' }, existing));
    assert.equal(findExistingConnection({ name: 'x', type: 'postgresql', host: 'db.local', port: 5433, database: 'sales' }, existing), null);
    assert.equal(
      matchDriver({ name: 'Other name', dbType: 'db2', driverClass: null, maven: 'com.ibm.db2:jcc:12.1.0.0' }, [driver])?.id,
      'drv1',
    );
    assert.equal(matchDriver({ name: 'x', dbType: 'oracle', driverClass: null, maven: null }, [driver]), null);
    assert.equal(uniqueName('Sales', ['sales', 'Sales (2)']), 'Sales (3)');
  });
});
