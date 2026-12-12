/**
 * Data type names of result columns, from the metadata the drivers return
 * with each result (shown in the result grid's header tooltip and used to sort
 * loaded rows by type). Unknown types map to null.
 */

// PostgreSQL built-in type OIDs (pg_type.oid). Arrays are prefixed with `_` in
// the catalog; they are shown as `type[]`.
const PG_TYPES: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  24: 'regproc',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  600: 'point',
  650: 'cidr',
  700: 'float4',
  701: 'float8',
  774: 'macaddr8',
  790: 'money',
  829: 'macaddr',
  869: 'inet',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1266: 'timetz',
  1560: 'bit',
  1562: 'varbit',
  1700: 'numeric',
  2205: 'regclass',
  2950: 'uuid',
  3614: 'tsvector',
  3802: 'jsonb',
  3904: 'int4range',
  3926: 'int8range',
  3912: 'daterange',
  3910: 'tstzrange',
  3908: 'tsrange',
  1000: 'bool[]',
  1001: 'bytea[]',
  1005: 'int2[]',
  1007: 'int4[]',
  1009: 'text[]',
  1014: 'bpchar[]',
  1015: 'varchar[]',
  1016: 'int8[]',
  1021: 'float4[]',
  1022: 'float8[]',
  1028: 'oid[]',
  1115: 'timestamp[]',
  1182: 'date[]',
  1183: 'time[]',
  1185: 'timestamptz[]',
  1231: 'numeric[]',
  199: 'json[]',
  2951: 'uuid[]',
  3807: 'jsonb[]',
};

/** PostgreSQL field (pg `FieldDef`) → type name, with length/precision when the modifier carries it. */
export function pgTypeName(field: { dataTypeID: number; dataTypeModifier?: number }): string | null {
  const name = PG_TYPES[field.dataTypeID];
  if (!name) return null;
  const modifier = field.dataTypeModifier ?? -1;
  if (modifier < 0) return name;
  if (name === 'varchar' || name === 'bpchar') return `${name}(${modifier - 4})`;
  if (name === 'numeric' && modifier >= 4) {
    const value = modifier - 4;
    return `numeric(${(value >> 16) & 0xffff},${value & 0xffff})`;
  }
  if (name === 'bit' || name === 'varbit') return `${name}(${modifier})`;
  return name;
}

// MySQL / MariaDB protocol column types (enum_field_types).
const MYSQL_TYPES: Record<number, string> = {
  0: 'DECIMAL',
  1: 'TINYINT',
  2: 'SMALLINT',
  3: 'INT',
  4: 'FLOAT',
  5: 'DOUBLE',
  6: 'NULL',
  7: 'TIMESTAMP',
  8: 'BIGINT',
  9: 'MEDIUMINT',
  10: 'DATE',
  11: 'TIME',
  12: 'DATETIME',
  13: 'YEAR',
  14: 'DATE',
  15: 'VARCHAR',
  16: 'BIT',
  245: 'JSON',
  246: 'DECIMAL',
  247: 'ENUM',
  248: 'SET',
  249: 'TINYBLOB',
  250: 'MEDIUMBLOB',
  251: 'LONGBLOB',
  252: 'BLOB',
  253: 'VARCHAR',
  254: 'CHAR',
  255: 'GEOMETRY',
};

const MYSQL_BINARY_CHARSET = 63;
const MYSQL_UNSIGNED_FLAG = 32;

/** mysql2 `FieldPacket` → type name. Text and binary strings share protocol types; the charset tells them apart. */
export function mysqlTypeName(field: {
  type?: number;
  columnType?: number;
  characterSet?: number;
  flags?: number | string[];
}): string | null {
  const code = field.columnType ?? field.type;
  if (code === undefined) return null;
  let name = MYSQL_TYPES[code];
  if (!name) return null;
  const binary = field.characterSet === MYSQL_BINARY_CHARSET;
  if (code === 252) name = binary ? 'BLOB' : 'TEXT';
  else if (code === 253) name = binary ? 'VARBINARY' : 'VARCHAR';
  else if (code === 254) name = binary ? 'BINARY' : 'CHAR';
  const unsigned = Array.isArray(field.flags)
    ? field.flags.includes('UNSIGNED')
    : typeof field.flags === 'number' && (field.flags & MYSQL_UNSIGNED_FLAG) !== 0;
  if (unsigned && /INT|DECIMAL|FLOAT|DOUBLE/.test(name)) name += ' UNSIGNED';
  return name;
}

/** Type list for a result: null when no column type is known (keeps responses small). */
export function typeList(types: Array<string | null | undefined>): Array<string | null> | undefined {
  return types.some(Boolean) ? types.map((type) => type ?? null) : undefined;
}
