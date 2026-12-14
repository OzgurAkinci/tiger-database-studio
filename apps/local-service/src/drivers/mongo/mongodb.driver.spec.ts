import type { ConnectionProfile } from '../../connections/connections.service';
import { MongoDbDriver } from './mongodb.driver';
import { parseMongoCommands } from './mongo-shell';

const connection = { id: 'c1', type: 'mongodb', database: 'shop' } as unknown as ConnectionProfile;

/** Driver whose database calls are answered from an in-memory description. */
function fakeDriver(collections: Array<{ name: string; type?: string; indexes: Array<Record<string, unknown>> }>) {
  const driver = new MongoDbDriver();
  const db = {
    listCollections: () => ({ toArray: async () => collections.map(({ name, type }) => ({ name, type: type ?? 'collection' })) }),
    collection: (name: string) => ({
      indexes: async () => collections.find((item) => item.name === name)?.indexes ?? [],
    }),
  };
  (driver as unknown as { db: () => Promise<unknown> }).db = async () => db;
  return driver;
}

describe('MongoDbDriver schema objects', () => {
  const driver = fakeDriver([
    {
      name: 'orders',
      indexes: [
        { v: 2, key: { _id: 1 }, name: '_id_' },
        { v: 2, key: { customer: 1, createdAt: -1 }, name: 'ix_orders', unique: true },
      ],
    },
    { name: 'customers', indexes: [{ v: 2, key: { _id: 1 }, name: '_id_' }] },
    { name: 'big_orders', type: 'view', indexes: [] },
    { name: 'system.views', indexes: [{ key: { _id: 1 }, name: '_id_' }] },
  ]);

  it('lists the indexes of collections (not views or system collections)', async () => {
    await expect(driver.getSchemaObjects(connection, null, 'shop')).resolves.toEqual([
      { name: '_id_', schema: 'shop', type: 'index', table: 'customers' },
      { name: '_id_', schema: 'shop', type: 'index', table: 'orders' },
      { name: 'ix_orders', schema: 'shop', type: 'index', table: 'orders' },
    ]);
  });

  it('returns a createIndex command the editor can run', async () => {
    const definition = await driver.getObjectDefinition(connection, null, 'shop', {
      name: 'ix_orders',
      type: 'index',
      table: 'orders',
    });
    expect(definition).toBe(
      'db.getSiblingDB("shop").getCollection("orders").createIndex({"customer":1,"createdAt":-1}, {"name":"ix_orders","unique":true});',
    );
    expect(parseMongoCommands(definition)).toEqual([
      expect.objectContaining({ kind: 'collection', database: 'shop', collection: 'orders', method: 'createIndex' }),
    ]);
  });

  it('parses the commands the index dialog builds', () => {
    const [create] = parseMongoCommands(
      'db.getSiblingDB("shop").getCollection("orders").createIndex({ "customer": 1, "createdAt": -1 }, { name: "ix", unique: true });',
    );
    expect(create).toEqual(
      expect.objectContaining({ database: 'shop', collection: 'orders', method: 'createIndex' }),
    );
    const [drop] = parseMongoCommands('db.getSiblingDB("shop").getCollection("orders").dropIndex("ix");');
    expect(drop).toEqual(expect.objectContaining({ database: 'shop', collection: 'orders', method: 'dropIndex', args: ['ix'] }));
  });
});
