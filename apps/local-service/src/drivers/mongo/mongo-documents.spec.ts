import { Decimal128, Double, Int32, Long, ObjectId, UUID } from 'mongodb';

import {
  assertNoPathConflicts,
  buildMongoFilter,
  changedFieldPath,
  columnTypes,
  fromCellValue,
  idCandidates,
  MongoValueError,
  shellCollection,
  toShell,
  valueAtPath,
} from './mongo-documents';

const HEX = '65a1b2c3d4e5f6a7b8c9d0e1';

describe('fromCellValue', () => {
  it('converts cell text to the field type', () => {
    expect(fromCellValue(HEX, ['objectId'], '_id')).toEqual(new ObjectId(HEX));
    expect(fromCellValue('31', ['int'], 'age')).toEqual(new Int32(31));
    expect(fromCellValue('9007199254740993', ['int'], 'big')).toEqual(Long.fromString('9007199254740993'));
    expect(fromCellValue('1.5', ['double'], 'ratio')).toEqual(new Double(1.5));
    expect(fromCellValue('19.99', ['decimal'], 'price')).toEqual(Decimal128.fromString('19.99'));
    expect(fromCellValue('TRUE', ['bool'], 'active')).toBe(true);
    expect(fromCellValue('2024-05-01T10:00:00.000Z', ['date'], 'at')).toEqual(new Date('2024-05-01T10:00:00Z'));
    expect(fromCellValue('{"a":[1,2]}', ['object'], 'meta')).toEqual({ a: [1, 2] });
    expect(fromCellValue("[1, 'x']", ['array'], 'tags')).toEqual([1, 'x']);
    expect(fromCellValue('hello', ['string'], 'name')).toBe('hello');
    expect(fromCellValue(null, ['int'], 'age')).toBeNull();
  });

  it('takes the first type the text fits and keeps text for string fields', () => {
    expect(fromCellValue('12', ['int', 'string'], 'code')).toEqual(new Int32(12));
    expect(fromCellValue('A12', ['int', 'string'], 'code')).toBe('A12');
    expect(fromCellValue('anything', [], 'new')).toBe('anything');
  });

  it('accepts mongosh literals as written', () => {
    expect(fromCellValue(`ObjectId("${HEX}")`, ['string'], 'ref')).toEqual(new ObjectId(HEX));
    expect(fromCellValue('NumberLong(5)', ['int'], 'n')).toEqual(Long.fromNumber(5));
  });

  it('rejects text that does not fit a typed field', () => {
    expect(() => fromCellValue('abc', ['int'], 'age')).toThrow(MongoValueError);
    expect(() => fromCellValue('abc', ['int'], 'age')).toThrow('age expects a whole number; got "abc".');
    expect(() => fromCellValue('not a date', ['date'], 'at')).toThrow(/a date/);
    expect(() => fromCellValue('{ a: ', ['object'], 'meta')).toThrow(MongoValueError);
  });
});

describe('idCandidates', () => {
  it('tries ObjectId and UUID forms before the text', () => {
    expect(idCandidates(HEX)).toEqual([new ObjectId(HEX), HEX]);
    const uuid = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
    expect(idCandidates(uuid)).toEqual([new UUID(uuid), uuid]);
    expect(idCandidates('user-1')).toEqual(['user-1']);
    expect(idCandidates(7)).toEqual([7]);
  });
});

describe('buildMongoFilter', () => {
  const types: Record<string, string[]> = { age: ['int'], name: ['string'], _id: ['objectId'] };
  const typesOf = (field: string) => types[field] ?? [];

  it('builds typed conditions joined with $and', () => {
    expect(
      buildMongoFilter(
        [
          { column: 'age', operator: 'gte', value: '30' },
          { column: 'name', operator: 'startsWith', value: 'a.b' },
          { column: 'email', operator: 'isNull' },
        ],
        typesOf,
      ),
    ).toEqual({
      $and: [
        { age: { $gte: new Int32(30) } },
        { name: { $regex: '^a\\.b', $options: 'i' } },
        { email: null },
      ],
    });
  });

  it('matches equality on every form the text may stand for', () => {
    expect(buildMongoFilter([{ column: '_id', operator: 'eq', value: HEX }], typesOf)).toEqual({
      _id: { $in: [new ObjectId(HEX), HEX] },
    });
    expect(buildMongoFilter([{ column: 'age', operator: 'neq', value: '5' }], typesOf)).toEqual({
      age: { $nin: [new Int32(5), 5, '5'] },
    });
    expect(buildMongoFilter([], typesOf)).toEqual({});
  });
});

describe('toShell', () => {
  it('prints values in mongosh syntax', () => {
    expect(
      toShell({
        _id: new ObjectId(HEX),
        n: new Int32(3),
        big: Long.fromString('12'),
        price: Decimal128.fromString('1.50'),
        at: new Date('2024-01-01T00:00:00Z'),
        'odd key': ['x', null, true],
        nested: {},
      }),
    ).toBe(
      `{ _id: ObjectId("${HEX}"), n: NumberInt(3), big: NumberLong("12"), price: NumberDecimal("1.50"), ` +
        `at: ISODate("2024-01-01T00:00:00.000Z"), "odd key": ["x", null, true], nested: {} }`,
    );
  });

  it('names collections like the query editor', () => {
    expect(shellCollection('users')).toBe('db.users');
    expect(shellCollection('order-items')).toBe('db.getCollection("order-items")');
  });
});

describe('columnTypes', () => {
  it('splits inferred types and drops null', () => {
    expect(columnTypes('int | string | null')).toEqual(['int', 'string']);
    expect(columnTypes(undefined)).toEqual([]);
  });
});

describe('nested field changes (tree view)', () => {
  it('reads the path of a changed field and the value at it', () => {
    expect(changedFieldPath('name')).toEqual(['name']);
    expect(changedFieldPath('addresscity')).toEqual(['address', 'city']);

    const document = { address: { city: 'Izmir' }, tags: ['a', { level: new Int32(2) }] };
    expect(valueAtPath(document, ['address', 'city'])).toBe('Izmir');
    expect(valueAtPath(document, ['tags', '1', 'level'])).toEqual(new Int32(2));
    expect(valueAtPath(document, ['address', 'zip', 'code'])).toBeUndefined();
  });

  it('rejects paths that cannot be written as a dotted $set path', () => {
    expect(() => changedFieldPath('metaa.b')).toThrow(MongoValueError);
    expect(() => changedFieldPath('meta$x')).toThrow(MongoValueError);
  });

  it('rejects a field changed together with its parent', () => {
    expect(() => assertNoPathConflicts(['address', 'address.city'])).toThrow(/address\.city/);
    expect(() => assertNoPathConflicts(['address.city', 'addressLine'])).not.toThrow();
  });
});
