import { Binary, Decimal128, Int32, Long, ObjectId, Timestamp, UUID } from 'mongodb';

import type { ConnectionProfile } from '../../connections/connections.service';
import { mongoClientConfig, mongoHosts } from './mongodb.driver';
import { documentsToRows, inferColumns, toPlain } from './mongo-values';

describe('toPlain', () => {
  it('converts BSON values into grid-friendly values', () => {
    const id = new ObjectId('65a1b2c3d4e5f6a7b8c9d0e1');
    expect(
      toPlain({
        _id: id,
        at: new Date('2024-05-01T10:00:00Z'),
        small: Long.fromNumber(42),
        big: Long.fromString('9007199254740993'),
        price: Decimal128.fromString('19.99'),
        count: new Int32(7),
        key: new UUID('1b4e28ba-2fa1-11d2-883f-0016d3cca427'),
        blob: new Binary(Buffer.from('hi'), 0),
        ts: new Timestamp({ t: 1, i: 2 }),
        nested: { list: [id, null, undefined] },
      }),
    ).toEqual({
      _id: '65a1b2c3d4e5f6a7b8c9d0e1',
      at: '2024-05-01T10:00:00.000Z',
      small: 42,
      big: '9007199254740993',
      price: 19.99,
      count: 7,
      key: '1b4e28ba-2fa1-11d2-883f-0016d3cca427',
      blob: Buffer.from('hi').toString('base64'),
      ts: { t: 1, i: 2 },
      nested: { list: ['65a1b2c3d4e5f6a7b8c9d0e1', null, null] },
    });
  });
});

describe('documentsToRows', () => {
  it('unions top-level fields with _id first', () => {
    expect(documentsToRows([{ name: 'a', _id: 1 }, { _id: 2, age: 3 }, 'scalar'])).toEqual({
      columns: ['_id', 'name', 'age', 'value'],
      rows: [{ name: 'a', _id: 1 }, { _id: 2, age: 3 }, { value: 'scalar' }],
      valueTypes: [{}, {}, {}],
    });
  });

  it('records the BSON types the plain values hide, by path', () => {
    const id = new ObjectId('65a1b2c3d4e5f6a7b8c9d0e1');
    const { valueTypes } = documentsToRows([
      {
        _id: id,
        when: new Date(0),
        n: 1,
        big: Long.fromString('9007199254740993'),
        nested: { price: Decimal128.fromString('1.50'), tags: ['a', new UUID('1b4e28ba-2fa1-11d2-883f-0016d3cca427')] },
      },
      new Date(0),
    ]);
    expect(valueTypes).toEqual([
      { _id: 'objectId', when: 'date', big: 'long', 'nestedprice': 'decimal', 'nestedtags1': 'uuid' },
      { value: 'date' },
    ]);
  });
});

describe('inferColumns', () => {
  it('lists field types and marks missing or null fields as nullable', () => {
    const columns = inferColumns([
      { name: 'a', _id: new ObjectId(), age: 3 },
      { _id: new ObjectId(), name: null, age: 'old', tags: [] },
    ]);
    expect(columns.map(({ name, dataType, nullable, isPrimaryKey }) => ({ name, dataType, nullable, isPrimaryKey }))).toEqual([
      { name: '_id', dataType: 'objectId', nullable: false, isPrimaryKey: true },
      { name: 'name', dataType: 'string', nullable: true, isPrimaryKey: false },
      { name: 'age', dataType: 'int | string', nullable: false, isPrimaryKey: false },
      { name: 'tags', dataType: 'array', nullable: true, isPrimaryKey: false },
    ]);
  });
});

describe('mongoClientConfig', () => {
  const profile = (overrides: Partial<ConnectionProfile>): ConnectionProfile =>
    ({
      id: 'c1',
      name: 'Mongo',
      type: 'mongodb',
      host: 'localhost',
      port: 27017,
      database: 'app',
      username: null,
      ssl_mode: 'prefer',
      options_json: '{}',
      ...overrides,
    }) as ConnectionProfile;

  it('connects directly to a single host without TLS or credentials by default', () => {
    expect(mongoClientConfig(profile({}), null)).toEqual({
      uri: 'mongodb://localhost:27017/',
      options: expect.objectContaining({ directConnection: true, tls: false }),
    });
    expect(mongoClientConfig(profile({}), null).options.auth).toBeUndefined();
  });

  it('keeps credentials out of the URI and defaults authSource to admin', () => {
    const { uri, options } = mongoClientConfig(profile({ username: 'ann', ssl_mode: 'verify-full' }), 'p@ss:/');
    expect(uri).toBe('mongodb://localhost:27017/');
    expect(options).toMatchObject({ auth: { username: 'ann', password: 'p@ss:/' }, authSource: 'admin', tls: true });
  });

  it('supports host lists and SRV seed lists', () => {
    expect(mongoHosts('a, b:27018', 27017)).toEqual(['a:27017', 'b:27018']);
    const multi = mongoClientConfig(profile({ host: 'a,b' }), null);
    expect(multi.uri).toBe('mongodb://a:27017,b:27017/');
    expect(multi.options.directConnection).toBeUndefined();

    const srv = mongoClientConfig(
      profile({ host: 'cluster0.example.net', username: 'ann', options_json: JSON.stringify({ mongo: { srv: true, authSource: 'users' } }) }),
      'x',
    );
    expect(srv.uri).toBe('mongodb+srv://cluster0.example.net/');
    expect(srv.options).toMatchObject({ authSource: 'users' });
    expect(srv.options.tls).toBeUndefined();
  });

  it('rejects SRV through an SSH tunnel', () => {
    expect(() =>
      mongoClientConfig(
        profile({ options_json: JSON.stringify({ mongo: { srv: true }, ssh: { enabled: true } }) }),
        null,
      ),
    ).toThrow(/SSH tunnel/);
  });
});
