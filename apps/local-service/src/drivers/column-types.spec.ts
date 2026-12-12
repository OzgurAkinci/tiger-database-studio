import { mysqlTypeName, pgTypeName, typeList } from './column-types';

describe('result column types', () => {
  it('names PostgreSQL types with their modifiers', () => {
    expect(pgTypeName({ dataTypeID: 20, dataTypeModifier: -1 })).toBe('int8');
    expect(pgTypeName({ dataTypeID: 1043, dataTypeModifier: 54 })).toBe('varchar(50)');
    expect(pgTypeName({ dataTypeID: 1700, dataTypeModifier: ((12 << 16) | 2) + 4 })).toBe('numeric(12,2)');
    expect(pgTypeName({ dataTypeID: 1007 })).toBe('int4[]');
    expect(pgTypeName({ dataTypeID: 999999 })).toBeNull();
  });

  it('names MySQL types, telling text from binary strings', () => {
    expect(mysqlTypeName({ columnType: 253, characterSet: 224 })).toBe('VARCHAR');
    expect(mysqlTypeName({ columnType: 253, characterSet: 63 })).toBe('VARBINARY');
    expect(mysqlTypeName({ columnType: 252, characterSet: 224 })).toBe('TEXT');
    expect(mysqlTypeName({ columnType: 8, flags: 32 })).toBe('BIGINT UNSIGNED');
    expect(mysqlTypeName({ type: 246 })).toBe('DECIMAL');
  });

  it('drops the list when no type is known', () => {
    expect(typeList([null, undefined])).toBeUndefined();
    expect(typeList(['int', undefined])).toEqual(['int', null]);
  });
});
