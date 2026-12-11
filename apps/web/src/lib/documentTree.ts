/**
 * Helpers for the MongoDB tree view: value types, one-line previews and the
 * mongosh text of a document. Rows carry JSON values; `valueTypes` (sent by
 * the service) restores the BSON types JSON hides (ObjectId, Date, Long…).
 */

/** Separator of path segments in valueTypes keys (see QueryResult.valueTypes). */
export const PATH_SEPARATOR = '\u001f';

export type ValueTypes = Record<string, string> | null | undefined;

/** Display names of BSON types. */
const TYPE_LABELS: Record<string, string> = {
  objectId: 'ObjectId',
  date: 'Date',
  string: 'String',
  bool: 'Boolean',
  int: 'Int32',
  double: 'Double',
  long: 'Int64',
  decimal: 'Decimal128',
  array: 'Array',
  object: 'Object',
  null: 'Null',
  uuid: 'UUID',
  binData: 'Binary',
  regex: 'RegExp',
  timestamp: 'Timestamp',
  minKey: 'MinKey',
  maxKey: 'MaxKey',
  code: 'Code',
  dBRef: 'DBRef',
};

export const typeLabel = (type: string) => TYPE_LABELS[type] ?? type;

/** BSON type of the value at `path` in a row. */
export function valueType(value: unknown, path: string[], types: ValueTypes): string {
  const hidden = types?.[path.join(PATH_SEPARATOR)];
  if (hidden) return hidden;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return typeof value;
}

/** Whether the value has children in the tree. */
export const isContainer = (type: string, value: unknown) =>
  (type === 'array' && Array.isArray(value)) || (type === 'object' && Boolean(value) && typeof value === 'object');

/** Child entries of an array or document. */
export function childEntries(value: unknown): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item]);
  if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>);
  return [];
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Scalar in mongosh syntax: ObjectId("…"), ISODate("…"), NumberLong("…"), "text"… */
function scalarText(value: unknown, type: string): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  switch (type) {
    case 'objectId':
      return `ObjectId(${JSON.stringify(text)})`;
    case 'date':
      return `ISODate(${JSON.stringify(text)})`;
    case 'long':
      return `NumberLong(${JSON.stringify(String(value))})`;
    case 'decimal':
      return `NumberDecimal(${JSON.stringify(String(value))})`;
    case 'uuid':
      return `UUID(${JSON.stringify(text)})`;
    case 'binData':
      return `BinData(0, ${JSON.stringify(text)})`;
    case 'regex':
    case 'minKey':
    case 'maxKey':
      return String(value);
    case 'null':
      return 'null';
    default:
      return JSON.stringify(value) ?? 'undefined';
  }
}

/** One-line text of a value in the Value column. */
export function valuePreview(value: unknown, type: string, max = 300): string {
  if (type === 'array' && Array.isArray(value)) return `[ ${plural(value.length, 'element')} ]`;
  if (type === 'object' && value && typeof value === 'object') {
    return `{ ${plural(Object.keys(value).length, 'field')} }`;
  }
  return shorten(scalarText(value, type), max);
}

/** Text of a value for the clipboard: scalars as plain text, documents in mongosh syntax. */
export function copyText(value: unknown, path: string[], types: ValueTypes): string {
  const type = valueType(value, path, types);
  if (isContainer(type, value)) return shellText(value, path, types);
  if (type === 'string' || type === 'objectId' || type === 'date' || type === 'uuid') return String(value);
  return scalarText(value, type);
}

const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;

/** A value (and its children) in mongosh syntax, indented with two spaces. */
export function shellText(value: unknown, path: string[], types: ValueTypes, depth = 0): string {
  const type = valueType(value, path, types);
  if (!isContainer(type, value)) return scalarText(value, type);

  const entries = childEntries(value);
  const [open, close] = type === 'array' ? ['[', ']'] : ['{', '}'];
  if (entries.length === 0) return open + close;
  const pad = '  '.repeat(depth + 1);
  const lines = entries.map(([key, item]) => {
    const text = shellText(item, [...path, key], types, depth + 1);
    if (type === 'array') return pad + text;
    return `${pad}${PLAIN_KEY.test(key) ? key : JSON.stringify(key)}: ${text}`;
  });
  return `${open}\n${lines.join(',\n')}\n${'  '.repeat(depth)}${close}`;
}

/** Label of a document in the tree: its _id, or its position. */
export function documentLabel(row: Record<string, unknown>, types: ValueTypes): string | null {
  if (!('_id' in row)) return null;
  const id = row._id;
  return valuePreview(id, valueType(id, ['_id'], types), 80);
}

/** Types whose values can be typed in the tree editor (the service converts the text back). */
const EDITABLE_TYPES = new Set([
  'string', 'int', 'double', 'long', 'decimal', 'bool', 'date', 'objectId', 'uuid', 'null', 'object', 'array',
]);

/** Whether the field at `path` can be edited in the tree (not `_id`, not an opaque BSON type). */
export const isEditableField = (path: string[], type: string) =>
  path.length > 0 && path[0] !== '_id' && EDITABLE_TYPES.has(type);

/**
 * Text shown in the tree editor: scalars as plain text (as in the table),
 * documents and arrays in mongosh syntax so their BSON types survive the edit.
 */
export function editText(value: unknown, path: string[], types: ValueTypes): string {
  const type = valueType(value, path, types);
  if (isContainer(type, value)) return shellText(value, path, types);
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

/** Key of a field in pending changes: the top-level name, or the path joined with PATH_SEPARATOR. */
export const fieldKey = (path: string[]) => path.join(PATH_SEPARATOR);

/** Value at a path of a document; undefined if missing. */
export function valueAt(row: unknown, path: string[]): unknown {
  let current = row;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
