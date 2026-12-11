import type { DatabaseColumn } from '@tiger-database-studio/contracts';

type Row = Record<string, unknown>;

interface BsonValue {
  _bsontype: string;
}

const isBson = (value: object): value is BsonValue =>
  typeof (value as Partial<BsonValue>)._bsontype === 'string';

/**
 * Converts a BSON value into a JSON-friendly value for the result grid:
 * ObjectId → hex string, Date → ISO string, Long / Decimal128 → number when
 * exact (otherwise string), binary → UUID or base64, nested documents and
 * arrays recursively.
 */
export function toPlain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return toSafeNumber(value.toString());
  if (typeof value !== 'object') {
    return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof RegExp) return String(value);
  if (Array.isArray(value)) return value.map(toPlain);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }

  if (isBson(value)) {
    const bson = value as BsonValue & Record<string, unknown> & { toString(): string };
    switch (bson._bsontype) {
      case 'ObjectId':
      case 'ObjectID':
        return (bson as unknown as { toHexString(): string }).toHexString();
      case 'Int32':
      case 'Double':
        return (bson as unknown as { valueOf(): number }).valueOf();
      case 'Long':
      case 'Decimal128':
        return toSafeNumber(bson.toString());
      case 'Binary': {
        const binary = bson as unknown as {
          sub_type: number;
          toUUID(): { toString(): string };
          buffer: Uint8Array;
        };
        if (binary.sub_type === 4 && binary.buffer.length === 16) return binary.toUUID().toString();
        return Buffer.from(binary.buffer).toString('base64');
      }
      case 'Timestamp': {
        const timestamp = bson as unknown as { t: number; i: number };
        return { t: timestamp.t, i: timestamp.i };
      }
      case 'BSONRegExp': {
        const regex = bson as unknown as { pattern: string; options: string };
        return `/${regex.pattern}/${regex.options}`;
      }
      case 'MinKey':
        return 'MinKey';
      case 'MaxKey':
        return 'MaxKey';
      case 'Code':
        return String((bson as unknown as { code: unknown }).code);
      case 'DBRef': {
        const ref = bson as unknown as { collection: string; oid: unknown; db?: string };
        return { $ref: ref.collection, $id: toPlain(ref.oid), ...(ref.db && { $db: ref.db }) };
      }
      default:
        return bson.toString();
    }
  }

  const result: Row = {};
  for (const [key, item] of Object.entries(value)) result[key] = toPlain(item);
  return result;
}

/** A number if the decimal text survives the conversion exactly, otherwise the text. */
function toSafeNumber(text: string): number | string {
  const number = Number(text);
  return Number.isFinite(number) && (Number.isSafeInteger(number) || !/^-?\d+$/.test(text))
    ? number
    : text;
}

/** Separator of field path segments in valueTypes keys. */
export const PATH_SEPARATOR = '';

/** Types the JSON form of a value already tells. */
const JSON_TYPES = new Set(['string', 'bool', 'int', 'double', 'array', 'object', 'null']);

/** BSON types hidden by toPlain, by field path (see QueryResult.valueTypes). */
export function hiddenTypes(value: unknown, path: string[] = [], result: Record<string, string> = {}): Record<string, string> {
  const type = bsonTypeName(value);
  if (!JSON_TYPES.has(type)) {
    result[path.join(PATH_SEPARATOR)] = type;
  } else if (type === 'array') {
    (value as unknown[]).forEach((item, index) => hiddenTypes(item, [...path, String(index)], result));
  } else if (type === 'object') {
    for (const [key, item] of Object.entries(value as Row)) hiddenTypes(item, [...path, key], result);
  }
  return result;
}

/**
 * Documents → grid rows. Columns are the top-level fields in order of first
 * appearance, `_id` first. valueTypes holds the BSON types the rows hide.
 */
export function documentsToRows(documents: unknown[]): {
  columns: string[];
  rows: Row[];
  valueTypes: Array<Record<string, string>>;
} {
  const columns = new Set<string>();
  const rows: Row[] = [];
  const valueTypes: Array<Record<string, string>> = [];

  for (const document of documents) {
    const plain = toPlain(document);
    const isDocument = plain && typeof plain === 'object' && !Array.isArray(plain);
    const row: Row = isDocument ? (plain as Row) : { value: plain };
    if ('_id' in row) columns.add('_id');
    for (const key of Object.keys(row)) columns.add(key);
    rows.push(row);
    valueTypes.push(isDocument ? hiddenTypes(document) : hiddenTypes(document, ['value']));
  }

  return { columns: [...columns], rows, valueTypes };
}

/** BSON type name of a value as shown in the structure view. */
export function bsonTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (typeof value === 'bigint') return 'long';
  if (value instanceof Date) return 'date';
  if (value instanceof RegExp) return 'regex';
  if (Array.isArray(value)) return 'array';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return 'binData';
  if (typeof value === 'object' && isBson(value)) {
    switch (value._bsontype) {
      case 'ObjectId':
      case 'ObjectID':
        return 'objectId';
      case 'Int32':
        return 'int';
      case 'Double':
        return 'double';
      case 'Long':
        return 'long';
      case 'Decimal128':
        return 'decimal';
      case 'Binary':
        return (value as unknown as { sub_type: number }).sub_type === 4 ? 'uuid' : 'binData';
      case 'BSONRegExp':
        return 'regex';
      default:
        return value._bsontype.charAt(0).toLowerCase() + value._bsontype.slice(1);
    }
  }
  return 'object';
}

/**
 * Infers the top-level fields of a collection from sample documents. A field
 * is nullable if it is missing or null in any sample; mixed types are listed
 * as `string | int`.
 */
export function inferColumns(documents: Row[]): DatabaseColumn[] {
  const fields = new Map<string, { types: Set<string>; seen: number; nulls: number }>();

  for (const document of documents) {
    for (const [key, value] of Object.entries(document)) {
      const field = fields.get(key) ?? { types: new Set<string>(), seen: 0, nulls: 0 };
      const type = bsonTypeName(value);
      if (type === 'null') field.nulls++;
      else field.types.add(type);
      field.seen++;
      fields.set(key, field);
    }
  }

  // `_id` first, the rest in order of first appearance.
  const names = [...fields.keys()].sort((a, b) => Number(b === '_id') - Number(a === '_id'));

  return names.map((name, index) => {
    const field = fields.get(name)!;
    return {
      name,
      dataType: [...field.types].join(' | ') || 'null',
      nullable: name !== '_id' && (field.nulls > 0 || field.seen < documents.length),
      defaultValue: null,
      isPrimaryKey: name === '_id',
      isForeignKey: false,
      position: index + 1,
    };
  });
}
