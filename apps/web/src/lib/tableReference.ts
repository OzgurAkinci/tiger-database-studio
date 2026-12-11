import type { DatabaseTable } from '@tiger-database-studio/contracts';

/**
 * A table name in the editor: `CUSTOMERS`, `RU920B.CUSTOMERS`,
 * `"public"."users"`, `[dbo].[Orders]`, `` `shop`.`items` ``.
 */
export interface TableReference {
  /** Start and end in the text (the whole qualified name). */
  from: number;
  to: number;
  /** Schema, if written (the second-to-last part in a three-part name). */
  schema: string | null;
  name: string;
  /**
   * If the name is an alias (`u` in `FROM users u`), the table it refers to.
   * Tried when the name is not found as a table.
   */
  alias?: { schema: string | null; name: string } | null;
}

const PART = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[(?:[^\]]|\]\])+\]|[\p{L}_#@$][\p{L}\p{N}_#@$]*)`;
const CHAIN = new RegExp(`${PART}(?:\\.${PART})*`, 'gu');
const SINGLE_PART = new RegExp(PART, 'gu');

function unquote(part: string): string {
  const first = part[0];
  if (first === '"') return part.slice(1, -1).replace(/""/g, '"');
  if (first === '`') return part.slice(1, -1).replace(/``/g, '`');
  if (first === '[') return part.slice(1, -1).replace(/]]/g, ']');
  return part;
}

/**
 * Finds the qualified name at `offset` (within the line). `lineFrom` is the
 * line's start in the document; returned positions are document-relative.
 */
export function tableReferenceAt(
  line: string,
  offset: number,
  lineFrom = 0,
): TableReference | null {
  for (const match of line.matchAll(CHAIN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;

    if (offset < start || offset > end) continue;

    // The part up to the clicked segment is used: in `orders.id`, clicking `orders`
    // gives the table `orders`; clicking `id` gives schema `orders` and name `id`.
    const all = [...match[0].matchAll(SINGLE_PART)].map((part) => ({
      text: unquote(part[0]),
      end: start + (part.index ?? 0) + part[0].length,
    }));
    const clicked = all.findIndex((part) => offset <= part.end);
    const parts = all.slice(0, (clicked === -1 ? all.length - 1 : clicked) + 1);
    if (parts.length === 0) return null;

    return {
      from: lineFrom + start,
      to: lineFrom + parts[parts.length - 1].end,
      schema: parts.length >= 2 ? parts[parts.length - 2].text : null,
      name: parts[parts.length - 1].text,
    };
  }

  return null;
}

const ALIAS_KEYWORDS = new Set(['FROM', 'JOIN', 'UPDATE', 'INTO']);

/**
 * Finds the table an alias refers to from the query's
 * `FROM table [AS] alias` / `JOIN table [AS] alias` definition.
 */
export function aliasTarget(
  sql: string,
  alias: string,
): { schema: string | null; name: string } | null {
  const pattern = new RegExp(
    String.raw`\b(FROM|JOIN|UPDATE|INTO)\s+(${PART}(?:\.${PART})*)\s+(?:AS\s+)?(${PART})`,
    'giu',
  );

  for (const match of sql.matchAll(pattern)) {
    if (!ALIAS_KEYWORDS.has(match[1].toUpperCase())) continue;
    if (unquote(match[3]).toLowerCase() !== alias.toLowerCase()) continue;

    const parts = [...match[2].matchAll(SINGLE_PART)].map((part) => unquote(part[0]));
    return {
      schema: parts.length >= 2 ? parts[parts.length - 2] : null,
      name: parts[parts.length - 1],
    };
  }

  return null;
}

/** Exact match first, then case-insensitive. */
function findName<T>(items: T[], name: string, nameOf: (item: T) => string): T | undefined {
  return (
    items.find((item) => nameOf(item) === name) ??
    items.find((item) => nameOf(item).toLowerCase() === name.toLowerCase())
  );
}

export interface ResolveContext {
  /** Schemas of the connection. */
  loadSchemas: () => Promise<string[]>;
  loadTables: (schema: string) => Promise<DatabaseTable[]>;
  /** Schemas tried in order when no schema is written (tab and connection default). */
  defaultSchemas: Array<string | null | undefined>;
  /** Autocompletion data: schema → table → columns. */
  knownTables?: Record<string, Record<string, unknown>>;
}

export interface ResolvedTable {
  schema: string;
  table: string;
  type: 'table' | 'view';
}

/**
 * Resolves a name in the editor to a table in the explorer. Returns null if not found.
 */
export async function resolveTableReference(
  reference: Pick<TableReference, 'schema' | 'name' | 'alias'>,
  context: ResolveContext,
): Promise<ResolvedTable | null> {
  // In SQL an alias takes precedence over a table with the same name.
  if (reference.alias) {
    const target = await resolveName(reference.alias, context);
    if (target) return target;
  }

  return resolveName(reference, context);
}

async function resolveName(
  reference: { schema: string | null; name: string },
  context: ResolveContext,
): Promise<ResolvedTable | null> {
  const schemas = await context.loadSchemas();

  let candidates: string[];

  if (reference.schema) {
    const schema = findName(schemas, reference.schema, (item) => item);
    candidates = schema ? [schema] : [];
  } else {
    const lower = reference.name.toLowerCase();
    const fromCompletion = Object.entries(context.knownTables ?? {})
      .filter(([, tables]) => Object.keys(tables).some((table) => table.toLowerCase() === lower))
      .map(([schema]) => schema);

    candidates = [...context.defaultSchemas, ...fromCompletion]
      .filter((schema): schema is string => Boolean(schema))
      .map((schema) => findName(schemas, schema, (item) => item) ?? schema);
  }

  for (const schema of [...new Set(candidates)]) {
    let tables: DatabaseTable[];

    try {
      tables = await context.loadTables(schema);
    } catch {
      continue;
    }

    const table = findName(tables, reference.name, (item) => item.name);
    if (table) return { schema, table: table.name, type: table.type };
  }

  return null;
}
