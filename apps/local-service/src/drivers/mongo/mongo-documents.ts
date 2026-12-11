import { Decimal128, Double, Int32, Long, ObjectId, UUID, type Document } from 'mongodb';
import type { TableFilter } from '@tiger-database-studio/contracts';

import { parseMongoValue } from './mongo-shell';
import { bsonTypeName, PATH_SEPARATOR } from './mongo-values';

/**
 * Data Viewer support for MongoDB: the grid shows plain values (ObjectId as hex,
 * dates as ISO text, see toPlain) and sends edits back as text. This module
 * turns that text back into BSON values of the field's type, builds filters,
 * and prints commands in mongosh syntax for the change preview.
 */

/** Wrong value for the field's type; reported to the user as a 400. */
export class MongoValueError extends Error {}

const HEX_ID = /^[0-9a-fA-F]{24}$/;
const UUID_TEXT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const NUMBER_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER_TEXT = /^[+-]?\d+$/;
/** Text written as a mongosh literal: kept exactly as typed (`ObjectId("…")`, `NumberLong(5)`). */
const SHELL_HELPER = /^(new\s+)?(ObjectId|ISODate|Date|NumberLong|NumberInt|NumberDecimal|Decimal128|Long|Int32|Double|UUID|BinData|Timestamp)\s*\(/;

/** Field types of a column as listed by inferColumns (`int | string`). */
export function columnTypes(dataType: string | undefined): string[] {
  return (dataType ?? '')
    .split('|')
    .map((type) => type.trim())
    .filter((type) => type && type !== 'null');
}

function parseLiteral(text: string, field: string): unknown {
  try {
    return parseMongoValue(text);
  } catch (error) {
    throw new MongoValueError(`${field}: ${(error as Error).message}`);
  }
}

/** Converts cell text into a value of `type`; undefined if the text does not fit. */
function convert(text: string, type: string, field: string): unknown {
  const trimmed = text.trim();
  switch (type) {
    case 'string':
      return text;
    case 'objectId':
      return HEX_ID.test(trimmed) ? new ObjectId(trimmed) : undefined;
    case 'uuid':
      return UUID_TEXT.test(trimmed) ? new UUID(trimmed) : undefined;
    case 'int':
      if (!INTEGER_TEXT.test(trimmed)) return undefined;
      return Number.isSafeInteger(Number(trimmed)) && Math.abs(Number(trimmed)) <= 2 ** 31 - 1
        ? new Int32(Number(trimmed))
        : Long.fromString(trimmed);
    case 'long':
      return INTEGER_TEXT.test(trimmed) ? Long.fromString(trimmed) : undefined;
    case 'double':
      return NUMBER_TEXT.test(trimmed) ? new Double(Number(trimmed)) : undefined;
    case 'decimal':
      return NUMBER_TEXT.test(trimmed) ? Decimal128.fromString(trimmed) : undefined;
    case 'bool': {
      const lower = trimmed.toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
      return undefined;
    }
    case 'date': {
      if (!trimmed) return undefined;
      const date = new Date(trimmed);
      return Number.isNaN(date.getTime()) ? undefined : date;
    }
    case 'object':
    case 'array': {
      if (!/^[[{]/.test(trimmed)) return undefined;
      const value = parseLiteral(trimmed, field);
      return (type === 'array') === Array.isArray(value) ? value : undefined;
    }
    default:
      return undefined;
  }
}

const TYPE_LABELS: Record<string, string> = {
  objectId: 'an ObjectId (24 hex characters)',
  uuid: 'a UUID',
  int: 'a whole number',
  long: 'a whole number',
  double: 'a number',
  decimal: 'a number',
  bool: 'true or false',
  date: 'a date (e.g. 2024-05-01T10:00:00Z)',
  object: 'a document ({ … })',
  array: 'an array ([ … ])',
};

/**
 * Cell text → BSON value. `types` are the field's current types: the first
 * one the text fits wins. A mongosh literal (`ObjectId("…")`) is always taken
 * as written. Text that fits none of the types is rejected, except when the
 * field already holds strings (or its type is unknown).
 */
export function fromCellValue(value: unknown, types: string[], field: string): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;

  if (SHELL_HELPER.test(value.trim())) return parseLiteral(value.trim(), field);

  for (const type of types) {
    const converted = convert(value, type, field);
    if (converted !== undefined) return converted;
  }

  if (types.length === 0 || types.includes('string')) return value;
  throw new MongoValueError(
    `${field} expects ${types.map((type) => TYPE_LABELS[type] ?? type).join(' or ')}; got "${value.length > 40 ? `${value.slice(0, 40)}…` : value}".`,
  );
}

/**
 * Path of a changed field. The tree view sends a nested field as its path
 * segments joined with PATH_SEPARATOR (`address␟city`, `tags␟0`); the table
 * sends a top-level field name. Segments become a dotted $set path, so they
 * cannot contain "." or start with "$".
 */
export function changedFieldPath(field: string): string[] {
  const path = field.split(PATH_SEPARATOR);
  for (const segment of path) {
    if (path.length > 1 && (segment === '' || segment.includes('.') || segment.startsWith('$'))) {
      throw new MongoValueError(
        `The field "${path.join('.')}" cannot be changed here because a name in its path contains "." or starts with "$". Use an update command instead.`,
      );
    }
  }
  return path;
}

/** Value at a path of a document (array elements by index); undefined if missing. */
export function valueAtPath(document: unknown, path: string[]): unknown {
  let current: unknown = document;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Rejects $set paths where one contains another (MongoDB refuses them as a conflict). */
export function assertNoPathConflicts(paths: string[]): void {
  for (const a of paths) {
    const b = paths.find((other) => other !== a && other.startsWith(`${a}.`));
    if (b) {
      throw new MongoValueError(`"${a}" and "${b}" were both changed in one document. Save one of the changes first.`);
    }
  }
}

/**
 * Values an `_id` shown in the grid may stand for: the hex text of an ObjectId,
 * a UUID, or the text itself.
 */
export function idCandidates(value: unknown): unknown[] {
  if (typeof value !== 'string') return [value];
  const text = value.trim();
  if (HEX_ID.test(text)) return [new ObjectId(text), value];
  if (UUID_TEXT.test(text)) return [new UUID(text), value];
  return [value];
}

/** Text of a value; BSON values (ObjectId, Long…) print their own `toString()`. */
const textOf = (value: unknown): string =>
  value !== null && typeof value === 'object' ? (value as { toString(): string }).toString() : String(value);

/** Values a filter text may stand for in a field of the given types (the text itself last). */
function filterCandidates(value: string, types: string[]): unknown[] {
  const values: unknown[] = [];
  const add = (candidate: unknown) => {
    const same = (item: unknown) => typeof item === typeof candidate && textOf(item) === textOf(candidate);
    if (candidate !== undefined && !values.some(same)) values.push(candidate);
  };
  for (const type of types) {
    if (type === 'string') continue;
    try {
      add(convert(value, type, ''));
    } catch {
      // A filter that does not parse as the type matches as text only.
    }
  }
  // Numbers match int, long and double alike in MongoDB.
  if (NUMBER_TEXT.test(value.trim())) add(Number(value.trim()));
  add(value);
  return values;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Data Viewer filters → MongoDB query. `typesOf` gives the field types for conversion. */
export function buildMongoFilter(
  filters: TableFilter[] | undefined,
  typesOf: (field: string) => string[],
): Document {
  const conditions = (filters ?? []).map((filter): Document => {
    const field = filter.column;
    const value = filter.value ?? '';
    const types = field === '_id' ? [...new Set(['objectId', 'uuid', ...typesOf(field)])] : typesOf(field);
    const candidates = () => filterCandidates(value, types);
    const typed = () => candidates()[0];

    switch (filter.operator) {
      case 'eq':
        return { [field]: { $in: candidates() } };
      case 'neq':
        return { [field]: { $nin: candidates() } };
      case 'lt':
        return { [field]: { $lt: typed() } };
      case 'lte':
        return { [field]: { $lte: typed() } };
      case 'gt':
        return { [field]: { $gt: typed() } };
      case 'gte':
        return { [field]: { $gte: typed() } };
      case 'contains':
        return { [field]: { $regex: escapeRegex(value), $options: 'i' } };
      case 'notContains':
        return { [field]: { $not: new RegExp(escapeRegex(value), 'i') } };
      case 'startsWith':
        return { [field]: { $regex: `^${escapeRegex(value)}`, $options: 'i' } };
      case 'endsWith':
        return { [field]: { $regex: `${escapeRegex(value)}$`, $options: 'i' } };
      case 'isNull':
        // Matches null and missing fields.
        return { [field]: null };
      case 'isNotNull':
        return { [field]: { $ne: null } };
    }
  });

  if (conditions.length === 0) return {};
  return conditions.length === 1 ? conditions[0] : { $and: conditions };
}

// ------------------------------------------------------------------ mongosh output

const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;

/** Prints a value in mongosh syntax (for the change preview and history). */
export function toShell(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return `ISODate(${JSON.stringify(value.toISOString())})`;
  if (value instanceof RegExp) return String(value);
  if (Array.isArray(value)) return `[${value.map(toShell).join(', ')}]`;

  switch (bsonTypeName(value)) {
    case 'objectId':
      return `ObjectId(${JSON.stringify((value as ObjectId).toHexString())})`;
    case 'uuid':
      return `UUID(${JSON.stringify((value as { toUUID(): UUID }).toUUID().toString())})`;
    case 'int':
      return `NumberInt(${textOf(value)})`;
    case 'long':
      return `NumberLong(${JSON.stringify(textOf(value))})`;
    case 'double':
      return String((value as Double).valueOf());
    case 'decimal':
      return `NumberDecimal(${JSON.stringify(textOf(value))})`;
  }

  if (typeof value === 'object' && !('_bsontype' in value)) {
    const entries = Object.entries(value as Document).map(
      ([key, item]) => `${PLAIN_KEY.test(key) ? key : JSON.stringify(key)}: ${toShell(item)}`,
    );
    return entries.length > 0 ? `{ ${entries.join(', ')} }` : '{}';
  }
  return JSON.stringify(textOf(value));
}

/** `db.users` or `db.getCollection("order-items")`. */
export function shellCollection(collection: string): string {
  return PLAIN_KEY.test(collection) && !['getCollection', 'getSiblingDB', 'runCommand', 'adminCommand'].includes(collection)
    ? `db.${collection}`
    : `db.getCollection(${JSON.stringify(collection)})`;
}
